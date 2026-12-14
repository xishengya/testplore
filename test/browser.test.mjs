import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { configSchema } from '../dist/contracts.js';
import { TestEngine } from '../dist/engine.js';
import { BrowserPage, findBrowser } from '../dist/browser.js';
import { CdpConnection } from '../dist/cdp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../.scratch/', import.meta.url));
const page = body => `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Test fixture</title><style>body{font:16px sans-serif;margin:20px}button,input{padding:10px;margin:4px;max-width:90%}#cover-wrap{position:relative;width:200px;height:70px}#cover{position:absolute;inset:0;z-index:10;background:rgba(255,255,255,.2)}</style><body>${body}</body></html>`;
const negativeEndpoint = '/api/negative-keys';
const negativeRedirect = '/api/redirect-negative';
const duplicateName = 'Existing project';
const duplicateFeedback = 'A project with this name already exists.';
const listUnchanged = [{ kind: 'count', selector: '#negative-list li', equals: 1 }];
const rejectStep = (overrides = {}) => ({
  type: 'reject', constraint: 'unique', selector: '#negative-submit',
  request: { path: negativeEndpoint, method: 'POST' },
  rejection: { via: 'response', statuses: [409], jsonChecks: [{ path: 'code', equals: 'NAME_EXISTS' }] },
  feedback: { selector: '#negative-error', contains: duplicateFeedback },
  unchanged: listUnchanged,
  ...overrides
});
const negativePlan = (id, mode, overrides = {}, setup = []) => single(id, [
  { type: 'navigate', url: `/negative-form?mode=${encodeURIComponent(mode)}` }, ...setup, rejectStep(overrides)
]);

