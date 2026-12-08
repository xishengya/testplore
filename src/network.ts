import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { TestError, type ProjectConfig } from './contracts.js';

const readableMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
export function pathMatches(pattern: string, path: string): boolean {
  return pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern;
}
export class RequestPolicy {
  readonly origins: Set<string>;
  constructor(readonly config: ProjectConfig) {
    this.origins = new Set([new URL(config.baseUrl).origin, ...config.allowedOrigins]);
    for (const origin of Object.keys(config.tlsPins)) {
      if (!this.origins.has(origin) || new URL(origin).protocol !== 'https:') throw new TestError('blocked', 'TLS pins must refer to an explicitly allowed HTTPS origin');
    }
  }
  check = (raw: string, method: string): { allowed: boolean; reason?: string } => {
    let url: URL;
    try { url = new URL(raw); } catch { return { allowed: false, reason: 'Invalid URL' }; }
    if (url.username || url.password || !this.origins.has(url.origin) || !['http:', 'https:'].includes(url.protocol)) return { allowed: false, reason: 'Origin is outside the approved scope' };
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { return { allowed: false, reason: 'Invalid encoded path' }; }
    if (path.includes('\\') || /%[0-9a-f]{2}/i.test(path)) return { allowed: false, reason: 'Ambiguous encoded path' };
    if (this.config.deniedPaths.some(pattern => pathMatches(pattern, path))) return { allowed: false, reason: 'Path explicitly denied' };
    const verb = method.toUpperCase();
    if (readableMethods.has(verb)) return { allowed: true };
    if (this.config.allowedWrites.some(rule => rule.method === verb && pathMatches(rule.path, path))) return { allowed: true };
    return { allowed: false, reason: 'Write request requires explicit project authorization' };
  };
  resolve(raw: string): string {
    const url = new URL(raw, this.config.baseUrl);
    const decision = this.check(url.href, 'GET');
    if (!decision.allowed) throw new TestError('blocked', decision.reason!);
    return url.href;
  }
}

export async function verifyTls(config: ProjectConfig): Promise<string[]> {
  const policy = new RequestPolicy(config);
  const pins: string[] = [];
  for (const origin of policy.origins) {
    const url = new URL(origin);
    if (url.protocol !== 'https:') continue;
    const expected = config.tlsPins[origin]?.replaceAll(':', '').toLowerCase();
    const spki = await new Promise<string | undefined>((resolve, reject) => {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const socket = tls.connect({ host, port: Number(url.port || 443), servername: net.isIP(host) ? undefined : host, rejectUnauthorized: !expected });
      socket.setTimeout(config.browser.timeoutMs, () => socket.destroy(new Error('TLS identity check timed out')));
      socket.once('error', error => reject(new TestError('blocked', `TLS trust verification failed for ${origin}: ${error.message}`)));
      socket.once('secureConnect', () => {
        try {
          const cert = socket.getPeerCertificate();
          if (!cert.raw) throw new Error('Peer did not provide a certificate');
          const identityError = tls.checkServerIdentity(host, cert);
          if (identityError) throw identityError;
          const now = Date.now();
          if (now < Date.parse(cert.valid_from) || now > Date.parse(cert.valid_to)) throw new Error('Certificate is outside its validity period');
          if (expected) {
            const actual = createHash('sha256').update(cert.raw).digest('hex');
            if (actual !== expected) throw new Error('Pinned certificate fingerprint changed');
            const key = new X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' });
            resolve(createHash('sha256').update(key).digest('base64'));
          } else resolve(undefined);
        } catch (error) {
          reject(new TestError('blocked', `TLS trust verification failed for ${origin}: ${(error as Error).message}`));
        } finally { socket.destroy(); }
      });
    });
    if (spki) pins.push(spki);
  }
  return [...new Set(pins)];
}

export class ScopeProxy {
  readonly blocked: string[] = [];
  private readonly sockets = new Set<Duplex>();
  private readonly server: http.Server;
  private urlValue = '';
  get url(): string { return this.urlValue; }
  constructor(private readonly policy: RequestPolicy) {
    this.server = http.createServer((req, res) => {
      const raw = req.url ?? '';
      const decision = this.policy.check(raw, req.method ?? 'GET');
      let url: URL;
      try { url = new URL(raw); } catch { res.writeHead(400).end(); return; }
      if (!decision.allowed || url.protocol !== 'http:') {
        this.recordBlocked(`${req.method} ${url.origin}${url.pathname}: ${decision.reason ?? 'Unsupported protocol'}`);
        res.writeHead(403).end('Blocked by test scope'); return;
      }
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
      delete headers['proxy-authorization']; delete headers['proxy-connection'];
      const upstream = http.request(url, { method: req.method, headers }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      });
      upstream.setTimeout(30000, () => upstream.destroy(new Error('Upstream timeout')));
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on('aborted', () => upstream.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    this.server.on('connection', socket => this.track(socket));
    this.server.on('connect', (req, socket, head) => {
      let url: URL;
      try { url = new URL(`https://${req.url}`); } catch { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
      if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !this.policy.origins.has(url.origin)) {
        this.recordBlocked(`CONNECT ${url.origin}: origin outside approved scope`);
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
      }
      const upstream = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 443) });
      this.track(upstream);
      upstream.setTimeout(60000, () => upstream.destroy());
      upstream.on('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(socket); socket.pipe(upstream);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
    });
    this.server.on('upgrade', (_req, socket) => {
      this.recordBlocked('WebSocket upgrade blocked: unsupported in this release');
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }
  private recordBlocked(message: string): void { if (this.blocked.length < 200) this.blocked.push(message); }
  private track(socket: Duplex): void {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => this.sockets.delete(socket));
  }
  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
    });
    const address = this.server.address() as net.AddressInfo;
    this.urlValue = `http://127.0.0.1:${address.port}`;
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}
