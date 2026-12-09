import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertionSchema, configSchema, planSchema } from '../dist/contracts.js';
import { TestEngine } from '../dist/engine.js';
import { BrowserPage, findBrowser } from '../dist/browser.js';

const source = { kind: 'regression', reference: 'Owned local simulations, not evidence about a real business server' };
const testCase = (id, steps, viewports = ['desktop']) => ({ id, title: id, source, viewports, steps });
const plan = (title, cases) => ({ version: 1, title, cases });
const single = (id, steps, viewports) => plan(id, [testCase(id, steps, viewports)]);
const navigate = url => ({ type: 'navigate', url });
const expect = assertion => ({ type: 'assert', expect: assertion });
const created = { kind: 'text', selector: '#result', contains: 'Created' };
const completed = { kind: 'text', selector: '#job-state', contains: 'Completed' };
const jobFailed = { kind: 'text', selector: '#job-error', contains: 'Failed' };
const nonOverlap = { kind: 'non-overlap', first: '#title', second: '#create' };
const document = (body, style = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Local coverage fixture</title><style>body{margin:16px;font:16px sans-serif}button,input{padding:8px;margin:4px}${style}</style></head><body>${body}</body></html>`;

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  if (!server?.listening) return;
  const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closed;
}

async function fixture() {
  const requests = [], submissions = [], outsideRequests = [];
  // A fixed local validation clock makes the exact expiry boundary reproducible.
  const expiryBoundary = Date.now();
  const secondary = http.createServer((req, res) => {
    outsideRequests.push({ method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname });
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(document('<h1>Outside the authorized origin</h1>'));
  });
  let server;
  try {
    const outsideUrl = await listen(secondary);
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push({ method: req.method, path: url.pathname });
      res.setHeader('Cache-Control', 'no-store');
      if (['/api/coupon', '/api/code'].includes(url.pathname) && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        let data;
        try { data = JSON.parse(body || '{}'); }
        catch { res.writeHead(400).end(); return; }
        const hasExpiry = Boolean(data.expiresAt);
        const expired = hasExpiry && Date.parse(data.expiresAt) <= expiryBoundary;
        const timezoneError = url.pathname === '/api/coupon' && hasExpiry && !data.healthy;
        const rejected = url.pathname === '/api/code' && expired && data.healthy;
        const status = timezoneError ? 500 : rejected ? 422 : 201;
        submissions.push({ path: url.pathname, hasExpiry, expired, status });
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          code: timezoneError ? 'TIMEZONE_REQUIRED' : rejected ? 'EXPIRED' : 'CREATED',
          message: timezoneError ? 'Datetime values must have timezone information' : rejected ? 'Expiration must be in the future' : 'Created'
        }));
        return;
      }
      if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
      const destinations = {
        '/missing-model': [404, 'Model not found'], '/existing-model': [200, 'Model documentation'],
        '/soft-missing-model': [200, 'Model not found'], '/unauthenticated-model': [401, 'Sign in required'],
        '/forbidden-model': [403, 'Access denied']
      };
      if (destinations[url.pathname]) {
        const [status, title] = destinations[url.pathname];
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(document(`<h1 id="destination">${title}</h1>`));
        return;
      }
      const redirects = {
        '/redirect-missing': '/missing-model', '/redirect-existing': '/existing-model',
        '/redirect-external': `${outsideUrl}/unauthorized`, '/redirect-denied': '/denied-model'
      };
      if (redirects[url.pathname]) { res.writeHead(302, { Location: redirects[url.pathname] }).end(); return; }
      const healthy = url.searchParams.get('healthy') === '1';
      let html;
      if (url.pathname === '/coupon' || url.pathname === '/code') {
        const endpoint = url.pathname === '/coupon' ? '/api/coupon' : '/api/code';
        const native = url.searchParams.get('native');
        const inputType = ['date', 'datetime-local'].includes(native) ? native : 'text';
        html = document(`<h1 id="ready">Create</h1><label for="expiry">Optional expiration</label><input id="expiry" type="${inputType}"><button id="submit">Create</button><p id="result"></p><p id="error"></p><ul id="records"></ul><script>
          document.querySelector('#submit').onclick=async()=>{
            const response=await fetch('${endpoint}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expiresAt:document.querySelector('#expiry').value,healthy:${healthy}})});
            const data=await response.json();
            document.querySelector(response.ok?'#result':'#error').textContent=data.message;
            if(response.ok){const item=document.createElement('li');item.textContent='Created';document.querySelector('#records').append(item);}
          };
        </script>`);
      } else if (url.pathname === '/coupon-layout') {
        html = document('<h1 id="ready">Coupons</h1><div class="toolbar"><span id="title">Coupon management</span><button id="create">Create coupon</button><button id="hidden-create" hidden>Hidden action</button></div>',
          '.toolbar{display:flex;flex-wrap:wrap;gap:12px;align-items:center}.toolbar span{display:block;width:220px;height:40px;line-height:40px}.toolbar button{box-sizing:border-box;width:140px;height:40px;margin:0}' +
          (healthy ? '' : '@media(max-width:600px){.toolbar{position:relative}.toolbar #create{position:absolute;left:120px;top:0}}'));
      } else if (url.pathname === '/ranking') {
        const mode = url.searchParams.get('mode');
        let names = [healthy ? 'Fixture User' : ' \n\t '];
        if (mode === 'empty') names = [];
        if (mode === 'mixed') names = ['Fixture User', ' \n '];
        if (mode === 'two') names = ['Fixture User', 'Second User'];
        if (mode === 'placeholder') names = [' \n —\t '];
        if (mode === 'hidden-text') names = ['<span hidden>Hidden User</span>'];
        if (mode === 'invisible-text') names = ['<span style="visibility:hidden">Hidden User</span>'];
        if (mode === 'transparent-text') names = ['<span style="opacity:0">Hidden User</span>'];
        if (mode === 'hidden-target') names = ['Fixture User'];
        if (mode === 'many') names = Array(501).fill('Fixture User');
        if (mode === 'limit') names = Array(500).fill('Fixture User');
        if (mode === 'oversized-node') names = [' '.repeat(2001)];
        if (mode === 'hidden-node-budget') names = ['<span hidden>Hidden</span>'.repeat(10001)];
        const rows = names.map(name => `<tr><td class="username" ${mode === 'hidden-target' ? 'hidden' : ''}>${name}</td><td>123</td></tr>`).join('');
        html = document(`<h1 id="ready">Usage ranking</h1><table id="ranking"><tbody>${rows}</tbody></table>`, 'td{min-width:120px;height:28px}');
      } else if (url.pathname === '/experience') {
        const tag = healthy ? 'aside' : 'section';
        html = document(`<h1 id="ready">Image model experience</h1><button id="configure" aria-expanded="false" aria-controls="config-panel">Configure model</button><button id="secondary-configure" aria-expanded="false">Other model</button><${tag} id="config-panel" role="${healthy ? 'complementary' : 'dialog'}" aria-modal="${healthy ? 'false' : 'true'}" data-state="closed" hidden>Configuration</${tag}><script>
          document.querySelector('#configure').onclick=()=>{const panel=document.querySelector('#config-panel');panel.hidden=false;panel.setAttribute('data-state','open');document.querySelector('#configure').setAttribute('aria-expanded','true');};
        </script>`, healthy ? '#config-panel{position:fixed;right:0;top:100px;width:250px;height:500px;background:white}' : '#config-panel{position:fixed;top:200px;left:100px;width:400px;height:300px;background:white}');
      } else if (url.pathname === '/storage') {
        const below = url.searchParams.get('below') === '1', nested = url.searchParams.get('nested') === '1';
        html = document(`<h1 id="ready">Storage</h1>${nested ? '<div id="outer-scroll">' : ''}<div id="storage-scroll"><table><colgroup><col style="width:3440px"><col style="width:160px"></colgroup><tbody><tr><td class="name">${'long-storage-name-'.repeat(60)}</td><td class="actions"><button id="manage">Manage</button></td></tr></tbody></table>${nested ? '<div style="width:5000px;height:1px"></div>' : ''}</div>${nested ? '</div>' : ''}`,
          '#storage-scroll{width:100%;overflow-x:auto}table{border-collapse:collapse;table-layout:fixed;width:3600px}td{height:48px;white-space:nowrap}.name{overflow:hidden;text-overflow:ellipsis}' +
          (healthy ? '.actions{position:sticky;right:0;background:white;z-index:1}' : '') + (below ? '#storage-scroll{margin-top:1200px}' : '') +
          (nested ? '#storage-scroll{width:4000px}#outer-scroll{width:100%;overflow-x:auto}' : ''));
      } else if (url.pathname === '/training') {
        const failure = url.searchParams.get('failure') === '1';
        html = document(`<h1 id="ready">Training</h1><button id="start">Start</button><p id="job-state">Not started</p><p id="job-error"></p><script>
          document.querySelector('#start').onclick=()=>{
            document.querySelector('#job-state').textContent='Waiting to start';
            ${healthy || failure ? `setTimeout(()=>{${healthy ? "document.querySelector('#job-state').textContent='Completed';" : ''}${failure ? "document.querySelector('#job-error').textContent='Failed';" : ''}},1200);` : ''}
            ${url.searchParams.get('policy') === '1' ? "setTimeout(()=>fetch('/denied-model').catch(()=>document.querySelector('#job-error').textContent='Failed'),1200);" : ''}
          };
        </script>`);
      } else if (url.pathname === '/models') {
        const credentialUrl = `http://fixture@${req.headers.host}/credential-model`;
        html = document(`<h1 id="ready">Model plaza</h1>
          <a id="model-link" href="${healthy ? '/existing-model' : '/missing-model'}">Model details</a>
          <a id="redirect-link" href="/redirect-missing">Redirect to missing model</a>
          <a id="good-redirect-link" href="/redirect-existing">Redirect to existing model</a>
          <a id="soft-link" href="/soft-missing-model">Soft missing model</a>
          <a id="unauthenticated-link" href="/unauthenticated-model">Authentication required</a>
          <a id="forbidden-link" href="/forbidden-model">Permission required</a>
          <a id="external-link" href="${outsideUrl}/unauthorized">Outside scope</a>
          <a id="cross-redirect-link" href="/redirect-external">Cross-origin redirect</a>
          <a id="denied-redirect-link" href="/redirect-denied">Denied path redirect</a>
          <a id="download-link" href="/download" download>Download</a>
          <a id="javascript-link" href="javascript:fetch('/javascript-hit')">Script link</a>
          <a id="hash-link" href="#ready">Same document</a>
          <a id="credential-link" href="${credentialUrl}">Embedded user information</a>
          <a id="handler-link" href="/existing-model" target="_blank" onclick="fetch('/handler-hit');return false">Destination, not click-handler verification</a>
          <a id="hidden-link" href="/existing-model" hidden>Hidden link</a>
          <a id="no-href">No destination</a><button id="not-anchor">Not an anchor</button>
          <a class="ambiguous-link" href="/existing-model">First</a><a class="ambiguous-link" href="/missing-model">Second</a>`, 'a{display:block;margin:4px}a[hidden]{display:none}');
      } else if (url.pathname === '/hidden-text') {
        html = document('<h1 id="ready">Viewport safety</h1><button id="fully-visible">Visible action</button><div id="covered">Visible text</div><div id="cover">Overlay</div><div id="clip-region"><button id="clipped">Clipped action</button></div><button id="offscreen">Below the current viewport</button>',
          '#covered,#cover{position:absolute;top:180px;left:30px;width:200px;height:40px}#cover{background:white;z-index:10}#clip-region{position:absolute;left:30px;top:260px;width:120px;height:50px;overflow:hidden}#clipped{width:220px;height:40px;margin:0}#offscreen{position:absolute;top:1600px;left:30px}');
      } else {
        res.writeHead(404, { 'Content-Type': 'text/html' }).end(document('<h1>Unexpected fixture request</h1>'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    });
    const url = await listen(server);
    return {
      url, outsideUrl, expiryBoundary, requests, submissions, outsideRequests,
      close: async () => { try { await closeServer(server); } finally { await closeServer(secondary); } }
    };
  } catch (error) {
    try { await closeServer(server); } finally { await closeServer(secondary); }
    throw error;
  }
}

