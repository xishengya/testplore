import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { TestError, type Artifact, type LayoutFinding, type Outcome, type RunReport } from './contracts.js';

const REDACTED = '[REDACTED]';
const MAX_PIXELS = 20_000_000;
const MAX_PNG_BYTES = MAX_PIXELS * 8 + 1_048_576;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PIXEL_TOLERANCE = 12;

function sensitiveKey(key: string): boolean {
  return /password|passwd|token|authorization|cookie|secret|apikey/i.test(key.replace(/[-_\s.]/g, ''));
}

export function redact<T>(value: T, secrets: string[] = []): T {
  const literals = [...new Set(secrets.filter(secret => secret.length > 0))]
    .sort((a, b) => b.length - a.length)
    .map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const secretPattern = literals.length ? new RegExp(literals.join('|'), 'g') : undefined;
  const scrub = (text: string): string => {
    // Works for full URLs, relative URLs, and URLs embedded in page/error text.
    let result = text.replace(/([?&](?:amp;)?)([^=&#\s]+)=([^&#\s]*)/g, (match: string, prefix: string, key: string) => {
      let decoded = key;
      try { decoded = decodeURIComponent(key.replace(/\+/g, ' ')); } catch { /* Preserve malformed, non-sensitive names. */ }
      return sensitiveKey(decoded) ? `${prefix}${key}=${REDACTED}` : match;
    });
    result = result.replace(/\b((?:https?|wss?|ftp):\/\/)([^/\s?#@]*)@/gi, (match: string, scheme: string, credentials: string) => {
      const colon = credentials.indexOf(':');
      return colon < 0 ? match : `${scheme}${credentials.slice(0, colon)}:${REDACTED}@`;
    });
    return secretPattern ? result.replace(secretPattern, () => REDACTED) : result;
  };

  type Container = Record<string, unknown> | unknown[];
  type Task = { kind: 'visit'; input: unknown; target: Container; key: string } | { kind: 'leave'; input: object };
  const root: Record<string, unknown> = {};
  const active = new WeakSet<object>();
  const stack: Task[] = [{ kind: 'visit', input: value, target: root, key: 'value' }];
  const assign = (target: Container, key: string, entry: unknown): void => {
    // defineProperty also handles an own JSON key named "__proto__" safely.
    Object.defineProperty(target, key, { value: entry, enumerable: true, configurable: true, writable: true });
  };
  while (stack.length) {
    const task = stack.pop()!;
    if (task.kind === 'leave') { active.delete(task.input); continue; }
    const { input, target, key } = task;
    if (typeof input === 'string') { assign(target, key, scrub(input)); continue; }
    if (input === null || typeof input !== 'object') { assign(target, key, input); continue; }
    if (active.has(input)) { assign(target, key, '[Circular]'); continue; }
    const copy: Container = Array.isArray(input) ? [] : {};
    assign(target, key, copy);
    active.add(input);
    stack.push({ kind: 'leave', input });
    const entries = Object.entries(input);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [childKey, child] = entries[i]!;
      // Preserve structural keys (including RunReport fields); redact their values.
      stack.push({ kind: 'visit', input: sensitiveKey(childKey) ? REDACTED : child, target: copy, key: childKey });
    }
  }
  return root.value as T;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** Each destination is atomically replaced; the two reports are not a transaction. */
async function atomicWrite(path: string, content: string | Buffer): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, typeof content === 'string' ? 'utf8' : undefined);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== '' && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}

interface ArtifactView { artifact: Artifact; anchor: string; href?: string; image: boolean }
async function artifactView(artifact: Artifact, index: number, root: string): Promise<ArtifactView> {
  const view: ArtifactView = { artifact, anchor: `artifact-${index}`, image: false };
  const path = artifact.path;
  // Disallow URL schemes, encoded traversal, drive letters/ADS, and URL delimiters.
  if (!path || path.trim() !== path || /[:%?#\x00-\x1f\x7f]/.test(path) || posix.isAbsolute(path) || win32.isAbsolute(path)) return view;
  const segments = path.split(/[\\/]/);
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || /[. ]$/.test(segment))) return view;
  const image = /\.(?:png|jpe?g|gif|webp)$/i.test(path);
  if (!image && !/\.json$/i.test(path)) return view;
  try {
    const target = await realpath(join(root, ...segments));
    if (!isWithin(root, target) || !(await stat(target)).isFile()) return view;
  } catch { return view; }
  view.href = `./${segments.map(segment => encodeURIComponent(segment)).join('/')}`;
  view.image = image;
  return view;
}

