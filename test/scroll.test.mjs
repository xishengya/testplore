import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { configSchema } from '../dist/contracts.js';
import { TestEngine } from '../dist/engine.js';

test('scroll evidence reveals offscreen content, reapplies masks and restores page and nested offsets', async t => {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><style>
      body {margin:0} #pane {width:200px;height:100px;overflow:auto;scroll-behavior:smooth}
      #wide {width:600px;height:100px;background:linear-gradient(to right,white 70%,blue 70%)}
      #hidden {width:100px;height:20px;overflow:hidden}
      #bottom {margin-top:800px;height:100px;background:red}
      #mask {width:60px;height:60px;background:lime}
    </style><div id="pane"><div id="wide" tabindex="0"><button id="action" style="margin-left:500px;margin-top:20px">Go</button></div></div><div id="hidden"><div style="width:500px"><button style="margin-left:300px" id="clipped">clip</button></div></div>
    <div id="bottom"><div id="mask"></div><button id="finish">Done</button></div>
    <script>document.querySelector('#pane').scrollTo({left:30,behavior:'instant'});window.scrollTo(0,10)</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const root = await mkdtemp(join(tmpdir(), 'testplore-scroll-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = configSchema.parse({
    version: 1, name: 'scroll', browser: { timeoutMs: 1800 }, baseUrl: `http://127.0.0.1:${server.address().port}`,
    viewports: [{ name: 'desktop', width: 800, height: 600 }],
    artifacts: { screenshots: 'none', masks: ['#mask'] }
  });
  const run = async maxScrollShots => {
    const engine = new TestEngine({ ...config, artifacts: { ...config.artifacts, maxScrollShots } }, root);
    const job = engine.start({ version: 1, title: 'scroll', cases: [{
      id: 'scroll', title: 'scroll', source: { kind: 'regression', reference: 'local fixture' },
      steps: [{ type: 'navigate', url: '/' }, { type: 'screenshot' }, { type: 'inspect' },
        { type: 'assert', expect: { kind: 'in-viewport', selector: '#bottom' } }]
    }] });
    const report = await engine.wait(job.id);
    assert.equal(report.outcome, 'failed', JSON.stringify(report));
    assert.equal(report.cases[0].steps[3].outcome, 'failed');
    const shots = report.artifacts.filter(a => a.kind === 'screenshot');
    const read = a => readFile(join(root, job.id, a.path));
    const snapshot = JSON.parse(await read(report.artifacts.find(a => a.kind === 'snapshot')));
    assert.equal(snapshot.scroll.y, 10);
    assert.equal(snapshot.controls.find(c => c.selector === '#wide').rect.x, -30);
    return { shots, read, html: await readFile(join(root, job.id, 'report.html'), 'utf8') };
  };
  const { shots, read, html } = await run(config.artifacts.maxScrollShots);
  assert.equal(shots[0].scroll, undefined);
  assert.ok(shots.length <= 5);
  assert.ok(!shots.some(a => a.scroll?.selector === '#hidden'));
  const bottom = shots.find(a => a.scroll?.y === 420);
  const right = shots.find(a => a.scroll?.selector === '#pane' && a.scroll.x >= 400);
  assert.ok(bottom && right, JSON.stringify(shots));
  assert.deepEqual(bottom.scroll.revealedSelectors, ['#finish']);
  assert.deepEqual(right.scroll.revealedSelectors, ['#action']);
  assert.match(html, /滚动后完整可见/);
  const pixel = async (shot, x, y) => {
    const png = PNG.sync.read(await read(shot));
    const offset = (png.width * y + x) * 4;
    return [...png.data.subarray(offset, offset + 3)];
  };
  assert.deepEqual(await pixel(right, 150, 30), [0, 0, 255]);
  assert.deepEqual(await pixel(bottom, 100, 530), [255, 0, 0]);
  assert.deepEqual(await pixel(bottom, 30, 530), [32, 32, 32]);
  assert.match(html, /滚动补拍 · #pane/);
  assert.equal((await run(1)).shots.length, 2);
  assert.equal((await run(0)).shots.length, 1);

  const engine = new TestEngine({ ...config, artifacts: { ...config.artifacts, screenshots: 'all' } }, root);
  const job = engine.start({ version: 1, title: 'manual', cases: [{
    id: 'pan', title: 'pan', source: { kind: 'regression', reference: 'local fixture' },
    steps: [{ type: 'navigate', url: '/' }, { type: 'layout' },
      { type: 'scroll', selector: '#pane', deltaX: 200, deltaY: 0 }, { type: 'inspect' }]
  }] });
  const result = await engine.wait(job.id);
  const evidence = index => result.artifacts.filter(a => result.cases[0].steps[index].artifacts.includes(a.id));
  assert.ok(evidence(1).some(a => a.scroll?.selector === '#pane'));
  const inspected = evidence(3).find(a => a.kind === 'snapshot');
  assert.ok(inspected, JSON.stringify(result));
  const after = JSON.parse(await readFile(join(root, job.id, inspected.path), 'utf8'));
  assert.ok(after.controls.find(c => c.selector === '#wide').rect.x < -100);

});
