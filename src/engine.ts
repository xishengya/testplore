import { mkdir, readFile, readdir, writeFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Browser, type BrowserPage } from './browser.js';
import { configSchema, planSchema, TestError, type ProjectConfig, type TestPlan, type RunReport, type CaseResult, type Step, type Outcome, type StepResult, type ScrollPosition, type Snapshot } from './contracts.js';
import { RequestPolicy, ScopeProxy, verifyTls } from './network.js';
import { redact, writeReport, comparePng } from './report.js';

export const defaultRunRoot = fileURLToPath(new URL('../.runs/', import.meta.url));
export async function loadConfig(filename: string): Promise<ProjectConfig> {
  const config = configSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  new RequestPolicy(config);
  return config;
}
export function summarizeOutcome(outcomes: Outcome[]): Outcome {
  for (const status of ['failed', 'cancelled', 'blocked', 'inconclusive', 'skipped'] as const) if (outcomes.includes(status)) return status;
  return outcomes.length ? 'passed' : 'inconclusive';
}
function valueAt(value: unknown, keyPath: string): unknown {
  return keyPath.split('.').filter(Boolean).reduce<unknown>((current, key) => {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) return undefined;
    return current !== null && typeof current === 'object' && Object.hasOwn(current, key) ? (current as Record<string, unknown>)[key] : undefined;
  }, value);
}
function safeChild(root: string, child: string): string {
  const resolved = path.resolve(root, child);
  if (path.isAbsolute(child) || path.relative(root, resolved).startsWith('..') || resolved === root) throw new TestError('blocked', 'Path is outside the approved artifact directory');
  return resolved;
}
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new TestError('blocked', `Required environment variable is missing: ${name}`);
  return value;
}
interface Job { plan: TestPlan; report: RunReport; controller: AbortController; done: Promise<RunReport> }
export class TestEngine {
  private readonly jobs = new Map<string, Job>();
  private active = false;
  readonly policy: RequestPolicy;
  private readonly secrets: string[];
  constructor(readonly config: ProjectConfig, readonly runRoot = defaultRunRoot, readonly baselineRoot = path.join(path.dirname(runRoot), 'baselines')) {
    this.policy = new RequestPolicy(config);
    const names = [...config.valueEnvs, ...config.roles.flatMap(role => role.login ? [role.login.password.env] : [])];
    this.secrets = names.map(name => process.env[name]).filter((value): value is string => Boolean(value));
  }
  validatePlan(raw: unknown): TestPlan {
    const plan = planSchema.parse(raw);
    let cases = 0, steps = 0;
    for (const test of plan.cases) {
      if (!this.config.roles.some(role => role.name === (test.role ?? this.config.roles[0]?.name))) throw new TestError('blocked', `Unknown role in case ${test.id}`);
      const names = test.viewports ?? this.config.viewports.map(v => v.name);
      if (!names.length || new Set(names).size !== names.length || names.some(name => !this.config.viewports.some(v => v.name === name))) throw new TestError('blocked', `Unknown or duplicate viewport in case ${test.id}`);
      cases += names.length;
      steps += names.length * test.steps.length;
      for (const step of test.steps) {
        if (step.type === 'waitForStable') {
          const timeout = step.timeoutMs ?? this.config.stability.timeoutMs;
          if ((step.quietMs ?? this.config.stability.quietMs) >= timeout || timeout > this.config.limits.runTimeoutMs) throw new TestError('blocked', 'Invalid stability window or run budget');
        }
        if (step.type === 'navigate') this.policy.resolve(step.url);
        if (step.type === 'wait' && step.timeoutMs > this.config.limits.runTimeoutMs) throw new TestError('blocked', 'Terminal wait exceeds the authorized run time budget');
        if (step.type === 'api') {
          const decision = this.policy.check(new URL(step.path, this.config.baseUrl).href, step.method);
          if (!decision.allowed) throw new TestError('blocked', `Case ${test.id}: ${decision.reason}`);
          if (step.body !== undefined && step.bodyEnv !== undefined) throw new TestError('blocked', 'API step must not combine body and bodyEnv');
        }
        if (step.type === 'reject') {
          const decision = this.policy.check(new URL(step.request.path, this.config.baseUrl).href, step.request.method);
          if (!decision.allowed) throw new TestError('blocked', `Case ${test.id}: negative submissions require authorization even when rejection is expected; ${decision.reason}`);
        }
        if ((step.type === 'fill' && step.valueEnv) || (step.type === 'api' && step.bodyEnv)) {
          const name = step.type === 'fill' ? step.valueEnv! : step.type === 'api' ? step.bodyEnv! : '';
          if (!this.config.valueEnvs.includes(name)) throw new TestError('blocked', `Environment access is not authorized by project config: ${name}`);
        }
      }
    }
    if (cases > this.config.limits.maxCases || steps > this.config.limits.maxSteps) throw new TestError('blocked', 'Plan exceeds the configured case or step budget');
    return plan;
  }
  planWarnings(plan: TestPlan): string[] {
    return plan.cases.flatMap(test => {
      const warnings: string[] = [];
      if (!test.steps.some(step => ['assert', 'wait', 'reject', 'api', 'link', 'visual'].includes(step.type) ||
          (step.type === 'layout' && step.rules?.length) || ((step.type === 'click' || step.type === 'press') && step.expect))) {
        warnings.push(`${test.id}: no explicit acceptance check. Observations alone cannot establish business correctness.`);
      }
      for (const [i, step] of test.steps.entries()) {
        if (step.type === 'api' && !step.jsonChecks.length) warnings.push(`${test.id} step ${i}: HTTP status only. No response content check.`);
      }
      return warnings;
    });
  }
  start(raw: unknown): { id: string; state: string; plannedCases: number } {
    if (this.active) throw new TestError('blocked', 'A run is already active; cancel it or wait before starting another');
    const plan = this.validatePlan(raw);
    const id = randomUUID();
    const plannedCases = plan.cases.reduce((n, test) => n + (test.viewports?.length ?? this.config.viewports.length), 0);
    const report: RunReport = {
      version: 1, id, title: plan.title, project: this.config.name, startedAt: new Date().toISOString(), state: 'queued', cases: [], artifacts: [],
      limitations: ['覆盖率仅针对本次显式计划和已发现控件，不代表整个产品覆盖率。', '布局规则及像素差异为候选问题；未确认的业务预期不计为通过。', '本版不执行原生桌面交互、WebSocket业务测试、自动状态空间穷举或模型视觉语义审查。', '允许的GET请求仍可能产生服务端访问日志；网络策略不保证服务端将GET实现为无副作用。'],
      coverage: { plannedCases, executedCases: 0, discoveredControls: 0, exercisedSelectors: 0, unverifiedActions: 0, pages: [] }, cleanup: { browserClosed: true, temporaryProfilesRemoved: true }
    };
    const controller = new AbortController();
    this.active = true;
    const done = this.execute(plan, report, controller).finally(() => { this.active = false; });
    while (this.jobs.size >= this.config.retainedRuns) this.jobs.delete(this.jobs.keys().next().value!);
    this.jobs.set(id, { plan, report, controller, done });
    void done.catch(() => {
      report.state = 'completed';
      report.outcome = 'blocked';
      report.error = 'Run finalization failed. Reports may be incomplete.';
      report.finishedAt = new Date().toISOString();
    });
    return { id, state: 'queued', plannedCases };
  }
  replay(id: string, caseId: string): { id: string; state: string; plannedCases: number } {
    const job = this.jobs.get(id);
    const test = job?.plan.cases.find(item => item.id === caseId);
    if (!test) throw new TestError('blocked', 'Replay requires a case retained in this service session; after restart use the original plan file with the CLI');
    return this.start({ version: 1, title: `Replay: ${test.title}`, cases: [test] });
  }
  async wait(id: string): Promise<RunReport> {
    const job = this.jobs.get(id);
    if (!job) return this.get(id);
    return redact(await job.done, this.secrets);
  }
  private async readRun(id: string): Promise<RunReport> {
    this.validateId(id);
    const current = this.jobs.get(id)?.report;
    if (!current) return JSON.parse(await readFile(path.join(this.runRoot, id, 'report.json'), 'utf8'));
    if (current.state === 'running' || current.state === 'queued') return { ...current, outcome: undefined };
    return current;
  }
  async get(id: string): Promise<RunReport> {
    return redact(await this.readRun(id), this.secrets);
  }
  async summary(id: string) {
    const report = await this.readRun(id);
    const { plannedCases, executedCases } = report.coverage;
    const counts: Record<Outcome, number> = { passed: 0, failed: 0, blocked: 0, inconclusive: 0, skipped: 0, cancelled: 0 };
    // The sequential runner appends a provisional case before executing its steps.
    for (const item of report.cases.slice(0, executedCases)) counts[item.outcome]++;
    const active = report.state === 'running' ? report.cases[executedCases] : undefined;
    return redact({
      id: report.id, state: report.state, outcome: report.outcome, error: report.error,
      startedAt: report.startedAt, finishedAt: report.finishedAt,
      plannedCases, executedCases, counts, artifactCount: report.artifacts.length,
      currentCase: active && { id: active.id, viewport: active.viewport.name, role: active.role }
    }, this.secrets);
  }
  cancel(id: string): { id: string; cancelled: boolean } {
    const job = this.jobs.get(id);
    if (!job) throw new TestError('blocked', 'Unknown active run id');
    if (job.report.state === 'completed' || job.report.state === 'cancelled') return { id, cancelled: false };
    job.controller.abort(new TestError('cancelled', 'Run cancelled by caller'));
    return { id, cancelled: true };
  }
  async close(): Promise<void> {
    for (const job of this.jobs.values()) if (!job.controller.signal.aborted) job.controller.abort(new TestError('cancelled', 'Test service is shutting down'));
    await Promise.allSettled([...this.jobs.values()].map(job => job.done));
  }
  async evidence(id: string, artifactId: string): Promise<{ mimeType: string; data: Buffer; path: string }> {
    const report = await this.get(id);
    const artifact = report.artifacts.find(item => item.id === artifactId);
    if (!artifact) throw new TestError('blocked', 'Unknown artifact id');
    const root = await realpath(path.join(this.runRoot, id));
    const filename = await realpath(safeChild(root, artifact.path));
    if (path.relative(root, filename).startsWith('..')) throw new TestError('blocked', 'Artifact symlinks cannot leave the run directory');
    const data = await readFile(filename);
    if (data.length > 16 * 1024 * 1024) throw new TestError('blocked', 'Artifact exceeds the 16 MiB delivery limit');
    return { mimeType: filename.endsWith('.png') ? 'image/png' : 'application/json', data, path: filename };
  }
  async purge(id: string, confirm: boolean): Promise<void> {
    this.validateId(id);
    if (!confirm) throw new TestError('blocked', 'Explicit confirmation is required to delete run evidence');
    const report = await this.get(id);
    if (report.state === 'running' || report.state === 'queued') throw new TestError('blocked', 'Cannot remove an active run');
    const root = path.join(this.runRoot, id);
    if (await readFile(path.join(root, '.run-owner'), 'utf8') !== `testplore:${id}`) throw new TestError('blocked', 'Run ownership marker is invalid');
    await rm(root, { recursive: true, force: true });
    this.jobs.delete(id);
  }
  private validateId(id: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id)) throw new TestError('blocked', 'Invalid run id');
  }
  private async execute(plan: TestPlan, report: RunReport, controller: AbortController): Promise<RunReport> {
    const dir = path.join(this.runRoot, report.id);
    const profiles = path.join(dir, 'profiles');
    let browser: Browser | undefined, proxy: ScopeProxy | undefined;
    const discovered = new Set<string>(), exercised = new Set<string>();
    let snapshotCount = 0;
    const timer = setTimeout(() => controller.abort(new TestError('blocked', 'Run exceeded its time budget')), this.config.limits.runTimeoutMs);
    const checkAbort = () => { if (controller.signal.aborted) throw controller.signal.reason; };
    const addArtifact = async (kind: 'screenshot' | 'snapshot' | 'visual-diff', content: Buffer | string, scroll?: ScrollPosition): Promise<string> => {
      const id = randomUUID();
      const filename = `${id}.${kind === 'snapshot' ? 'json' : 'png'}`;
      await writeFile(path.join(dir, filename), content, { mode: 0o600 });
      report.artifacts.push({ id, kind, path: filename, ...(scroll && { scroll }) });
      return id;
    };
    try {
      await mkdir(profiles, { recursive: true, mode: 0o700 });
      await writeFile(path.join(dir, '.run-owner'), `testplore:${report.id}`, { mode: 0o600 });
      report.state = 'running';
      const pins = await verifyTls(this.config);
      checkAbort();
      proxy = new ScopeProxy(this.policy);
      await proxy.start();
      report.cleanup = { browserClosed: false, temporaryProfilesRemoved: false };
      browser = await Browser.launch({ overflowTolerance: this.config.layout.overflowTolerance, stability: this.config.stability, ignoreSelectors: this.config.layout.ignoreSelectors, executable: this.config.browser.executable, timeoutMs: this.config.browser.timeoutMs, runDir: profiles, proxyUrl: proxy.url, spkiPins: pins, requestAllowed: this.policy.check, maxRequests: this.config.limits.maxRequests, signal: controller.signal });
      for (const test of plan.cases) {
        const role = this.config.roles.find(item => item.name === (test.role ?? this.config.roles[0]!.name))!;
        const viewports = this.config.viewports.filter(viewport => !test.viewports || test.viewports.includes(viewport.name));
        for (const viewport of viewports) {
          checkAbort();
          const result: CaseResult = { id: test.id, title: test.title, role: role.name, viewport, outcome: 'inconclusive', source: test.source, steps: [], findings: [], network: [], errors: [] };
          report.cases.push(result);
          let page: BrowserPage | undefined;
          let assertions = 0, unverified = 0;
          try {
            page = await browser.createPage(viewport);
            if (role.login) {
              await page.goto(this.policy.resolve(role.login.url));
              await page.waitFor({ kind: 'visible', selector: role.login.username.selector });
              await page.fill(role.login.username.selector, requiredEnv(role.login.username.env));
              await page.fill(role.login.password.selector, requiredEnv(role.login.password.env), true);
              const since = page.network.length;
              await page.click(role.login.submit);
              try { await page.waitFor(role.login.success, since); }
              catch { throw new TestError('blocked', `Login prerequisite failed for role ${role.name}; no business assertions executed`); }
            }
            for (const [index, step] of test.steps.entries()) {
              checkAbort();
              const began = Date.now();
              const networkStart = page.network.length;
              const stepResult: StepResult = { index, type: step.type, outcome: 'passed', message: '', durationMs: 0, artifacts: [] };
              result.steps.push(stepResult);
              try {
                const response = await this.executeStep(step, page, role.apiToken, dir, async snapshot => {
                  for (const control of snapshot.controls) discovered.add(`${role.name}|${snapshot.viewport.width}x${snapshot.viewport.height}|${snapshot.url}|${control.selector}`);
                  let surface = report.coverage.pages.find(item => item.url === snapshot.url && item.role === role.name && item.width === snapshot.viewport.width && item.height === snapshot.viewport.height);
                  if (!surface) {
                    surface = { url: snapshot.url, role: role.name, ...snapshot.viewport, inspections: 0, layoutChecks: 0 };
                    report.coverage.pages.push(surface);
                  }
                  if (step.type === 'layout') surface.layoutChecks++;
                  if (step.type === 'inspect') surface.inspections++;
                  result.findings.push(...snapshot.findings);
                  report.limitations.push(...snapshot.limitations);
                  if (snapshotCount++ < this.config.artifacts.maxSnapshots) stepResult.artifacts.push(await addArtifact('snapshot', JSON.stringify(redact(snapshot, this.secrets), null, 2)));
                  else report.limitations.push('Snapshot artifact limit reached; some observations were not saved.');
                }, async (buffer, kind, scroll) => {
                  const id = await addArtifact(kind, buffer, scroll); stepResult.artifacts.push(id); return id;
                });
                assertions += response.assertions;
                unverified += response.unverified;
                stepResult.message = response.message;
                stepResult.outcome = response.outcome ?? 'passed';
                if (response.rejection) stepResult.rejection = response.rejection;
                if ('selector' in step && step.selector && ['click', 'fill', 'press', 'hover', 'reject'].includes(step.type)) {
                  const observation = await page.snapshot();
                  exercised.add(`${role.name}|${observation.viewport.width}x${observation.viewport.height}|${observation.url}|${step.selector}`);
                }
                if (this.config.artifacts.screenshots === 'all' && step.type !== 'screenshot' && step.type !== 'visual' && step.type !== 'layout') stepResult.artifacts.push(await addArtifact('screenshot', await page.screenshot(this.config.artifacts.masks)));
              } catch (error) {
                const blockedByPolicy = page.network.slice(networkStart).some(entry => entry.blocked);
                stepResult.outcome = blockedByPolicy ? 'blocked' : error instanceof TestError ? error.outcome : 'blocked';
                stepResult.message = blockedByPolicy ? 'Network safety policy blocked a request during this step; the product outcome cannot be determined' : error instanceof Error ? error.message : 'Unknown execution error';
                if (this.config.artifacts.screenshots !== 'none') {
                  try { stepResult.artifacts.push(await addArtifact('screenshot', await page.screenshot(this.config.artifacts.masks))); } catch { /* A disconnected renderer cannot supply screenshot evidence. */ }
                }
              } finally { stepResult.durationMs = Date.now() - began; }
              if (['failed', 'blocked', 'cancelled'].includes(stepResult.outcome)) break;
            }
            const statuses = result.steps.map(step => step.outcome);
            if (!assertions || unverified || test.source.kind === 'inferred') statuses.push('inconclusive');
            result.outcome = summarizeOutcome(statuses);
            report.coverage.unverifiedActions += unverified;
          } catch (error) {
            result.outcome = error instanceof TestError ? error.outcome : 'blocked';
            result.errors.push(error instanceof Error ? error.message : 'Unknown setup error');
          } finally {
            if (page) {
              result.network = redact(page.network, this.secrets);
              result.errors.push(...redact(page.errors, this.secrets));
              report.limitations.push(...page.limitations);
              if (result.network.some(entry => entry.blocked) && result.outcome === 'passed') result.outcome = 'blocked';
              if (page.errors.length && result.outcome === 'passed') result.outcome = 'inconclusive';
              await page.close().catch(error => { result.errors.push(`Page cleanup failed: ${(error as Error).message}`); result.outcome = 'blocked'; });
            }
            report.coverage.executedCases++;
            report.coverage.discoveredControls = discovered.size;
            report.coverage.exercisedSelectors = exercised.size;
          }
        }
      }
      checkAbort();
      report.outcome = summarizeOutcome(report.cases.map(test => test.outcome));
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      report.outcome = reason instanceof TestError ? reason.outcome : 'blocked';
      report.error = reason instanceof Error ? reason.message : 'Run failed before completion';
    } finally {
      clearTimeout(timer);
      if (browser) {
        try { await browser.close(); report.cleanup.browserClosed = true; }
        catch { report.cleanup.browserClosed = false; report.limitations.push('Browser cleanup failed; review owned processes before removing profile files.'); }
      } else {
        report.cleanup.browserClosed = await readdir(profiles).then(entries => entries.length === 0, () => false);
        if (!report.cleanup.browserClosed) report.limitations.push('Browser startup cleanup could not be verified; review owned processes before removing profile files.');
      }
      await proxy?.close();
      if (proxy?.blocked.length) report.limitations.push(...proxy.blocked.map(entry => `Network scope blocked: ${entry}`));
      if (report.cleanup.browserClosed) {
        try { await rm(profiles, { recursive: true, force: true }); report.cleanup.temporaryProfilesRemoved = true; }
        catch { report.cleanup.temporaryProfilesRemoved = false; report.limitations.push('Temporary browser profile removal failed.'); }
      }
      if (!report.cleanup.browserClosed || !report.cleanup.temporaryProfilesRemoved) report.outcome = report.outcome === 'failed' ? 'failed' : 'blocked';
      const final: RunReport = { ...report, state: report.outcome === 'cancelled' ? 'cancelled' : 'completed', finishedAt: new Date().toISOString() };
      final.limitations = [...new Set(report.limitations)];
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeReport(final, dir, this.secrets);
      Object.assign(report, final);
    }
    return report;
  }
  private async executeStep(step: Step, page: BrowserPage, token: ProjectConfig['roles'][number]['apiToken'], runDir: string, observe: (snapshot: Snapshot) => Promise<void>, image: (data: Buffer, kind: 'screenshot' | 'visual-diff', scroll?: ScrollPosition) => Promise<string>): Promise<{ assertions: number; unverified: number; message: string; outcome?: Outcome; rejection?: StepResult['rejection'] }> {
    const verified = { assertions: 1, unverified: 0, message: 'Explicit expectation verified' };
    const operation = { assertions: 0, unverified: 0, message: 'Operation completed; not a business assertion' };
    const capture = async () => {
      const { maxScrollShots, masks } = this.config.artifacts;
      await image(await page.screenshot(masks), 'screenshot');
      let candidates = 0;
      const stable = await page.scrollScreenshots(maxScrollShots, masks, async (data, position) => {
        candidates += position.findings?.length ?? 0;
        await image(data, 'screenshot', position);
      });
      return { stable, candidates };
    };
    switch (step.type) {
      case 'navigate': await page.goto(this.policy.resolve(step.url)); return operation;
      case 'fill': await page.fill(step.selector, step.valueEnv ? requiredEnv(step.valueEnv) : step.value!, Boolean(step.valueEnv)); return operation;
      case 'click':
      case 'press': {
        const since = page.network.length;
        const alreadySatisfied = step.expect && step.expect.kind !== 'network' ? await page.check(step.expect, since) : false;
        if (step.type === 'click') await page.click(step.selector); else await page.press(step.selector, step.key);
        if (step.expect) {
          await page.waitFor(step.expect, since);
          if (alreadySatisfied) return { assertions: 0, unverified: 1, message: 'Expected condition already held before the action; causal effect is unverified', outcome: 'inconclusive' };
          return verified;
        }
        return { assertions: 0, unverified: 1, message: 'Action has no expected outcome; it is not counted as verified', outcome: 'inconclusive' };
      }
      case 'reject': {
        const result = await page.reject(step, new URL(step.request.path, this.config.baseUrl).href);
        if (result.outcome !== 'passed' && this.config.artifacts.screenshots === 'failure') await image(await page.screenshot(this.config.artifacts.masks), 'screenshot');
        return { ...result, assertions: result.outcome === 'passed' ? 1 : 0, unverified: result.outcome === 'inconclusive' ? 1 : 0 };
      }
      case 'assert': await page.waitFor(step.expect); return verified;
      case 'wait': {
        const result = await page.waitForState(step);
        return { ...result, assertions: result.outcome === 'passed' ? 1 : 0, unverified: result.outcome === 'inconclusive' ? 1 : 0 };
      }
      case 'link': {
        await page.followLink(step.selector, step.expectedStatus);
        return { ...verified, message: `Declared link destination returned HTTP ${step.expectedStatus}; destination navigation does not verify the anchor click handler or soft-404 content` };
      }
      case 'hover': await page.hover(step.selector); return operation;
      case 'scroll': await page.scroll(step.deltaY, step.selector, step.deltaX); return operation;
      case 'resize': await page.resize(step.width, step.height); return operation;
      case 'waitForStable': {
        const state = await page.waitForStable(step);
        return state.settled && !state.truncated
          ? { ...operation, message: `Rendering stable after ${state.elapsedMs}ms` }
          : { ...operation, outcome: 'inconclusive', message: `Stability incomplete: ${state.reasons.join(', ') || 'sample limit'}` };
      }
      case 'inspect': await observe(await page.snapshot(this.config.layout)); return { ...operation, message: 'Page inventory recorded; coverage limited to observed surfaces' };
      case 'layout': {
        const snapshot = await page.snapshot({ ...this.config.layout, rules: step.rules });
        await observe(snapshot);
        const skipped = snapshot.layoutRules.filter(rule => rule.outcome === 'outside-breakpoint').length;
        const scope = `Viewport ${snapshot.viewport.width}x${snapshot.viewport.height}; ${snapshot.layoutRules.length - skipped} explicit rule(s) checked, ${skipped} outside breakpoint.`;
        const review = snapshot.findings.length > 0 || !snapshot.layoutComplete;
        const mode = this.config.artifacts.screenshots;
        const sampled = mode === 'all' || (review && mode === 'failure');
        if (sampled) {
          const scan = await capture();
          if (!scan.stable || scan.candidates) return { ...operation, outcome: 'inconclusive', message: scope + ` ${scan.candidates} scroll candidate(s). ${scan.stable ? 'Review screenshots.' : 'Scroll evidence incomplete.'}` };
        }
        if (review) {
          return { assertions: 0, unverified: 0, message: `${scope} ${snapshot.findings.length} layout candidate(s) require review.${snapshot.layoutComplete ? '' : ' Layout observation was incomplete; see limitations.'}`, outcome: 'inconclusive' };
        }
        return { ...verified, message: `${scope} No violation found by the supported geometry checks; not a complete visual review` };
      }
      case 'screenshot': {
        const state = await page.waitForStable();
        const sampled = await capture();
        if (sampled.candidates) return { ...operation, outcome: 'inconclusive', message: `${sampled.candidates} scroll candidate(s) require review.` };
        return state.settled && !state.truncated && sampled.stable ? operation
          : { ...operation, outcome: 'inconclusive', message: 'Screenshot stability incomplete: ' + (state.reasons.join(', ') || 'sampling limit or unstable scroll position') };
      }
      case 'visual': {
        const root = await realpath(this.baselineRoot).catch(() => { throw new TestError('blocked', 'No manually approved baseline directory exists'); });
        const baseline = await realpath(safeChild(root, step.baseline)).catch(() => { throw new TestError('blocked', 'Approved baseline image is missing'); });
        if (path.relative(root, baseline).startsWith('..')) throw new TestError('blocked', 'Baseline path leaves the approved directory');
        const state = await page.waitForStable();
        const buffer = await page.screenshot(this.config.artifacts.masks);
        await image(buffer, 'screenshot');
        if (!state.settled || state.truncated) return { ...operation, outcome: 'inconclusive', message: 'Baseline comparison skipped because rendering stability could not be established.' };
        const temporary = path.join(runDir, `diff-${randomUUID()}.png`);
        try {
          const comparison = await comparePng(buffer, baseline, temporary, step.maxDifference);
          if (!comparison.matches) {
            await image(await readFile(temporary), 'visual-diff');
            return { assertions: 0, unverified: 0, outcome: 'inconclusive', message: `Visual change requires review: difference=${comparison.difference}, dimensionsMatch=${comparison.dimensionsMatch}` };
          }
          return { ...verified, message: 'Screenshot matches the manually supplied baseline within the configured tolerance' };
        } finally { await rm(temporary, { force: true }); }
      }
      case 'api': {
        const response = await page.api({ url: new URL(step.path, this.config.baseUrl).href, method: step.method, body: step.bodyEnv ? JSON.parse(requiredEnv(step.bodyEnv)) : step.body, token });
        if (response.status !== step.expectedStatus) throw new TestError('failed', `Expected HTTP ${step.expectedStatus}, observed ${response.status}`);
        for (const check of step.jsonChecks) {
          const actual = valueAt(response.body, check.path);
          if (Object.hasOwn(check, 'equals') && !isDeepStrictEqual(actual, check.equals)) throw new TestError('failed', `JSON value did not match at ${check.path}`);
          if (check.type) {
            const type = Array.isArray(actual) ? 'array' : actual === null ? 'null' : typeof actual;
            if (type !== check.type) throw new TestError('failed', `JSON type did not match at ${check.path}`);
          }
          if (check.minLength !== undefined && (!(Array.isArray(actual) || typeof actual === 'string') || actual.length < check.minLength)) throw new TestError('failed', `JSON length did not match at ${check.path}`);
        }
        return { ...verified, message: `HTTP status and ${step.jsonChecks.length} JSON checks passed; response bodies are not persisted` };
      }
    }
  }
}