const outcomeLabels: Record<Outcome, string> = {
  passed: '已通过', failed: '失败：断言未满足', blocked: '受阻：环境或前置条件',
  inconclusive: '无法确定：证据不足或待确认', skipped: '已跳过', cancelled: '已取消'
};
function outcome(value: Outcome | undefined): string {
  if (!value || !Object.hasOwn(outcomeLabels, value)) return '<span class="badge unknown">尚无结论</span>';
  return `<span class="badge ${value}">${escapeHtml(outcomeLabels[value])} (${escapeHtml(value)})</span>`;
}
function list(values: string[], empty = '无记录'): string {
  return values.length ? `<ul>${values.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>` : `<p class="muted">${escapeHtml(empty)}</p>`;
}

function renderFinding(finding: LayoutFinding): string {
  const details = [
    ['目标矩形', finding.rect ? JSON.stringify(finding.rect) : undefined],
    ['关联选择器', finding.relatedSelector],
    ['关联矩形', finding.relatedRect ? JSON.stringify(finding.relatedRect) : undefined],
    ['实际视口', finding.viewport ? `${finding.viewport.width} × ${finding.viewport.height}` : undefined],
    ['实际滚动偏移', finding.scroll ? `x: ${finding.scroll.x}, y: ${finding.scroll.y}` : undefined]
  ].filter(([, value]) => value !== undefined)
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd><code>${escapeHtml(value)}</code></dd>`).join('');
  return `<li><p><strong>${finding.severity === 'candidate' ? '待确认候选（candidate，非已确认缺陷）' : '错误信号（error）'}</strong> · ${escapeHtml(finding.kind)} · <code>${escapeHtml(finding.selector)}</code>：${escapeHtml(finding.message)}</p>${details ? `<dl class="finding-details">${details}</dl>` : ''}</li>`;
}

function renderHtml(report: RunReport, artifacts: ArtifactView[]): string {
  const byId = new Map(artifacts.map(view => [view.artifact.id, view]));
  const evidence = (ids: string[]): string => ids.length ? ids.map(id => {
    const view = byId.get(id);
    return view ? `<a href="#${view.anchor}">${escapeHtml(id)}</a>` : `<span>${escapeHtml(id)}（证据未登记）</span>`;
  }).join('、') : '无';
  const stateLabels = { queued: '排队中', running: '运行中', completed: '已完成', cancelled: '已取消' };
  const c = report.coverage;
  const groups = (['failed', 'blocked', 'inconclusive', 'cancelled', 'skipped', 'passed'] as const)
    .map(status => ({ status, entries: report.cases.flatMap((item, index) => item.outcome === status ? [{ item, index }] : []) }));
  const counts = groups.map(({ status, entries }) => {
    const label = `${outcome(status)}（${entries.length}）`;
    return entries.length ? `<li><a href="#group-${status}">${label}</a></li>` : `<li>${label}</li>`;
  }).join('');
  const directory = groups.filter(group => group.entries.length).map(({ status, entries }) =>
    `<h3 id="group-${status}">${outcome(status)}</h3><ul>${entries.map(({ item, index }) =>
      `<li><a href="#case-${index}">${escapeHtml(item.id)}：${escapeHtml(item.title)}</a>；角色 ${escapeHtml(item.role)}；起始视口 ${escapeHtml(item.viewport.name)} (${escapeHtml(item.viewport.width)} × ${escapeHtml(item.viewport.height)})</li>`).join('')}</ul>`
  ).join('');
  const cases = report.cases.map((item, index) => `<article id="case-${index}">
<h3>${escapeHtml(item.title)} <small>${escapeHtml(item.id)}</small></h3>
<p>${outcome(item.outcome)} · 角色：${escapeHtml(item.role)} · 起始视口：${escapeHtml(item.viewport.name)} (${escapeHtml(item.viewport.width)} × ${escapeHtml(item.viewport.height)})</p>
<p>依据：${escapeHtml(item.source.kind)} — ${escapeHtml(item.source.reference)}</p>
<h4>步骤与证据</h4><div class="table-scroll"><table><thead><tr><th>序号 / 类型</th><th>结论</th><th>说明</th><th>耗时 (ms)</th><th>证据</th></tr></thead><tbody>${item.steps.map(step => `<tr><td>${escapeHtml(step.index)} / ${escapeHtml(step.type)}</td><td>${outcome(step.outcome)}</td><td>${escapeHtml(step.message)}</td><td>${escapeHtml(step.durationMs)}</td><td>${evidence(step.artifacts)}</td></tr>`).join('')}</tbody></table></div>
<h4>布局发现</h4>${item.findings.length ? `<ul>${item.findings.map(renderFinding).join('')}</ul>` : '<p class="muted">无布局发现；不代表所有布局均已验证。</p>'}
<h4>网络时间线</h4><p class="muted">仅列请求元数据，不记录请求 body / header；URL 敏感参数已脱敏。</p>
${item.network.length ? `<div class="table-scroll"><table><thead><tr><th>时间 / ID</th><th>方法</th><th>URL</th><th>HTTP 状态</th><th>拦截 / 错误</th></tr></thead><tbody>${[...item.network].sort((a, b) => a.at.localeCompare(b.at)).map(entry => `<tr><td>${escapeHtml(entry.at)} / ${escapeHtml(entry.id)}</td><td>${escapeHtml(entry.method)}</td><td><code>${escapeHtml(entry.url)}</code></td><td>${escapeHtml(entry.status ?? '未收到响应')}</td><td>${entry.blocked ? '已拦截' : '未标记拦截'} ${escapeHtml(entry.error ?? '')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">无网络记录</p>'}
<h4>错误记录</h4>${list(item.errors)}<a href="#case-directory">返回用例目录</a></article>`).join('');
  const scrollDetails = (position: Artifact['scroll']) => {
    if (!position) return '';
    const path = position.ancestors?.map(parent => `${parent.selector ?? '页面'} (x=${parent.x}, y=${parent.y})`).join(' → ');
    const state = position.stability;
    return [
      path ? `<p>外层滚动位置 ${escapeHtml(path)}</p>` : '',
      state && (!state.settled || state.truncated) ? `<p>观察未完成，请复核 ${escapeHtml(state.reasons.join(', '))}</p>` : '',
      position.findings?.length ? `<ul>${position.findings.map(renderFinding).join('')}</ul>` : ''
    ].join('');
  };
  const artifactHtml = artifacts.map(view => `<figure id="${view.anchor}"><figcaption>${view.artifact.scroll ? `滚动补拍 · ${escapeHtml(view.artifact.scroll.selector ?? '页面')} (x=${escapeHtml(view.artifact.scroll.x)}, y=${escapeHtml(view.artifact.scroll.y)}) · ` : ''}${escapeHtml(view.artifact.id)} · ${escapeHtml(view.artifact.kind)} · <code>${escapeHtml(view.artifact.path)}</code></figcaption>${scrollDetails(view.artifact.scroll)}${view.artifact.scroll?.revealedSelectors?.length ? `<p>原先被裁切，滚动后完整可见的控件（按选择器复查）</p>${list(view.artifact.scroll.revealedSelectors)}` : ''}${view.href ? (view.image ? `<a href="${escapeHtml(view.href)}"><img src="${escapeHtml(view.href)}" alt="${escapeHtml(view.artifact.id)}" loading="lazy"></a>` : `<a href="${escapeHtml(view.href)}" download>查看 / 下载本地 JSON</a>`) : '<p class="muted">证据不可用或路径不安全，未生成链接。</p>'}</figure>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(report.title)} — 测试报告</title>
<style>
:root{color-scheme:light;font-family:system-ui,"Microsoft YaHei",sans-serif;color:#243247;background:#f3f5f8}body{max-width:1180px;margin:0 auto;padding:28px;line-height:1.65}h1,h2,h3,h4{line-height:1.35}h1,h3{overflow-wrap:anywhere}:target{outline:2px solid #1753a4;outline-offset:3px;scroll-margin-top:12px}header,section,article,nav{background:white;border:1px solid #d9e1eb;border-radius:10px;padding:20px;margin-bottom:20px}article{margin-top:16px}small,.muted{color:#617087}small{font-weight:normal}.badge{display:inline-block;border:1px solid;padding:2px 8px;border-radius:5px;font-size:.9em}.passed{color:#166534;background:#f0fdf4}.failed{color:#991b1b;background:#fff1f2}.blocked{color:#854d0e;background:#fefce8}.inconclusive{color:#5b21b6;background:#f5f3ff}.skipped,.cancelled,.unknown{color:#475569;background:#f1f5f9}.summary{display:flex;flex-wrap:wrap;gap:12px 24px;list-style:none;padding:0}.finding-details{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px}.finding-details dt{color:#617087}.finding-details dd{margin:0;min-width:0}.table-scroll{overflow:auto}.coverage-table{min-width:640px}table{width:100%;border-collapse:collapse;text-align:left}th,td{padding:10px;border-bottom:1px solid #e2e8f0;vertical-align:top;overflow-wrap:anywhere}th{background:#f8fafc}code{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#1753a4}figure{margin:20px 0;padding:14px;border:1px solid #e2e8f0;border-radius:6px;overflow-wrap:anywhere}img{max-width:100%;height:auto;display:block;margin-top:10px}li,p{overflow-wrap:anywhere}@media(max-width:600px){body{padding:12px}header,section,article,nav{padding:12px}.finding-details{grid-template-columns:minmax(0,1fr)}.finding-details dd{margin-bottom:8px}}@media print{body{background:white}article,figure{break-inside:avoid}}
</style></head><body>
<header><h1>${escapeHtml(report.title)}</h1><p>项目：${escapeHtml(report.project)} · 运行 ID：${escapeHtml(report.id)}</p><p>运行状态：${escapeHtml(Object.hasOwn(stateLabels, report.state) ? stateLabels[report.state] : report.state)} · 结论：${outcome(report.outcome)}</p><p>开始：${escapeHtml(report.startedAt)} · 结束：${escapeHtml(report.finishedAt ?? '尚未结束')}</p>${report.error ? `<p>运行错误：${escapeHtml(report.error)}</p>` : ''}<ul class="summary">${counts}</ul></header>
<section><h2>已测范围与分母</h2><p>已执行用例 / 计划用例：<strong>${escapeHtml(c.executedCases)} / ${escapeHtml(c.plannedCases)}</strong></p><p>已执行选择器 / 已发现控件：<strong>${escapeHtml(c.exercisedSelectors)} / ${escapeHtml(c.discoveredControls)}</strong>（两者计数口径可能不同，不作为控件覆盖率）</p><p>尚未验证的动作：${escapeHtml(c.unverifiedActions)}</p><p class="muted">范围仅限下列用例、角色、实际观察视口及显式断言。分母为本次计划或发现数量，不代表全站、全部业务或产品质量覆盖率。</p>
<h3>页面 / 视口观察台账（coverage.pages）</h3><p class="muted">仅记录实际观察到的页面、角色与尺寸（含 resize 后的尺寸），不代表全站覆盖或布局通过。请与授权的页面 / 角色 / 宽度 / 状态矩阵对照，列明未测页面、状态及空数据行。用例视口仅为起始视口，不代表所有步骤尺寸。</p>
${c.pages.length ? `<div class="table-scroll" tabindex="0" role="region" aria-label="页面与视口观察台账"><table class="coverage-table"><thead><tr><th scope="col">页面 URL</th><th scope="col">角色</th><th scope="col">实际宽度</th><th scope="col">实际高度</th><th scope="col">观察次数（inspections）</th><th scope="col">布局检查次数（layoutChecks）</th></tr></thead><tbody>${c.pages.map(page => `<tr><td><code>${escapeHtml(page.url)}</code></td><td>${escapeHtml(page.role)}</td><td>${escapeHtml(page.width)}</td><td>${escapeHtml(page.height)}</td><td>${escapeHtml(page.inspections)}</td><td>${escapeHtml(page.layoutChecks)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">尚无页面观察记录；不代表全站已测。</p>'}
</section>
<nav id="case-directory" aria-label="用例目录"><h2>用例目录</h2>${directory || '<p>尚未执行用例</p>'}</nav>

<section><h2>用例、步骤与时间线</h2><p class="muted">failed 表示断言失败；blocked 表示受阻；inconclusive 表示无法确定。像素差异和布局 candidate 只是待确认视觉变化，不自动认定产品缺陷；请结合截图复核。实际视口及滚动偏移以每条发现的记录为准。</p>${cases || '<p>无用例记录</p>'}</section>
<section><h2>证据文件</h2><p class="muted">仅链接本次运行目录内现存的相对图片和 JSON 文件。截图及原始证据内容仍需采集端负责遮罩与脱敏。</p>${artifactHtml || '<p>无证据文件</p>'}</section>
<section><h2>限制</h2>${list(report.limitations, '未提供额外限制；不代表不存在限制。')}</section>
<section><h2>清理状态</h2><ul><li>浏览器关闭：${report.cleanup.browserClosed ? '已完成' : '未完成 / 未确认'}</li><li>临时用户配置移除：${report.cleanup.temporaryProfilesRemoved ? '已完成' : '未完成 / 未确认'}</li></ul></section>
</body></html>\n`;
}

export async function writeReport(report: RunReport, runDir: string, secrets: string[] = []): Promise<void> {
  // Whitelist network metadata even if a caller supplies extra runtime properties.
  const safeReport = redact({
    ...report,
    cases: report.cases.map(item => ({ ...item, network: item.network.map(entry => ({
      id: entry.id, url: entry.url, method: entry.method, at: entry.at,
      status: entry.status, error: entry.error, blocked: entry.blocked
    })) }))
  }, secrets);
  await mkdir(runDir, { recursive: true });
  const root = await realpath(runDir);
  const views = await Promise.all(safeReport.artifacts.map((artifact, index) => artifactView(artifact, index, root)));
  const json = `${JSON.stringify(safeReport, null, 2)}\n`;
  const html = renderHtml(safeReport, views);
  await atomicWrite(join(root, 'report.html'), html);
  await atomicWrite(join(root, 'report.json'), json);
}

function pngDimensions(buffer: Buffer, label: string): { width: number; height: number } {
  if (buffer.length > MAX_PNG_BYTES) throw new TestError('blocked', `${label} PNG 文件过大。`);
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE) || buffer.readUInt32BE(8) !== 13 || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new TestError('blocked', `${label} 不是有效的 PNG。`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height || width * height > MAX_PIXELS) throw new TestError('blocked', `${label} PNG 尺寸无效或超过 20M 像素上限。`);
  return { width, height };
}
function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
async function readBaseline(path: string): Promise<Buffer> {
  try {
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_PNG_BYTES) throw new TestError('blocked', '基线不是文件或 PNG 文件过大。');
      const header = Buffer.alloc(33);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      pngDimensions(header.subarray(0, bytesRead), '基线');
      // Read a bounded amount even if the file grows after stat().
      const buffer = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < buffer.length) {
        const chunk = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!chunk.bytesRead) break;
        offset += chunk.bytesRead;
      }
      const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
      if (offset !== buffer.length || extra.bytesRead) throw new TestError('blocked', '读取时基线发生变化，请重试。');
      return buffer;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof TestError) throw error;
    if (hasCode(error, 'ENOENT')) throw new TestError('blocked', `基线缺失，不会自动创建或接受基线：${path}`);
    throw new TestError('blocked', `无法读取基线：${path}`);
  }
}
function decodePng(buffer: Buffer, label: string): PNG {
  const { width, height } = pngDimensions(buffer, label);
  try {
    // Reject repeated metadata before pngjs can allocate beyond the checked dimensions.
    const seen = new Set<string>();
    const compressed: Buffer[] = [];
    let count = 0;
    let ended = false;
    for (let offset = 8; offset < buffer.length;) {
      if (++count > 100_000 || offset + 12 > buffer.length) throw new Error('Invalid PNG chunks');
      const length = buffer.readUInt32BE(offset);
      const type = buffer.toString('ascii', offset + 4, offset + 8);
      const end = offset + length + 12;
      if (end > buffer.length) throw new Error('Truncated PNG chunk');
      if (['IHDR', 'PLTE', 'tRNS'].includes(type) && seen.has(type)) throw new Error('Duplicate PNG metadata');
      if (type === 'PLTE' && (length > 768 || length % 3 !== 0)) throw new Error('Invalid PNG palette');
      if (type === 'tRNS' && length > 256) throw new Error('Invalid PNG transparency');
      if (type === 'IDAT' && buffer[28] === 1) compressed.push(buffer.subarray(offset + 8, end - 4));
      seen.add(type);
      if (type === 'IEND') {
        if (length !== 0 || end !== buffer.length) throw new Error('Invalid PNG ending');
        ended = true;
        break;
      }
      offset = end;
    }
    if (!ended || !seen.has('IDAT')) throw new Error('Incomplete PNG');
    if (buffer[28] === 1) {
      // pngjs's interlaced sync branch needs a separate decoded-byte limit.
      const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[buffer[25]!];
      const depth = buffer[24]!;
      if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error('Invalid PNG depth');
      const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
      let bytes = 0;
      for (const pass of passes) {
        const [x, y, dx, dy] = pass as [number, number, number, number];
        const columns = Math.max(0, Math.ceil((width - x) / dx));
        const rows = Math.max(0, Math.ceil((height - y) / dy));
        if (columns && rows) bytes += (Math.ceil(columns * channels * depth / 8) + 1) * rows;
      }
      if (inflateSync(Buffer.concat(compressed), { maxOutputLength: bytes }).length !== bytes) throw new Error('Invalid PNG scanlines');
    }
    return PNG.sync.read(buffer, { checkCRC: true });
  } catch { throw new TestError('blocked', `${label} PNG 无法解码、校验失败或超出解码资源上限。`); }
}

export async function comparePng(actual: Buffer, baselinePath: string, diffPath: string, maxDifference: number): Promise<{ matches: boolean; difference: number; dimensionsMatch: boolean }> {
  if (!Number.isFinite(maxDifference) || maxDifference < 0 || maxDifference > 1) throw new TestError('blocked', 'maxDifference 必须是 0 到 1 之间的有限数值。');
  pngDimensions(actual, '实际');
  const baselineBuffer = await readBaseline(baselinePath);
  pngDimensions(baselineBuffer, '基线');
  const baselineReal = await realpath(baselinePath);
  let diffReal: string | undefined;
  try { diffReal = await realpath(diffPath); } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  if (relative(resolve(baselinePath), resolve(diffPath)) === '' || (diffReal !== undefined && relative(baselineReal, diffReal) === '')) {
    throw new TestError('blocked', '差异图路径不能覆盖基线。');
  }
  const image = decodePng(actual, '实际');
  const baseline = decodePng(baselineBuffer, '基线');
  const dimensionsMatch = image.width === baseline.width && image.height === baseline.height;
  // Use actual dimensions, not a bounding rectangle: tall/wide mismatches cannot amplify memory usage.
  const diff = new PNG({ width: image.width, height: image.height });
  const pixels = image.width * image.height;
  let changed = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    const different = !dimensionsMatch
      || Math.abs(image.data[offset]! - baseline.data[offset]!) > PIXEL_TOLERANCE
      || Math.abs(image.data[offset + 1]! - baseline.data[offset + 1]!) > PIXEL_TOLERANCE
      || Math.abs(image.data[offset + 2]! - baseline.data[offset + 2]!) > PIXEL_TOLERANCE
      || Math.abs(image.data[offset + 3]! - baseline.data[offset + 3]!) > PIXEL_TOLERANCE;
    if (different) {
      changed++;
      diff.data[offset] = 230;
      diff.data[offset + 1] = 44;
      diff.data[offset + 2] = 75;
    } else {
      const gray = Math.round((image.data[offset]! * 0.299 + image.data[offset + 1]! * 0.587 + image.data[offset + 2]! * 0.114 + 255) / 2);
      diff.data[offset] = diff.data[offset + 1] = diff.data[offset + 2] = gray;
    }
    diff.data[offset + 3] = 255;
  }
  const difference = changed / pixels;
  await mkdir(dirname(resolve(diffPath)), { recursive: true });
  await atomicWrite(resolve(diffPath), PNG.sync.write(diff));
  return { matches: dimensionsMatch && difference <= maxDifference, difference, dimensionsMatch };
}
