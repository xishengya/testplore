import { z } from 'zod';

export const assertionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('visible'), selector: z.string().min(1) }),
  z.strictObject({ kind: z.literal('hidden'), selector: z.string().min(1) }),
  z.strictObject({ kind: z.literal('text'), selector: z.string().min(1), contains: z.string().min(1) }),
  z.strictObject({ kind: z.literal('nonempty'), selector: z.string().min(1), minCount: z.number().int().min(1).max(500).default(1), rejectTexts: z.array(z.string().trim().min(1).max(200)).max(30).default([]) }),
  z.strictObject({ kind: z.literal('attribute'), selector: z.string().min(1), name: z.enum(['role', 'aria-expanded', 'aria-modal', 'aria-controls', 'data-state']), equals: z.string().max(200) }),
  z.strictObject({ kind: z.literal('in-viewport'), selector: z.string().min(1), tolerance: z.number().min(0).max(10).default(1) }),
  z.strictObject({ kind: z.literal('value'), selector: z.string().min(1), equals: z.string() }),
  z.strictObject({ kind: z.literal('count'), selector: z.string().min(1), equals: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('url'), includes: z.string().min(1) }),
  z.strictObject({ kind: z.literal('network'), path: z.string().startsWith('/'), method: z.string().default('GET'), status: z.number().int().min(100).max(599) })
]);
export type Assertion = z.infer<typeof assertionSchema>;

export const layoutRuleSchema = z.object({
  kind: z.enum(['same-row', 'non-overlap']),
  first: z.string().min(1),
  second: z.string().min(1),
  tolerance: z.number().min(0).max(100).default(8),
  minWidth: z.number().int().min(240).max(3840).optional(),
  maxWidth: z.number().int().min(240).max(3840).optional()
}).strict().refine(rule => rule.minWidth === undefined || rule.maxWidth === undefined || rule.minWidth <= rule.maxWidth, 'Layout rule width range is inverted');
export type LayoutRule = z.infer<typeof layoutRuleSchema>;

