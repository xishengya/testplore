import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema, planSchema, stepSchema } from '../dist/contracts.js';
import { TestEngine } from '../dist/engine.js';

const plan = (...cases) => ({ version: 1, title: 'Independent surfaces', cases });
const scenario = (name, ...steps) => ({
  id: name, title: name, source: { kind: 'regression', reference: 'Local fixture' },
  steps: [{ type: 'navigate', url: '/' + name }, ...steps]
});
const api = { type: 'api', path: '/records', expectedStatus: 200 };
test('rejects misspelled plan fields and empty JSON predicates without rejecting false, zero or null', () => {
  const click = { type: 'click', selector: 'button' };
  for (const invalid of [
    { ...click, expected: { kind: 'visible', selector: 'h1' } },
    { ...click, expect: { kind: 'visible', selector: 'h1', timeout: 50 } },
    ...[{ path: 'items' }, { path: 'items', equal: 0 }, { path: 'a..b', equals: true }].map(check => ({ ...api, jsonChecks: [check] }))
  ]) assert.equal(stepSchema.safeParse(invalid).success, false);
  for (const equals of [false, 0, null, '']) stepSchema.parse({ ...api, jsonChecks: [{ path: 'item', equals }] });
  assert.equal(planSchema.safeParse(plan({ ...scenario('one', click), extra: true })).success, false);
  const engine = new TestEngine(configSchema.parse({ version: 1, name: 'demo', baseUrl: 'http://localhost' }));
  assert.throws(() => engine.validatePlan(plan(scenario('one', { type: 'waitForStable', quietMs: 300, timeoutMs: 250 }))));
  assert.equal(engine.planWarnings(engine.validatePlan(plan(scenario('one', click), scenario('two', api)))).length, 2);
});

const pages = {
  '/article': `<main aria-busy="true">...</main><script>
    setTimeout(()=>{document.querySelector('main').removeAttribute('aria-busy');document.querySelector('main').textContent='Ready'},350)
  </script>`,
  '/live': '<section data-progress>waiting</section>',
  '/media': `<style>p {width:50px; white-space:nowrap; overflow:hidden} #intentional {text-overflow:ellipsis}</style>
    <p id="cut">Long unclamped heading</p><p id="intentional">Long shortened heading</p>
    <img id="missing" width="60" height="60" src="data:image/png;base64,AAAA">
    <div style="position:relative;width:100px"><button>hello</button><div id="overlay" style="position:absolute;inset:0;background:white"></div></div>
    <div style="width:20px;overflow:clip"><button id="obscured" style="width:150px">test</button></div>`,
  '/reader': `<div style="height:1200px"></div><section id="strip" style="width:180px;height:100px;overflow:auto">
    <div style="width:720px;height:350px;position:relative"><button id="end" style="position:absolute;right:10px;bottom:10px">Finish</button>
    <div id="short" style="width:35px;overflow:hidden;white-space:nowrap">Long sentence</div></div>
    </section>`
};
test('uses generic loading, visual and scroll evidence across unrelated DOMs, and retrieves evicted reports', async t => {
  const root = await mkdtemp(join(tmpdir(), 'testplore-general-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><style>body{margin:0}</style>' + (pages[req.url] || ''));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = configSchema.parse({
    version: 1, name: 'arbitrary', baseUrl: 'http://127.0.0.1:' + server.address().port,
    retainedRuns: 1, stability: { quietMs: 90, timeoutMs: 1200, busySelectors: ['[data-progress]'] },
    viewports: [{ name: 'small', width: 600, height: 450 }], artifacts: { maxScrollShots: 8 }
  });
  const engine = new TestEngine(config, root);
  t.after(async () => { await engine.close(); server.close(); await rm(root, { recursive: true, force: true }); });
  const first = engine.start(plan(
    scenario('article', { type: 'waitForStable' }, { type: 'assert', expect: { kind: 'text', selector: 'main', contains: 'Ready' } }),
    scenario('live', { type: 'waitForStable', timeoutMs: 300 }),
    scenario('media', { type: 'layout' }),
    scenario('reader', { type: 'screenshot' }, { type: 'inspect' })
  ));
  const report = await engine.wait(first.id);
  const [article, live, media, reader] = report.cases;
  assert.equal(article.outcome, 'passed', JSON.stringify(article));
  assert.equal(live.steps[1].outcome, 'inconclusive');
  assert.match(live.steps[1].message, /busy/);
  for (const kind of ['broken-image', 'clipped-text', 'covered-control', 'clipped-control']) {
    assert.ok(media.findings.some(item => item.kind === kind), JSON.stringify(media.findings));
  }
  assert.ok(!media.findings.some(item => item.selector === '#intentional'));
  const artifacts = report.artifacts.filter(a => reader.steps[1].artifacts.includes(a.id));
  const positions = artifacts.flatMap(a => a.scroll || []);
  assert.ok(positions.length <= 8);
  assert.ok(positions.some(p => p.ancestors?.[0]?.y > 0 && p.selector === '#strip' && p.x > 0 && p.y > 0 && p.revealedSelectors.includes('#end')), JSON.stringify(positions));
  assert.ok(positions.some(p => p.findings.some(f => f.selector === '#short')));
  const snapshot = report.artifacts.find(a => reader.steps[2].artifacts.includes(a.id));
  const data = JSON.parse(await readFile(join(root, first.id, snapshot.path), 'utf8'));
  assert.deepEqual(data.scroll, { x: 0, y: 0 });
  const next = engine.start(plan(scenario('article', { type: 'inspect' })));
  assert.throws(() => engine.replay(first.id, 'article'), /retained/);
  assert.equal((await engine.get(first.id)).id, first.id);
  while (['queued', 'running'].includes((await engine.summary(next.id)).state)) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  for (const file of ['report.json', 'report.html']) assert.ok((await stat(join(root, next.id, file))).size > 0);

  const bad = engine.start(plan(scenario('live', { type: 'waitForStable', timeoutMs: 300 })));
  // Force the HTML rename to fail while the run is active.
  await mkdir(join(root, bad.id, 'report.html'), { recursive: true });
  await assert.rejects(engine.wait(bad.id));
  const final = await engine.summary(bad.id);
  assert.equal(final.outcome, 'blocked');
  assert.match(final.error, /finalization failed/);
  await assert.rejects(stat(join(root, bad.id, 'report.json')), { code: 'ENOENT' });
});
