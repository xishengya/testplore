import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { constants, rmSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CdpConnection, type CdpParams } from './cdp.js';
import { TestError, layoutRuleSchema, type LayoutRule, type Assertion, type NetworkEntry, type Snapshot, type LayoutFinding, type Stability, type ProjectConfig, type ScrollPosition, type Viewport, type RejectionStep, type RejectionObservation, type Outcome, type Step } from './contracts.js';
import { apiProbe, pageProbe, type ApiProbeInput, type ProbeInput, type ProbeResult, type FeedbackObservation } from './page-probe.js';

export interface LaunchOptions {
  stability?: ProjectConfig['stability'];
  ignoreSelectors?: string[];
  overflowTolerance?: number;
  executable?: string;
  timeoutMs: number;
  runDir: string;
  proxyUrl: string;
  spkiPins: string[];
  requestAllowed: (url: string, method: string) => { allowed: boolean; reason?: string };
  maxRequests: number;
  signal?: AbortSignal;
}

type Decision = { allowed: boolean; reason?: string };
interface TargetInfo { targetId: string; type: string; url: string; browserContextId?: string; openerId?: string }
interface PageSlot {
  claimed: boolean;
  viewport: Viewport;
  page?: BrowserPage;
  resolve(page: BrowserPage): void;
  reject(error: TestError): void;
}
interface PageOwner {
  cdp: CdpConnection;
  options: LaunchOptions;
  authorize(url: string, method: string, count: boolean): Decision;
  attached(params: CdpParams, parent: BrowserPage): Promise<void>;
  released(contextId: string): void;
}

const safeUrl = (value: string): string => {
  try { const url = new URL(value); return ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ? `${url.origin}${url.pathname}` : `${url.protocol}[omitted]`; }
  catch { return '[invalid URL]'; }
};
const safeReason = (reason: string): string => reason.replace(/(?:https?|wss?):\/\/[^\s]+/gi, safeUrl).replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 300);
const cancelled = (): TestError => new TestError('cancelled', 'Browser operation cancelled');
const live = (child: ChildProcess): boolean => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
const taskkillPath = (): string => join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe');

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(cancelled());
  return new Promise((resolvePause, reject) => {
    const finish = (): void => { signal?.removeEventListener('abort', abort); resolvePause(); };
    const timer = setTimeout(finish, Math.max(1, ms));
    const abort = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(cancelled()); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  if (!live(child)) return;
  await new Promise<void>(resolveExit => {
    const done = (): void => { clearTimeout(timer); child.removeListener('exit', done); resolveExit(); };
    const timer = setTimeout(done, ms);
    child.once('exit', done);
    if (!live(child)) done();
  });
}

async function killOwned(child: ChildProcess): Promise<void> {
  if (!live(child)) return;
  if (process.platform === 'win32') {
    await new Promise<void>(resolveKill => {
      // Only this spawn's still-live PID and its descendants, never image-name killing.
      execFile(taskkillPath(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolveKill());
    });
  } else {
    // The browser is spawned into its own process group on POSIX.
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* Already gone. */ } }
  }
  await waitForExit(child, 2000);
  if (live(child)) throw new TestError('blocked', 'The owned browser process could not be terminated');
}

