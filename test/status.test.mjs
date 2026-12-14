import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultRunRoot } from '../dist/engine.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const config = fileURLToPath(new URL('../examples/project.example.json', import.meta.url));
const execute = promisify(execFile);

test('CLI and MCP agree on compact progress and preserve the default report', async t => {
  const id = randomUUID();
  const dir = join(defaultRunRoot, id);
  await mkdir(defaultRunRoot, { recursive: true });
  await mkdir(dir);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = {
    id, state: 'running', coverage: { plannedCases: 3, executedCases: 1 },
    cases: ['desktop', 'mobile'].map((name, i) => ({
      id: 'checkout', viewport: { name }, role: 'guest', outcome: i ? 'inconclusive' : 'passed',
      network: [{ url: '/large-timeline' }]
    })),
    artifacts: [{ id: 'image' }]
  };
  const save = () => writeFile(join(dir, 'report.json'), JSON.stringify(fixture));
  await save();
  const status = async (...args) => JSON.parse((await execute(process.execPath, [cli, 'status', '--config', config, '--run', id, ...args])).stdout);
  const client = new Client({ name: 'status-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--config', config] });
  t.after(() => client.close());
  await client.connect(transport);
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(client.getServerVersion().version, version);
  assert.ok((await execute(process.execPath, [cli, '--help'])).stdout.startsWith(`testplore ${version} `));
  const poll = async summary => {
    const result = await client.callTool({ name: 'get_run_status', arguments: { runId: id, summary } });
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual(await status(), fixture);
  assert.deepEqual(await poll(), fixture);
  const progress = await poll(true);
  assert.deepEqual(await status('--summary'), progress);
  assert.deepEqual(progress, {
    id, state: 'running', plannedCases: 3, executedCases: 1, artifactCount: 1,
    counts: { passed: 1, failed: 0, blocked: 0, inconclusive: 0, skipped: 0, cancelled: 0 },
    currentCase: { id: 'checkout', viewport: 'mobile', role: 'guest' }
  });
  fixture.state = fixture.outcome = 'cancelled';
  fixture.cases[1].outcome = 'cancelled';
  fixture.coverage.executedCases++;
  await save();
  const final = await poll(true);
  assert.equal(final.counts.cancelled, 1);
  assert.equal(final.outcome, 'cancelled');
  assert.ok(!('currentCase' in final));
  assert.deepEqual(await status('--summary'), final);
});