export const rejectionStepSchema = z.object({
  type: z.literal('reject'),
  constraint: z.enum(['unique', 'required', 'format', 'range', 'reference', 'permission', 'state', 'custom']),
  selector: z.string().min(1),
  request: z.object({
    path: z.string().regex(/^\/(?!\/)[^?#\\\s]*$/).refine(value => new URL(value, 'http://localhost').pathname === value, 'Use an exact canonical pathname'),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
  }).strict(),
  rejection: z.discriminatedUnion('via', [
    z.object({ via: z.literal('client') }).strict(),
    z.object({
      via: z.literal('response'),
      statuses: z.array(z.number().int().refine(value => (value >= 200 && value < 300) || (value >= 400 && value <= 599))).min(1).max(10),
      jsonChecks: z.array(z.object({
        path: z.string().min(1).max(200).refine(value => value.split('.').every(key => key && !['__proto__', 'constructor', 'prototype'].includes(key))),
        equals: z.union([z.string().max(1000), z.number(), z.boolean(), z.null()])
      }).strict()).max(10).default([])
    }).strict().refine(value => !value.statuses.some(status => status < 300) || value.jsonChecks.length > 0, 'HTTP 2xx rejection requires an explicit business JSON value')
  ]),
  feedback: z.object({ selector: z.string().min(1), contains: z.string().trim().min(1).max(1000) }).strict(),
  unchanged: z.array(assertionSchema.refine(value => value.kind !== 'network', 'Unchanged conditions must describe page state')).max(10).default([])
}).strict();
export type RejectionStep = z.infer<typeof rejectionStepSchema>;
export interface RejectionObservation {
  constraint: RejectionStep['constraint'];
  via: RejectionStep['rejection']['via'];
  matchedRequests: number;
  status?: number;
  rejectionMatched: boolean;
  feedback: 'fresh' | 'preexisting' | 'missing';
  unchanged: 'verified' | 'changed' | 'not-checked';
}

export const stepSchema = z.discriminatedUnion('type', [
  rejectionStepSchema,
  z.strictObject({ type: z.literal('navigate'), url: z.string().min(1) }),
  z.strictObject({ type: z.literal('click'), selector: z.string().min(1), expect: assertionSchema.optional() }),
  z.strictObject({ type: z.literal('fill'), selector: z.string().min(1), value: z.string().optional(), valueEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional() }).refine(v => (v.value === undefined) !== (v.valueEnv === undefined), 'Provide exactly one of value or valueEnv'),
  z.strictObject({ type: z.literal('press'), selector: z.string().min(1), key: z.enum(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Space']), expect: assertionSchema.optional() }),
  z.strictObject({ type: z.literal('hover'), selector: z.string().min(1) }),
  z.strictObject({ type: z.literal('scroll'), selector: z.string().optional(), deltaY: z.number().min(-10000).max(10000), deltaX: z.number().min(-10000).max(10000).optional() }),
  z.strictObject({ type: z.literal('resize'), width: z.number().int().min(240).max(3840), height: z.number().int().min(240).max(2160) }),
  z.strictObject({ type: z.literal('assert'), expect: assertionSchema }),
  z.strictObject({ type: z.literal('wait'), expect: assertionSchema.refine(value => value.kind !== 'network', 'Terminal waits require a page-state assertion'), failure: assertionSchema.refine(value => value.kind !== 'network', 'Failure states require a page-state assertion').optional(), timeoutMs: z.number().int().min(100).max(300000), intervalMs: z.number().int().min(100).max(5000).default(500), timeoutOutcome: z.enum(['failed', 'inconclusive']).default('inconclusive') }),
  z.strictObject({ type: z.literal('link'), selector: z.string().min(1), expectedStatus: z.number().int().min(200).max(599) }),
  z.strictObject({ type: z.literal('waitForStable'), timeoutMs: z.number().int().min(250).max(30000).optional(), quietMs: z.number().int().min(50).max(3000).optional() }),
  z.strictObject({ type: z.literal('inspect') }),
  z.strictObject({ type: z.literal('layout'), rules: z.array(layoutRuleSchema).max(30).optional() }),
  z.strictObject({ type: z.literal('screenshot'), name: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).default('page') }),
  z.strictObject({ type: z.literal('visual'), baseline: z.string().min(1), maxDifference: z.number().min(0).max(1).default(0.01) }),
  z.strictObject({ type: z.literal('api'), path: z.string().startsWith('/'), method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'), body: z.unknown().optional(), bodyEnv: z.string().optional(), expectedStatus: z.number().int().min(100).max(599), jsonChecks: z.array(z.strictObject({ path: z.string().refine(path => path === '' || path.split('.').every(part => part.trim() && !['__proto__', 'prototype', 'constructor'].includes(part)), 'Use a dot path or an empty string for the root'), equals: z.unknown().optional(), type: z.enum(['array', 'object', 'string', 'number', 'boolean']).optional(), minLength: z.number().int().nonnegative().optional() })
    .refine(check => check.equals !== undefined || check.type !== undefined || check.minLength !== undefined, 'Specify equals, type or minLength for each JSON check')).default([]) })
]);
export type Step = z.infer<typeof stepSchema>;
const viewportSchema = z.object({ name: z.string().regex(/^[a-zA-Z0-9_-]+$/), width: z.number().int().min(240).max(3840), height: z.number().int().min(240).max(2160) });
export type Viewport = z.infer<typeof viewportSchema>;

export const configSchema = z.object({
  version: z.literal(1),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  allowedOrigins: z.array(z.string().url()).default([]),
  tlsPins: z.record(z.string(), z.string().regex(/^(?:[a-fA-F0-9]{2}:?){32}$/)).default({}),
  allowedWrites: z.array(z.object({ method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().startsWith('/') })).default([]),
  deniedPaths: z.array(z.string().startsWith('/')).default([]),
  valueEnvs: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
  browser: z.object({ executable: z.string().optional(), timeoutMs: z.number().int().min(1000).max(60000).default(12000) }).default({ timeoutMs: 12000 }),
  roles: z.array(z.object({
    name: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    login: z.object({
      url: z.string().min(1),
      username: z.object({ selector: z.string().min(1), env: z.string().min(1) }),
      password: z.object({ selector: z.string().min(1), env: z.string().min(1) }),
      submit: z.string().min(1),
      success: assertionSchema
    }).optional(),
    apiToken: z.object({ storage: z.enum(['localStorage', 'sessionStorage']), key: z.string().min(1), jsonPath: z.string().optional(), header: z.string().default('Authorization'), prefix: z.string().default('Bearer ') }).optional()
  })).default([{ name: 'anonymous' }]),
  viewports: z.array(viewportSchema).min(1).max(12).default([{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }]),
  limits: z.object({ maxCases: z.number().int().min(1).max(200).default(30), maxSteps: z.number().int().min(1).max(1000).default(300), runTimeoutMs: z.number().int().min(1000).max(3600000).default(300000), maxRequests: z.number().int().min(10).max(20000).default(3000) }).default({ maxCases: 30, maxSteps: 300, runTimeoutMs: 300000, maxRequests: 3000 }),
  artifacts: z.object({ screenshots: z.enum(['all', 'failure', 'none']).default('failure'), masks: z.array(z.string()).default([]), maxScrollShots: z.number().int().min(0).max(20).default(4), maxSnapshots: z.number().int().min(1).max(100).default(30) }).default({ screenshots: 'failure', masks: [], maxScrollShots: 4, maxSnapshots: 30 }),
  stability: z.strictObject({
    quietMs: z.number().int().min(50).max(3000).default(150),
    timeoutMs: z.number().int().min(250).max(30000).default(1500),
    busySelectors: z.array(z.string().trim().min(1)).max(20).default([])
  }).default({ quietMs: 150, timeoutMs: 1500, busySelectors: [] }),
  retainedRuns: z.number().int().min(1).max(100).default(8),
  layout: z.object({ ignoreSelectors: z.array(z.string()).default([]), overflowTolerance: z.number().min(0).max(50).default(2) }).default({ ignoreSelectors: [], overflowTolerance: 2 })
}).strict().superRefine((value, ctx) => {
  if (value.stability.quietMs >= value.stability.timeoutMs) ctx.addIssue({ code: 'custom', message: 'stability.quietMs must be shorter than timeoutMs' });
  for (const group of [value.roles, value.viewports]) {
    if (new Set(group.map(x => x.name)).size !== group.length) ctx.addIssue({ code: 'custom', message: 'Role and viewport names must be unique' });
  }
  const base = new URL(value.baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) ctx.addIssue({ code: 'custom', message: 'baseUrl must be HTTP(S) without embedded credentials' });
  for (const origin of value.allowedOrigins) {
    const u = new URL(origin);
    if (!['http:', 'https:'].includes(u.protocol) || u.origin !== origin || u.username || u.password) ctx.addIssue({ code: 'custom', message: 'allowedOrigins must contain exact HTTP(S) origins without paths or credentials' });
  }
});
export type ProjectConfig = z.infer<typeof configSchema>;

export const planSchema = z.strictObject({
  version: z.literal(1),
  title: z.string().min(1),
  cases: z.array(z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    title: z.string().min(1),
    source: z.strictObject({ kind: z.enum(['confirmed', 'inferred', 'regression']), reference: z.string().min(1) }),
    role: z.string().optional(),
    viewports: z.array(z.string()).optional(),
    steps: z.array(stepSchema).min(1).max(100)
  })).min(1).max(200)
}).refine(p => new Set(p.cases.map(c => c.id)).size === p.cases.length, 'Case ids must be unique');
export type TestPlan = z.infer<typeof planSchema>;
export type Outcome = 'passed' | 'failed' | 'blocked' | 'inconclusive' | 'skipped' | 'cancelled';
export interface Rect { x: number; y: number; width: number; height: number }
export interface Control { selector: string; tag: string; role: string; name: string; disabled: boolean; visible: boolean; inputType?: string; href?: string; rect: Rect }
export interface LayoutFinding { kind: string; severity: 'candidate' | 'error'; selector: string; message: string; rect?: Rect; relatedSelector?: string; relatedRect?: Rect; viewport?: { width: number; height: number }; scroll?: { x: number; y: number } }
export interface LayoutRuleResult { kind: 'same-row' | 'non-overlap'; first: string; second: string; outcome: 'matched' | 'mismatch' | 'outside-breakpoint' }
export interface Snapshot { stability?: Stability; url: string; title: string; text: string; controls: Control[]; links: string[]; findings: LayoutFinding[]; limitations: string[]; viewport: { width: number; height: number }; scroll: { x: number; y: number }; layoutComplete: boolean; layoutRules: LayoutRuleResult[] }
export interface PageCoverage { url: string; role: string; width: number; height: number; inspections: number; layoutChecks: number }
export interface NetworkEntry { id: string; url: string; method: string; at: string; status?: number; error?: string; blocked?: boolean }
export interface Stability { settled: boolean; reasons: string[]; elapsedMs: number; truncated: boolean }
export interface ScrollPosition { findings?: LayoutFinding[]; ancestors?: ScrollPosition[]; stability?: Stability; revealedSelectors?: string[]; selector?: string; x: number; y: number }
export interface Artifact { scroll?: ScrollPosition; id: string; kind: 'screenshot' | 'snapshot' | 'report' | 'visual-diff'; path: string }
export interface StepResult { index: number; type: string; outcome: Outcome; message: string; durationMs: number; artifacts: string[]; rejection?: RejectionObservation }
export interface CaseResult { id: string; title: string; role: string; viewport: Viewport; outcome: Outcome; source: TestPlan['cases'][number]['source']; steps: StepResult[]; findings: LayoutFinding[]; network: NetworkEntry[]; errors: string[] }
export interface RunReport { version: 1; id: string; title: string; project: string; startedAt: string; finishedAt?: string; state: 'queued' | 'running' | 'completed' | 'cancelled'; outcome?: Outcome; cases: CaseResult[]; artifacts: Artifact[]; limitations: string[]; coverage: { plannedCases: number; executedCases: number; discoveredControls: number; exercisedSelectors: number; unverifiedActions: number; pages: PageCoverage[] }; cleanup: { browserClosed: boolean; temporaryProfilesRemoved: boolean }; error?: string }
export class TestError extends Error {
  constructor(public readonly outcome: Outcome, message: string) { super(message); this.name = 'TestError'; }
}