const negativeExpiry = () => ({
  type: 'reject', constraint: 'range', selector: '#submit',
  request: { path: '/api/code', method: 'POST' },
  rejection: { via: 'response', statuses: [422], jsonChecks: [{ path: 'code', equals: 'EXPIRED' }] },
  feedback: { selector: '#error', contains: 'Expiration must be in the future' },
  unchanged: [{ kind: 'count', selector: '#records li', equals: 0 }]
});
const startJob = url => [navigate(url), { type: 'click', selector: '#start', expect: { kind: 'text', selector: '#job-state', contains: 'Waiting to start' } }];
const assertOutcome = (result, outcome) => assert.equal(result.outcome, outcome, `${result.id ?? result.type}: unexpected outcome`);
const assertSteps = (result, outcomes) => assert.deepEqual(result.steps.map(step => step.outcome), outcomes, `${result.id}: unexpected step outcomes`);

test('owned coverage regressions use explicit contracts and never contact remote sites', { timeout: 600000 }, async t => {
  let temporary, site, engine;
  try {
    await t.test('new contracts retain bounded defaults and reject unsupported assertions', () => {
      assert.deepEqual(assertionSchema.parse({ kind: 'nonempty', selector: '.username' }), { kind: 'nonempty', selector: '.username', minCount: 1, rejectTexts: [] });
      assert.deepEqual(assertionSchema.parse({ kind: 'in-viewport', selector: '#manage' }), { kind: 'in-viewport', selector: '#manage', tolerance: 1 });
      const parseStep = step => planSchema.parse(single('schema', [step])).cases[0].steps[0];
      assert.equal(parseStep({ type: 'layout', rules: [nonOverlap] }).rules[0].tolerance, 8);
      assert.deepEqual(parseStep({ type: 'wait', expect: completed, timeoutMs: 1000 }), { type: 'wait', expect: completed, timeoutMs: 1000, intervalMs: 500, timeoutOutcome: 'inconclusive' });
      for (const minCount of [0, 501]) assert.throws(() => assertionSchema.parse({ kind: 'nonempty', selector: '.username', minCount }));
      assert.throws(() => assertionSchema.parse({ kind: 'attribute', selector: '#configure', name: 'onclick', equals: '' }));
      const network = { kind: 'network', path: '/api/code', method: 'GET', status: 200 };
      for (const overrides of [{ expect: network }, { failure: network }, { timeoutMs: 99 }, { timeoutMs: 300001 }, { intervalMs: 99 }, { intervalMs: 5001 }]) {
        assert.throws(() => parseStep({ type: 'wait', expect: completed, timeoutMs: 1000, ...overrides }));
      }
      for (const expectedStatus of [199, 600]) assert.throws(() => parseStep({ type: 'link', selector: '#model-link', expectedStatus }));
      assert.throws(() => parseStep({ type: 'layout', rules: [{ ...nonOverlap, minWidth: 800, maxWidth: 640 }] }));
    });

    assert.ok(await findBrowser(), 'A local Chromium-based browser is required for coverage regression tests');
    temporary = await mkdtemp(path.join(tmpdir(), 'testplore-coverage-'));
    site = await fixture();
    const runRoot = path.join(temporary, 'runs');
    const config = configSchema.parse({
      version: 1, name: 'owned-coverage-fixture', baseUrl: site.url,
      browser: { timeoutMs: 2500 },
      allowedWrites: [{ method: 'POST', path: '/api/coupon' }, { method: 'POST', path: '/api/code' }],
      deniedPaths: ['/denied-model'],
      viewports: [{ name: 'desktop', width: 1440, height: 900 }, { name: 'wide', width: 2560, height: 900 }, { name: 'narrow', width: 390, height: 844 }],
      artifacts: { screenshots: 'none', maxSnapshots: 100 }
    });
    engine = new TestEngine(config, runRoot);
    const requestCount = pathname => site.requests.filter(request => request.path === pathname).length;
    const assertScope = () => {
      assert.equal(site.outsideRequests.length, 0, 'The second local origin must receive no requests');
      for (const pathname of ['/denied-model', '/download', '/credential-model', '/javascript-hit', '/handler-hit']) {
        assert.equal(requestCount(pathname), 0, `A forbidden fixture destination was reached: ${pathname}`);
      }
      assert.ok(site.requests.every(request => ['GET', 'HEAD'].includes(request.method) || (request.method === 'POST' && ['/api/coupon', '/api/code'].includes(request.path))), 'Only the two explicitly authorized fixture writes may execute');
    };
    const checkCleanup = async report => {
      assert.deepEqual(report.cleanup, { browserClosed: true, temporaryProfilesRemoved: true }, 'Owned browser and profile cleanup must complete');
      assert.equal((await readdir(path.join(runRoot, report.id))).includes('profiles'), false, 'No owned browser profile may remain');
      assertScope();
    };
    const run = async input => {
      const job = engine.start(input);
      const report = await engine.wait(job.id);
      await checkCleanup(report);
      assert.equal(report.cases.length, job.plannedCases, 'Every planned fixture case must execute');
      return report;
    };
    const snapshotFor = async (report, caseIndex, stepIndex) => {
      const step = report.cases[caseIndex].steps[stepIndex];
      const artifact = report.artifacts.find(item => item.kind === 'snapshot' && step.artifacts.includes(item.id));
      assert.ok(artifact, 'The layout or inspection step must save its snapshot');
      return JSON.parse(await readFile(path.join(runRoot, report.id, artifact.path), 'utf8'));
    };

    await t.test('optional coupon expiry covers omitted, timezone-error and healthy dated branches', async () => {
      const future = new Date(Date.now() + 86400000).toISOString();
      const before = site.submissions.length;
      const cases = [
        testCase('coupon-no-date', [navigate('/coupon?healthy=1'), { type: 'click', selector: '#submit', expect: created }, expect({ kind: 'count', selector: '#records li', equals: 1 })]),
        testCase('coupon-timezone-error', [navigate('/coupon'), { type: 'fill', selector: '#expiry', value: future }, { type: 'click', selector: '#submit', expect: created }]),
        testCase('coupon-with-date', [navigate('/coupon?healthy=1'), { type: 'fill', selector: '#expiry', value: future }, { type: 'click', selector: '#submit', expect: created }, expect({ kind: 'count', selector: '#records li', equals: 1 })])
      ];
      const report = await run(plan('Optional date branches', cases));
      assertOutcome(report, 'failed');
      assertSteps(report.cases[0], ['passed', 'passed', 'passed']);
      assertSteps(report.cases[1], ['passed', 'passed', 'failed']);
      assertSteps(report.cases[2], ['passed', 'passed', 'passed', 'passed']);
      assert.deepEqual(report.cases.map(result => result.outcome), ['passed', 'failed', 'passed']);
      assert.deepEqual(site.submissions.slice(before).map(({ hasExpiry, status }) => ({ hasExpiry, status })), [{ hasExpiry: false, status: 201 }, { hasExpiry: true, status: 500 }, { hasExpiry: true, status: 201 }]);
    });

    await t.test('native date and datetime-local remain blocked before any submission', async () => {
      const before = site.submissions.length;
      const future = new Date(Date.now() + 86400000).toISOString();
      const report = await run(plan('Unsupported native date controls', ['date', 'datetime-local'].map(type => testCase(`native-${type}`, [
        navigate(`/coupon?healthy=1&native=${type}`), { type: 'fill', selector: '#expiry', value: type === 'date' ? future.slice(0, 10) : future.slice(0, 16) }, { type: 'click', selector: '#submit', expect: created }
      ]))));
      for (const result of report.cases) { assertOutcome(result, 'blocked'); assertSteps(result, ['passed', 'blocked']); }
      assert.equal(site.submissions.length, before);
    });

    await t.test('expired and current-time boundary codes require observable rejection and unchanged records', async () => {
      const now = site.expiryBoundary;
      const cases = [];
      for (const [label, timestamp] of [['expired', now - 86400000], ['boundary', now]]) {
        for (const healthy of [false, true]) cases.push(testCase(`code-${label}-${healthy ? 'healthy' : 'accepted'}`, [
          navigate(`/code?healthy=${healthy ? '1' : '0'}`), { type: 'fill', selector: '#expiry', value: new Date(timestamp).toISOString() }, negativeExpiry()
        ]));
      }
      cases.push(testCase('code-future-control', [navigate('/code?healthy=1'),
        { type: 'fill', selector: '#expiry', value: new Date(now + 86400000).toISOString() },
        { type: 'click', selector: '#submit', expect: created }, expect({ kind: 'count', selector: '#records li', equals: 1 })
      ]));
      const report = await run(plan('Explicit expiry rejection', cases));
      assertOutcome(report.cases.at(-1), 'passed');
      for (const [index, result] of report.cases.slice(0, -1).entries()) {
        const healthy = index % 2 === 1;
        assertOutcome(result, healthy ? 'passed' : 'failed');
        const rejection = result.steps.at(-1).rejection;
        assert.ok(rejection, 'A negative submission needs structured rejection evidence');
        assert.equal(rejection.matchedRequests, 1);
        assert.equal(rejection.status, healthy ? 422 : 201);
        assert.equal(rejection.rejectionMatched, healthy);
        assert.equal(rejection.feedback, healthy ? 'fresh' : 'missing');
        assert.equal(rejection.unchanged, healthy ? 'verified' : 'changed');
      }
    });

    await t.test('ranking nonempty checks every rendered name, non-vacuity, count bounds and explicit placeholders', async () => {
      const scenarios = [
        ['blank', '', 1, {}, 'failed'], ['healthy', '?healthy=1', 1, {}, 'passed'],
        ['empty', '?mode=empty', 0, {}, 'failed'], ['mixed', '?mode=mixed', 2, {}, 'failed'],
        ['hidden-text', '?mode=hidden-text', 1, {}, 'failed'], ['invisible-text', '?mode=invisible-text', 1, {}, 'failed'],
        ['transparent-text', '?mode=transparent-text', 1, {}, 'failed'], ['hidden-target', '?mode=hidden-target', 1, {}, 'failed'],
        ['placeholder-allowed', '?mode=placeholder', 1, {}, 'passed'], ['placeholder-rejected', '?mode=placeholder', 1, { rejectTexts: ['—'] }, 'failed'],
        ['minimum-missing', '?healthy=1', 1, { minCount: 2 }, 'failed'], ['two-names', '?mode=two', 2, { minCount: 2 }, 'passed'],
        ['limit', '?mode=limit', 500, { minCount: 500 }, 'passed'], ['over-limit', '?mode=many', 501, {}, 'blocked'],
        ['oversized-node', '?mode=oversized-node', 1, {}, 'blocked'], ['hidden-node-budget', '?mode=hidden-node-budget', 1, {}, 'blocked']
      ];
      const report = await run(plan('Ranking name coverage', scenarios.map(([id, query, count, options]) => testCase(`ranking-${id}`, [
        navigate(`/ranking${query}`), expect({ kind: 'count', selector: '#ranking tbody tr', equals: count }), expect({ kind: 'nonempty', selector: '.username', ...options })
      ]))));
      for (const [index, scenario] of scenarios.entries()) {
        assertOutcome(report.cases[index], scenario[4]);
        assertSteps(report.cases[index], ['passed', 'passed', scenario[4]]);
      }
    });

    await t.test('configuration uses declared sidepanel semantics, not a pixel-equivalence claim', async () => {
      const open = { type: 'click', selector: '#configure', expect: { kind: 'visible', selector: '#config-panel' } };
      const role = { kind: 'attribute', selector: '#config-panel', name: 'role', equals: 'complementary' };
      const report = await run(plan('Configuration surface semantics', [
        testCase('dialog-not-sidepanel', [navigate('/experience'), open, expect(role)]),
        testCase('healthy-sidepanel', [navigate('/experience?healthy=1'), open, expect(role),
          expect({ kind: 'attribute', selector: '#configure', name: 'aria-expanded', equals: 'true' }),
          expect({ kind: 'attribute', selector: '#configure', name: 'aria-controls', equals: 'config-panel' }),
          expect({ kind: 'attribute', selector: '#config-panel', name: 'aria-modal', equals: 'false' }),
          expect({ kind: 'attribute', selector: '#config-panel', name: 'data-state', equals: 'open' })]),
        testCase('hidden-attribute', [navigate('/experience?healthy=1'), expect(role)]),
        testCase('missing-attribute', [navigate('/experience?healthy=1'), expect({ ...role, selector: '#missing' })]),
        testCase('mixed-attributes', [navigate('/experience?healthy=1'), open, expect({ kind: 'attribute', selector: '#configure, #secondary-configure', name: 'aria-expanded', equals: 'true' })])
      ]));
      assert.deepEqual(report.cases.map(result => result.outcome), ['failed', 'passed', 'failed', 'failed', 'failed']);
      assertSteps(report.cases[0], ['passed', 'passed', 'failed']);
      assert.ok(report.cases[1].steps.every(step => step.outcome === 'passed'));
    });

    await t.test('in-viewport rejects clipping, covering, missing and partially visible target sets', async () => {
      const scenarios = [['visible', '#fully-visible', 'passed'], ['covered', '#covered', 'failed'], ['clipped', '#clipped', 'failed'], ['below', '#offscreen', 'failed'], ['mixed', '#fully-visible, #offscreen', 'failed'], ['missing', '#missing', 'failed']];
      const report = await run(plan('Current viewport assertions', scenarios.map(([id, selector]) => testCase(`viewport-${id}`, [navigate('/hidden-text'), expect({ kind: 'in-viewport', selector })]))));
      for (const [index, [, , outcome]] of scenarios.entries()) { assertOutcome(report.cases[index], outcome); assertSteps(report.cases[index], ['passed', outcome]); }
      const observed = await run(single('viewport-does-not-scroll', [
        navigate('/hidden-text'), { type: 'inspect' },
        { type: 'wait', expect: { kind: 'in-viewport', selector: '#offscreen' }, timeoutMs: 500, intervalMs: 100 },
        { type: 'inspect' }
      ]));
      assertSteps(observed.cases[0], ['passed', 'passed', 'inconclusive', 'passed']);
      for (const index of [1, 3]) assert.deepEqual((await snapshotFor(observed, 0, index)).scroll, { x: 0, y: 0 }, 'Viewport checks must not scroll to make themselves pass');
    });

    await t.test('real storage rows expose clipped actions at 1440 and 2560 while sticky and vertically offscreen rows do not', async () => {
      const cases = [];
      for (const viewport of ['desktop', 'wide']) {
        for (const mode of ['clipped', 'sticky', 'below']) cases.push(testCase(`storage-${viewport}-${mode}`, [
          navigate(`/storage${mode === 'sticky' ? '?healthy=1' : mode === 'below' ? '?below=1' : ''}`),
          expect({ kind: 'count', selector: 'tbody tr', equals: 1 }), expect({ kind: 'nonempty', selector: '.name' }),
          { type: 'layout' }, ...(mode === 'below' ? [] : [expect({ kind: 'in-viewport', selector: '#manage' })])
        ], [viewport]));
      }
      const report = await run(plan('Storage action availability', cases));
      for (const [index, result] of report.cases.entries()) {
        const mode = ['clipped', 'sticky', 'below'][index % 3];
        const snapshot = await snapshotFor(report, index, 3);
        assert.equal(snapshot.layoutComplete, true);
        assert.deepEqual(snapshot.viewport, { width: index < 3 ? 1440 : 2560, height: 900 });
        assert.deepEqual(snapshot.scroll, { x: 0, y: 0 });
        const candidates = snapshot.findings.filter(finding => finding.kind === 'table-action-overflow');
        const control = snapshot.controls.find(item => item.selector === '#manage');
        assert.ok(control, 'The data row must contain a real action button');
        if (mode === 'clipped') {
          assertOutcome(result, 'failed');
          assertSteps(result, ['passed', 'passed', 'passed', 'inconclusive', 'failed']);
          assert.ok(candidates.length > 0, 'Horizontally clipped table actions must produce a candidate');
          for (const candidate of candidates) {
            assert.equal(candidate.severity, 'candidate');
            assert.deepEqual(candidate.viewport, snapshot.viewport);
            assert.deepEqual(candidate.scroll, snapshot.scroll);
          }
          assert.ok(control.rect.x + control.rect.width > snapshot.viewport.width);
        } else {
          assertOutcome(result, 'passed');
          assert.equal(candidates.length, 0, 'Horizontal scrolling alone is not a defective table');
          assert.ok(result.steps.every(step => step.outcome === 'passed'));
          if (mode === 'below') assert.ok(control.rect.y >= snapshot.viewport.height, 'The excluded row must actually be below the current viewport');
        }
      }
    });

    await t.test('table action checks continue to an outer scroll container when the inner one does not clip it', async () => {
      const report = await run(single('nested-scroll-actions', [navigate('/storage?nested=1'), { type: 'layout' }]));
      assertOutcome(report, 'inconclusive');
      const snapshot = await snapshotFor(report, 0, 1);
      const candidate = snapshot.findings.find(finding => finding.kind === 'table-action-overflow');
      assert.ok(candidate);
      assert.equal(candidate.relatedSelector, '#outer-scroll');
    });

    await t.test('explicit non-overlap detects a narrow toolbar without changing same-row semantics', async () => {
      const report = await run(plan('Coupon toolbar non-overlap', [
        testCase('toolbar-overlap', [navigate('/coupon-layout'), { type: 'layout', rules: [nonOverlap] }], ['narrow']),
        testCase('toolbar-healthy', [navigate('/coupon-layout?healthy=1'), { type: 'layout', rules: [nonOverlap] }], ['narrow']),
        testCase('toolbar-outside-breakpoint', [navigate('/coupon-layout'), { type: 'layout', rules: [{ ...nonOverlap, minWidth: 240, maxWidth: 600 }] }])
      ]));
      assert.deepEqual(report.cases.map(result => result.outcome), ['inconclusive', 'passed', 'passed']);
      for (const [index, outcome] of ['mismatch', 'matched', 'outside-breakpoint'].entries()) {
        const snapshot = await snapshotFor(report, index, 1);
        assert.equal(snapshot.layoutComplete, true);
        assert.deepEqual(snapshot.layoutRules, [{ kind: 'non-overlap', first: '#title', second: '#create', outcome }]);
        const candidate = snapshot.findings.find(finding => finding.kind === 'declared-overlap');
        if (index === 0) {
          assert.ok(candidate, 'The declared non-overlap rule must produce its own candidate');
          assert.equal(candidate.severity, 'candidate');
          assert.deepEqual(new Set([candidate.selector, candidate.relatedSelector]), new Set(['#title', '#create']));
          assert.deepEqual(candidate.viewport, { width: 390, height: 844 });
          assert.ok(candidate.rect && candidate.relatedRect);
          const a = candidate.rect, b = candidate.relatedRect;
          assert.ok(Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 8);
          assert.ok(Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 8);
        } else assert.deepEqual(snapshot.findings, []);
      }
      const blocked = await run(plan('Unresolvable non-overlap targets', [
        ['missing', '#missing'], ['ambiguous', '#title, #create'], ['hidden', '#hidden-create'], ['invalid', '[']
      ].map(([id, second]) => testCase(`non-overlap-${id}`, [navigate('/coupon-layout?healthy=1'), { type: 'layout', rules: [{ ...nonOverlap, second }] }]))));
      for (const result of blocked.cases) { assertOutcome(result, 'blocked'); assertSteps(result, ['passed', 'blocked']); }
    });

    await t.test('job acceptance is not completion and declared failure wins over simultaneous completion', async () => {
      const scenarios = [
        ['pending', '/training', { timeoutMs: 500 }, 'inconclusive'],
        ['deadline', '/training', { timeoutMs: 500, timeoutOutcome: 'failed' }, 'failed'],
        ['complete', '/training?healthy=1', { timeoutMs: 5000 }, 'passed'],
        ['failure', '/training?failure=1', { timeoutMs: 5000, failure: jobFailed }, 'failed'],
        ['both', '/training?healthy=1&failure=1', { timeoutMs: 5000, failure: jobFailed }, 'failed'],
        ['policy', '/training?policy=1', { timeoutMs: 5000, failure: jobFailed }, 'blocked']
      ];
      const report = await run(plan('Bounded terminal waits', scenarios.map(([id, url, options]) => testCase(`job-${id}`, [
        ...startJob(url), { type: 'wait', expect: completed, intervalMs: 100, ...options }
      ]))));
      for (const [index, [, , , outcome]] of scenarios.entries()) { assertOutcome(report.cases[index], outcome); assertSteps(report.cases[index], ['passed', 'passed', outcome]); }
    });

    await t.test('waits longer than the project budget are blocked during plan preflight', async () => {
      const preflightRoot = path.join(temporary, 'preflight');
      const bounded = new TestEngine(configSchema.parse({ ...config, limits: { ...config.limits, runTimeoutMs: 1000 } }), preflightRoot);
      const input = single('over-budget-wait', [navigate('/training'), { type: 'wait', expect: completed, timeoutMs: 1001 }]);
      const before = site.requests.length;
      try {
        for (const operation of ['validatePlan', 'start']) assert.throws(() => bounded[operation](input), error => error?.outcome === 'blocked', 'An oversized terminal wait must be refused before browser startup');
        assert.equal(site.requests.length, before, 'Preflight must not contact the fixture');
        assert.equal((await readdir(temporary)).includes('preflight'), false, 'Preflight must not create evidence or profiles');
      } finally { await bounded.close(); }
    });

    await t.test('cancelling an active terminal wait closes the real browser and removes its profile', async sub => {
      let entered;
      const waiting = new Promise(resolve => { entered = resolve; });
      const original = BrowserPage.prototype.waitForState;
      sub.mock.method(BrowserPage.prototype, 'waitForState', function (...args) {
        const pending = original.apply(this, args);
        entered();
        return pending;
      });
      const job = engine.start(single('cancel-active-wait', [...startJob('/training'), { type: 'wait', expect: completed, timeoutMs: 15000, intervalMs: 500 }]));
      const done = engine.wait(job.id);
      try {
        await Promise.race([waiting, done.then(() => { throw new Error('The run ended before entering its terminal wait'); })]);
        const active = await engine.get(job.id);
        assert.equal(active.state, 'running');
        assert.equal(active.cases[0].steps.at(-1).type, 'wait');
        assert.equal(engine.cancel(job.id).cancelled, true);
        const report = await done;
        assertOutcome(report, 'cancelled');
        assert.equal(report.state, 'cancelled');
        assert.equal(report.cases[0].steps.at(-1).outcome, 'cancelled');
        await checkCleanup(report);
      } finally { engine.cancel(job.id); await done; }
    });

    await t.test('link checks use the fresh final document status, not the URL, old page or click handler', async () => {
      const scenarios = [
        ['missing', '/models', '#model-link', 200, 'failed', '/missing-model', 404],
        ['good', '/models?healthy=1', '#model-link', 200, 'passed', '/existing-model', 200],
        ['declared-404', '/models', '#model-link', 404, 'passed', '/missing-model', 404],
        ['redirect-missing', '/models', '#redirect-link', 200, 'failed', '/missing-model', 404],
        ['redirect-good', '/models', '#good-redirect-link', 200, 'passed', '/existing-model', 200],
        ['unauthenticated', '/models', '#unauthenticated-link', 200, 'blocked', '/unauthenticated-model', 401],
        ['forbidden', '/models', '#forbidden-link', 200, 'blocked', '/forbidden-model', 403],
        ['declared-401', '/models', '#unauthenticated-link', 401, 'passed', '/unauthenticated-model', 401],
        ['declared-403', '/models', '#forbidden-link', 403, 'passed', '/forbidden-model', 403],
        ['handler-not-clicked', '/models', '#handler-link', 200, 'passed', '/existing-model', 200]
      ];
      const report = await run(plan('Real link document statuses', scenarios.map(([id, url, selector, expectedStatus]) => testCase(`link-${id}`, [navigate(url), { type: 'link', selector, expectedStatus }]))));
      for (const [index, [, , , , outcome, pathname, status]] of scenarios.entries()) {
        const result = report.cases[index];
        assertOutcome(result, outcome);
        assertSteps(result, ['passed', outcome]);
        assert.ok(result.network.some(entry => entry.url === `${site.url}${pathname}` && entry.method === 'GET' && entry.status === status && !entry.blocked), 'The final destination must have supplied its actual HTTP status');
      }
      assert.ok(requestCount('/redirect-missing') > 0 && requestCount('/missing-model') > 0, 'An allowed same-origin redirect must reach the final 404');
      const soft = await run(single('soft-404-needs-content', [navigate('/models'), { type: 'link', selector: '#soft-link', expectedStatus: 200 }, expect({ kind: 'text', selector: '#destination', contains: 'Model documentation' })]));
      assertOutcome(soft, 'failed');
      assertSteps(soft.cases[0], ['passed', 'passed', 'failed']);
    });

    await t.test('link scope and unsupported href checks block before unauthorized destinations are requested', async () => {
      const selectors = ['#external-link', '#cross-redirect-link', '#denied-redirect-link', '#download-link', '#javascript-link', '#hash-link', '#credential-link', '#hidden-link', '#no-href', '#not-anchor', '.ambiguous-link', '#missing'];
      const report = await run(plan('Refused link destinations', selectors.map((selector, index) => testCase(`link-blocked-${index}`, [navigate('/models'), { type: 'link', selector, expectedStatus: 200 }]))));
      for (const result of report.cases) { assertOutcome(result, 'blocked'); assertSteps(result, ['passed', 'blocked']); }
      assert.ok(requestCount('/redirect-external') > 0, 'The permitted redirect source must actually respond');
      assert.ok(requestCount('/redirect-denied') > 0, 'The permitted same-origin redirect source must actually respond');
      assertScope();
    });

    await t.test('a redirect may reach an explicitly authorized second local origin without relaxing other policies', async () => {
      const scoped = new TestEngine(configSchema.parse({ ...config, allowedOrigins: [site.outsideUrl] }), runRoot);
      try {
        const job = scoped.start(single('authorized-origin-redirect', [navigate('/models'), { type: 'link', selector: '#cross-redirect-link', expectedStatus: 200 }]));
        const report = await scoped.wait(job.id);
        assert.deepEqual(report.cleanup, { browserClosed: true, temporaryProfilesRemoved: true });
        assert.equal((await readdir(path.join(runRoot, report.id))).includes('profiles'), false);
        assertOutcome(report, 'passed');
        assertSteps(report.cases[0], ['passed', 'passed']);
        assert.ok(site.outsideRequests.some(request => request.method === 'GET' && request.path === '/unauthorized'));
        assert.ok(site.outsideRequests.every(request => request.method === 'GET'));
      } finally { await scoped.close(); }
    });
  } finally {
    try { await engine?.close(); }
    finally {
      try { await site?.close(); }
      finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
    }
  }
});
