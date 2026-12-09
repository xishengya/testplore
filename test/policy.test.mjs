import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertionSchema, configSchema, planSchema, stepSchema } from '../dist/contracts.js';
import { RequestPolicy, ScopeProxy } from '../dist/network.js';
import { TestEngine } from '../dist/engine.js';
import { Browser } from '../dist/browser.js';

const config = () => configSchema.parse({ version: 1, name: 'scope-test', baseUrl: 'https://approved.example', allowedWrites: [{ method: 'POST', path: '/auth/login' }], deniedPaths: ['/danger*'] });

test('request policy denies other origins, embedded credentials and unapproved writes', () => {
  const policy = new RequestPolicy(config());
  assert.equal(policy.check('https://approved.example/read', 'GET').allowed, true);
  assert.equal(policy.check('https://approved.example/auth/login', 'POST').allowed, true);
  for (const [url, method] of [
    ['https://other.example/read', 'GET'], ['http://approved.example/read', 'GET'],
    ['https://approved.example:9443/read', 'GET'], ['https://user:password@approved.example/read', 'GET'],
    ['https://approved.example/write', 'POST'], ['https://approved.example/danger-start', 'GET'],
    ['https://approved.example/%64anger', 'GET'], ['https://approved.example/%2564anger', 'GET']
  ]) assert.equal(policy.check(url, method).allowed, false, `${method} ${url}`);
});

test('config and plan validation reject ambiguous or malformed inputs', () => {
  assert.throws(() => configSchema.parse({ version: 1, name: 'x', baseUrl: 'file:///tmp' }));
  assert.throws(() => configSchema.parse({ version: 1, name: 'x', baseUrl: 'https://approved.example', allowedOrigins: ['https://approved.example/path'] }));
  assert.throws(() => configSchema.parse({ version: 1, name: 'x', baseUrl: 'https://approved.example', roles: [{ name: 'same' }, { name: 'same' }] }));
  assert.throws(() => planSchema.parse({ version: 1, title: 'x', cases: [{ id: 'a', title: 'a', source: { kind: 'confirmed', reference: 'spec' }, steps: [{ type: 'fill', selector: '#x', value: 'a', valueEnv: 'SECRET' }] }] }));
  assert.throws(() => new RequestPolicy(configSchema.parse({ version: 1, name: 'x', baseUrl: 'https://approved.example', tlsPins: { 'https://other.example': '0'.repeat(64) } })));
});

const rejectionStep = (overrides = {}) => ({
  type: 'reject', constraint: 'unique', selector: '#submit',
  request: { path: '/api/negative-keys', method: 'POST' },
  rejection: { via: 'response', statuses: [409] },
  feedback: { selector: '#error', contains: 'Name already exists' },
  ...overrides
});
const rejectionPlan = step => ({ version: 1, title: 'rejection schema', cases: [{ id: 'rejection', title: 'rejection', source: { kind: 'regression', reference: 'Owned negative-validation fixture' }, steps: [step] }] });
const parseRejection = step => planSchema.parse(rejectionPlan(step)).cases[0].steps[0];

test('negative action schemas preserve explicit rules and default bounded optional checks', () => {
  const parsed = parseRejection(rejectionStep());
  assert.deepEqual(parsed.rejection, { via: 'response', statuses: [409], jsonChecks: [] });
  assert.deepEqual(parsed.unchanged, []);
  assert.deepEqual(parseRejection(rejectionStep({ rejection: { via: 'client' } })).rejection, { via: 'client' });
  for (const constraint of ['unique', 'required', 'format', 'range', 'reference', 'permission', 'state', 'custom']) {
    assert.equal(parseRejection(rejectionStep({ constraint })).constraint, constraint);
  }
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(parseRejection(rejectionStep({ request: { path: '/api/negative-keys', method } })).request.method, method);
  }
  for (const equals of ['NAME_EXISTS', 409, false, null]) {
    const rejection = { via: 'response', statuses: [200], jsonChecks: [{ path: 'error.code', equals }] };
    assert.deepEqual(parseRejection(rejectionStep({ rejection })).rejection, rejection);
  }
  const unchanged = [
    { kind: 'visible', selector: '#form' }, { kind: 'hidden', selector: '#success' },
    { kind: 'text', selector: '#list', contains: 'Existing name' }, { kind: 'value', selector: '#name', equals: 'Existing name' },
    { kind: 'count', selector: '#list li', equals: 1 }, { kind: 'url', includes: '/form' }
  ];
  assert.deepEqual(parseRejection(rejectionStep({ unchanged })).unchanged, unchanged);
});

test('negative action schemas reject unsupported rules and empty or ambiguous feedback', () => {
  const invalid = [
    { constraint: 'duplicate' }, { rule: 'unique' }, { selector: '' },
    { request: { path: '/api/negative-keys', method: 'HEAD' } },
    { request: { path: '/api/negative-keys', method: 'post' } },
    { feedback: { selector: '', contains: 'Name already exists' } },
    { feedback: { selector: '#error', contains: '' } },
    { feedback: { selector: '#error', contains: '   ' } },
    { feedback: { selector: '#error' } },
    { rejection: { via: 'client', statuses: [409] } },
    { unchanged: [{ kind: 'network', path: '/api/negative-keys', method: 'POST', status: 409 }] }
  ];
  for (const overrides of invalid) assert.throws(() => parseRejection(rejectionStep(overrides)), JSON.stringify(overrides));
});