export async function findBrowser(executable?: string): Promise<string | undefined> {
  const candidates = executable ? [resolve(executable)] : [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'), join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')] : []),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...((process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(directory =>
      (process.platform === 'win32' ? ['msedge.exe', 'chrome.exe'] : ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser']).map(name => join(directory, name))))
  ];
  for (const candidate of candidates) {
    try { if ((await stat(candidate)).isFile()) { await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK); return resolve(candidate); } }
    catch { /* Try the next local installation; never download a browser. */ }
  }
  return undefined;
}

export class Browser {
  private readonly slots = new Map<string, PageSlot>();
  private readonly unsubscribe: Array<() => void> = [];
  private requestCount = 0;
  private closing?: Promise<void>;
  private stopping = false;
  private removeLifecycle: () => void = () => {};

  private constructor(private readonly options: LaunchOptions, private readonly child: ChildProcess, private readonly profile: string, private readonly cdp: CdpConnection) {}

  static async launch(options: LaunchOptions): Promise<Browser> {
    if (options.signal?.aborted) throw cancelled();
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1 || !Number.isInteger(options.maxRequests) || options.maxRequests < 1) throw new TestError('blocked', 'Invalid browser timeout or request limit');
    if (!isAbsolute(options.runDir)) throw new TestError('blocked', 'runDir must be an absolute existing directory');
    let proxy: URL;
    try { proxy = new URL(options.proxyUrl); } catch { throw new TestError('blocked', 'Invalid explicit proxy URL'); }
    if (!['http:', 'https:'].includes(proxy.protocol) || !proxy.port || proxy.username || proxy.password || proxy.pathname !== '/' || proxy.search || proxy.hash) throw new TestError('blocked', 'An explicit HTTP(S) proxy host and port without credentials is required');
    if (!options.spkiPins.every(pin => /^[A-Za-z0-9+/]{43}=$/.test(pin))) throw new TestError('blocked', 'SPKI pins must be base64 SHA-256 values');
    const executable = await findBrowser(options.executable);
    if (!executable) throw new TestError('blocked', 'No supported local Edge/Chromium executable was found');
    let profile: string;
    try { profile = await mkdtemp(join(options.runDir, 'browser-profile-')); }
    catch { throw new TestError('blocked', 'Cannot create an isolated browser profile in runDir'); }
    let child: ChildProcess | undefined;
    let cdp: CdpConnection | undefined;
    let browser: Browser | undefined;
    let removeEarlyExit: () => void = () => {};
    try {
      const args = [
        '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        `--proxy-server=${proxy.origin}`, '--proxy-bypass-list=<-loopback>', '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--no-first-run', '--no-default-browser-check', '--no-startup-window', '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--disable-default-apps', '--disable-extensions', '--disable-notifications',
        '--disable-domain-reliability', '--metrics-recording-only', '--disable-breakpad',
        '--disable-features=MediaRouter,OptimizationHints,Prerender2,SpeculationRulesPrefetch,WebTransport',
        '--password-store=basic', '--use-mock-keychain',
        ...(options.spkiPins.length ? [`--ignore-certificate-errors-spki-list=${options.spkiPins.join(',')}`] : [])
      ];
      child = spawn(executable, args, { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
      const owned = child;
      let spawnFailed = false;
      child.on('error', () => { spawnFailed = true; }); // Do not leak browser stderr or spawn diagnostics.
      const exitCleanup = (): void => {
        try {
          if (live(owned)) {
            if (process.platform === 'win32') execFileSync(taskkillPath(), ['/PID', String(owned.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
            else { try { process.kill(-owned.pid!, 'SIGKILL'); } catch { owned.kill('SIGKILL'); } }
          }
          rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch { /* Synchronous process-exit best effort; no foreign profiles are touched. */ }
      };
      process.once('exit', exitCleanup);
      removeEarlyExit = () => process.removeListener('exit', exitCleanup);
      const deadline = Date.now() + options.timeoutMs;
      let endpoint: string | undefined;
      while (Date.now() < deadline) {
        if (options.signal?.aborted) throw cancelled();
        if (spawnFailed || !live(child)) throw new TestError('blocked', 'The isolated browser failed to start');
        try {
          const content = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
          const [portText, browserPath] = content.trim().split(/\r?\n/);
          const port = Number(portText);
          if (Number.isInteger(port) && port > 0 && port <= 65535 && browserPath && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(browserPath)) { endpoint = `ws://127.0.0.1:${port}${browserPath}`; break; }
        } catch { /* Chrome writes this file asynchronously; bounded local polling only. */ }
        await pause(Math.min(40, Math.max(1, deadline - Date.now())), options.signal);
      }
      if (!endpoint) throw new TestError('blocked', 'Timed out waiting for the owned browser DevToolsActivePort');
      cdp = await CdpConnection.connect(endpoint, Math.max(1, deadline - Date.now()), options.signal);
      browser = new Browser(options, child, profile, cdp);
      const abort = (): void => { void browser!.close().catch(() => {}); };
      const stopped = (): void => { void browser!.close().catch(() => {}); };
      options.signal?.addEventListener('abort', abort, { once: true });
      child.once('exit', stopped);
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      browser.removeLifecycle = () => {
        removeEarlyExit();
        options.signal?.removeEventListener('abort', abort);
        child?.removeListener('exit', stopped);
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
      };
      browser.unsubscribe.push(cdp.onDisconnect(stopped));
      if (options.signal?.aborted) throw cancelled();
      await browser.initialize();
      if (options.signal?.aborted) throw cancelled();
      return browser;
    } catch (error) {
      if (browser) await browser.close();
      else {
        cdp?.close();
        if (child) await killOwned(child);
        try { await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
        catch { throw new TestError('blocked', 'Failed to remove the owned temporary browser profile'); }
        removeEarlyExit();
      }
      throw error instanceof TestError ? error : new TestError('blocked', 'Isolated browser startup failed');
    }
  }

  private async initialize(): Promise<void> {
    this.unsubscribe.push(this.cdp.on('Target.attachedToTarget', params => { void this.attached(params).catch(() => { void this.close().catch(() => {}); }); }));
    this.unsubscribe.push(this.cdp.on('Target.detachedFromTarget', params => {
      for (const slot of this.slots.values()) if (slot.page && slot.page.sessionId === params.sessionId) slot.page.disconnected();
    }));
    this.unsubscribe.push(this.cdp.on('Browser.downloadWillBegin', () => {
      for (const slot of this.slots.values()) slot.page?.noteLimitation('Downloads are denied; download workflows are unsupported.');
    }));
    await this.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    await this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'tab', exclude: true }, {}] });
  }

  private authorize(url: string, method: string, count: boolean): Decision {
    if (count) this.requestCount++;
    let decision: Decision;
    try { decision = this.options.requestAllowed(url, method.toUpperCase()); }
    catch { return { allowed: false, reason: 'Request policy evaluation failed (closed by default)' }; }
    if (this.stopping || this.options.signal?.aborted) return { allowed: false, reason: 'Browser is stopping' };
    if (count && this.requestCount > this.options.maxRequests) return { allowed: false, reason: 'Global browser request limit exceeded' };
    let parsed: URL;
    try { parsed = new URL(url); } catch { return { allowed: false, reason: 'Invalid request URL' }; }
    if (['ws:', 'wss:'].includes(parsed.protocol)) return { allowed: false, reason: 'WebSocket testing is disabled in this version' };
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return { allowed: false, reason: 'Only HTTP(S) without URL credentials is supported' };
    return decision?.allowed === true ? { allowed: true } : { allowed: false, reason: safeReason(decision?.reason || 'Request is outside the authorized scope or write policy') };
  }

  private async attached(params: CdpParams, parent?: BrowserPage): Promise<void> {
    const sessionId = String(params.sessionId ?? '');
    const info = params.targetInfo as TargetInfo;
    if (!sessionId || !info?.targetId) throw new TestError('blocked', 'Malformed target attachment');
    const slot = info.browserContextId ? this.slots.get(info.browserContextId) : undefined;
    if (!this.stopping && !parent && info.type === 'page' && info.url === 'about:blank' && !info.openerId && slot && !slot.claimed) {
      slot.claimed = true;
      const page = new BrowserPage({
        cdp: this.cdp, options: this.options,
        authorize: (url, method, count) => this.authorize(url, method, count),
        attached: (event, owner) => this.attached(event, owner),
        released: contextId => { this.slots.delete(contextId); }
      }, sessionId, info.browserContextId!, info.targetId);
      slot.page = page;
      try { await page.initialize(slot.viewport); slot.resolve(page); }
      catch (error) { slot.reject(error instanceof TestError ? error : new TestError('blocked', 'Page initialization failed')); await page.close(); }
      return;
    }
    const owner = parent ?? slot?.page;
    owner?.noteLimitation(info.type === 'page' ? 'Unexpected new windows/popups are denied.' : `Unsupported ${['iframe', 'worker', 'service_worker', 'shared_worker'].includes(info.type) ? info.type : 'auxiliary'} target was blocked before script execution.`);
    // Do not resume unsupported targets. Their requests fail closed even if closure is delayed.
    const unsubscribe = this.cdp.on('Fetch.requestPaused', event => {
      const request = event.request as { url?: string; method?: string } | undefined;
      const url = request?.url ?? '', method = request?.method ?? 'GET';
      this.authorize(url, method, true);
      owner?.recordBlocked(String(event.requestId ?? ''), url, method, 'Unsupported target requests are denied');
      void this.cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {});
    }, sessionId);
    this.unsubscribe.push(unsubscribe);
    try {
      await this.cdp.send('Network.enable', {}, sessionId);
      await this.cdp.send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
      await this.cdp.send('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] }, sessionId);
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    } catch { /* Still paused at startup; closing, never resuming or detaching. */ }
    // closeTarget on an OOPIF may close its parent WebContents. Keep all auxiliary
    // execution contexts paused instead; only independent page targets may be closed.
    if (info.type === 'page' || info.type === 'background_page') {
      try { await this.cdp.send('Target.closeTarget', { targetId: info.targetId }); }
      catch { owner?.noteLimitation('An unsupported target remains debugger-paused until its browser context is disposed.'); }
    } else {
      owner?.noteLimitation('Unsupported iframe/worker targets remain debugger-paused until context disposal; frame load completion is not guaranteed.');
    }
  }

  async createPage(viewport: Viewport): Promise<BrowserPage> {
    if (this.options.signal?.aborted) throw cancelled();
    if (this.stopping) throw new TestError('blocked', 'Browser is closed');
    validateViewport(viewport.width, viewport.height);
    const { browserContextId } = await this.cdp.send<{ browserContextId: string }>('Target.createBrowserContext', { disposeOnDetach: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = new Promise<BrowserPage>((resolvePage, reject) => {
      this.slots.set(browserContextId, { claimed: false, viewport, resolve: resolvePage, reject });
      timer = setTimeout(() => reject(new TestError('blocked', 'Timed out initializing an intercepted page')), this.options.timeoutMs);
    });
    void ready.catch(() => {});
    try {
      await this.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId });
      // Headless Edge with --no-startup-window needs a new virtual window; it never creates desktop UI.
      await this.cdp.send('Target.createTarget', { url: 'about:blank', browserContextId, background: true, newWindow: true });
      return await ready;
    } catch (error) {
      this.slots.delete(browserContextId);
      await this.cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      throw error;
    } finally { clearTimeout(timer); }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.closing = this.closeOwned();
    return this.closing;
  }

  private async closeOwned(): Promise<void> {
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    for (const slot of this.slots.values()) { slot.reject(this.options.signal?.aborted ? cancelled() : new TestError('blocked', 'Browser closed')); slot.page?.disconnected(); }
    this.slots.clear();
    if (!this.cdp.closed) await this.cdp.send('Browser.close', {}, undefined, Math.min(1500, this.options.timeoutMs)).catch(() => {});
    this.cdp.close(this.options.signal?.aborted ? cancelled() : undefined);
    await waitForExit(this.child, 1500);
    await killOwned(this.child);
    try { await rm(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    catch { throw new TestError('blocked', 'Failed to remove the owned temporary browser profile'); }
    this.removeLifecycle();
  }
}

function validateViewport(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 240 || width > 3840 || height < 240 || height > 2160) throw new TestError('blocked', 'Viewport dimensions are outside the supported range');
}

export class BrowserPage {
  readonly network: NetworkEntry[] = [];
  readonly errors: string[] = [];
  readonly limitations: string[] = [
    'Only main-document CSS/UI is supported; frames, workers, Shadow DOM and canvas are not fully tested.',
    'Navigation waits for main-document DOMContentLoaded, not network idle or subframe completion.',
    'WebSockets, WebTransport, peer connections, downloads and unexpected new windows are disabled.',
    'Browser interception is supplemented by the caller-provided HTTP egress proxy; unsupported network surfaces are not claimed as covered.',
    'Network evidence omits headers, bodies, cookies, URL query/fragment and stored tokens; network assertions match exact pathname.'
  ];
  private readonly unsubscribe: Array<() => void> = [];
  private readonly requests = new Map<string, NetworkEntry>();
  private readonly loaded = new Set<string>();
  private readonly secretSelectors = new Set<string>();
  private readonly probeWorld = `testplore-${randomUUID()}`;
  private readonly policyBinding = `testplore_policy_${randomUUID().replaceAll('-', '')}`;
  private frameId = '';
  private stopped = false;
  private closing?: Promise<void>;
  private navigationFailure?: TestError;
  private documentResponse?: { loaderId: string; status: number };
  private viewport = { width: 1440, height: 900 };

  /** @internal Constructed only by the owning Browser's paused-target handler. */
  constructor(private readonly owner: PageOwner, readonly sessionId: string, private readonly contextId: string, private readonly targetId: string) {}

  /** @internal All security controls are installed before resuming the target. */
  async initialize(viewport: Viewport): Promise<void> {
    this.listen('Fetch.requestPaused', params => { void this.intercept(params).catch(() => this.failClosed('Request interception failed; page closed')); });
    this.listen('Target.attachedToTarget', params => { void this.owner.attached(params, this).catch(() => this.failClosed('Unsupported target protection failed; page closed')); });
    this.listen('Network.responseReceived', params => {
      const previous = this.requests.get(String(params.requestId));
      const response = params.response as { status?: number };
      if (params.type === 'Document' && params.frameId === this.frameId && typeof params.loaderId === 'string' && typeof response?.status === 'number') this.documentResponse = { loaderId: params.loaderId, status: response.status };
      if (previous && typeof response?.status === 'number') this.append({ ...previous, at: new Date().toISOString(), status: response.status });
    });
    this.listen('Network.requestWillBeSent', params => {
      const previous = this.requests.get(String(params.requestId));
      const redirect = params.redirectResponse as { status?: number } | undefined;
      if (previous && typeof redirect?.status === 'number') this.append({ ...previous, at: new Date().toISOString(), status: redirect.status });
    });
    this.listen('Network.loadingFailed', params => {
      const id = String(params.requestId), previous = this.requests.get(id);
      if (previous && !previous.blocked) this.append({ ...previous, at: new Date().toISOString(), error: 'Network request failed (browser details omitted)' });
      this.requests.delete(id);
    });
    this.listen('Network.loadingFinished', params => { this.requests.delete(String(params.requestId)); });
    this.listen('Network.webSocketCreated', params => {
      const url = String(params.url ?? '');
      this.owner.authorize(url, 'GET', true);
      this.recordBlocked(String(params.requestId ?? ''), url, 'GET', 'WebSocket attempt denied; unsupported transport');
      this.failClosed('WebSocket attempt detected; context closed as a fail-closed safeguard');
    });
    this.listen('Runtime.exceptionThrown', () => { if (this.errors.length < 100) this.errors.push('Uncaught page JavaScript exception (details omitted to protect secrets)'); });
    this.listen('Runtime.bindingCalled', params => {
      if (params.name !== this.policyBinding) return;
      const feature = String(params.payload);
      if (!['WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'window.open'].includes(feature)) return;
      this.recordBlocked(`unsupported-${randomUUID()}`, 'about:blank', 'UNSUPPORTED', `${feature} is disabled by this execution adapter`);
      this.noteLimitation(`An attempted ${feature} operation was blocked; related behavior cannot be judged as a product failure.`);
    });
    this.listen('Page.lifecycleEvent', params => { if (params.frameId === this.frameId && (params.name === 'DOMContentLoaded' || params.name === 'load')) { if (this.loaded.size >= 100) this.loaded.clear(); this.loaded.add(String(params.loaderId)); } });
    this.listen('Page.frameNavigated', params => {
      const frame = params.frame as { id?: string; parentId?: string; url?: string };
      if (frame?.parentId) this.noteLimitation('Subframe contents are not tested; frame network requests are denied.');
      else if (frame?.id) this.frameId = frame.id;
    });
    this.listen('Page.frameAttached', () => this.noteLimitation('Iframe/srcdoc surfaces are unsupported; do not infer coverage from main-document snapshots.'));
    this.listen('Page.windowOpen', () => this.noteLimitation('Unexpected new windows/popups are denied.'));
    this.listen('Page.javascriptDialogOpening', () => {
      this.noteLimitation('JavaScript dialogs are dismissed without desktop interaction; dialog workflows are unsupported.');
      void this.rpc('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    });
    this.listen('Inspector.targetCrashed', () => this.failClosed('The page renderer crashed'));
    this.unsubscribe.push(this.owner.cdp.onDisconnect(() => this.disconnected()));
    await this.rpc('Page.enable');
    await this.rpc('Page.setLifecycleEventsEnabled', { enabled: true });
    await this.rpc('Runtime.enable');
    await this.rpc('Network.enable', { maxResourceBufferSize: 65536, maxTotalBufferSize: 1048576 });
    await this.rpc('Network.setBypassServiceWorker', { bypass: true });
    await this.rpc('Network.setCacheDisabled', { cacheDisabled: true });
    await this.rpc('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] });
    await this.rpc('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await this.rpc('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await this.rpc('Runtime.addBinding', { name: this.policyBinding });
    // Record intentionally disabled behavior so it cannot masquerade as an application defect.
    await this.rpc('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const notify = name => { try { globalThis[${JSON.stringify(this.policyBinding)}](name); } catch {} };
      for (const name of ['WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {
        const deny = class { constructor() { notify(name); throw new DOMException('Unsupported transport disabled by test policy', 'SecurityError'); } };
        try { Object.defineProperty(globalThis, name, { value: deny, writable: false, configurable: false }); } catch {}
      }
      try { Object.defineProperty(globalThis, 'open', { value: () => { notify('window.open'); return null; }, writable: false, configurable: false }); } catch {}
    })();` });
    const tree = await this.rpc<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    this.frameId = tree.frameTree.frame.id;
    await this.resize(viewport.width, viewport.height);
    await this.rpc('Runtime.runIfWaitingForDebugger');
  }

  private listen(method: string, callback: (params: CdpParams) => void): void { this.unsubscribe.push(this.owner.cdp.on(method, callback, this.sessionId)); }
  private ensureOpen(): void {
    if (this.owner.options.signal?.aborted) throw cancelled();
    if (this.stopped || this.owner.cdp.closed) throw new TestError('blocked', 'Page is closed or disconnected');
  }
  private rpc<T extends object = CdpParams>(method: string, params: object = {}, timeoutMs?: number): Promise<T> {
    this.ensureOpen();
    return this.owner.cdp.send<T>(method, params, this.sessionId, timeoutMs ?? this.owner.options.timeoutMs);
  }
  private async evaluate<T>(expression: string, timeoutMs = this.owner.options.timeoutMs): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    // Separate JS intrinsics prevent application overrides of fetch, DOM methods, or JSON
    // from turning an internal probe into a business-JS shortcut or leaking stored tokens.
    const world = await this.rpc<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: this.frameId, worldName: this.probeWorld }, timeoutMs);
    const result = await this.rpc<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate', { expression, contextId: world.executionContextId, returnByValue: true, awaitPromise: true, userGesture: false }, Math.max(1, deadline - Date.now()));
    if (result.exceptionDetails || !result.result || !('value' in result.result)) throw new TestError('blocked', 'Internal page probe failed (details omitted)');
    return result.result.value as T;
  }
  private async probe<T>(input: ProbeInput, timeoutMs?: number): Promise<T> {
    const result = await this.evaluate<ProbeResult<T>>(`(${pageProbe.toString()})(${JSON.stringify(input)})`, timeoutMs);
    if (!result.ok) throw new TestError('blocked', result.reason);
    return result.value;
  }
  /** @internal */
  noteLimitation(message: string): void { if (!this.limitations.includes(message) && this.limitations.length < 100) this.limitations.push(message); }
  private append(entry: NetworkEntry): void {
    if (this.network.length < this.owner.options.maxRequests * 3 + 300) this.network.push(entry);
    else this.noteLimitation('Network event evidence truncated after the bounded event budget; additional requests remain denied by policy.');
  }
  /** @internal */
  recordBlocked(id: string, url: string, method: string, reason: string): NetworkEntry {
    const entry: NetworkEntry = { id, url: safeUrl(url), method: method.toUpperCase(), at: new Date().toISOString(), blocked: true, error: safeReason(reason) };
    this.append(entry);
    return entry;
  }
  private failClosed(message: string): void {
    if (!this.stopped) this.errors.push(message);
    this.navigationFailure = new TestError('blocked', message);
    void this.close().catch(() => {});
  }

  private async intercept(params: CdpParams): Promise<void> {
    const request = params.request as { url: string; method: string };
    const requestId = String(params.requestId), networkId = String(params.networkId ?? requestId);
    const decision = this.owner.authorize(request.url, request.method, true);
    const subframe = typeof params.frameId === 'string' && params.frameId !== this.frameId;
    const reason = subframe ? 'Subframe requests are denied because iframe testing is unsupported' : decision.reason;
    let entry: NetworkEntry;
    if (!decision.allowed || subframe) {
      entry = this.recordBlocked(requestId, request.url, request.method, reason ?? 'Request denied by policy');
      if (subframe) this.noteLimitation('Subframe requests are denied; iframe workflows are not tested.');
      if (params.resourceType === 'Document' && !subframe) this.navigationFailure = new TestError('blocked', entry.error ?? 'Navigation denied by policy');
      this.requests.set(networkId, entry);
      await this.rpc('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    } else {
      entry = { id: requestId, url: safeUrl(request.url), method: request.method.toUpperCase(), at: new Date().toISOString() };
      this.append(entry);
      this.requests.set(networkId, entry);
      await this.rpc('Fetch.continueRequest', { requestId });
    }
  }

  async goto(url: string): Promise<number | undefined> {
    this.ensureOpen();
    const decision = this.owner.authorize(url, 'GET', false);
    if (!decision.allowed) { this.recordBlocked(`navigation-${randomUUID()}`, url, 'GET', decision.reason ?? 'Navigation denied'); throw new TestError('blocked', decision.reason ?? 'Navigation denied'); }
    const deadline = Date.now() + this.owner.options.timeoutMs;
    this.navigationFailure = undefined;
    const result = await this.rpc<{ loaderId?: string; errorText?: string; isDownload?: boolean }>('Page.navigate', { url });
    if (this.navigationFailure) throw this.navigationFailure;
    if (result.isDownload) throw new TestError('blocked', 'Downloads are denied');
    if (result.errorText) throw new TestError('blocked', 'Navigation transport failed (browser details omitted)');
    if (!result.loaderId) return; // Same-document navigation has no new load lifecycle.
    while (!this.loaded.has(result.loaderId)) {
      if (this.navigationFailure) throw this.navigationFailure;
      this.ensureOpen();
      if (Date.now() >= deadline) throw new TestError('failed', 'Navigation did not finish before the timeout');
      await pause(Math.min(40, deadline - Date.now()), this.owner.options.signal);
    }
    return this.documentResponse?.loaderId === result.loaderId ? this.documentResponse.status : undefined;
  }

  async followLink(selector: string, expectedStatus: number): Promise<void> {
    const url = await this.probe<string>({ op: 'link', selector });
    this.documentResponse = undefined;
    const status = await this.goto(url);
    if (status === undefined) throw new TestError('blocked', 'No fresh main-document response established the link status');
    if (status !== expectedStatus) throw new TestError(status === 401 || status === 403 ? 'blocked' : 'failed', `Link expected HTTP ${expectedStatus}, observed HTTP ${status}`);
  }

  private action(selector: string, focus = false, editable = false): Promise<{ x: number; y: number; password?: boolean }> { return this.probe({ op: 'action', selector, focus, editable }); }

  async click(selector: string, beforeDispatch?: () => Promise<void>): Promise<void> {
    const point = await this.action(selector);
    await this.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    // Hover handlers may introduce an overlay or move the target; never force through it.
    const verified = await this.action(selector);
    if (Math.abs(point.x - verified.x) > 0.5 || Math.abs(point.y - verified.y) > 0.5) throw new TestError('blocked', 'Element moved after pointer positioning');
    await beforeDispatch?.();
    try { await this.rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...verified, button: 'left', buttons: 1, clickCount: 1 }); }
    finally { await this.rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 }); }
  }

  async fill(selector: string, value: string, secret = false): Promise<void> {
    if (secret) this.secretSelectors.add(selector);
    const target = await this.action(selector, true, true);
    if (target.password && !secret) throw new TestError('blocked', 'Password inputs require an authorized environment-variable value, not a literal plan value');
    // Native editing command plus native text input; no assignment to .value or business JS.
    const modifiers = process.platform === 'darwin' ? 4 : 2;
    try { await this.rpc('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers, commands: ['selectAll'] }); }
    finally { await this.rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0 }); }
    await this.rpc('Input.insertText', { text: value });
  }

  async press(selector: string, key: string): Promise<void> {
    const keys: Record<string, { key: string; code: string; windowsVirtualKeyCode: number; text?: string }> = {
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
      Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 }, Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
      End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 }, Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }
    };
    const definition = keys[key];
    if (!definition) throw new TestError('blocked', 'Unsupported keyboard key');
    await this.action(selector, true);
    try { await this.rpc('Input.dispatchKeyEvent', { type: definition.text ? 'keyDown' : 'rawKeyDown', ...definition }); }
    finally { const { text: _text, ...released } = definition; await this.rpc('Input.dispatchKeyEvent', { type: 'keyUp', ...released }); }
  }

  async hover(selector: string): Promise<void> { const point = await this.action(selector); await this.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }); }

  async scroll(deltaY: number, selector?: string, deltaX = 0): Promise<void> {
    if ([deltaX, deltaY].some(value => !Number.isFinite(value) || Math.abs(value) > 10000)) throw new TestError('blocked', 'Scroll delta is outside the supported range');
    const point = selector ? await this.action(selector) : { x: this.viewport.width / 2, y: this.viewport.height / 2 };
    await this.rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX, deltaY });
    await this.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  }

  async resize(width: number, height: number): Promise<void> {
    validateViewport(width, height);
    await this.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height });
    this.viewport = { width, height };
    this.noteLimitation('Viewports emulate CSS dimensions, not a physical mobile device, touch input, or mobile user agent.');
  }

  async waitForStable(overrides: { quietMs?: number; timeoutMs?: number } = {}, ignoreSelectors = this.owner.options.ignoreSelectors ?? []): Promise<Stability> {
    const defaults = this.owner.options.stability ?? { quietMs: 150, timeoutMs: 1500, busySelectors: [] };
    const options = { ...defaults, quietMs: overrides.quietMs ?? defaults.quietMs, timeoutMs: overrides.timeoutMs ?? defaults.timeoutMs };
    return this.probe<Stability>({ op: 'stable', options, ignoreSelectors }, options.timeoutMs + 700);
  }

  async snapshot(options: { ignoreSelectors?: string[]; overflowTolerance?: number; rules?: LayoutRule[] } = {}): Promise<Snapshot> {
    const tolerance = options.overflowTolerance ?? 2;
    if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 50) throw new TestError('blocked', 'Invalid overflow tolerance');
    const rules = layoutRuleSchema.array().max(30).parse(options.rules ?? []);
    const snapshot = await this.probe<Snapshot>({ op: 'snapshot', ignoreSelectors: options.ignoreSelectors ?? [], overflowTolerance: tolerance, rules, stability: await this.waitForStable({}, options.ignoreSelectors) });
    snapshot.limitations = Array.from(new Set([...snapshot.limitations, ...this.limitations]));
    return snapshot;
  }

  async check(assertion: Assertion, since = 0): Promise<boolean> {
    this.ensureOpen();
    if (assertion.kind === 'network') {
      if (!Number.isInteger(since) || since < 0) throw new TestError('blocked', 'Invalid network event index');
      const events = this.network.slice(since);
      const started = new Set(events.filter(entry => entry.status === undefined && !entry.error && !entry.blocked).map(entry => entry.id));
      return events.some(entry => {
        if (!started.has(entry.id) || entry.blocked || entry.method !== assertion.method.toUpperCase() || entry.status !== assertion.status) return false;
        try { return new URL(entry.url).pathname === assertion.path; } catch { return false; }
      });
    }
    return this.probe<boolean>({ op: 'check', assertion });
  }

  async waitForState(step: Extract<Step, { type: 'wait' }>): Promise<{ outcome: Outcome; message: string }> {
    const deadline = Date.now() + step.timeoutMs, since = this.network.length;
    const check = (assertion: Assertion) => this.probe<boolean>({ op: 'check', assertion }, Math.max(1, Math.min(this.owner.options.timeoutMs, deadline - Date.now())));
    const blocked = () => this.network.slice(since).some(entry => entry.blocked);
    const obstruction = { outcome: 'blocked' as const, message: 'Network policy blocked a request during terminal observation; completion cannot be judged' };
    do {
      this.ensureOpen();
      if (blocked()) return obstruction;
      const failed = step.failure && await check(step.failure);
      if (blocked()) return obstruction;
      if (failed) return { outcome: 'failed', message: 'Declared failure state observed before completion' };
      const completed = Date.now() < deadline && await check(step.expect);
      if (blocked()) return obstruction;
      if (completed) {
        const finalFailure = step.failure && await check(step.failure);
        if (blocked()) return obstruction;
        if (finalFailure) return { outcome: 'failed', message: 'Declared failure state observed with completion' };
        return { outcome: 'passed', message: 'Declared terminal page state observed; job submission alone is not completion' };
      }
      if (Date.now() >= deadline) break;
      await pause(Math.min(step.intervalMs, deadline - Date.now()), this.owner.options.signal);
    } while (Date.now() < deadline);
    this.ensureOpen();
    if (blocked()) return obstruction;
    return { outcome: step.timeoutOutcome, message: step.timeoutOutcome === 'failed' ? 'Declared terminal state missed the explicitly configured completion deadline' : 'Terminal state not observed within the observation window; completion remains unverified' };
  }

  async waitFor(assertion: Assertion, since = 0): Promise<void> {
    const deadline = Date.now() + this.owner.options.timeoutMs;
    do {
      try {
        const matches = assertion.kind === 'network' ? await this.check(assertion, since) :
          await this.probe<boolean>({ op: 'check', assertion }, Math.max(1, deadline - Date.now()));
        if (matches) return;
      } catch (error) {
        this.ensureOpen();
        // A navigation can replace the evaluation world between two protocol calls.
        // Retry only that transport race, never invalid CSS or an unsupported action.
        if (!(error instanceof TestError) || !/^(Browser rejected CDP operation|CDP operation timed out): (Runtime\.evaluate|Page\.createIsolatedWorld)$/.test(error.message)) throw error;
      }
      if (Date.now() >= deadline) break;
      await pause(Math.min(75, deadline - Date.now()), this.owner.options.signal);
    } while (Date.now() < deadline);
    throw new TestError('failed', `Expected ${assertion.kind} assertion was not satisfied before the timeout`);
  }

  async reject(step: RejectionStep, url: string): Promise<{ outcome: Outcome; message: string; rejection: RejectionObservation }> {
    const decision = this.owner.authorize(url, step.request.method, false);
    if (!decision.allowed) throw new TestError('blocked', decision.reason ?? 'Negative submission is not authorized');
    const id = `testplore_feedback_${randomUUID().replaceAll('-', '')}`, since = this.network.length;
    const expected = step.rejection;
    const observation: RejectionObservation = { constraint: step.constraint, via: expected.via, matchedRequests: 0, rejectionMatched: false, feedback: 'missing', unchanged: 'not-checked' };
    type Response = { status?: number; bytes: number; done: boolean; matched: boolean; problem?: string };
    const responses = new Map<string, Response>(), listeners: Array<() => void> = [];
    const pending = new Set<Promise<void>>();
    let armed = false, active = true, deadline = 0;
    let feedback: FeedbackObservation = { initial: false, fresh: false, limited: false, sampled: false };
    const on = (method: string, callback: (params: CdpParams) => void): void => { listeners.push(this.owner.cdp.on(method, params => { if (armed && active) callback(params); }, this.sessionId)); };
    const finish = (outcome: Outcome, message: string) => {
      if (this.network.slice(since).some(entry => entry.blocked)) { outcome = 'blocked'; message = 'Network safety policy blocked a request; product outcome cannot be determined'; }
      return { outcome, message: `${step.constraint}: ${message}; feedback=${observation.feedback}; unchanged=${observation.unchanged}`, rejection: { ...observation } };
    };
    on('Network.requestWillBeSent', params => {
      const requestId = String(params.requestId), previous = responses.get(requestId);
      if (params.redirectResponse && previous) previous.problem = 'Redirected response cannot establish business rejection';
      const request = params.request as { url?: string; method?: string };
      if (!request?.url || safeUrl(request.url) !== url || request.method?.toUpperCase() !== step.request.method) return;
      observation.matchedRequests++;
      if (responses.size < 2) responses.set(requestId, { bytes: 0, done: false, matched: false, ...(params.redirectResponse ? { problem: 'Redirected request cannot establish business rejection' } : {}) });
    });
    on('Network.responseReceived', params => {
      const response = responses.get(String(params.requestId));
      const received = params.response as { status?: number; url?: string };
      if (!response || typeof received?.status !== 'number') return;
      response.status = received.status;
      if (!received.url || safeUrl(received.url) !== url) response.problem = 'Response origin or path changed';
    });
    on('Network.dataReceived', params => {
      const response = responses.get(String(params.requestId));
      if (response && typeof params.dataLength === 'number') response.bytes += params.dataLength;
    });
    on('Network.loadingFailed', params => {
      const response = responses.get(String(params.requestId));
      if (response) { response.done = true; response.problem = 'Matching request transport failed; rejection is unverified'; }
    });
    on('Network.loadingFinished', params => {
      const requestId = String(params.requestId), response = responses.get(requestId);
      if (!response || expected.via !== 'response') return;
      if (response.problem || response.status === undefined || !expected.statuses.includes(response.status)) { response.done = true; return; }
      if (!expected.jsonChecks.length) { response.matched = true; response.done = true; return; }
      if (response.bytes > 65536) { response.problem = 'Rejection JSON exceeds the 64 KiB observation limit'; response.done = true; return; }
      const inspect = (async () => {
        try {
          const result = await this.rpc<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId }, Math.max(1, Math.min(750, deadline - Date.now())));
          if (!active) return;
          const body = Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
          if (body.length > 65536) { response.problem = 'Rejection JSON exceeds the 64 KiB observation limit'; return; }
          const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
          response.matched = expected.jsonChecks.every(check => {
            const value = check.path.split('.').reduce<unknown>((current, key) => current !== null && typeof current === 'object' && !['__proto__', 'constructor', 'prototype'].includes(key) && Object.hasOwn(current, key) ? (current as Record<string, unknown>)[key] : undefined, json);
            return value === check.equals;
          });
        } catch { response.problem = 'Rejection JSON is invalid or unavailable within the bounded observation'; }
        finally { response.done = true; }
      })();
      pending.add(inspect);
      void inspect.finally(() => pending.delete(inspect));
    });
    this.noteLimitation('Negative checks associate one fresh exact-origin/path/method request with new visible text during a bounded observation; concurrent requests, navigation and unsupported feedback surfaces cannot establish causality.');
    this.noteLimitation('Unchanged predicates verify only declared page state, not database invariants; negative submissions still require write authorization and controlled data cleanup.');
    try {
      await this.click(step.selector, async () => {
        for (const assertion of step.unchanged) if (!await this.check(assertion)) throw new TestError('blocked', 'Unchanged state precondition was not satisfied before the negative submission');
        feedback = await this.probe<FeedbackObservation>({ op: 'feedback-start', id, ...step.feedback, timeoutMs: this.owner.options.timeoutMs + 1500 });
        if (feedback.limited) throw new TestError('blocked', 'Feedback observation is incomplete (selector, text, visibility or scan limit)');
        deadline = Date.now() + this.owner.options.timeoutMs;
        armed = true;
      });
      while (Date.now() < deadline) {
        this.ensureOpen();
        feedback = await this.probe<FeedbackObservation>({ op: 'feedback-read', id }, Math.max(100, Math.min(500, deadline - Date.now())));
        if (feedback.limited || this.network.slice(since).some(entry => entry.blocked)) break;
        await pause(Math.min(75, deadline - Date.now()), this.owner.options.signal);
      }
      feedback = await this.probe<FeedbackObservation>({ op: 'feedback-read', id }, 500);
      observation.feedback = feedback.fresh ? 'fresh' : feedback.initial ? 'preexisting' : 'missing';
      const response = responses.values().next().value as Response | undefined;
      if (response?.status !== undefined) observation.status = response.status;
      observation.rejectionMatched = expected.via === 'client' ? observation.matchedRequests === 0 && feedback.fresh : Boolean(response?.done && response.matched && !response.problem && observation.matchedRequests === 1);
      if (this.network.slice(since).some(entry => entry.blocked)) return finish('blocked', 'Network safety policy blocked a request; product outcome cannot be determined');
      if (feedback.limited || !feedback.sampled) return finish('blocked', 'Feedback observation is incomplete (selector, text, visibility or scan limit)');
      if (step.unchanged.length) {
        observation.unchanged = 'verified';
        for (const assertion of step.unchanged) if (!await this.check(assertion)) { observation.unchanged = 'changed'; break; }
        if (observation.unchanged === 'changed') return finish('failed', 'Declared unchanged state changed after the negative submission');
      }
      if (expected.via === 'client' && observation.matchedRequests) return finish('failed', 'Client validation unexpectedly submitted the declared request');
      if (observation.matchedRequests > 1) return finish('inconclusive', 'Multiple matching requests make rejection attribution ambiguous');
      if (expected.via === 'response') {
        if (response?.problem) return finish('blocked', response.problem);
        if (response && !response.done) return finish('blocked', 'Matching request did not finish within the observation window');
        if (!response) return finish(feedback.fresh || feedback.initial ? 'inconclusive' : 'failed', 'No fresh matching response established server rejection');
        if (!observation.rejectionMatched) return finish('failed', `Expected rejection status or business JSON value did not match (HTTP ${response.status ?? 'unavailable'})`);
      }
      if (!feedback.fresh) return finish(feedback.initial ? 'inconclusive' : 'failed', feedback.initial ? 'Only preexisting feedback was observed; a new error response is unverified' : 'Rejection has no new visible matching error feedback');
      return finish('passed', 'Declared rejection and new visible error feedback verified within the observation window');
    } catch (error) {
      if (!(error instanceof TestError)) throw error;
      observation.feedback = feedback.fresh ? 'fresh' : feedback.initial ? 'preexisting' : 'missing';
      const status = responses.values().next().value?.status;
      if (status !== undefined) observation.status = status;
      return finish(error.outcome, error.message);
    } finally {
      active = false;
      for (const unsubscribe of listeners) unsubscribe();
      await Promise.allSettled(pending);
      if (!this.stopped && !this.owner.cdp.closed && !this.owner.options.signal?.aborted) await this.probe({ op: 'feedback-stop', id }, 500);
    }
  }

  async scrollScreenshots(limit: number, masks: string[], save: (data: Buffer, position: ScrollPosition) => Promise<void>): Promise<boolean> {
    if (!limit) return true;
    type Move = { from: ScrollPosition; to: ScrollPosition };
    const plan = () => this.probe<{ moves: Move[]; selectors: string[] }>({ op: 'scroll-plan', limit, ignoreSelectors: this.owner.options.ignoreSelectors ?? [] });
    const initial = await plan();
    const move = (position: ScrollPosition) => this.probe<ScrollPosition>({ op: 'scroll-to', position });
    const same = (a: ScrollPosition, b: ScrollPosition) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1;
    const discovered = new Set(initial.moves.map(item => item.from.selector));
    let remaining = limit, stable = true;
    const visit = async (moves: Move[], selectors: string[], ancestors: ScrollPosition[]) => {
      for (const { from, to } of moves) {
        if (!remaining) break;
        remaining--;
        try {
          const actual = await move(to);
          if (same(from, actual)) {
            this.noteLimitation('A planned scroll position could not be reached. Check snapping or dynamic content.');
            stable = false;
            continue;
          }
          const stability = await this.waitForStable();
          const ready = stability.settled && !stability.truncated;
          stable &&= ready;
          const revealedSelectors = ready && selectors.length
            ? await this.probe<string[]>({ op: 'revealed', selectors }) : [];
          const sample = ready ? await this.probe<{ findings: LayoutFinding[]; complete: boolean }>({
            op: 'snapshot', sampleOnly: true, ignoreSelectors: this.owner.options.ignoreSelectors ?? [],
            overflowTolerance: this.owner.options.overflowTolerance ?? 2, rules: [], stability
          }) : undefined;
          if (sample && !sample.complete) stable = false;
          await save(await this.screenshot(masks), { ...actual, ancestors, stability, revealedSelectors, findings: sample?.findings });
          // Inner panes may only exist or intersect the viewport after moving an outer pane.
          if (ready && remaining && ancestors.length < 2) {
            const next = await plan();
            const nested = next.moves.filter(item => item.from.selector && !discovered.has(item.from.selector));
            for (const item of nested) discovered.add(item.from.selector);
            if (nested.length) await visit(nested, [...new Set([...selectors, ...next.selectors])].slice(0, 50), [...ancestors, actual]);
          }
        } finally {
          if (!same(from, await move(from))) throw new TestError('blocked', 'Could not restore the original scroll position after screenshot sampling');
        }
      }
    };
    await visit(initial.moves, initial.selectors, []);
    if (initial.moves.length) this.noteLimitation('滚动补拍仅覆盖记录的位置。未检出的控件仍需复核，不能据此判定缺失。');
    if (!remaining) this.noteLimitation('滚动补拍已用完本步预算，其他位置可能未检查。');
    if (!stable) this.noteLimitation('部分滚动位置未能到达或内容未稳定，请复核对应截图。');
    return stable;
  }

  async screenshot(masks: string[] = []): Promise<Buffer> {
    const id = `testplore-mask-${randomUUID()}`;
    try {
      await this.probe({ op: 'mask', selectors: [...new Set([...masks, ...this.secretSelectors])], id });
      const screenshot = await this.rpc<{ data: string }>('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      return Buffer.from(screenshot.data, 'base64');
    } finally {
      if (!this.stopped && !this.owner.cdp.closed) await this.probe({ op: 'unmask', id });
    }
  }

  async api(options: { url: string; method: string; body?: unknown; token?: { storage: 'localStorage' | 'sessionStorage'; key: string; jsonPath?: string; header: string; prefix: string } }): Promise<{ status: number; body: unknown }> {
    this.ensureOpen();
    const method = options.method.toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) throw new TestError('blocked', 'Unsupported API method');
    if (options.body !== undefined && ['GET', 'HEAD'].includes(method)) throw new TestError('blocked', 'GET/HEAD API requests cannot have a JSON body');
    const decision = this.owner.authorize(options.url, method, false);
    if (!decision.allowed) { this.recordBlocked(`api-${randomUUID()}`, options.url, method, decision.reason ?? 'API request denied'); throw new TestError('blocked', decision.reason ?? 'API request denied'); }
    const input: ApiProbeInput = { ...options, method, timeoutMs: Math.max(1, this.owner.options.timeoutMs - 100) };
    let encoded: string;
    try { encoded = JSON.stringify(input); } catch { throw new TestError('blocked', 'API body must be JSON serializable'); }
    if (Buffer.byteLength(encoded, 'utf8') > 1024 * 1024) throw new TestError('blocked', 'API request exceeds the 1 MiB limit');
    const result = await this.evaluate<ProbeResult<{ status: number; body: unknown }>>(`(${apiProbe.toString()})(${encoded})`);
    if (!result.ok) throw new TestError('blocked', result.reason);
    return result.value;
  }

  /** @internal */
  disconnected(): void {
    this.stopped = true;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    this.requests.clear();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.disconnected();
    this.closing = (async () => {
      try { if (!this.owner.cdp.closed) await this.owner.cdp.send('Target.disposeBrowserContext', { browserContextId: this.contextId }); }
      finally { this.owner.released(this.contextId); }
    })();
    return this.closing;
  }
}