async function fixture() {
  let writes = 0;
  const negativeRequests = [];
  // This value exists only in response bodies, never in page markup or expected predicates.
  const bodySecret = `fixture-response-body-${randomUUID()}`;
  const heldRequests = new Map();
  const heldFor = key => {
    if (!heldRequests.has(key)) {
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      heldRequests.set(key, { started, markStarted, response: undefined });
    }
    return heldRequests.get(key);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/auth/login' && req.method === 'POST') {
      for await (const _chunk of req) { /* Drain the fixture request without storing credentials. */ }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'test-session=fixture; Path=/; HttpOnly; SameSite=Strict' }).end('{"ok":true}'); return;
    }
    if (url.pathname === '/api/items') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"items":[{"id":1}]}'); return; }
    if (url.pathname === '/api/held') {
      // Separate handshakes keep ordinary and rejection observations independent.
      const held = heldFor(url.searchParams.get('rejection') ?? 'ordinary');
      held.response = res;
      held.markStarted();
      return;
    }
    if (url.pathname === '/api/held-ready') {
      await heldFor(url.searchParams.get('rejection') ?? 'ordinary').started;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ready":true}'); return;
    }
    if (url.pathname === '/api/release-held') {
      const heldResponse = heldFor(url.searchParams.get('rejection') ?? 'ordinary').response;
      if (!heldResponse || heldResponse.destroyed || heldResponse.writableEnded) { res.writeHead(409).end(); return; }
      const rejection = url.searchParams.has('rejection');
      heldResponse.writeHead(rejection ? 409 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(rejection ? { code: 'NAME_EXISTS', bodySecret } : { released: true }));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}'); return;
    }
    if (url.pathname === negativeRedirect) {
      req.resume();
      res.writeHead(307, { Location: negativeEndpoint }).end(); return;
    }
    if ([negativeEndpoint, `${negativeEndpoint}/shadow`].includes(url.pathname)) {
      let input = Object.fromEntries(url.searchParams);
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { res.writeHead(400).end(); return; }
      }
      const { name, mode = 'healthy' } = input;
      negativeRequests.push({ name, mode, method: req.method, path: url.pathname });
      const duplicate = name === duplicateName;
      if (mode === 'transport') {
        // Hold the response until the fixture client aborts; no HTTP status can prove rejection.
        return;
      }
      if (mode === 'malformed') {
        res.writeHead(409, { 'Content-Type': 'application/json' }).end(`{"bodySecret":"${bodySecret}","code":`); return;
      }
      const status = !duplicate || mode === 'accepted' ? 201 : ['response200', 'wrongcode200', 'missingcode200'].includes(mode) ? 200 : 409;
      const body = { code: status === 201 ? 'CREATED' : mode === 'wrongcode200' ? 'OTHER_ERROR' : 'NAME_EXISTS', bodySecret };
      if (mode === 'missingcode200') delete body.code;
      if (mode === 'oversized') body.padding = 'x'.repeat(64 * 1024);
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)); return;
    }
    if (url.pathname === '/danger') { writes++; res.end('changed'); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url.pathname === '/login') {
      res.end(page(`<form id="login"><input id="username" autocomplete="username"><input id="password" type="password" autocomplete="current-password"><button type="submit">Login</button></form><script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();let r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:document.querySelector('#username').value,password:document.querySelector('#password').value})});if(r.ok)location.href='/app';};</script>`)); return;
    }
    if (url.pathname === '/negative-form') {
      const mode = url.searchParams.get('mode') ?? 'healthy';
      const staleFeedback = ['old-feedback', 'remount-old-feedback', 'remount-client-feedback'].includes(mode);
      res.end(page(`
        <form id="negative-form" novalidate>
          <label>Name <input id="negative-name" value="${duplicateName}"></label>
          <label>Quantity <input id="negative-quantity" type="number" value="0"></label>
          <button id="negative-submit" type="submit">Create project</button>
        </form>
        <ul id="negative-list"><li>${duplicateName}</li></ul>
        <div style="position:relative;width:440px;height:60px">
          <div id="negative-error" class="negative-feedback" ${staleFeedback ? '' : 'hidden'}
            style="${mode === 'offscreen' ? 'position:absolute;left:-10000px;top:0;' : ''}min-height:50px">${staleFeedback ? duplicateFeedback : ''}</div>
          ${mode === 'covered' ? '<div style="position:absolute;inset:0;z-index:10;background:white"></div>' : ''}
        </div>
        ${mode === 'many-feedback' ? '<p class="negative-feedback" hidden></p>'.repeat(50) : ''}
        <script>
          const mode = ${JSON.stringify(mode).replaceAll('<', '\\u003c')};
          const feedback = ${JSON.stringify(duplicateFeedback)};
          const existing = ${JSON.stringify(duplicateName)};
          const endpoint = ${JSON.stringify(negativeEndpoint)};
          const otherOrigin = ${JSON.stringify(url.searchParams.get('origin')).replaceAll('<', '\\u003c')};
          const error = document.querySelector('#negative-error');
          const showFeedback = (text = feedback) => {
            if (mode === 'silent' || mode === 'old-feedback') return;
            if (mode.startsWith('remount-')) { error.replaceWith(error.cloneNode(true)); return; }
            error.textContent = mode === 'wrong-text' ? 'Please try again later.' : text + (mode === 'long-feedback' ? 'x'.repeat(2001) : '');
            if (mode !== 'hidden') error.hidden = false;
            if (mode === 'toast') setTimeout(() => { error.hidden = true; }, 120);
          };
          const submit = async (redirect = false) => {
            const name = document.querySelector('#negative-name').value;
            const wrongMethod = ['different-method', 'different-path', 'other-origin'].includes(mode);
            const target = redirect || ['redirect-client', 'redirect-response'].includes(mode) ? ${JSON.stringify(negativeRedirect)} : mode === 'other-origin' ? otherOrigin + endpoint : mode === 'different-path' ? endpoint + '/shadow' : endpoint;
            const controller = new AbortController();
            if (mode === 'transport') setTimeout(() => controller.abort(), 250);
            const response = await fetch(wrongMethod ? target + '?name=' + encodeURIComponent(name) : target + '?from=form', wrongMethod
              ? { method: 'GET', signal: controller.signal }
              : { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mode }) });
            await response.json();
            if (response.status === 201 || mode === 'mutated-rejection') {
              const item = document.createElement('li'); item.textContent = name;
              document.querySelector('#negative-list').append(item);
            }
          };
          if (mode === 'stale') fetch('/api/held?rejection=1').then(response => response.json()).catch(() => {});
          document.querySelector('#negative-form').onsubmit = async event => {
            event.preventDefault();
            if (mode === 'no-action') return;
            if (mode === 'remount-client-feedback') { showFeedback(); return; }
            if (mode === 'stale') { await fetch('/api/release-held?rejection=1'); showFeedback(); return; }
            if (mode === 'client-required' && !document.querySelector('#negative-name').value.trim()) { showFeedback('Name is required.'); return; }
            if (mode === 'client-range' && Number(document.querySelector('#negative-quantity').value) < 1) { showFeedback('Quantity must be at least 1.'); return; }
            if (mode === 'client-unique' && document.querySelector('#negative-name').value === existing) { showFeedback(); return; }
            if (mode === 'client-submit' || mode === 'client-late-submit') {
              showFeedback();
              if (mode === 'client-late-submit') await new Promise(resolve => setTimeout(resolve, 900));
            }
            // These late events must still be observed after an initially healthy-looking rejection.
            if (mode === 'policy-late') setTimeout(() => fetch('/danger', { method: 'POST' }).catch(() => {}), 900);
            try {
              await submit(); showFeedback();
              if (mode === 'multiple') { await new Promise(resolve => setTimeout(resolve, 900)); await submit(); }
              if (mode === 'redirect-extra') await submit(true);
            } catch { showFeedback(); }
          };
        </script>`)); return;
    }
    if (url.pathname === '/narrow') { res.end(page('<main style="width:1200px">Intentional horizontal overflow</main>')); return; }
    if (url.pathname === '/wrapped-link' || url.pathname === '/wrapped-link-covered') {
      res.end(page(`<div style="position:relative;width:240px;line-height:60px"><a id="wrapped" href="#done">First link line<br>Second link line</a>${url.pathname.endsWith('-covered') ? '<div style="position:absolute;inset:0;background:white"></div>' : ''}</div>`)); return;
    }
    if (url.pathname === '/held-network') {
      res.end(page(`<button id="release-held" onclick="fetch('/api/release-held').catch(()=>{})">Release held response</button><script>fetch('/api/held').then(response=>response.json()).catch(()=>{});</script>`)); return;
    }
    if (url.pathname === '/layout-collapsed') {
      res.end(page(`<style>table{table-layout:fixed;width:320px;border-spacing:0}th{padding:0;border:0;height:48px;white-space:nowrap;overflow:visible;text-align:left;font:20px/24px monospace}</style><table><colgroup><col style="width:0px"><col style="width:320px"></colgroup><thead><tr><th id="collapsed-header">Visible collapsed heading</th><th id="neighbour-header">Neighbour heading</th></tr></thead></table>`)); return;
    }
    if (url.pathname === '/layout-sticky') {
      const background = url.searchParams.get('cover') === 'opaque' ? 'white' : 'transparent';
      res.end(page(`<style>#table-scroll{width:320px;height:72px;overflow:auto}table{table-layout:fixed;width:560px;border-spacing:0}th{padding:0;border:0;height:48px;white-space:nowrap;text-align:left;font:20px/24px monospace}#action-header{position:sticky;right:0;z-index:2;background:${background}}</style><div style="height:180px"></div><div id="table-scroll"><table><colgroup><col style="width:440px"><col style="width:120px"></colgroup><thead><tr><th id="revenue-header">Monthly recurring subscription revenue</th><th id="action-header">Actions</th></tr></thead></table></div><div style="height:1200px"></div><script>window.scrollTo({top:180,behavior:'instant'});</script>`)); return;
    }
    if (url.pathname === '/layout-clipping') {
      res.end(page(`<style>.clip-row{display:flex;gap:20px;margin-bottom:24px;font:20px/28px monospace}.clip-box{flex:none;width:120px;white-space:nowrap}.ellipsis{overflow:hidden;text-overflow:ellipsis}.scroll-box{height:56px;overflow:auto}.wide-copy{width:600px}</style><div class="clip-row"><div id="ellipsis-copy" class="clip-box ellipsis">A long ellipsized heading must not collide</div><span id="ellipsis-neighbour">Next heading</span></div><div class="clip-row"><div id="scroll-copy" class="clip-box scroll-box"><div class="wide-copy">Clipped scrolling text must not collide</div></div><span id="scroll-neighbour">Other heading</span></div>`)); return;
    }
    if (url.pathname === '/layout-inline') {
      res.end(page('<p style="width:240px;font:20px/32px monospace"><span id="inline-first">Normal wrapped inline text with <em id="inline-nested">nested emphasis across lines</em></span><span id="inline-second"> and more words on the following lines.</span></p>')); return;
    }
    if (url.pathname === '/layout-hidden-ignored') {
      res.end(page(`<style>.collision-pair{position:relative;height:40px;font:20px/24px monospace}.collision-pair span{position:absolute;left:0;top:0}#ignored-layout table{table-layout:fixed;width:320px;border-spacing:0}#ignored-layout th{padding:0;border:0;height:40px;white-space:nowrap;text-align:left;font:20px/24px monospace}</style><div hidden class="collision-pair"><span>Hidden first</span><span>Hidden second</span></div><div style="visibility:hidden" class="collision-pair"><span>Invisible first</span><span>Invisible second</span></div><div style="opacity:0" class="collision-pair"><span>Transparent first</span><span>Transparent second</span></div><section id="ignored-layout"><div class="collision-pair"><span id="ignored-first">Ignored first</span><span id="ignored-second">Ignored second</span></div><table><colgroup><col style="width:0px"><col style="width:320px"></colgroup><thead><tr><th id="ignored-collapsed">Ignored collapsed heading</th><th>Other heading</th></tr></thead></table></section><p>Visible ordinary text</p>`)); return;
    }
    if (url.pathname === '/layout-toolbar') {
      const direction = url.searchParams.get('mode') === 'stacked' ? 'column' : 'row';
      res.end(page(`<style>#toolbar{display:flex;flex-direction:${direction};align-items:${direction === 'column' ? 'flex-start' : 'center'};gap:24px}#title{margin:0;width:160px;font:24px/32px sans-serif}#action{box-sizing:border-box;margin:0;padding:0;width:120px;height:32px;font:16px/24px sans-serif}</style><header id="toolbar"><h1 id="title">Projects</h1><button id="action" class="toolbar-action">Add project</button><button id="hidden-action" class="toolbar-action" hidden>Hidden action</button></header>`)); return;
    }
    if (url.pathname === '/layout-transition') {
      const motion = url.searchParams.get('mode') === 'infinite'
        ? '#action{animation:unsettled 500ms linear infinite}@keyframes unsettled{from{transform:translateX(0px)}to{transform:translateX(100px)}}'
        : '#action{transform:translateY(96px)}';
      res.end(page(`<style>#toolbar{position:relative;width:420px;height:180px}#title{margin:0;width:160px;font:24px/32px sans-serif}#action{position:absolute;left:180px;top:0;box-sizing:border-box;margin:0;padding:0;width:120px;height:32px;font:16px/24px sans-serif;transform:translateY(0px);transition:transform 240ms linear}@media(max-width:700px){${motion}}</style><header id="toolbar"><h1 id="title">Projects</h1><button id="action">Add project</button></header>`)); return;
    }
    if (url.pathname === '/layout-incomplete') {
      // Exceed the bounded DOM scan without manufacturing a visible geometry defect.
      res.end(page(`<main>${'<div></div>'.repeat(16000)}</main>`)); return;
    }
    res.end(page(`<h1 id="ready">Ready</h1><button id="work" onclick="document.querySelector('#result').textContent='Saved'">Save locally</button><button id="noop">No action handler</button><button id="write" onclick="fetch('/danger',{method:'POST'}).catch(()=>{})">Forbidden write</button><button id="read" onclick="fetch('/api/items').catch(()=>{})">Read items</button><button id="popup" onclick="window.open('/app','_blank')">Open owned page</button><div id="result">Idle</div><div id="cover-wrap"><button id="covered">Covered control</button><div id="cover"></div></div><input id="private" type="password" value="fixture-password"><a href="/narrow">Narrow page</a>`));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}`, writes: () => writes, negativeRequests, bodySecret };
}
const source = { kind: 'confirmed', reference: 'Explicit expectations in the owned verification fixture' };
const single = (id, steps) => ({ version: 1, title: id, cases: [{ id, title: id, source, viewports: ['desktop'], steps }] });

test('active cancellation requests browser shutdown before disconnecting CDP', { timeout: 60000 }, async t => {
  assert.ok(await findBrowser(), 'Install Chromium or Edge before running browser verification');
  await mkdir(root, { recursive: true });
  const temporary = await mkdtemp(path.join(root, 'cancel-verification-'));
  const site = await fixture();
  const engine = new TestEngine(configSchema.parse({ version: 1, name: 'cancel-fixture', baseUrl: site.url, browser: { timeoutMs: 1800 }, allowedWrites: [{ method: 'POST', path: negativeEndpoint }], viewports: [{ name: 'desktop', width: 1000, height: 800 }], artifacts: { screenshots: 'none' } }), path.join(temporary, 'runs'));
  const events = [];
  const send = CdpConnection.prototype.send, close = CdpConnection.prototype.close;
  t.mock.method(CdpConnection.prototype, 'send', function (method, ...args) {
    if (method === 'Browser.close') events.push({ kind: 'shutdown', disconnected: this.closed });
    return send.call(this, method, ...args);
  });
  t.mock.method(CdpConnection.prototype, 'close', function (...args) {
    events.push({ kind: 'disconnect' });
    return close.apply(this, args);
  });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      events.length = 0;
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      const listen = req => { if (new URL(req.url, site.url).pathname === negativeEndpoint && req.method === 'POST') markStarted(); };
      site.server.on('request', listen);
      try {
        const job = engine.start(negativePlan(`cancel-order-${attempt}`, 'transport'));
        const done = engine.wait(job.id);
        await Promise.race([started, done.then(report => { throw new Error(`Run ended before submission: ${report.outcome}`); })]);
        engine.cancel(job.id);
        const report = await done;
        assert.deepEqual(events[0], { kind: 'shutdown', disconnected: false }, JSON.stringify(events));
        assert.equal(events.filter(event => event.kind === 'shutdown').length, 1);
        assert.equal(report.outcome, 'cancelled', JSON.stringify(report));
        assert.deepEqual(report.cleanup, { browserClosed: true, temporaryProfilesRemoved: true });
        assert.equal((await readdir(path.join(temporary, 'runs', job.id))).includes('profiles'), false);
      } finally { site.server.off('request', listen); }
    }
  } finally {
    await engine.close();
    site.server.closeAllConnections();
    await new Promise(resolve => site.server.close(resolve));
    await rm(temporary, { recursive: true, force: true });
  }
});

// More owned regression cases need suite time, not larger engine or observation budgets.
test('background browser detects working, inert, covered, narrow and scope-blocked behavior', { timeout: 600000 }, async t => {
  assert.ok(await findBrowser(), 'Install Chromium or Edge before running browser verification');
  await mkdir(root, { recursive: true });
  const temporary = await mkdtemp(path.join(root, 'browser-verification-'));
  const site = await fixture();
  process.env.TESTPLORE_FIXTURE_USER = 'fixture-user';
  process.env.TESTPLORE_FIXTURE_PASSWORD = randomUUID();
  const config = configSchema.parse({ version: 1, name: 'fixture', baseUrl: site.url, browser: { timeoutMs: 1800 }, allowedWrites: [{ method: 'POST', path: '/auth/login' }], roles: [{ name: 'tester', login: { url: '/login', username: { selector: '#username', env: 'TESTPLORE_FIXTURE_USER' }, password: { selector: '#password', env: 'TESTPLORE_FIXTURE_PASSWORD' }, submit: '#login button', success: { kind: 'visible', selector: '#ready' } } }], viewports: [{ name: 'desktop', width: 1000, height: 800 }], artifacts: { screenshots: 'failure' } });
  const engine = new TestEngine(config, path.join(temporary, 'runs'));
  const run = async plan => { const job = engine.start(plan); return engine.wait(job.id); };
  const runWithConfig = async (plan, overrides) => {
    const configuredEngine = new TestEngine(configSchema.parse({ ...config, ...overrides }), path.join(temporary, 'runs'));
    try { const job = configuredEngine.start(plan); return await configuredEngine.wait(job.id); }
    finally { await configuredEngine.close(); }
  };
  const runNegative = async (plan, overrides = {}) => {
    const report = await runWithConfig(plan, {
      allowedWrites: [...config.allowedWrites, { method: 'POST', path: negativeEndpoint }],
      ...overrides
    });
    assert.equal(report.cleanup.browserClosed, true, JSON.stringify(report));
    assert.equal(report.cleanup.temporaryProfilesRemoved, true, JSON.stringify(report));
    assert.ok(!JSON.stringify(report).includes(site.bodySecret), 'Response bodies must not leak into returned reports');
    for (const filename of ['report.json', 'report.html']) {
      const saved = await readFile(path.join(temporary, 'runs', report.id, filename), 'utf8');
      assert.ok(!saved.includes(site.bodySecret), `Response body sentinel leaked into ${filename}`);
      if (filename === 'report.json') {
        assert.deepEqual(JSON.parse(saved).cases.map(result => result.steps.map(step => step.rejection)), report.cases.map(result => result.steps.map(step => step.rejection)), 'Structured rejection evidence must survive JSON reporting');
      }
    }
    assert.equal(site.writes(), 0, 'The negative fixture allowlist must never authorize /danger');
    return report;
  };
  const assertRejection = (result, outcome, expected) => {
    assert.equal(result.outcome, outcome, JSON.stringify(result));
    const step = result.steps.find(item => item.type === 'reject');
    assert.ok(step, JSON.stringify(result));
    assert.equal(step.outcome, outcome, JSON.stringify(step));
    assert.ok(step.rejection, `Missing structured rejection evidence: ${JSON.stringify(step)}`);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(step.rejection[key], value, `${key}: ${JSON.stringify(step)}`);
    assert.ok(step.message.trim(), 'Rejection outcomes need a descriptive message');
    return step;
  };
  const snapshotFor = async (report, stepIndex, caseIndex = 0) => {
    const step = report.cases[caseIndex].steps[stepIndex];
    const artifact = report.artifacts.find(item => item.kind === 'snapshot' && step.artifacts.includes(item.id));
    assert.ok(artifact, `Missing snapshot for case ${caseIndex}, step ${stepIndex}: ${JSON.stringify(report)}`);
    return JSON.parse(await readFile(path.join(temporary, 'runs', report.id, artifact.path), 'utf8'));
  };
  const stepHasScreenshot = (report, stepIndex) => report.artifacts.some(item => item.kind === 'screenshot' && report.cases[0].steps[stepIndex].artifacts.includes(item.id));
  const assertCandidateEvidence = snapshot => {
    assert.equal(snapshot.layoutComplete, true, JSON.stringify(snapshot));
    assert.ok(snapshot.findings.length > 0, JSON.stringify(snapshot));
    for (const finding of snapshot.findings) {
      assert.equal(finding.severity, 'candidate');
      assert.deepEqual(finding.viewport, snapshot.viewport);
      assert.deepEqual(finding.scroll, snapshot.scroll);
    }
  };
  const sameRow = { kind: 'same-row', first: '#title', second: '#action' };
  try {
    await t.test('real input, explicit effects, API checks and evidence', async () => {
      const report = await run(single('working', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#work', expect: { kind: 'text', selector: '#result', contains: 'Saved' } }, { type: 'api', path: '/api/items', expectedStatus: 200, jsonChecks: [{ path: 'items', type: 'array', minLength: 1 }] }, { type: 'inspect' }, { type: 'screenshot', name: 'working' }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      assert.equal(report.cleanup.browserClosed, true);
      assert.equal(report.cleanup.temporaryProfilesRemoved, true);
      assert.ok(report.artifacts.some(a => a.kind === 'screenshot'));
      const saved = await readFile(path.join(temporary, 'runs', report.id, 'report.json'), 'utf8');
      assert.ok(!saved.includes(process.env.TESTPLORE_FIXTURE_PASSWORD));
      assert.ok(!(await readdir(path.join(temporary, 'runs', report.id))).includes('profiles'));
    });
    await t.test('a response to a request started before click cannot satisfy its network expectation', async () => {
      const report = await run(single('stale-network', [
        { type: 'navigate', url: '/held-network' },
        // This server handshake proves the held request started before the click, without sleeps.
        { type: 'api', path: '/api/held-ready', expectedStatus: 200, jsonChecks: [{ path: 'ready', equals: true }] },
        { type: 'click', selector: '#release-held', expect: { kind: 'network', path: '/api/held', method: 'GET', status: 200 } }
      ]));
      const result = report.cases[0];
      const network = result.network;
      const started = network.findIndex(entry => entry.url === `${site.url}/api/held` && entry.status === undefined && !entry.error && !entry.blocked);
      const released = network.findIndex(entry => entry.url === `${site.url}/api/release-held` && entry.status === undefined && !entry.error && !entry.blocked);
      const arrived = network.findIndex(entry => entry.url === `${site.url}/api/held` && entry.status === 200);
      assert.ok(started >= 0, JSON.stringify(network));
      assert.ok(released > started, 'The click must request release after the held request starts');
      assert.ok(arrived > released, 'The stale HTTP 200 response must actually arrive after the click requests release');
      assert.equal(network[arrived].id, network[started].id);
      assert.equal(network[arrived].method, 'GET');
      assert.equal(report.outcome, 'failed', JSON.stringify(report));
      assert.deepEqual(result.steps.map(step => step.outcome), ['passed', 'passed', 'failed']);
      assert.match(result.steps[2].message, /Expected network assertion was not satisfied/);
    });
    await t.test('a new request started by click can satisfy its network expectation', async () => {
      const report = await run(single('fresh-network', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#read', expect: { kind: 'network', path: '/api/items', method: 'GET', status: 200 } }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      assert.ok(report.cases[0].network.some(entry => entry.url === `${site.url}/api/items` && entry.method === 'GET' && entry.status === 200 && !entry.blocked));
    });
    await t.test('the owned mock distinguishes a duplicate key from a new name', async () => {
      const report = await runNegative(single('negative-endpoint-control', [
        { type: 'api', path: negativeEndpoint, method: 'POST', body: { name: 'New project' }, expectedStatus: 201, jsonChecks: [{ path: 'code', equals: 'CREATED' }] },
        { type: 'api', path: negativeEndpoint, method: 'POST', body: { name: duplicateName }, expectedStatus: 409, jsonChecks: [{ path: 'code', equals: 'NAME_EXISTS' }] }
      ]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
    });
    await t.test('duplicate rejection needs a fresh error and unchanged state, including HTTP 200 business errors', async () => {
      const scenarios = [
        ['duplicate-409', 'healthy', {}, 409, 'verified'],
        ['duplicate-200', 'response200', { rejection: { via: 'response', statuses: [200], jsonChecks: [{ path: 'code', equals: 'NAME_EXISTS' }] } }, 200, 'verified'],
        ['duplicate-status-only', 'healthy', { rejection: { via: 'response', statuses: [409] } }, 409, 'verified'],
        ['duplicate-no-state-check', 'healthy', { unchanged: [] }, 409, 'not-checked']
      ];
      const report = await runNegative({ version: 1, title: 'Observable duplicate-key rejections', cases: scenarios.map(([id, mode, overrides]) => negativePlan(id, mode, overrides).cases[0]) });
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      assert.equal(report.cases.length, scenarios.length);
      assert.equal(report.coverage.unverifiedActions, 0);
      for (const [index, [, , , status, unchanged]] of scenarios.entries()) {
        const expected = { constraint: 'unique', via: 'response', matchedRequests: 1, status, rejectionMatched: true, feedback: 'fresh', unchanged };
        const step = assertRejection(report.cases[index], 'passed', expected);
        assert.deepEqual(step.rejection, expected);
        assert.ok(step.durationMs >= config.browser.timeoutMs - 100, 'A successful rejection must observe the full bounded window');
        assert.ok(report.cases[index].network.some(entry => entry.url === `${site.url}${negativeEndpoint}` && entry.method === 'POST' && entry.status === status), 'Query-bearing requests match by pathname without persisting the query');
      }
    });
    await t.test('silent, wrong, preexisting, transient and non-visible feedback cannot be conflated', async () => {
      const scenarios = [
        ['silent', 'failed', 'missing'], ['wrong-text', 'failed', 'missing'],
        ['old-feedback', 'inconclusive', 'preexisting'], ['remount-old-feedback', 'inconclusive', 'preexisting'], ['toast', 'passed', 'fresh'],
        ['hidden', 'failed', 'missing'], ['offscreen', 'failed', 'missing'], ['covered', 'failed', 'missing']
      ];
      const cases = scenarios.map(([mode]) => {
        const result = negativePlan(`feedback-${mode}`, mode).cases[0];
        if (mode === 'toast') result.steps.push({ type: 'assert', expect: { kind: 'hidden', selector: '#negative-error' } });
        return result;
      });
      const report = await runNegative({ version: 1, title: 'Rejection feedback visibility and freshness', cases });
      assert.equal(report.cases.length, scenarios.length);
      for (const [index, [mode, outcome, feedback]] of scenarios.entries()) {
        const step = assertRejection(report.cases[index], outcome, { constraint: 'unique', via: 'response', matchedRequests: 1, status: 409, rejectionMatched: true, feedback, unchanged: 'verified' });
        if (outcome !== 'passed') {
          assert.match(step.message, /feedback|message|visible|text|fresh|already|pre.?exist/i);
          assert.ok(report.artifacts.some(artifact => artifact.kind === 'screenshot' && step.artifacts.includes(artifact.id)));
        }
        if (mode === 'toast') assert.equal(report.cases[index].steps.at(-1).outcome, 'passed', 'The short-lived toast must be gone by the end of the observation window');
      }
    });
    await t.test('an accepted duplicate and mutation despite rejection both fail unchanged checks', async () => {
      const scenarios = [['accepted', 201, false], ['mutated-rejection', 409, true]];
      const report = await runNegative({ version: 1, title: 'Duplicate writes must not mutate the list', cases: scenarios.map(([mode]) => negativePlan(`duplicate-${mode}`, mode).cases[0]) });
      assert.equal(report.cases.length, scenarios.length);
      for (const [index, [, status, rejectionMatched]] of scenarios.entries()) {
        const step = assertRejection(report.cases[index], 'failed', { matchedRequests: 1, status, rejectionMatched, feedback: 'fresh', unchanged: 'changed' });
        assert.match(step.message, /accept|status|reject|chang|state|unchanged/i);
      }
    });
    await t.test('HTTP 200 with a wrong or missing business error code is not a rejection match', async () => {
      const modes = ['wrongcode200', 'missingcode200'];
      const report = await runNegative({ version: 1, title: 'Business JSON equality matters', cases: modes.map(mode => negativePlan(mode, mode, {
        rejection: { via: 'response', statuses: [200], jsonChecks: [{ path: 'code', equals: 'NAME_EXISTS' }] }
      }).cases[0]) });
      assert.equal(report.cases.length, modes.length);
      for (const result of report.cases) {
        const step = assertRejection(result, 'failed', { matchedRequests: 1, status: 200, rejectionMatched: false, feedback: 'fresh', unchanged: 'verified' });
        assert.match(step.message, /JSON|business|code|predicate|reject|match/i);
      }
    });
    await t.test('no submission and no feedback is a failure in both response and client modes', async () => {
      const cases = [
        negativePlan('negative-no-action-response', 'no-action').cases[0],
        negativePlan('negative-no-action-client', 'no-action', { rejection: { via: 'client' } }).cases[0]
      ];
      const report = await runNegative({ version: 1, title: 'No-op negative actions', cases });
      assert.equal(report.cases.length, cases.length);
      for (const result of report.cases) assertRejection(result, 'failed', { matchedRequests: 0, status: undefined, rejectionMatched: false, feedback: 'missing', unchanged: 'verified' });
    });
    await t.test('required, range and unique client validation pass only without a submission', async () => {
      const scenarios = [
        ['required', 'Name is required.', [{ type: 'fill', selector: '#negative-name', value: '' }]],
        ['range', 'Quantity must be at least 1.', []],
        ['unique', duplicateFeedback, []]
      ];
      const before = site.negativeRequests.length;
      const cases = scenarios.map(([constraint, contains, setup]) => negativePlan(`client-${constraint}`, `client-${constraint}`, {
        constraint, rejection: { via: 'client' }, feedback: { selector: '#negative-error', contains }
      }, setup).cases[0]);
      const report = await runNegative({ version: 1, title: 'Observable client validation', cases });
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      assert.equal(report.cases.length, scenarios.length);
      assert.equal(site.negativeRequests.length, before, 'Client validation must not contact the mock write endpoint');
      for (const [index, [constraint]] of scenarios.entries()) {
        assertRejection(report.cases[index], 'passed', { constraint, via: 'client', matchedRequests: 0, status: undefined, rejectionMatched: true, feedback: 'fresh', unchanged: 'verified' });
      }
    });
    await t.test('client feedback cannot conceal an immediate or delayed unexpected submission', async () => {
      const modes = ['client-submit', 'client-late-submit'];
      const report = await runNegative({ version: 1, title: 'Client validation must suppress submission for the full window', cases: modes.map(mode => negativePlan(mode, mode, { rejection: { via: 'client' } }).cases[0]) });
      assert.equal(report.cases.length, modes.length);
      for (const result of report.cases) {
        const step = assertRejection(result, 'failed', { via: 'client', matchedRequests: 1, rejectionMatched: false, feedback: 'fresh', unchanged: 'verified' });
        assert.match(step.message, /client|request|submit/i);
      }
    });
    await t.test('a stale rejection response cannot satisfy a newly armed negative action', async () => {
      const report = await runNegative(negativePlan('stale-rejection', 'stale', { request: { path: '/api/held', method: 'GET' } }, [
        { type: 'api', path: '/api/held-ready?rejection=1', expectedStatus: 200, jsonChecks: [{ path: 'ready', equals: true }] }
      ]));
      const result = report.cases[0];
      assertRejection(result, 'inconclusive', { matchedRequests: 0, status: undefined, rejectionMatched: false, feedback: 'fresh', unchanged: 'verified' });
      const network = result.network;
      const started = network.findIndex(entry => entry.url === `${site.url}/api/held` && entry.status === undefined && !entry.error && !entry.blocked);
      const release = network.findIndex(entry => entry.url === `${site.url}/api/release-held` && entry.status === undefined && !entry.error && !entry.blocked);
      const arrived = network.findIndex(entry => entry.url === `${site.url}/api/held` && entry.status === 409);
      assert.ok(started >= 0 && release > started && arrived > release, JSON.stringify(network));
      assert.equal(network[arrived].id, network[started].id, 'The excluded response must belong to the actual pre-click request');
    });
    await t.test('request matching uses exact pathname and method, not prefix or any response status', async () => {
      const cases = [
        negativePlan('negative-other-method', 'different-method').cases[0],
        negativePlan('negative-other-path', 'different-path', { request: { path: negativeEndpoint, method: 'GET' } }).cases[0]
      ];
      const report = await runNegative({ version: 1, title: 'Exact negative-request matching', cases });
      assert.equal(report.cases.length, cases.length);
      for (const result of report.cases) {
        assertRejection(result, 'inconclusive', { matchedRequests: 0, status: undefined, rejectionMatched: false, feedback: 'fresh', unchanged: 'verified' });
        assert.ok(result.network.some(entry => entry.method === 'GET' && entry.status === 409), 'A nonmatching rejection response must actually arrive');
      }
    });
    await t.test('a permitted second local origin cannot satisfy the base-origin rejection contract', async () => {
      let requests = 0;
      const secondary = http.createServer((req, res) => {
        requests++;
        const url = new URL(req.url, 'http://localhost');
        const duplicate = url.pathname === negativeEndpoint && url.searchParams.get('name') === duplicateName;
        res.writeHead(duplicate ? 409 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': site.url }).end(JSON.stringify({ code: duplicate ? 'NAME_EXISTS' : 'NOT_FOUND', bodySecret: site.bodySecret }));
      });
      try {
        await new Promise(resolve => secondary.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${secondary.address().port}`;
        const plan = negativePlan('negative-other-origin', 'other-origin', { request: { path: negativeEndpoint, method: 'GET' } });
        plan.cases[0].steps[0].url += `&origin=${encodeURIComponent(origin)}`;
        const report = await runNegative(plan, { allowedOrigins: [origin] });
        assertRejection(report.cases[0], 'inconclusive', { matchedRequests: 0, rejectionMatched: false, feedback: 'fresh', unchanged: 'verified' });
        assert.equal(requests, 1, 'The permitted alternate local origin must really respond');
        assert.ok(report.cases[0].network.some(entry => entry.url === `${origin}${negativeEndpoint}` && entry.status === 409 && !entry.blocked));
      } finally {
        secondary.closeAllConnections();
        await new Promise(resolve => secondary.close(resolve));
      }
    });
    await t.test('a second matching request late in the window makes attribution inconclusive', async () => {
      const before = site.negativeRequests.length;
      const report = await runNegative(negativePlan('multiple-rejections', 'multiple'));
      const step = assertRejection(report.cases[0], 'inconclusive', { matchedRequests: 2, feedback: 'fresh', unchanged: 'verified' });
      assert.equal(site.negativeRequests.length - before, 2);
      assert.match(step.message, /multiple|more than one|ambig|attribut|two|2/i);
    });
    await t.test('an unrelated unauthorized request is blocked even after otherwise valid rejection feedback', async () => {
      const report = await runNegative(negativePlan('negative-policy-block', 'policy-late'));
      const step = assertRejection(report.cases[0], 'blocked', { constraint: 'unique', via: 'response', matchedRequests: 1 });
      assert.match(step.message, /policy|scope|unauthoriz|block/i);
      assert.ok(report.cases[0].network.some(entry => entry.url === `${site.url}/danger` && entry.method === 'POST' && entry.blocked));
      assert.equal(site.writes(), 0);
    });
    await t.test('a false unchanged precondition blocks before clicking or submitting', async () => {
      const before = site.negativeRequests.length;
      const report = await runNegative(negativePlan('negative-precondition', 'healthy', { unchanged: [{ kind: 'count', selector: '#negative-list li', equals: 2 }] }));
      const step = assertRejection(report.cases[0], 'blocked', { matchedRequests: 0, rejectionMatched: false });
      assert.equal(site.negativeRequests.length, before, 'A failed state prerequisite must prevent the write');
      assert.match(step.message, /precondition|prerequisite|before|state|unchanged/i);
    });
    await t.test('an inferred negative expectation cannot produce a passed case or run', async () => {
      const plan = negativePlan('inferred-rejection', 'healthy');
      plan.cases[0].source = { kind: 'inferred', reference: 'An unconfirmed duplicate-name assumption' };
      const report = await runNegative(plan);
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assert.equal(report.cases[0].outcome, 'inconclusive');
      const observation = report.cases[0].steps.find(step => step.type === 'reject').rejection;
      assert.equal(observation?.rejectionMatched, true);
      assert.equal(observation.feedback, 'fresh');
      assert.equal(observation.unchanged, 'verified');
    });
    await t.test('invalid or unbounded feedback selectors block instead of silently passing', async () => {
      const scenarios = [
        ['invalid-feedback', 'healthy', '['],
        ['many-feedback', 'many-feedback', '.negative-feedback'],
        ['long-feedback', 'long-feedback', '#negative-error']
      ];
      const report = await runNegative({ version: 1, title: 'Bounded rejection feedback scans', cases: scenarios.map(([id, mode, selector]) => negativePlan(id, mode, { feedback: { selector, contains: duplicateFeedback } }).cases[0]) });
      assert.equal(report.cases.length, scenarios.length);
      for (const result of report.cases) {
        const step = assertRejection(result, 'blocked', { constraint: 'unique', via: 'response' });
        assert.match(step.message, /selector|feedback|text|limit|bound|scan|invalid|50|2000/i);
      }
    });
    await t.test('oversized or malformed JSON and aborted requests are blocked as unobservable', async () => {
      const modes = ['oversized', 'malformed', 'transport'];
      const report = await runNegative({ version: 1, title: 'Bounded rejection response observation', cases: modes.map(mode => negativePlan(`negative-${mode}`, mode).cases[0]) });
      assert.equal(report.cases.length, modes.length);
      for (const result of report.cases) {
        const step = assertRejection(result, 'blocked', { constraint: 'unique', via: 'response', matchedRequests: 1, rejectionMatched: false });
        assert.match(step.message, /JSON|body|size|limit|64|response|observ|transport|network|load|fail/i);
      }
    });
    await t.test('remounting a stale client error cannot manufacture a validation result', async () => {
      const before = site.negativeRequests.length;
      const report = await runNegative(negativePlan('remounted-client-feedback', 'remount-client-feedback', { rejection: { via: 'client' } }));
      assertRejection(report.cases[0], 'inconclusive', { matchedRequests: 0, rejectionMatched: false, feedback: 'preexisting', unchanged: 'verified' });
      assert.equal(site.negativeRequests.length, before);
    });
    await t.test('matching submissions reached through redirects are counted but never silently accepted', async () => {
      const scenarios = [
        ['redirect-client', { rejection: { via: 'client' } }, 'failed', 1],
        ['redirect-response', {}, 'blocked', 1],
        ['redirect-extra', {}, 'inconclusive', 2]
      ];
      const report = await runNegative({ version: 1, title: 'Redirected negative submissions', cases: scenarios.map(([mode, overrides]) => negativePlan(mode, mode, overrides).cases[0]) }, {
        allowedWrites: [...config.allowedWrites, { method: 'POST', path: negativeEndpoint }, { method: 'POST', path: negativeRedirect }]
      });
      for (const [index, [, , outcome, matchedRequests]] of scenarios.entries()) {
        assertRejection(report.cases[index], outcome, { matchedRequests, rejectionMatched: false, feedback: 'fresh', unchanged: 'verified' });
      }
    });
    await t.test('a document lost in the final observation interval cannot pass with cached feedback', async sub => {
      const original = BrowserPage.prototype.probe;
      let began = 0, replaced = false;
      sub.mock.method(BrowserPage.prototype, 'probe', async function(input, ...args) {
        const result = await original.call(this, input, ...args);
        if (input.op === 'feedback-start') began = Date.now();
        if (input.op === 'feedback-read' && result.fresh && !replaced) {
          replaced = true;
          await new Promise(resolve => setTimeout(resolve, Math.max(0, began + config.browser.timeoutMs - 20 - Date.now())));
          await this.goto(`${site.url}/negative-form?mode=no-action`);
        }
        return result;
      });
      const report = await runNegative(negativePlan('final-observer-gap', 'healthy'));
      assert.equal(replaced, true);
      const step = assertRejection(report.cases[0], 'blocked', { matchedRequests: 1 });
      assert.match(step.message, /feedback|observ|navigation|lost/i);
    });
    await t.test('cancelling an armed negative submission closes its browser and observers', async () => {
      const configuredEngine = new TestEngine(configSchema.parse({ ...config, allowedWrites: [...config.allowedWrites, { method: 'POST', path: negativeEndpoint }] }), path.join(temporary, 'runs'));
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      const listen = req => { if (new URL(req.url, site.url).pathname === negativeEndpoint && req.method === 'POST') markStarted(); };
      site.server.on('request', listen);
      try {
        const job = configuredEngine.start(negativePlan('cancel-rejection', 'transport'));
        const done = configuredEngine.wait(job.id);
        await Promise.race([started, done.then(() => { throw new Error('Negative run ended without submitting'); })]);
        configuredEngine.cancel(job.id);
        const report = await done;
        assert.equal(report.outcome, 'cancelled', JSON.stringify(report));
        assert.deepEqual(report.cleanup, { browserClosed: true, temporaryProfilesRemoved: true });
      } finally { site.server.off('request', listen); await configuredEngine.close(); }
    });
    await t.test('click instruction success cannot hide a no-op', async () => {
      const report = await run(single('no-op', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#noop', expect: { kind: 'text', selector: '#result', contains: 'Saved' } }]));
      assert.equal(report.outcome, 'failed', JSON.stringify(report));
    });
    await t.test('covered control is not force-clicked', async () => {
      const report = await run(single('covered', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#covered', expect: { kind: 'text', selector: '#result', contains: 'Saved' } }]));
      assert.equal(report.outcome, 'blocked', JSON.stringify(report));
    });
    await t.test('wrapped link uses a rendered fragment rather than the gap between lines', async () => {
      const report = await run(single('wrapped-link', [{ type: 'navigate', url: '/wrapped-link' }, { type: 'click', selector: '#wrapped', expect: { kind: 'url', includes: '#done' } }, { type: 'layout' }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      assert.equal(report.cases[0].findings.length, 0);
    });
    await t.test('covered wrapped link cannot bypass the hit test through another fragment', async () => {
      const report = await run(single('wrapped-link-covered', [{ type: 'navigate', url: '/wrapped-link-covered' }, { type: 'click', selector: '#wrapped', expect: { kind: 'url', includes: '#done' } }]));
      assert.equal(report.outcome, 'blocked', JSON.stringify(report));
    });
    await t.test('responsive overflow is a visible candidate, not a silent pass', async () => {
      const report = await run(single('narrow', [{ type: 'navigate', url: '/narrow' }, { type: 'resize', width: 390, height: 844 }, { type: 'layout' }]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assert.ok(report.cases[0].findings.length);
    });
    await t.test('unapproved write does not reach the server', async () => {
      const report = await run(single('scope', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#write', expect: { kind: 'network', path: '/danger', method: 'POST', status: 200 } }]));
      assert.equal(site.writes(), 0);
      assert.equal(report.outcome, 'blocked', JSON.stringify(report));
      assert.ok(report.cases[0].network.some(entry => entry.blocked));
    });
    await t.test('window.open is an adapter policy block, not a product failure', async () => {
      const report = await run(single('popup-policy', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#popup', expect: { kind: 'network', path: '/app', method: 'GET', status: 200 } }]));
      assert.equal(report.outcome, 'blocked', JSON.stringify(report));
      assert.equal(report.cases[0].outcome, 'blocked');
      assert.deepEqual(report.cases[0].steps.map(step => step.outcome), ['passed', 'blocked']);
      assert.match(report.cases[0].steps[1].message, /Network safety policy blocked/);
      assert.ok(report.cases[0].network.some(entry => entry.blocked === true && entry.method === 'UNSUPPORTED' && /window\.open is disabled by this execution adapter/.test(entry.error ?? '')));
      assert.ok(report.limitations.some(message => /window\.open/.test(message) && /cannot be judged as a product failure/.test(message)));
    });
    await t.test('password inputs reject literal plan values', async () => {
      const report = await run(single('literal-password', [{ type: 'navigate', url: '/app' }, { type: 'fill', selector: '#private', value: 'fixture-literal-only' }]));
      assert.equal(report.outcome, 'blocked', JSON.stringify(report));
      assert.deepEqual(report.cases[0].steps.map(step => step.outcome), ['passed', 'blocked']);
      assert.match(report.cases[0].steps[1].message, /Password inputs require an authorized environment-variable value, not a literal plan value/);
    });
    await t.test('password inputs accept explicitly authorized environment values', async () => {
      const envName = 'TESTPLORE_FIXTURE_PRIVATE_VALUE';
      const previous = process.env[envName];
      const value = `fixture-only-${randomUUID()}`;
      let authorizedEngine;
      try {
        process.env[envName] = value;
        authorizedEngine = new TestEngine(configSchema.parse({ ...config, valueEnvs: [envName] }), path.join(temporary, 'runs'));
        const job = authorizedEngine.start(single('environment-password', [
          { type: 'navigate', url: '/app' },
          { type: 'fill', selector: '#private', valueEnv: envName },
          { type: 'assert', expect: { kind: 'value', selector: '#private', equals: value } }
        ]));
        const report = await authorizedEngine.wait(job.id);
        assert.equal(report.outcome, 'passed', JSON.stringify(report));
        const saved = await readFile(path.join(temporary, 'runs', report.id, 'report.json'), 'utf8');
        assert.ok(!saved.includes(value), 'The test-only environment value must not leak into the report');
      } finally {
        try { await authorizedEngine?.close(); }
        finally { if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous; }
      }
    });
    await t.test('a pre-existing expected result does not prove an action had an effect', async () => {
      const report = await run(single('pre-existing', [{ type: 'navigate', url: '/app' }, { type: 'click', selector: '#noop', expect: { kind: 'visible', selector: '#ready' } }]));
      assert.equal(report.outcome, 'inconclusive');
      assert.equal(report.coverage.unverifiedActions, 1);
    });
    await t.test('cancellation closes owned browser and removes profile', async () => {
      const job = engine.start(single('cancel', [{ type: 'navigate', url: '/app' }, { type: 'assert', expect: { kind: 'visible', selector: '#never' } }]));
      engine.cancel(job.id);
      const report = await engine.wait(job.id);
      assert.equal(report.outcome, 'cancelled', JSON.stringify(report));
      assert.equal(report.cleanup.temporaryProfilesRemoved, true);
    });
    await t.test('MCP stdio is usable without a Qoder host', async () => {
      const configPath = path.join(temporary, 'project.json');
      await writeFile(configPath, JSON.stringify({ ...config, allowedWrites: [...config.allowedWrites, { method: 'POST', path: negativeEndpoint }] }));
      const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'mcp', '--config', configPath] });
      const client = new Client({ name: 'portable-test-client', version: '1.0.0' });
      try {
        await client.connect(transport);
        assert.deepEqual(client.getServerVersion(), { name: 'testplore', version: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version });
        const tools = await client.listTools();
        assert.ok(tools.tools.some(tool => tool.name === 'start_test_run'));
        const description = await client.callTool({ name: 'describe_project', arguments: {} });
        assert.equal(description.isError, undefined);
        const described = JSON.parse(description.content[0].text);
        assert.equal(described.name, 'fixture');
        assert.ok(described.stepKinds.includes('reject'));
        for (const kind of ['wait', 'link']) assert.ok(described.stepKinds.includes(kind));
        for (const kind of ['nonempty', 'attribute', 'in-viewport']) assert.ok(described.assertionKinds.includes(kind));
        assert.ok(described.layoutFindingKinds.includes('table-action-overflow'));
        assert.match(described.coverageGuidance.forms, /optional.*Dates/s);
        const coveragePlan = await client.callTool({ name: 'create_test_plan', arguments: { plan: single('coverage-plan', [
          { type: 'fill', selector: '#expiry', value: '2000-01-01T00:00' },
          { type: 'link', selector: '#details', expectedStatus: 200 },
          { type: 'wait', expect: { kind: 'text', selector: '#job', contains: 'Completed' }, timeoutMs: 1000 }
        ]) } });
        assert.equal(coveragePlan.isError, undefined);
        const coverageWarnings = JSON.parse(coveragePlan.content[0].text).warnings;
        assert.ok(coverageWarnings.some(message => /date-like/.test(message)));
        assert.ok(coverageWarnings.some(message => /soft 404/.test(message)));
        assert.ok(coverageWarnings.some(message => /completion deadline/.test(message)));
        const before = site.negativeRequests.length;
        const planned = await client.callTool({ name: 'create_test_plan', arguments: { plan: single('mcp-negative', [rejectStep({ unchanged: [] })]) } });
        assert.equal(planned.isError, undefined, JSON.stringify(planned));
        const checked = JSON.parse(planned.content[0].text);
        assert.equal(checked.valid, true);
        assert.ok(checked.warnings.some(message => /write|authoriz/.test(message)));
        assert.ok(checked.warnings.some(message => /unchanged/.test(message)));
        assert.equal(site.negativeRequests.length, before, 'Planning must not submit the negative form');
        const invalid = await client.callTool({ name: 'create_test_plan', arguments: { plan: single('external', [{ type: 'navigate', url: 'https://outside.invalid' }]) } });
        assert.equal(invalid.isError, true);
      } finally { await client.close(); await transport.close(); }
    });
    await t.test('zero-width table cells with painted overflowing text produce candidate evidence', async () => {
      const report = await run(single('collapsed-cell', [{ type: 'navigate', url: '/layout-collapsed' }, { type: 'layout' }]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assert.deepEqual(report.cases[0].steps.map(step => step.outcome), ['passed', 'inconclusive']);
      const snapshot = await snapshotFor(report, 1);
      assertCandidateEvidence(snapshot);
      const collapsed = snapshot.findings.find(finding => finding.kind === 'collapsed-table-cell' && finding.selector === '#collapsed-header');
      assert.ok(collapsed, JSON.stringify(snapshot.findings));
      assert.ok(collapsed.rect && collapsed.rect.width <= 0.5 && collapsed.rect.height > 0, JSON.stringify(collapsed));
      assert.deepEqual(snapshot.viewport, { width: 1000, height: 800 });
      assert.deepEqual(snapshot.scroll, { x: 0, y: 0 });
      assert.deepEqual(snapshot.layoutRules, []);
      assert.equal(stepHasScreenshot(report, 1), true, 'Candidate evidence needs a screenshot even in failure-only mode');
    });
    await t.test('transparent sticky action-column text overlapping another header is detected', async () => {
      const report = await run(single('transparent-sticky', [{ type: 'navigate', url: '/layout-sticky' }, { type: 'layout' }]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      const snapshot = await snapshotFor(report, 1);
      assertCandidateEvidence(snapshot);
      const overlap = snapshot.findings.find(finding => finding.kind === 'text-overlap' && [finding.selector, finding.relatedSelector].includes('#action-header') && [finding.selector, finding.relatedSelector].includes('#revenue-header'));
      assert.ok(overlap, JSON.stringify(snapshot.findings));
      assert.deepEqual(new Set([overlap.selector, overlap.relatedSelector]), new Set(['#action-header', '#revenue-header']));
      assert.ok(overlap.rect && overlap.relatedRect, JSON.stringify(overlap));
      const first = overlap.rect, second = overlap.relatedRect;
      assert.ok(Math.min(first.x + first.width, second.x + second.width) > Math.max(first.x, second.x));
      assert.ok(Math.min(first.y + first.height, second.y + second.height) > Math.max(first.y, second.y));
      assert.deepEqual(snapshot.scroll, { x: 0, y: 180 });
      assert.equal(stepHasScreenshot(report, 1), true);
    });
    await t.test('an opaque sticky action column covering underlying text is not text overlap', async () => {
      const report = await run(single('opaque-sticky', [{ type: 'navigate', url: '/layout-sticky?cover=opaque' }, { type: 'layout' }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      const snapshot = await snapshotFor(report, 1);
      assert.equal(snapshot.layoutComplete, true);
      assert.deepEqual(snapshot.findings, []);
    });
    await t.test('ellipsis and scroll-container clipping do not create painted text collisions', async () => {
      const report = await run(single('clipped-copy', [{ type: 'navigate', url: '/layout-clipping' }, { type: 'layout' }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      const snapshot = await snapshotFor(report, 1);
      assert.equal(snapshot.layoutComplete, true);
      assert.deepEqual(snapshot.findings, []);
    });
    await t.test('normal wrapped and nested inline text is not an overlapping text defect', async () => {
      const report = await run(single('inline-copy', [{ type: 'navigate', url: '/layout-inline' }, { type: 'layout' }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      const snapshot = await snapshotFor(report, 1);
      assert.equal(snapshot.layoutComplete, true);
      assert.deepEqual(snapshot.findings, []);
    });
    await t.test('hidden elements and ignored subtrees cannot contribute geometry candidates', async () => {
      const steps = [{ type: 'navigate', url: '/layout-hidden-ignored' }, { type: 'layout' }];
      const baseline = await run(single('unignored-layout', steps));
      assert.equal(baseline.outcome, 'inconclusive', JSON.stringify(baseline));
      assert.ok(baseline.cases[0].findings.some(finding => finding.kind === 'collapsed-table-cell' && finding.selector === '#ignored-collapsed'));
      const report = await runWithConfig(single('ignored-layout', steps), { layout: { ...config.layout, ignoreSelectors: ['#ignored-layout'] } });
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      const snapshot = await snapshotFor(report, 1);
      assert.equal(snapshot.layoutComplete, true);
      assert.deepEqual(snapshot.findings, []);
    });
    await t.test('same-row rules match aligned title and action with exactly one visible target', async () => {
      const rules = [sameRow, { ...sameRow, second: '.toolbar-action' }];
      const report = await run(single('aligned-toolbar', [{ type: 'navigate', url: '/layout-toolbar' }, { type: 'layout', rules }]));
      assert.equal(report.outcome, 'passed', JSON.stringify(report));
      const snapshot = await snapshotFor(report, 1);
      assert.equal(snapshot.layoutComplete, true);
      assert.deepEqual(snapshot.findings, []);
      assert.deepEqual(snapshot.layoutRules, rules.map(rule => ({ ...rule, outcome: 'matched' })));
    });
    await t.test('stacked title and action are candidates only when a same-row rule is explicit', async () => {
      const report = await run(single('stacked-toolbar', [{ type: 'navigate', url: '/layout-toolbar?mode=stacked' }, { type: 'layout' }, { type: 'layout', rules: [sameRow] }]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assert.deepEqual(report.cases[0].steps.map(step => step.outcome), ['passed', 'passed', 'inconclusive']);
      const plain = await snapshotFor(report, 1);
      assert.equal(plain.layoutComplete, true);
      assert.deepEqual(plain.findings, []);
      assert.deepEqual(plain.layoutRules, []);
      const explicit = await snapshotFor(report, 2);
      assertCandidateEvidence(explicit);
      assert.deepEqual(explicit.layoutRules, [{ ...sameRow, outcome: 'mismatch' }]);
      const mismatch = explicit.findings.find(finding => finding.kind === 'alignment-mismatch');
      assert.ok(mismatch, JSON.stringify(explicit.findings));
      assert.deepEqual(new Set([mismatch.selector, mismatch.relatedSelector]), new Set(['#title', '#action']));
      assert.ok(mismatch.rect && mismatch.relatedRect, JSON.stringify(mismatch));
      assert.equal(stepHasScreenshot(report, 2), true);
    });
    await t.test('same-row breakpoint bounds are inclusive and outside widths record skips', async () => {
      const widths = [639, 640, 800, 801];
      const rule = { ...sameRow, minWidth: 640, maxWidth: 800 };
      const report = await run(single('breakpoint-toolbar', [{ type: 'navigate', url: '/layout-toolbar?mode=stacked' }, ...widths.flatMap(width => [{ type: 'resize', width, height: 800 }, { type: 'layout', rules: [rule] }])]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      for (const [index, width] of widths.entries()) {
        const stepIndex = 2 + index * 2;
        const applicable = width >= 640 && width <= 800;
        const snapshot = await snapshotFor(report, stepIndex);
        assert.deepEqual(snapshot.viewport, { width, height: 800 });
        assert.equal(snapshot.layoutComplete, true);
        assert.deepEqual(snapshot.layoutRules, [{ ...sameRow, outcome: applicable ? 'mismatch' : 'outside-breakpoint' }]);
        assert.equal(report.cases[0].steps[stepIndex].outcome, applicable ? 'inconclusive' : 'passed');
        if (applicable) {
          assertCandidateEvidence(snapshot);
          assert.ok(snapshot.findings.some(finding => finding.kind === 'alignment-mismatch'));
        } else assert.deepEqual(snapshot.findings, []);
      }
    });
    await t.test('applicable rules block invalid, missing, ambiguous and hidden selectors', async () => {
      const selectors = [
        ['missing-rule-target', '#missing', '#action'],
        ['invalid-rule-selector', '#title', '['],
        ['ambiguous-rule-target', '#title, #action', '#action'],
        ['hidden-rule-target', '#title', '#hidden-action']
      ];
      const cases = selectors.map(([id, first, second]) => single(id, [{ type: 'navigate', url: '/layout-toolbar' }, { type: 'layout', rules: [{ kind: 'same-row', first, second }] }]).cases[0]);
      const report = await run({ version: 1, title: 'Unresolvable explicit layout rules', cases });
      assert.equal(report.outcome, 'blocked', JSON.stringify(report));
      assert.equal(report.cases.length, selectors.length);
      for (const result of report.cases) {
        assert.equal(result.outcome, 'blocked', JSON.stringify(result));
        assert.deepEqual(result.steps.map(step => step.outcome), ['passed', 'blocked']);
      }
    });
    await t.test('coverage and candidate evidence use actual resized viewports and scroll positions', async () => {
      const report = await run(single('resized-layout-evidence', [
        { type: 'navigate', url: '/layout-sticky' }, { type: 'inspect' }, { type: 'layout' },
        { type: 'resize', width: 390, height: 844 }, { type: 'inspect' }, { type: 'layout' }
      ]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      const pages = report.coverage.pages.filter(entry => entry.url === `${site.url}/layout-sticky` && entry.role === 'tester');
      assert.deepEqual(pages.map(({ width, height }) => ({ width, height })).sort((a, b) => a.width - b.width), [{ width: 390, height: 844 }, { width: 1000, height: 800 }]);
      for (const entry of pages) {
        assert.ok(entry.inspections >= 1, JSON.stringify(entry));
        assert.equal(entry.layoutChecks, 1, JSON.stringify(entry));
      }
      for (const [stepIndex, viewport] of [[1, { width: 1000, height: 800 }], [2, { width: 1000, height: 800 }], [4, { width: 390, height: 844 }], [5, { width: 390, height: 844 }]]) {
        const snapshot = await snapshotFor(report, stepIndex);
        assertCandidateEvidence(snapshot);
        assert.deepEqual(snapshot.viewport, viewport);
        assert.deepEqual(snapshot.scroll, { x: 0, y: 180 });
      }
      assert.equal(stepHasScreenshot(report, 2), true);
      assert.equal(stepHasScreenshot(report, 5), true);
    });
    await t.test('candidate screenshots respect the explicit screenshots none setting', async () => {
      const report = await runWithConfig(single('no-candidate-screenshots', [{ type: 'navigate', url: '/layout-collapsed' }, { type: 'layout' }]), { artifacts: { ...config.artifacts, screenshots: 'none' } });
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assertCandidateEvidence(await snapshotFor(report, 1));
      assert.ok(report.cases[0].findings.some(finding => finding.kind === 'collapsed-table-cell'));
      assert.equal(report.artifacts.some(artifact => artifact.kind === 'screenshot'), false);
    });
    await t.test('bounded stabilization waits for a finite responsive transition and records final geometry', async () => {
      const report = await run(single('finite-layout-transition', [
        { type: 'navigate', url: '/layout-transition' }, { type: 'layout', rules: [sameRow] },
        { type: 'resize', width: 640, height: 800 }, { type: 'layout', rules: [sameRow] }
      ]));
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assert.deepEqual(report.cases[0].steps.map(step => step.outcome), ['passed', 'passed', 'passed', 'inconclusive']);
      const before = await snapshotFor(report, 1), after = await snapshotFor(report, 3);
      assert.deepEqual(before.layoutRules, [{ ...sameRow, outcome: 'matched' }]);
      assertCandidateEvidence(after);
      assert.deepEqual(after.layoutRules, [{ ...sameRow, outcome: 'mismatch' }]);
      const initialAction = before.controls.find(control => control.selector === '#action');
      const finalAction = after.controls.find(control => control.selector === '#action');
      assert.ok(initialAction && finalAction);
      assert.ok(Math.abs(finalAction.rect.y - initialAction.rect.y - 96) <= 0.5, `Expected completed 96px transition: ${JSON.stringify({ before: initialAction.rect, after: finalAction.rect })}`);
      assert.deepEqual(after.viewport, { width: 640, height: 800 });
    });
    await t.test('unstable or truncated layout scans are inconclusive rather than silent passes', async () => {
      const cases = [
        single('unstable-layout', [{ type: 'navigate', url: '/layout-transition?mode=infinite' }, { type: 'layout' }, { type: 'resize', width: 640, height: 800 }, { type: 'layout' }]).cases[0],
        single('incomplete-layout', [{ type: 'navigate', url: '/layout-incomplete' }, { type: 'layout' }]).cases[0]
      ];
      const report = await run({ version: 1, title: 'Bounded layout scans', cases });
      assert.equal(report.outcome, 'inconclusive', JSON.stringify(report));
      assert.equal(report.cases.length, 2);
      for (const [caseIndex, stepIndex] of [[0, 3], [1, 1]]) {
        assert.equal(report.cases[caseIndex].outcome, 'inconclusive', JSON.stringify(report.cases[caseIndex]));
        assert.equal(report.cases[caseIndex].steps[stepIndex].outcome, 'inconclusive');
        const snapshot = await snapshotFor(report, stepIndex, caseIndex);
        assert.equal(snapshot.layoutComplete, false, JSON.stringify(snapshot));
      }
    });
  } finally {
    await engine.close();
    // Also close any held response if a regression prevented the release click.
    site.server.closeAllConnections();
    await new Promise(resolve => site.server.close(resolve));
    delete process.env.TESTPLORE_FIXTURE_USER; delete process.env.TESTPLORE_FIXTURE_PASSWORD;
    await rm(temporary, { recursive: true, force: true });
  }
});