test('HTTP 2xx rejection requires scalar JSON equality rather than status or shape alone', () => {
  const invalid = [
    { via: 'response', statuses: [200] },
    { via: 'response', statuses: [201, 409], jsonChecks: [] },
    { via: 'response', statuses: [200], jsonChecks: [{ path: 'code', type: 'string' }] },
    { via: 'response', statuses: [200], jsonChecks: [{ path: 'code' }] },
    { via: 'response', statuses: [200], jsonChecks: [{ path: 'error', equals: { code: 'NAME_EXISTS' } }] },
    { via: 'response', statuses: [200], jsonChecks: [{ path: 'errors', equals: ['NAME_EXISTS'] }] },
    ...[[], [199], [300], [399], [600], [409.5]].map(statuses => ({ via: 'response', statuses }))
  ];
  for (const rejection of invalid) assert.throws(() => parseRejection(rejectionStep({ rejection })), JSON.stringify(rejection));
  for (const jsonPath of ['', 'error..code', '.code', 'code.', '__proto__.code', 'error.constructor', 'prototype.code']) {
    assert.throws(() => parseRejection(rejectionStep({ rejection: { via: 'response', statuses: [409], jsonChecks: [{ path: jsonPath, equals: 'NAME_EXISTS' }] } })), jsonPath);
  }
});

test('negative request paths must already be exact canonical pathnames', () => {
  const invalid = [
    '', 'api/negative-keys', 'https://outside.invalid/api/negative-keys', '//outside.invalid/api/negative-keys',
    '/api/negative-keys?mode=duplicate', '/api/negative-keys#duplicate', '/api\\negative-keys',
    '/api/./negative-keys', '/api/../negative-keys', '/api/%2e/negative-keys', '/api/%2e%2e/negative-keys',
    '/api/negative keys', '/api/negative-keys\n'
  ];
  for (const pathname of invalid) {
    assert.throws(() => parseRejection(rejectionStep({ request: { path: pathname, method: 'POST' } })), JSON.stringify(pathname));
  }
  assert.equal(parseRejection(rejectionStep({ request: { path: '/api/negative-keys', method: 'POST' } })).request.path, '/api/negative-keys');
});

test('reject preflight enforces the declared request policy for both response and client modes before any browser work', async t => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'testplore-rejection-preflight-'));
  let browserStarts = 0;
  t.mock.method(Browser, 'launch', async () => { browserStarts++; throw new Error('Preflight must not launch a browser'); });
  const engine = new TestEngine(configSchema.parse({
    version: 1, name: 'local-negative-preflight', baseUrl: 'http://127.0.0.1:1',
    allowedWrites: [{ method: 'POST', path: '/api/negative-keys' }], deniedPaths: ['/danger*']
  }), temporary);
  try {
    for (const rejection of [{ via: 'client' }, { via: 'response', statuses: [409] }]) {
      // Validation alone must accept exactly the owned request, with no browser or server needed.
      assert.equal(engine.validatePlan(rejectionPlan(rejectionStep({ rejection }))).cases[0].steps[0].request.path, '/api/negative-keys');
      for (const request of [
        { path: '/api/negative-keys', method: 'PUT' },
        { path: '/api/negative-keys/child', method: 'POST' },
        { path: '/api/unapproved', method: 'POST' },
        { path: '/danger', method: 'GET' }
      ]) {
        const plan = rejectionPlan(rejectionStep({ rejection, request }));
        for (const operation of ['validatePlan', 'start']) {
          assert.throws(() => engine[operation](plan), error => {
            assert.equal(error.outcome, 'blocked');
            assert.match(error.message, /policy|scope|allow|authoriz|denied|write|forbidden/i);
            return true;
          }, `${operation} must refuse ${rejection.via} ${request.method} ${request.path}`);
        }
      }
    }
    assert.equal(browserStarts, 0);
    assert.deepEqual(await readdir(temporary), [], 'Rejected plans must not create run directories or evidence');
  } finally {
    try { await engine.close(); }
    finally { await rm(temporary, { recursive: true, force: true }); }
  }
});

