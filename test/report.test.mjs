import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { TestError } from '../dist/contracts.js';
import { comparePng, redact, writeReport } from '../dist/report.js';

async function withTemp(callback) {
  const root = fileURLToPath(new URL('../.scratch/', import.meta.url));
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'testplore-report-'));
  try { return await callback(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

function png(width = 2, height = 1, colors = [[30, 60, 90, 255]]) {
  const image = new PNG({ width, height });
  for (let index = 0; index < width * height; index++) image.data.set(colors[index % colors.length], index * 4);
  return PNG.sync.write(image);
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, chunk.length - 4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

function sampleReport() {
  const makeCase = (outcome, index) => ({
    id: `case-${index}`, title: `用例 ${index}`, role: 'anonymous',
    viewport: { name: 'desktop', width: 1440, height: 900 }, outcome,
    source: { kind: 'confirmed', reference: '需求明确断言' },
    steps: [{ index: 0, type: 'assert', outcome, message: '步骤说明', durationMs: 12, artifacts: [] }],
    findings: [], network: [], errors: []
  });
  return {
    version: 1, id: 'run-local', title: '中文测试报告', project: '本地项目',
    startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z',
    state: 'completed', outcome: 'inconclusive',
    cases: ['failed', 'blocked', 'inconclusive'].map(makeCase), artifacts: [],
    limitations: ['仅验证显式断言'],
    coverage: { plannedCases: 6, executedCases: 3, discoveredControls: 8, exercisedSelectors: 2, unverifiedActions: 6, pages: [] },
    cleanup: { browserClosed: true, temporaryProfilesRemoved: false }
  };
}

const blocked = error => error instanceof TestError && error.outcome === 'blocked';
const noTemporaryFiles = async directory => assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.tmp')), []);

test('redact clones nested JSON, removes sensitive keys, and preserves username', () => {
  const input = {
    username: '测试用户', password: 'one', access_token: 'two', Authorization: 'Bearer three',
    COOKIE: ['session-cookie'], 'api-key': 'four', clientSecret: { nested: 'five' },
    nested: [{ userName: 'name', refreshToken: 'six', enabled: true, value: 5, empty: null }]
  };
  const result = redact(input);
  for (const key of ['password', 'access_token', 'Authorization', 'COOKIE', 'api-key', 'clientSecret']) assert.equal(result[key], '[REDACTED]');
  assert.equal(result.username, '测试用户');
  assert.deepEqual(result.nested, [{ userName: 'name', refreshToken: '[REDACTED]', enabled: true, value: 5, empty: null }]);
  assert.equal(input.password, 'one');
  assert.equal(input.nested[0].refreshToken, 'six');
  assert.notEqual(input.nested, result.nested);
});

test('redact cleans sensitive URL queries and embedded URL credentials', () => {
  const result = redact({
    url: 'https://example.invalid/path?username=alice&token=first&%61pi%2Dkey=second&empty=&TOKEN=third#view',
    relative: '/route?password=fourth&safe=yes&client_secret=fifth',
    text: '访问 https://alice:pass-word@example.invalid/path?authorization=sixth 后返回',
    htmlUrl: '/?safe=yes&amp;cookie=seventh', malformed: '/?%ZZtoken=eighth'
  });
  const serialized = JSON.stringify(result);
  for (const secret of ['first', 'second', 'third', 'fourth', 'fifth', 'pass-word', 'sixth', 'seventh', 'eighth']) assert.ok(!serialized.includes(secret), secret);
  assert.ok(result.url.includes('username=alice'));
  assert.ok(result.url.includes('&empty='));
  assert.ok(result.relative.includes('safe=yes'));
  assert.ok(result.text.includes('https://alice:[REDACTED]@'));
});

test('redact replaces explicit literal secrets everywhere in strings, longest first; empty secrets do nothing', () => {
  const result = redact({ text: 'abcXYZ abc a.$[x] a.$[x]', rows: ['abcXYZ', 'keep'], username: 'abc' }, ['', 'abc', 'abcXYZ', 'a.$[x]']);
  assert.deepEqual(result, { text: '[REDACTED] [REDACTED] [REDACTED] [REDACTED]', rows: ['[REDACTED]', 'keep'], username: '[REDACTED]' });
  assert.equal(redact('普通文字', ['', '']), '普通文字');
  assert.deepEqual(redact({ title: 'title', cases: ['cases'] }, ['title', 'cases']), { title: '[REDACTED]', cases: ['[REDACTED]'] });
});

test('redact safely handles cycles, shared references, deep structures, and __proto__ keys', () => {
  const shared = { token: 'secret-value' };
  const cyclic = { shared, again: shared };
  cyclic.self = cyclic;
  const result = redact(cyclic);
  assert.equal(result.self, '[Circular]');
  assert.deepEqual(result.shared, result.again);
  assert.doesNotThrow(() => JSON.stringify(result));
  const prototypeInput = JSON.parse('{"__proto__":{"password":"hidden"},"ok":true}');
  const prototypeResult = redact(prototypeInput);
  assert.equal(Object.getPrototypeOf(prototypeResult), Object.prototype);
  assert.equal(Object.hasOwn(prototypeResult, '__proto__'), true);
  assert.equal(prototypeResult.__proto__.password, '[REDACTED]');
  const deep = {};
  let node = deep;
  for (let i = 0; i < 15000; i++) node = node.child = {};
  node.password = 'hidden';
  node = redact(deep);
  for (let i = 0; i < 15000; i++) node = node.child;
  assert.equal(node.password, '[REDACTED]');
});

test('writeReport emits escaped Chinese HTML, redacted JSON, distinct outcomes and metadata-only network timeline', async () => withTemp(async directory => {
  const report = sampleReport();
  const attack = '<img src=x onerror="alert(1)"> & \'<script>alert(2)</script>';
  report.title = report.project = report.id = report.error = attack;
  report.limitations.push(attack, '显式凭据 literal-secret');
  const item = report.cases[0];
  item.title = item.role = item.viewport.name = item.source.reference = attack;
  item.steps[0].type = item.steps[0].message = attack;
  item.errors.push(attack);
  item.findings.push({ kind: attack, severity: 'candidate', selector: attack, message: attack });
  item.network.push({
    id: attack, method: attack, at: '2026-01-01T00:00:02Z', status: 503, blocked: true,
    url: 'https://example.invalid/?token=url-secret&username=alice', error: attack,
    body: 'REQUEST_BODY_MUST_NOT_APPEAR', headers: { other: 'REQUEST_HEADER_MUST_NOT_APPEAR' },
    request: { headers: 'NESTED_REQUEST_MUST_NOT_APPEAR' }, responseBody: 'RESPONSE_BODY_MUST_NOT_APPEAR'
  });
  item.network.push({ id: 'earlier-request', method: 'GET', url: '/earlier', at: '2026-01-01T00:00:01Z' });
  await writeReport(report, directory, ['literal-secret']);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  const json = await readFile(join(directory, 'report.json'), 'utf8');
  assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;&lt;script&gt;'));
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('<img src=x'));
  assert.match(html, /default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'/);
  assert.ok(html.includes('<html lang="zh-CN">'));
  for (const status of ['failed', 'blocked', 'inconclusive']) assert.ok(html.includes(`class="badge ${status}"`));
  for (const text of ['3 / 6', '2 / 8', '待确认候选（candidate，非已确认缺陷）', '像素差异', '清理状态', '临时用户配置移除：未完成 / 未确认']) assert.ok(html.includes(text), text);
  assert.ok(html.indexOf('earlier-request') < html.indexOf('https://example.invalid/'));
  for (const secret of ['literal-secret', 'url-secret', 'REQUEST_BODY_MUST_NOT_APPEAR', 'REQUEST_HEADER_MUST_NOT_APPEAR', 'NESTED_REQUEST_MUST_NOT_APPEAR', 'RESPONSE_BODY_MUST_NOT_APPEAR']) {
    assert.ok(!html.includes(secret), secret);
    assert.ok(!json.includes(secret), secret);
  }
  assert.ok(JSON.parse(json).cases[0].network[0].url.includes('username=alice'));
  assert.equal(JSON.parse(json).cases[0].outcome, 'failed');
  assert.equal(report.limitations.at(-1), '显式凭据 literal-secret');
  assert.equal(item.network[0].body, 'REQUEST_BODY_MUST_NOT_APPEAR');
  await noTemporaryFiles(directory);
}));

test('writeReport renders observed page/role/resize dimensions without treating starting viewports as coverage', async () => withTemp(async directory => {
  const report = sampleReport();
  report.coverage.pages = [
    { url: 'https://example.invalid/list', role: 'anonymous', width: 1440, height: 900, inspections: 1, layoutChecks: 0 },
    { url: 'https://example.invalid/list', role: 'anonymous', width: 1023, height: 768, inspections: 2, layoutChecks: 2 },
    { url: 'https://example.invalid/warehouse', role: 'operator', width: 390, height: 844, inspections: 3, layoutChecks: 1 }
  ];
  await writeReport(report, directory);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  const json = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
  for (const page of report.coverage.pages) {
    assert.ok(html.includes(`<tr><td><code>${page.url}</code></td><td>${page.role}</td><td>${page.width}</td><td>${page.height}</td><td>${page.inspections}</td><td>${page.layoutChecks}</td></tr>`));
  }
  for (const text of ['coverage.pages', '实际宽度', '实际高度', 'inspections', 'layoutChecks', '不代表全站覆盖或布局通过', '未测页面、状态及空数据行', '起始视口：desktop (1440 × 900)', '；起始视口 desktop (1440 × 900)', '不代表所有步骤尺寸']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('· 视口：'));
  assert.ok(!html.includes('；视口 '));
  assert.ok(!html.includes('href="https://example.invalid/'));
  assert.deepEqual(json.coverage.pages, report.coverage.pages);
  assert.equal(json.cases[0].viewport.width, 1440);
  assert.ok(html.includes('<div class="table-scroll" tabindex="0" role="region" aria-label="页面与视口观察台账"><table class="coverage-table">'));
  assert.ok(html.includes('.coverage-table{min-width:640px}'));
  assert.ok(html.includes('@media(max-width:600px)'));
}));

test('writeReport shows candidate selectors, both rectangles and actual finding viewport/scroll including zero coordinates', async () => withTemp(async directory => {
  const report = sampleReport();
  report.cases[0].outcome = 'inconclusive';
  report.cases[0].findings = [
    {
      kind: 'text-overlap', severity: 'candidate', selector: '#coupon-code', relatedSelector: '#coupon-action', message: '文字相交，待截图复核',
      rect: { x: 0, y: 120, width: 80, height: 20 }, relatedRect: { x: 60, y: 120, width: 90, height: 20 },
      viewport: { width: 1023, height: 768 }, scroll: { x: 0, y: 400 }
    },
    {
      kind: 'collapsed-table-cell', severity: 'candidate', selector: '#coupon-heading', message: '表头宽度为零，待截图复核',
      rect: { x: 0, y: 0, width: 0, height: 32 }, viewport: { width: 390, height: 844 }, scroll: { x: 0, y: 0 }
    },
    {
      kind: 'alignment-mismatch', severity: 'candidate', selector: '#list-title', relatedSelector: '#create', message: '明确同排规则未满足，待截图复核',
      rect: { x: 16, y: 24, width: 160, height: 24 }, relatedRect: { x: 16, y: 64, width: 80, height: 32 },
      viewport: { width: 1280, height: 900 }, scroll: { x: -12, y: 0 }
    }
  ];
  await writeReport(report, directory);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  const json = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
  for (const finding of report.cases[0].findings) {
    assert.ok(html.includes(`<code>${finding.selector}</code>`));
    assert.ok(html.includes(finding.kind));
    assert.ok(html.includes(`<dt>目标矩形</dt><dd><code>${JSON.stringify(finding.rect).replaceAll('"', '&quot;')}</code></dd>`));
    if (finding.relatedSelector) assert.ok(html.includes(`<dt>关联选择器</dt><dd><code>${finding.relatedSelector}</code></dd>`));
    if (finding.relatedRect) assert.ok(html.includes(`<dt>关联矩形</dt><dd><code>${JSON.stringify(finding.relatedRect).replaceAll('"', '&quot;')}</code></dd>`));
    assert.ok(html.includes(`<dt>实际视口</dt><dd><code>${finding.viewport.width} × ${finding.viewport.height}</code></dd>`));
    assert.ok(html.includes(`<dt>实际滚动偏移</dt><dd><code>x: ${finding.scroll.x}, y: ${finding.scroll.y}</code></dd>`));
  }
  assert.equal((html.match(/待确认候选（candidate，非已确认缺陷）/g) ?? []).length, 3);
  assert.ok(html.includes('请结合截图复核'));
  assert.ok(!html.includes('<dt>实际视口</dt><dd><code>1440 × 900</code></dd>'));
  assert.deepEqual(json.cases[0].findings, report.cases[0].findings);
}));

test('writeReport keeps empty observed coverage explicit and never invents optional finding coordinates', async () => withTemp(async directory => {
  const report = sampleReport();
  report.cases[0].findings.push({ kind: 'horizontal-overflow', severity: 'candidate', selector: 'body', message: '待复核' });
  await writeReport(report, directory);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  assert.ok(html.includes('尚无页面观察记录；不代表全站已测。'));
  assert.ok(!html.includes('<dl class="finding-details">'));
  assert.ok(!html.includes('undefined'));
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')).coverage.pages, []);
}));

test('writeReport escapes new coverage and layout fields, redacts their secrets, and allows only generated navigation links', async () => withTemp(async directory => {
  const report = sampleReport();
  const attack = '<img src=x onerror=alert(1)> & "\' malicious';
  const escaped = '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;&#39; malicious';
  const geometryAttack = '<svg onload=alert(2)>&';
  const geometryEscaped = '&lt;svg onload=alert(2)&gt;&amp;';
  report.coverage.pages = [
    { url: `javascript:${attack}`, role: attack, width: attack, height: attack, inspections: attack, layoutChecks: attack },
    { url: 'https://example.invalid/list?token=ledger-secret&safe=yes', role: 'role-literal-secret', width: 1024, height: 768, inspections: 1, layoutChecks: 1 }
  ];
  report.cases[0].findings.push({
    kind: 'text-overlap', severity: 'candidate', selector: '#first', relatedSelector: attack, message: '待复核',
    rect: { x: geometryAttack, y: 0, width: 0, height: 20 }, relatedRect: { x: 0, y: geometryAttack, width: 1, height: 20 },
    viewport: { width: attack, height: attack }, scroll: { x: attack, y: attack }
  }, {
    kind: 'alignment-mismatch', severity: 'candidate', selector: '#title', relatedSelector: '[data-id="literal-secret"]', message: '待复核'
  });
  await writeReport(report, directory, ['literal-secret']);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  const json = await readFile(join(directory, 'report.json'), 'utf8');
  assert.ok(html.includes(`<tr><td><code>javascript:${escaped}</code></td>${`<td>${escaped}</td>`.repeat(5)}</tr>`));
  assert.ok(html.includes(`<dt>关联选择器</dt><dd><code>${escaped}</code></dd>`));
  assert.ok(html.includes(`<dt>目标矩形</dt><dd><code>{&quot;x&quot;:&quot;${geometryEscaped}&quot;`));
  assert.ok(html.includes(`<dt>关联矩形</dt><dd><code>{&quot;x&quot;:0,&quot;y&quot;:&quot;${geometryEscaped}&quot;`));
  assert.ok(html.includes(`<dt>实际视口</dt><dd><code>${escaped} × ${escaped}</code></dd>`));
  assert.ok(html.includes(`<dt>实际滚动偏移</dt><dd><code>x: ${escaped}, y: ${escaped}</code></dd>`));
  assert.ok(html.includes('token=[REDACTED]&amp;safe=yes'));
  assert.ok(html.includes('[data-id=&quot;[REDACTED]&quot;]'));
  for (const secret of ['ledger-secret', 'literal-secret']) {
    assert.ok(!html.includes(secret));
    assert.ok(!json.includes(secret));
  }
  const withoutNavigation = html.replace(/href="#(?:group-(?:failed|blocked|inconclusive)|case-(?:directory|[0-2]))"/g, '');
  assert.doesNotMatch(withoutNavigation, /<(?:img|svg|script)\b|(?:href|src)="/);
  assert.ok(html.includes("default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'"));
  assert.equal(report.coverage.pages[1].role, 'role-literal-secret');
}));

test('writeReport links only existing local image/JSON artifacts and rejects traversal, absolute paths and active formats', async () => withTemp(async directory => {
  await mkdir(join(directory, 'artifacts'));
  const imageName = '图片 &.png';
  await writeFile(join(directory, 'artifacts', imageName), png());
  await writeFile(join(directory, 'artifacts', 'snapshot.json'), '{"text":"本地"}');
  await writeFile(join(directory, 'artifacts', 'active.svg'), '<svg/>');
  await writeFile(join(directory, 'artifacts', 'active.html'), '<script>alert(1)</script>');
  const report = sampleReport();
  report.artifacts = [
    { id: 'screen', kind: 'screenshot', path: `artifacts/${imageName}` },
    { id: 'snapshot', kind: 'snapshot', path: 'artifacts\\snapshot.json' }
  ];
  const unsafe = [
    '../outside.png', 'artifacts/../outside.png', '..\\outside.png',
    '/outside.png', 'C:\\outside.png', 'C:outside.png', '//host/outside.png', '\\\\host\\outside.png',
    'https://evil.invalid/image.png', 'data:image/png;base64,AAAA', 'file:///outside.png',
    'artifacts/%2e%2e/outside.png', 'artifacts/%252e%252e/outside.png', 'artifacts/.. /outside.png',
    'artifacts/snapshot.json?token=hidden', 'artifacts/snapshot.json#fragment', 'artifacts/active.svg',
    'artifacts/active.html', 'artifacts/missing.png', 'artifacts/\u0000image.png'
  ];
  report.artifacts.push(...unsafe.map((path, index) => ({ id: `unsafe-${index}`, kind: 'screenshot', path })));
  report.cases[0].steps[0].artifacts.push('screen', 'snapshot', 'not-registered');
  await writeReport(report, directory);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  assert.ok(html.includes(`src="./artifacts/${encodeURIComponent(imageName)}"`));
  assert.ok(html.includes('href="./artifacts/snapshot.json" download'));
  assert.ok(html.includes('href="#artifact-0"'));
  assert.ok(html.includes('not-registered（证据未登记）'));
  const localLinks = [...html.matchAll(/(?:href|src)="([^"#][^"]*)"/g)].map(match => match[1]);
  assert.deepEqual(localLinks, [`./artifacts/${encodeURIComponent(imageName)}`, `./artifacts/${encodeURIComponent(imageName)}`, './artifacts/snapshot.json']);
  assert.equal((html.match(/证据不可用或路径不安全，未生成链接。/g) ?? []).length, unsafe.length);
  await noTemporaryFiles(directory);
}));

test('writeReport rejects artifacts escaping through a directory symlink/junction', async t => withTemp(async directory => {
  const runDir = join(directory, 'run');
  const outside = join(directory, 'outside');
  await mkdir(runDir);
  await mkdir(outside);
  await writeFile(join(outside, 'private.json'), '{"private":true}');
  try { await symlink(outside, join(runDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip('当前系统不允许创建测试链接'); return; }
    throw error;
  }
  const report = sampleReport();
  report.artifacts.push({ id: 'outside', kind: 'snapshot', path: 'linked/private.json' });
  await writeReport(report, runDir);
  const html = await readFile(join(runDir, 'report.html'), 'utf8');
  assert.ok(!html.includes('href="./linked/'));
  assert.ok(html.includes('证据不可用或路径不安全'));
}));

test('writeReport atomically replaces existing reports and cleans temporary files on either rename failure', async () => {
  await withTemp(async directory => {
    await writeReport(sampleReport(), directory);
    const report = sampleReport();
    report.title = '第二次完整报告';
    await writeReport(report, directory);
    assert.equal(JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')).title, report.title);
    assert.ok((await readFile(join(directory, 'report.html'), 'utf8')).includes(report.title));
    await noTemporaryFiles(directory);
  });
  for (const destination of ['report.json', 'report.html']) await withTemp(async directory => {
    await mkdir(join(directory, destination));
    await writeFile(join(directory, destination, 'sentinel'), '保留');
    await assert.rejects(writeReport(sampleReport(), directory));
    assert.equal(await readFile(join(directory, destination, 'sentinel'), 'utf8'), '保留');
    await noTemporaryFiles(directory);
  });
});

test('comparePng returns an exact match and always writes a valid diff image without altering baseline', async () => withTemp(async directory => {
  const baseline = join(directory, 'baseline.png');
  const diff = join(directory, 'nested', 'diff.png');
  const bytes = png();
  await writeFile(baseline, bytes);
  assert.deepEqual(await comparePng(bytes, baseline, diff, 0), { matches: true, difference: 0, dimensionsMatch: true });
  const output = PNG.sync.read(await readFile(diff));
  assert.equal(output.width, 2);
  assert.equal(output.height, 1);
  assert.deepEqual(await readFile(baseline), bytes);
  await noTemporaryFiles(join(directory, 'nested'));
}));

test('comparePng uses a 12-channel tolerance and changed-pixel fraction with an inclusive threshold', async () => withTemp(async directory => {
  const baseline = join(directory, 'baseline.png');
  const diff = join(directory, 'diff.png');
  await writeFile(baseline, png(2, 1, [[100, 100, 100, 255]]));
  assert.deepEqual(await comparePng(png(2, 1, [[112, 88, 100, 255]]), baseline, diff, 0), { matches: true, difference: 0, dimensionsMatch: true });
  const actual = png(2, 1, [[113, 100, 100, 255], [100, 100, 100, 255]]);
  assert.deepEqual(await comparePng(actual, baseline, diff, 0.49), { matches: false, difference: 0.5, dimensionsMatch: true });
  assert.deepEqual(await comparePng(actual, baseline, diff, 0.5), { matches: true, difference: 0.5, dimensionsMatch: true });
  const output = PNG.sync.read(await readFile(diff));
  assert.deepEqual([...output.data.subarray(0, 4)], [230, 44, 75, 255]);
  assert.notDeepEqual([...output.data.subarray(4, 8)], [230, 44, 75, 255]);
  assert.equal((await comparePng(png(2, 1, [[100, 100, 100, 0]]), baseline, diff, 0)).difference, 1);
  await noTemporaryFiles(directory);
}));

test('comparePng marks dimension mismatch explicitly even with maxDifference=1', async () => withTemp(async directory => {
  const baseline = join(directory, 'baseline.png');
  const diff = join(directory, 'diff.png');
  await writeFile(baseline, png(1, 2));
  assert.deepEqual(await comparePng(png(2, 1), baseline, diff, 1), { matches: false, difference: 1, dimensionsMatch: false });
  const output = PNG.sync.read(await readFile(diff));
  assert.equal(output.width, 2);
  assert.equal(output.height, 1);
}));

test('comparePng reports missing baseline as blocked and never creates or accepts it', async () => withTemp(async directory => {
  const baseline = join(directory, 'missing.png');
  await assert.rejects(comparePng(png(), baseline, join(directory, 'diff.png'), 0), error => blocked(error) && /基线缺失/.test(error.message));
  assert.deepEqual(await readdir(directory), []);
}));

test('comparePng blocks malformed PNGs, oversized IHDRs, and invalid thresholds before writing', async () => withTemp(async directory => {
  const baseline = join(directory, 'baseline.png');
  const diff = join(directory, 'diff.png');
  const good = png();
  await writeFile(baseline, good);
  const huge = Buffer.from(good);
  huge.writeUInt32BE(20_000_001, 16);
  huge.writeUInt32BE(1, 20);
  await assert.rejects(comparePng(huge, baseline, diff, 0), error => blocked(error) && /20M/.test(error.message));
  await assert.rejects(comparePng(Buffer.from('not png'), baseline, diff, 0), blocked);
  const corrupt = Buffer.from(good);
  corrupt[29] ^= 0xff;
  await assert.rejects(comparePng(corrupt, baseline, diff, 0), blocked);
  for (const threshold of [-0.1, 1.1, NaN, Infinity]) await assert.rejects(comparePng(good, baseline, diff, threshold), blocked);
  await writeFile(baseline, huge);
  await assert.rejects(comparePng(good, baseline, diff, 0), error => blocked(error) && /20M/.test(error.message));
  assert.deepEqual(await readdir(directory), ['baseline.png']);
}));

test('comparePng supports bounded Adam7 PNGs and blocks inflate bombs and duplicate metadata', async () => withTemp(async directory => {
  const baseline = join(directory, 'baseline.png');
  const diff = join(directory, 'diff.png');
  const good = png(1, 1);
  await writeFile(baseline, good);
  const header = Buffer.from(good.subarray(16, 29));
  header[12] = 1;
  const interlaced = raw => Buffer.concat([
    good.subarray(0, 8), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))
  ]);
  assert.deepEqual(await comparePng(interlaced(Buffer.from([0, 30, 60, 90, 255])), baseline, diff, 0), { matches: true, difference: 0, dimensionsMatch: true });
  await assert.rejects(comparePng(interlaced(Buffer.alloc(100_000)), baseline, diff, 0), blocked);
  const duplicateHeader = Buffer.concat([good.subarray(0, 33), good.subarray(8)]);
  await assert.rejects(comparePng(duplicateHeader, baseline, diff, 0), blocked);
  const largePalette = Buffer.concat([good.subarray(0, 33), pngChunk('PLTE', Buffer.alloc(771)), good.subarray(33)]);
  await assert.rejects(comparePng(largePalette, baseline, diff, 0), blocked);
  await noTemporaryFiles(directory);
}));

test('comparePng refuses a baseline destination and finally removes its temporary diff after rename failure', async () => withTemp(async directory => {
  const baseline = join(directory, 'baseline.png');
  const bytes = png();
  await writeFile(baseline, bytes);
  await assert.rejects(comparePng(png(1, 1), baseline, baseline, 0), error => blocked(error) && /覆盖基线/.test(error.message));
  assert.deepEqual(await readFile(baseline), bytes);
  const diff = join(directory, 'diff.png');
  await mkdir(diff);
  await writeFile(join(diff, 'sentinel'), '保留');
  await assert.rejects(comparePng(bytes, baseline, diff, 0));
  assert.equal(await readFile(join(diff, 'sentinel'), 'utf8'), '保留');
  assert.deepEqual(await readFile(baseline), bytes);
  await noTemporaryFiles(directory);
}));

test('HTML links outcome groups to the correct viewport even for repeated case IDs', async () => withTemp(async directory => {
  const report = sampleReport();
  report.cases[0].outcome = 'passed';
  report.cases[1].outcome = 'failed';
  report.cases[1].id = report.cases[0].id;
  report.cases[1].viewport.name = 'mobile';
  await writeReport(report, directory);
  const html = await readFile(join(directory, 'report.html'), 'utf8');
  const nav = html.match(/<nav[^>]*>(.*?)<\/nav>/s)[1];
  assert.match(nav, /id="group-failed".*href="#case-1".*mobile.*id="group-passed".*href="#case-0".*desktop/s);
  assert.ok(html.includes('href="#group-failed"'));
  assert.ok(!html.includes('href="#group-blocked"'));
  for (const [, anchor] of html.matchAll(/href="#([^"]+)"/g)) {
    assert.equal(html.split(`id="${anchor}"`).length, 2, anchor);
  }
}));
