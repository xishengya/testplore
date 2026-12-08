import { TestError } from './contracts.js';

export type CdpParams = Record<string, unknown>;
type Listener = (params: CdpParams) => void;
interface Pending {
  method: string;
  resolve(value: CdpParams): void;
  reject(error: TestError): void;
  timer: ReturnType<typeof setTimeout>;
}

/** A deliberately private, loopback-only transport; protocol payloads are never logged. */
export class CdpConnection {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly disconnectListeners = new Set<() => void>();
  private ended = false;
  private removeAbort?: () => void;

  private constructor(private readonly socket: WebSocket, private readonly timeoutMs: number) {
    socket.addEventListener('message', event => this.receive(event.data));
    socket.addEventListener('close', () => this.finish(new TestError('blocked', 'Browser connection closed')));
    socket.addEventListener('error', () => this.finish(new TestError('blocked', 'Browser connection failed')));
  }

  static async connect(url: string, timeoutMs: number, signal?: AbortSignal): Promise<CdpConnection> {
    let endpoint: URL;
    try { endpoint = new URL(url); } catch { throw new TestError('blocked', 'Invalid CDP endpoint'); }
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port ||
        endpoint.username || endpoint.password || !endpoint.pathname.startsWith('/devtools/browser/')) {
      throw new TestError('blocked', 'CDP must use the newly launched loopback browser');
    }
    if (signal?.aborted) throw new TestError('cancelled', 'Browser operation cancelled');
    const socket = new WebSocket(endpoint.href);
    const connection = new CdpConnection(socket, timeoutMs);
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.removeEventListener('open', open);
        socket.removeEventListener('error', error);
        socket.removeEventListener('close', error);
        signal?.removeEventListener('abort', abort);
      };
      const fail = (reason: TestError): void => {
        if (done) return;
        done = true;
        cleanup();
        connection.close(reason);
        reject(reason);
      };
      const open = (): void => { if (!done) { done = true; cleanup(); resolve(); } };
      const error = (): void => fail(new TestError('blocked', 'Cannot connect to the launched browser'));
      const abort = (): void => fail(new TestError('cancelled', 'Browser operation cancelled'));
      const timer = setTimeout(() => fail(new TestError('blocked', 'CDP connection timed out')), timeoutMs);
      socket.addEventListener('open', open);
      socket.addEventListener('error', error);
      socket.addEventListener('close', error);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    const abort = (): void => connection.close(new TestError('cancelled', 'Browser operation cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    connection.removeAbort = () => signal?.removeEventListener('abort', abort);
    if (signal?.aborted) { abort(); throw new TestError('cancelled', 'Browser operation cancelled'); }
    return connection;
  }

  get closed(): boolean { return this.ended; }

  send<T extends object = CdpParams>(method: string, params: object = {}, sessionId?: string, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.ended || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new TestError('blocked', 'Browser connection is not available'));
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TestError('blocked', `CDP operation timed out: ${method}`));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { method, resolve: value => resolve(value as T), reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new TestError('blocked', `CDP operation could not be sent: ${method}`));
      }
    });
  }

  on(method: string, listener: Listener, sessionId?: string): () => void {
    const key = `${sessionId ?? ''}\n${method}`;
    const group = this.listeners.get(key) ?? new Set<Listener>();
    group.add(listener);
    this.listeners.set(key, group);
    return () => { group.delete(listener); if (!group.size) this.listeners.delete(key); };
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    if (this.ended) queueMicrotask(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  close(reason = new TestError('blocked', 'Browser connection closed')): void {
    this.finish(reason);
    try { this.socket.close(); } catch { /* No browser output is exposed. */ }
  }

  private finish(reason: TestError): void {
    if (this.ended) return;
    this.ended = true;
    this.removeAbort?.();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(reason); }
    this.pending.clear();
    this.listeners.clear();
    for (const listener of this.disconnectListeners) { try { listener(); } catch { /* Cleanup listeners are isolated. */ } }
    this.disconnectListeners.clear();
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string' || this.ended) return;
    let message: { id?: number; result?: CdpParams; error?: unknown; method?: string; params?: CdpParams; sessionId?: string };
    try { message = JSON.parse(data) as typeof message; } catch { this.close(new TestError('blocked', 'Invalid CDP response')); return; }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      // Remote error messages can contain expressions, URLs, or credentials.
      if (message.error) pending.reject(new TestError('blocked', `Browser rejected CDP operation: ${pending.method}`));
      else pending.resolve(message.result ?? {});
    } else if (message.method) {
      const group = this.listeners.get(`${message.sessionId ?? ''}\n${message.method}`);
      for (const listener of group ?? []) {
        try { listener(message.params ?? {}); } catch { this.close(new TestError('blocked', 'CDP event handler failed')); break; }
      }
    }
  }
}
