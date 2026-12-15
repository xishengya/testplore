#!/usr/bin/env node
import { version } from './version.js';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { findBrowser } from './browser.js';
import { configSchema, planSchema, type TestPlan } from './contracts.js';
import { TestEngine, loadConfig, defaultRunRoot } from './engine.js';
import { serveMcp } from './mcp.js';

const usage = `testplore ${version} — 通用后台 Web 测试

node dist/cli.js doctor
node dist/cli.js schema --kind config|plan
node dist/cli.js validate --config <project.json> [--plan <plan.json>]
node dist/cli.js inspect --config <project.json> --url <path> [--role <name>] [--viewport <name>]
node dist/cli.js run --config <project.json> --plan <plan.json> [--case <id>]
node dist/cli.js status --config <project.json> --run <id> [--summary]
node dist/cli.js purge --config <project.json> --run <id> --yes
node dist/cli.js mcp --config <project.json>

项目配置在服务启动时固定。凭据通过环境变量提供，不通过命令参数。
浏览器始终使用独立后台进程，不接管当前桌面。截图可能包含业务信息。
退出码：0 通过；1 发现失败；2 执行受阻/取消；3 待确认。inspect的成功观察返回0。
`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, plan: { type: 'string' }, url: { type: 'string' }, role: { type: 'string' }, viewport: { type: 'string' },
    summary: { type: 'boolean' }, run: { type: 'string' }, case: { type: 'string' }, kind: { type: 'string' }, yes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
  const command = positionals[0];
  const output = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  if (!command || command === 'help' || values.help) { process.stdout.write(usage); return; }
  if (values.summary && command !== 'status') throw new Error('--summary requires status');
  if (command === 'doctor') {
    const executable = await findBrowser(process.env.TESTPLORE_BROWSER);
    output({ version, node: process.version, browser: executable ?? null, ready: Boolean(executable), protocol: 'CDP', headlessOnly: true, defaultRunRoot, runtimeDependencies: ['Node.js >=22.12', 'Chromium or Edge installed separately'], note: 'Does not launch a browser or connect to a target.' });
    if (!executable) process.exitCode = 2;
    return;
  }
  if (command === 'schema') {
    if (values.kind !== 'config' && values.kind !== 'plan') throw new Error('--kind must be config or plan');
    output(z.toJSONSchema(values.kind === 'config' ? configSchema : planSchema)); return;
  }
  if (!values.config) throw new Error('--config is required; implicit target discovery is not allowed');
  const config = await loadConfig(path.resolve(values.config));
  config.browser.executable ??= process.env.TESTPLORE_BROWSER;
  const engine = new TestEngine(config);
  if (command === 'mcp') { await serveMcp(engine); return; }
  if (command === 'validate') {
    const plan = values.plan ? engine.validatePlan(JSON.parse(await readFile(values.plan, 'utf8'))) : undefined;
    output({ valid: true, warnings: plan ? engine.planWarnings(plan) : [], project: config.name, cases: plan?.cases.length ?? 0, allowedOrigins: [...engine.policy.origins] }); return;
  }
  if (command === 'status' || command === 'purge') {
    if (!values.run) throw new Error('--run is required');
    if (command === 'status') output(values.summary ? await engine.summary(values.run) : await engine.get(values.run));
    else { await engine.purge(values.run, values.yes === true); output({ removed: values.run }); }
    return;
  }
  let plan: TestPlan;
  if (command === 'inspect') {
    if (!values.url) throw new Error('--url is required');
    plan = { version: 1, title: '页面观察', cases: [{ id: 'inspect', title: `Inspect ${values.url}`, source: { kind: 'inferred', reference: 'Discovery is not acceptance testing' }, role: values.role, viewports: [values.viewport ?? config.viewports[0]!.name], steps: [{ type: 'navigate', url: values.url }, { type: 'inspect' }, { type: 'screenshot', name: 'inspection' }] }] };
  } else if (command === 'run') {
    if (!values.plan) throw new Error('--plan is required');
    plan = engine.validatePlan(JSON.parse(await readFile(values.plan, 'utf8')));
    if (values.case) { plan = { ...plan, cases: plan.cases.filter(test => test.id === values.case) }; if (!plan.cases.length) throw new Error('Unknown case id'); }
  } else throw new Error(`Unknown command: ${command}`);
  const cancel = () => { void engine.close(); };
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try {
    const job = engine.start(plan);
    process.stderr.write(`Run ${job.id} started (${job.plannedCases} cases).\n`);
    const report = await engine.wait(job.id);
    output({ ...report, reportPath: path.join(defaultRunRoot, job.id, 'report.html') });
    process.exitCode = report.outcome === 'passed' || (command === 'inspect' && report.outcome === 'inconclusive') ? 0 : report.outcome === 'failed' ? 1 : report.outcome === 'inconclusive' ? 3 : 2;
  } finally {
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
    await engine.close();
  }
}
main().catch(error => { process.stderr.write(`${JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown error' })}\n`); process.exitCode = 2; });