test('failed startup preserves unverified browser profiles and reports cleanup as blocked', async t => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'testplore-startup-cleanup-'));
  let marker;
  t.mock.method(Browser, 'launch', async ({ runDir }) => {
    const profile = path.join(runDir, 'browser-profile-owned');
    await mkdir(profile);
    marker = path.join(profile, 'ownership-fixture');
    await writeFile(marker, 'unverified cleanup');
    throw new Error('The owned browser process could not be terminated');
  });
  const engine = new TestEngine(configSchema.parse({ version: 1, name: 'startup-cleanup', baseUrl: 'http://127.0.0.1:1' }), temporary);
  try {
    const job = engine.start(rejectionPlan({ type: 'navigate', url: '/' }));
    const report = await engine.wait(job.id);
    assert.equal(report.outcome, 'blocked');
    assert.deepEqual(report.cleanup, { browserClosed: false, temporaryProfilesRemoved: false });
    assert.equal(await readFile(marker, 'utf8'), 'unverified cleanup');
    assert.ok(report.limitations.some(message => /startup cleanup/i.test(message)));
  } finally {
    await engine.close();
    await rm(temporary, { recursive: true, force: true });
  }
});

test('semantic assertions and terminal waits reject ambiguous or unbounded contracts', () => {
  assert.deepEqual(assertionSchema.parse({ kind: 'nonempty', selector: '.name' }), { kind: 'nonempty', selector: '.name', minCount: 1, rejectTexts: [] });
  assert.deepEqual(assertionSchema.parse({ kind: 'in-viewport', selector: '.actions' }), { kind: 'in-viewport', selector: '.actions', tolerance: 1 });
  for (const assertion of [
    { kind: 'nonempty', selector: '.name', minCount: 0 },
    { kind: 'nonempty', selector: '.name', minCount: 501 },
    { kind: 'nonempty', selector: '.name', rejectTexts: [' '] },
    { kind: 'attribute', selector: '.panel', name: 'onclick', equals: 'arbitrary' },
    { kind: 'in-viewport', selector: '.actions', tolerance: 100 }
  ]) assert.throws(() => assertionSchema.parse(assertion));
  const wait = { type: 'wait', expect: { kind: 'text', selector: '#job', contains: 'Completed' }, timeoutMs: 1000 };
  assert.equal(stepSchema.parse(wait).timeoutOutcome, 'inconclusive');
  assert.equal(stepSchema.parse(wait).intervalMs, 500);
  for (const invalid of [
    { ...wait, timeoutMs: 300001 }, { ...wait, timeoutMs: 0 }, { ...wait, intervalMs: 0 },
    { ...wait, expect: { kind: 'network', path: '/api/job', status: 200 } },
    { ...wait, failure: { kind: 'network', path: '/api/job', status: 500 } },
    { ...wait, timeoutOutcome: 'passed' },
    { type: 'link', selector: '#link' }, { type: 'link', selector: '#link', expectedStatus: 600 }
  ]) assert.throws(() => stepSchema.parse(invalid));
  const engine = new TestEngine(configSchema.parse({ version: 1, name: 'bounded-wait', baseUrl: 'http://127.0.0.1:1', limits: { runTimeoutMs: 1000 } }));
  assert.throws(() => engine.validatePlan(rejectionPlan({ ...wait, timeoutMs: 1001 })), /budget/);
  assert.equal(engine.validatePlan(rejectionPlan(wait)).cases[0].steps[0].timeoutMs, 1000);
});

const layoutPlan = rule => ({ version: 1, title: 'layout schema', cases: [{ id: 'layout', title: 'layout', source: { kind: 'regression', reference: 'Owned layout fixture' }, steps: [{ type: 'layout', rules: [rule] }] }] });

test('same-row rules default tolerance and accept optional inclusive width bounds', () => {
  const rule = { kind: 'same-row', first: '#title', second: '#action' };
  const parsedRule = input => planSchema.parse(layoutPlan(input)).cases[0].steps[0].rules[0];
  assert.equal(parsedRule(rule).tolerance, 8);
  for (const bounds of [{ minWidth: 640 }, { maxWidth: 800 }, { minWidth: 640, maxWidth: 640 }]) {
    assert.deepEqual(parsedRule({ ...rule, ...bounds }), { ...rule, tolerance: 8, ...bounds });
  }
});

test('layout rule validation rejects inverted breakpoint widths', () => {
  assert.throws(() => planSchema.parse(layoutPlan({ kind: 'same-row', first: '#title', second: '#action', minWidth: 800, maxWidth: 640 })));
});

test('layout rule validation rejects unsupported rule kinds', () => {
  assert.throws(() => planSchema.parse(layoutPlan({ kind: 'same-column', first: '#title', second: '#action' })));
});

test('egress proxy never contacts a disallowed destination', async () => {
  let requests = 0;
  const target = http.createServer((_req, res) => { requests++; res.end('ok'); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}`;
  const proxy = new ScopeProxy(new RequestPolicy(configSchema.parse({ version: 1, name: 'proxy', baseUrl: targetUrl })));
  await proxy.start();
  const get = (url, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request(proxy.url, { method, path: url }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
  try {
    assert.equal(await get(`${targetUrl}/read`), 200);
    assert.equal(await get(`${targetUrl}/write`, 'POST'), 403);
    assert.equal(await get('http://outside.invalid/private'), 403);
    assert.equal(requests, 1);
    assert.ok(proxy.blocked.length >= 2);
  } finally {
    await proxy.close();
    await new Promise(resolve => target.close(resolve));
  }
});
