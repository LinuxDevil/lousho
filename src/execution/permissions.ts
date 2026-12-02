/**
 * Declarative permission policies. An ordered list of
 * {@link PermissionRule}s is checked for every tool call, after argument
 * validation and the `preToolCall` hooks and before the tool's own
 * `needsApproval`: the first rule that matches decides whether the call runs
 * (`allow`), is refused (`deny`) or waits for a human (`ask`). No match keeps
 * the tool's own behaviour. A tool's own `needsApproval` deny still denies a
 * call an `allow` or `ask` rule matched.
 */

import type { ExecuteOptions } from './AgentExecutor';
import { runEventsOf } from './agentRun';
import { APPROVAL_TTL_RULE, isApprovalTtl } from './approvalTtl';
import type { ApprovalCheckContext, ApprovalOutcome, ToolDescriptor } from '../types';
import type { HostedTool } from '../tools/hosted';
import { SDKError } from '../utils/sdkError';
import { ConfigurationError } from './errors';
import { ASK_QUESTION_TOOL_NAME, type ApprovalBinding } from './ApprovalGate';
import { approvalResource } from '../tools/approvalPolicies';
import type { Principal } from '../auth/types';
import { closestMatch } from '../utils/closestMatch';
import { cyrb53 } from '../utils/cyrb53';

export { APPROVAL_TTL_RULE, isApprovalTtl, MAX_APPROVAL_TTL_MS } from './approvalTtl';

/** What a matching {@link PermissionRule} does with a tool call. */
export type PermissionAction = 'allow' | 'deny' | 'ask';

/**
 * Which tools a rule covers: a name, a list of names, a pattern tested
 * against the name, or `'*'` for every tool.
 */
export type PermissionToolMatcher = string | readonly string[] | RegExp;

/** The call a {@link PermissionRule}'s `when` predicate is asked about. */
export interface PermissionContext {
  toolName: string;
  toolCallId: string;
  sessionId?: string;
  /** Who the run acts for (docs/auth.md), frozen; absent for a run without one. */
  principal?: Readonly<Principal>;
}

/**
 * The second argument of `onPermissionDecision`: who the run acts for.
 * Kept out of the entry, which is also streamed as the `permission.decision`
 * event, so events and traces carry no caller identity.
 */
export interface PermissionAuditContext {
  principal?: Readonly<Principal>;
}

/**
 * One permission rule. Rules are checked in order; the first whose `tool`
 * matches and whose `when` (if any) returns true decides the call.
 *
 * @example
 * ```ts
 * import type { PermissionRule } from 'lousho';
 *
 * const rules: PermissionRule[] = [
 *   { tool: 'shell', when: (args) => String(args.command).startsWith('rm '), action: 'deny', reason: 'No deletes' },
 *   { tool: /^read_/, action: 'allow' },
 * ];
 * ```
 */
export interface PermissionRule {
  tool: PermissionToolMatcher;
  /** Narrows the rule to some calls; it receives the validated (hook-processed) arguments. */
  when?: (args: Record<string, unknown>, ctx: PermissionContext) => boolean | Promise<boolean>;
  action: PermissionAction;
  /** Why: sent to the model with a `deny`, and recorded in the audit entry. */
  reason?: string;
  /**
   * TTL: with `action: 'ask'`, how long the pause waits for a decision, in
   * milliseconds - the saved approval's `expiresAt`. Decided after it, the
   * call is denied ('approval expired'). Wins over the run's
   * `approvalTtlMs`; ignored by `allow` and `deny`.
   */
  ttlMs?: number;
}

/** How a tool call's permission was decided: by a rule's action, or `'default'` when no rule matched. */
export type PermissionDecision = PermissionAction | 'default';

/** One audit entry, as passed to `onPermissionDecision` and streamed as `permission.decision`. */
export interface PermissionDecisionEntry {
  toolName: string;
  toolCallId: string;
  decision: PermissionDecision;
  /**
   * The rule that decided (its position in `permissions`). Absent for
   * `'default'`, and for a `'deny'` that came from the tool's own
   * `needsApproval` (its reason is then `reason`).
   */
  rule?: { index: number; reason?: string };
  /** The reason the tool's `needsApproval` (or a `preToolCall` hook) gave when it denied the call. */
  reason?: string;
  /** The `preToolCall` hook that denied the call. */
  hook?: string;
  /** The call's arguments; omitted when the run sets `redactContent` (true or a function). */
  args?: Record<string, unknown>;
  /**
   * The permission mode, set when it changed the call's outcome - `'plan'`
   * or `'dontAsk'` denied it (`decision: 'deny'`), `'acceptEdits'` ran a file
   * edit or `'bypassPermissions'` ran a call without asking (`decision: 'allow'`).
   */
  mode?: PermissionMode;
  /** When the decision was made, as an ISO-8601 string. */
  at: string;
}

/**
 * A named preset over the permission rules and `needsApproval`
 * (docs/permission-modes.md). `'default'` changes nothing; `'plan'` refuses
 * every tool that is not read-only; `'acceptEdits'` runs file edits that would
 * ask; `'dontAsk'` refuses every call that would ask; `'bypassPermissions'`
 * runs every call that would ask, except enforced asks and `ask_question`.
 */
export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'dontAsk' | 'bypassPermissions';

/** A session's permission mode was switched (`session.setPermissionMode()`); see `onPermissionModeChange`. */
export interface PermissionModeChange {
  sessionId: string;
  from: PermissionMode;
  to: PermissionMode;
  /** When the mode was switched, as an ISO-8601 string. */
  at: string;
}

/** Permission options of `createAgent()` and `AgentExecutor.execute()`. */
export interface PermissionOptions {
  /**
   * Permission rules, checked in order before each tool's
   * `needsApproval`. The first match decides: `allow` runs the call without
   * approval, `deny` gives the model a `kind: 'denied'` tool error with the
   * rule's `reason`, `ask` pauses the run for approval (or asks `approve`).
   * No match keeps today's behaviour. Sub-agents inherit them.
   *
   * @example
   * ```ts
   * import { allow, ask, deny } from 'lousho';
   *
   * const permissions = [deny('delete_file', 'Deleting is not allowed'), ask(['shell', 'write_file']), allow('*')];
   * ```
   */
  permissions?: readonly PermissionRule[];
  /**
   * Called with an audit entry for every tool call's permission decision;
   * And, as the second argument, who the run acts for.
   */
  onPermissionDecision?: (entry: PermissionDecisionEntry, context: PermissionAuditContext) => void;
  /**
   * Named preset over `permissions` and `needsApproval`. Default 'default'.
   * A function is read at every tool call, so a mode switched mid-run applies
   * to the next call. Sub-agents inherit it (see docs/permission-modes.md).
   *
   * @example
   * ```ts
   * import { createAgent } from 'lousho';
   *
   * const agent = createAgent({ provider, instructions: 'Review the code.', tools, permissionMode: 'plan' });
   * ```
   */
  permissionMode?: PermissionMode | (() => PermissionMode);
  /**
   * The audit log of mode switches, called by `session.setPermissionMode()`.
   * Each tool call's own decision still goes to `onPermissionDecision`.
   */
  onPermissionModeChange?: (change: PermissionModeChange) => void;
}

const PERMISSION_MODES: ReadonlySet<string> = new Set<PermissionMode>(['default', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions']);

/** Throws `LOUSHO_CONFIG_INVALID` unless `mode` is a {@link PermissionMode}. */
export function assertPermissionMode(mode: unknown, where: string): asserts mode is PermissionMode {
  if (typeof mode !== 'string' || !PERMISSION_MODES.has(mode)) {
    throw new SDKError(
      `${where}: unknown permission mode ${JSON.stringify(mode)}. Use 'default', 'plan', 'acceptEdits', 'dontAsk' or 'bypassPermissions'.`,
      'LOUSHO_CONFIG_INVALID'
    );
  }
}

/** The run's permission mode now (a function is called; an unknown value throws). */
export function permissionModeOf(runtime: Pick<PermissionOptions, 'permissionMode'>): PermissionMode {
  const mode = typeof runtime.permissionMode === 'function' ? runtime.permissionMode() : (runtime.permissionMode ?? 'default');
  assertPermissionMode(mode, 'permissionMode');
  return mode;
}

/** Why plan mode refused a call (the model gets it as the tool error's reason). */
export const PLAN_MODE_REASON = 'The agent is in plan mode: it may read but not change anything. Describe the change instead.';
/** Why dontAsk mode refused a call. */
export const DONT_ASK_REASON = 'The agent is in dontAsk mode: calls that need approval are refused.';
/** The system-prompt paragraph of a run that starts in plan mode. */
export const PLAN_MODE_INSTRUCTION =
  'You are in plan mode: you may read but not change anything. Do not call tools that change files or anything else; describe the change instead.';

/** Built-in tools plan mode lets through without `readOnlyHint` (`ask_question`, `task`). */
const planModeTools = new WeakSet<object>();

/**
 * Marks a built-in tool as usable in plan mode although it is not
 * read-only by itself: `ask_question` (it only asks) and `task` (its
 * sub-agent inherits plan mode). Not for user tools: they declare
 * `annotations: { readOnlyHint: true }`.
 */
export function allowInPlanMode<T extends object>(tool: T): T {
  planModeTools.add(tool);
  return tool;
}

/** `needsApproval` policies whose 'ask' no permission rule or mode may turn into a run, with the audit reason (see {@link enforceApproval}). */
const enforcedApprovals = new WeakMap<object, string>();

/** Marks a `needsApproval` policy as enforced: its ask waits for an approver whatever an `allow` rule or the mode says, and `reason` explains why in the audit. */
function enforceApproval<T extends object>(policy: T, reason: string): T {
  enforcedApprovals.set(policy, reason);
  return policy;
}

/** A tool's own `needsApproval`, marked by {@link enforceApproval} so no `allow` rule or mode lifts its ask. */
export function keepOwnApproval(own: NonNullable<ToolDescriptor['needsApproval']>, reason: string): NonNullable<ToolDescriptor['needsApproval']> {
  return enforceApproval(async (args: unknown, ctx: ApprovalCheckContext): Promise<ApprovalOutcome> => (typeof own === 'function' ? own(args, ctx) : own), reason);
}

/** A `needsApproval` policy that always asks, marked by {@link enforceApproval}; the tool's own deny stays a deny. */
export function alwaysAsk(own: ToolDescriptor['needsApproval'], reason: string): NonNullable<ToolDescriptor['needsApproval']> {
  return enforceApproval(async (args: unknown, ctx: ApprovalCheckContext): Promise<ApprovalOutcome> => {
    const outcome = typeof own === 'function' ? await own(args, ctx) : own;
    if (outcome === 'deny' || (typeof outcome === 'object' && outcome !== null)) return outcome;
    return 'ask';
  }, reason);
}

/** Why `tool`'s `needsApproval` is enforced, or undefined when {@link enforceApproval} did not mark it. */
export function enforcedApprovalReason(tool: ToolDescriptor | undefined): string | undefined {
  const policy = tool?.needsApproval;
  return typeof policy === 'function' ? enforcedApprovals.get(policy) : undefined;
}

/** Whether `tool`'s `needsApproval` is marked by {@link enforceApproval}. */
export function hasEnforcedApproval(tool: ToolDescriptor | undefined): boolean {
  return enforcedApprovalReason(tool) !== undefined;
}

/**
 * Plan mode lets a tool run when it declares `readOnlyHint: true` or is a built-in marked by {@link allowInPlanMode}.
 * An MCP server's own hint counts only when its `approval` is `'annotations'`.
 */
function isReadOnlyTool(tool: ToolDescriptor): boolean {
  const mcp = tool.metadata?.mcp;
  return (mcp?.annotations?.readOnlyHint === true && mcp.annotationsTrusted !== false) || planModeTools.has(tool);
}

/**
 * What the permission mode does with a call that rules, guardrails and
 * `needsApproval` did not deny: `deny` it (with the reason), `approve` it
 * (it then runs without asking), or `undefined` for no change. `tool` is
 * undefined for an unknown tool, which keeps its normal not-found error.
 */
export function permissionModeVerdict(
  mode: PermissionMode,
  tool: ToolDescriptor | undefined,
  requiresApproval: boolean,
  toolName?: string
): { deny: string } | { approve: true } | undefined {
  if (mode === 'plan' && tool && !isReadOnlyTool(tool)) return { deny: PLAN_MODE_REASON };
  if (!requiresApproval) return undefined;
  if (mode === 'dontAsk') return { deny: DONT_ASK_REASON };
  if (mode === 'acceptEdits' && tool?.metadata?.editsFiles === true) return { approve: true };
  if (mode === 'bypassPermissions' && toolName !== ASK_QUESTION_TOOL_NAME) return { approve: true };
  return undefined;
}

/** The hosted tool types that only read (`codeInterpreter()` runs code; `hostedTool()` is unknown). */
const READ_ONLY_HOSTED_TYPES: ReadonlySet<HostedTool['type']> = new Set<HostedTool['type']>(['web_search', 'file_search']);

/**
 * The hosted tools a model call may send under `mode`. The provider
 * runs a hosted tool inside the request, so no per-call check can stop it:
 * plan mode leaves out every hosted tool that is not read-only (`webSearch()`
 * and `fileSearch()` stay). The other modes send them all (a hosted call never
 * asks, so `dontAsk` has nothing to refuse). A hosted tool an unconditional
 * `deny` rule names is left out in every mode.
 */
export function hostedToolsInMode(
  hostedTools: readonly HostedTool[] | undefined,
  mode: PermissionMode,
  rules?: readonly PermissionRule[]
): readonly HostedTool[] | undefined {
  if (!hostedTools) return hostedTools;
  const allowed = rules ? hostedTools.filter((tool) => !deniedOutright(rules, tool.name)) : hostedTools;
  if (mode !== 'plan') return allowed.length === hostedTools.length ? hostedTools : allowed;
  return allowed.filter((tool) => READ_ONLY_HOSTED_TYPES.has(tool.type));
}

function deniedOutright(rules: readonly PermissionRule[], toolName: string): boolean {
  return layersOf(rules).some((layer) => {
    const rule = layer.find((candidate) => matchesTool(candidate.tool, toolName));
    return rule?.action === 'deny' && !rule.when;
  });
}

/**
 * A sub-agent's mode: the stricter of the lead's and its own, so a
 * sub-agent can narrow the lead's mode but never widen it. A function, so a
 * switch of the lead's mode applies to the sub-agent's next tool call too.
 */
export function inheritPermissionMode(
  lead: PermissionOptions['permissionMode'],
  own: PermissionOptions['permissionMode']
): PermissionOptions['permissionMode'] {
  if (own === undefined) return lead;
  return () => stricterPermissionMode(permissionModeOf({ permissionMode: lead }), permissionModeOf({ permissionMode: own }));
}

const MODE_STRICTNESS: Readonly<Record<PermissionMode, number>> = { bypassPermissions: 0, acceptEdits: 1, default: 2, dontAsk: 3, plan: 4 };

/** The stricter of two permission modes: a child or a client setting can narrow a mode, never widen it. */
export function stricterPermissionMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return MODE_STRICTNESS[b] > MODE_STRICTNESS[a] ? b : a;
}

const permissionLayers = new WeakMap<readonly PermissionRule[], readonly (readonly PermissionRule[])[]>();

function layersOf(rules: readonly PermissionRule[]): readonly (readonly PermissionRule[])[] {
  return permissionLayers.get(rules) ?? [rules];
}

/** A child's rules under its parent's: a deny of either wins, then an ask, and an allow needs the parent's allow. */
export function intersectPermissions(
  parent: readonly PermissionRule[] | undefined,
  own: readonly PermissionRule[] | undefined
): readonly PermissionRule[] | undefined {
  if (!own) return parent;
  const root = parent ?? [];
  const combined = [...root, ...own];
  permissionLayers.set(combined, [...layersOf(root), ...layersOf(own)]);
  return combined;
}

/** Whether `rules` hold a restriction (a `deny` or `ask` rule) that an unbounded remote agent could not be held to. */
export function hasHardRestriction(rules: readonly PermissionRule[] | undefined): boolean {
  return (rules ?? []).some((rule) => rule.action === 'deny' || rule.action === 'ask');
}

/** A fingerprint of permission rules, recorded with each approval and remembered grant so a policy change makes them stale. */
export function permissionPolicyVersion(rules: readonly PermissionRule[] | undefined): string {
  const matcherKey = (matcher: PermissionToolMatcher): unknown =>
    typeof matcher === 'string' ? matcher : matcher instanceof RegExp ? String(matcher) : matcher.map(matcherKey);
  const layers = rules ? layersOf(rules) : [];
  return cyrb53(
    JSON.stringify(
      layers.map((layer) => layer.map((rule) => [matcherKey(rule.tool), rule.action, rule.reason ?? null, rule.ttlMs ?? null, rule.when ? String(rule.when) : null]))
    )
  );
}

/** The binding a pause records for a call of `toolName` with `args`, under the run's session and rules. */
export function approvalBinding(
  runtime: Pick<ExecuteOptions, 'permissions' | 'sessionId' | 'contextSessionId'>,
  toolName: string,
  args: Record<string, unknown>
): ApprovalBinding {
  const sessionId = runtime.contextSessionId ?? runtime.sessionId;
  return { ...(sessionId !== undefined && { sessionId }), toolName, resource: approvalResource(toolName, args), policyVersion: permissionPolicyVersion(runtime.permissions) };
}

/** The run-options key a remote sub-agent bounded by {@link boundByLeadPermissions} reads the lead's rules from. */
export const LEAD_PERMISSIONS = Symbol('lousho.leadPermissions');

const boundedRemotes = new WeakSet<object>();

/** Marks a remote sub-agent that applies the lead's rules (its run options' {@link LEAD_PERMISSIONS}) to its own calls. */
export function boundByLeadPermissions<T extends object>(agent: T): T {
  boundedRemotes.add(agent);
  return agent;
}

/** Whether `agent` was marked by {@link boundByLeadPermissions}. */
export function isBoundByLeadPermissions(agent: object): boolean {
  return boundedRemotes.has(agent);
}

/** A rule that runs the matching tools without approval. */
export function allow(tools: PermissionToolMatcher): PermissionRule {
  return { tool: tools, action: 'allow' };
}

/** A rule that refuses the matching tools; `reason` is sent to the model. */
export function deny(tools: PermissionToolMatcher, reason?: string): PermissionRule {
  return { tool: tools, action: 'deny', ...(reason !== undefined && { reason }) };
}

/**
 * A rule that pauses the matching tools for approval, even when they do not
 * set `needsApproval`. `ttlMs` bounds the pause: undecided past it, the call
 * is denied ('approval expired'). An invalid `ttlMs` throws `LOUSHO_CONFIG_INVALID`.
 */
export function ask(tools: PermissionToolMatcher, options?: { ttlMs?: number }): PermissionRule {
  if (options?.ttlMs !== undefined && !isApprovalTtl(options.ttlMs)) {
    throw new ConfigurationError(`ask: 'ttlMs' must be ${APPROVAL_TTL_RULE}, got ${String(options.ttlMs)}.`, 'ttlMs');
  }
  return { tool: tools, action: 'ask', ...(options?.ttlMs !== undefined && { ttlMs: options.ttlMs }) };
}

/** A rule whose tool name matches no registered tool (see {@link unknownPermissionTools}). */
export interface UnknownPermissionTool {
  /** The rule's position in `permissions`. */
  index: number;
  /** The tool name the rule gives. */
  tool: string;
  /** The registered tool it is probably a typo of. */
  suggestion?: string;
}

/** Whether a rule's tool name is a literal name (not `'*'` or a glob such as `'read_*'`). */
function isLiteralToolName(name: string): boolean {
  return name !== '' && !/[*?[\]{}]/.test(name);
}

/**
 * The permission rules that name a tool no registered tool has, such as a
 * `deny` for `write_flie`: the rule never matches, so its guard is silently off.
 * Only literal names are checked (not `'*'`, globs or a RegExp). With
 * `lenient` (tools that arrive later - MCP servers, tool search, sub-agents,
 * per-run tools - may be named) a name is reported only when it is close to a
 * registered tool's, i.e. a probable typo.
 */
export function unknownPermissionTools(
  rules: readonly PermissionRule[] | undefined,
  registered: Iterable<string>,
  options: { lenient?: boolean } = {}
): UnknownPermissionTool[] {
  const known = new Set(registered);
  const candidates = [...known];
  return (rules ?? []).flatMap((rule, index) =>
    ruleToolNames(rule).flatMap((tool): UnknownPermissionTool[] => {
      if (!isLiteralToolName(tool) || known.has(tool)) return [];
      const suggestion = closestMatch(tool, candidates);
      if (suggestion === undefined && options.lenient) return [];
      return [{ index, tool, ...(suggestion !== undefined && { suggestion }) }];
    })
  );
}

/** The string tool names a rule's `tool` matcher lists (none for a RegExp). */
function ruleToolNames(rule: PermissionRule): string[] {
  const names: unknown[] = typeof rule.tool === 'string' ? [rule.tool] : Array.isArray(rule.tool) ? rule.tool : [];
  return names.filter((name): name is string => typeof name === 'string');
}

/** One line for an {@link UnknownPermissionTool}: which rule, and the "did you mean". */
export function unknownPermissionToolMessage({ index, tool, suggestion }: UnknownPermissionTool): string {
  return `permissions[${index}] names the tool '${tool}', which no tool of the agent has, so the rule never applies.${suggestion ? ` Did you mean '${suggestion}'?` : ''}`;
}

/** Whether `matcher` names `toolName`, as a permission rule's `tool` matches a call. */
export function matchesTool(matcher: PermissionToolMatcher, toolName: string): boolean {
  if (typeof matcher === 'string') return matcher === '*' || matcher === toolName;
  if (matcher instanceof RegExp) return toolName.search(matcher) !== -1;
  return matcher.some((name) => matchesTool(name, toolName));
}

/** The run options a permission check reads. */
export type PermissionRuntime = Pick<ExecuteOptions, 'permissions' | 'onPermissionDecision' | 'redactContent' | 'permissionMode' | 'principal'>;

/** Whether the run keeps an audit log: it sets `permissions` or `onPermissionDecision`, or a mode other than `'default'`. */
function audited(runtime: PermissionRuntime, mode: PermissionMode): boolean {
  return runtime.permissions !== undefined || runtime.onPermissionDecision !== undefined || mode !== 'default';
}

/** Index of the first rule that matches the call, or -1. */
async function firstMatch(
  rules: readonly PermissionRule[],
  args: Record<string, unknown>,
  ctx: PermissionContext
): Promise<number> {
  for (const [index, rule] of rules.entries()) {
    if (matchesTool(rule.tool, ctx.toolName) && (!rule.when || (await rule.when(args, ctx)))) return index;
  }
  return -1;
}

const RESTRICTING_ACTIONS: readonly PermissionAction[] = ['deny', 'ask'];

async function decidingMatch(
  rules: readonly PermissionRule[],
  args: Record<string, unknown>,
  ctx: PermissionContext
): Promise<number> {
  const layers = permissionLayers.get(rules);
  if (!layers) return firstMatch(rules, args, ctx);
  const matches: number[] = [];
  let offset = 0;
  for (const layer of layers) {
    const index = await firstMatch(layer, args, ctx);
    if (index !== -1) matches.push(offset + index);
    offset += layer.length;
  }
  for (const action of RESTRICTING_ACTIONS) {
    const index = matches.find((match) => rules[match]?.action === action);
    if (index !== undefined) return index;
  }
  const rootLength = layers[0]?.length ?? 0;
  const rootAllow = matches.find((match) => match < rootLength && rules[match]?.action === 'allow');
  return rootAllow ?? -1;
}

/**
 * Checks `call` against the run's permission rules and returns the audit
 * entry, which the caller reports with {@link reportPermission} once the
 * call is decided (a `'default'` may become the tool's own `'deny'`).
 * Returns undefined - nothing checked - when the run sets neither
 * `permissions` nor `onPermissionDecision` and `mode` (the run's mode
 * for this call) is `'default'`. A throwing `when` propagates.
 */
export async function checkPermission(
  runtime: PermissionRuntime,
  call: PermissionContext & { args: Record<string, unknown> },
  mode: PermissionMode = 'default'
): Promise<PermissionDecisionEntry | undefined> {
  const { permissions = [] } = runtime;
  if (!audited(runtime, mode)) return undefined;
  const { args, ...ctx } = call;
  const index = await decidingMatch(permissions, args, ctx);
  const rule = permissions[index] as PermissionRule | undefined;
  return {
    ...decisionEntry(runtime, call, rule?.action ?? 'default'),
    ...(rule && { rule: { index, ...(rule.reason !== undefined && { reason: rule.reason }) } }),
  };
}

function decisionEntry(
  { redactContent }: PermissionRuntime,
  { toolName, toolCallId, args }: PermissionContext & { args: Record<string, unknown> },
  decision: PermissionDecision
): PermissionDecisionEntry {
  return { toolName, toolCallId, decision, ...(!redactContent && { args }), at: new Date().toISOString() };
}

/** Audits a call a `preToolCall` hook denied, when the run keeps an audit log. */
export function reportHookDenial(
  runtime: PermissionRuntime,
  call: PermissionContext & { args: Record<string, unknown> },
  denial: { hook: string; reason: string }
): void {
  if (!audited(runtime, permissionModeOf(runtime))) return;
  reportPermission(runtime, { ...decisionEntry(runtime, call, 'deny'), ...denial });
}

/** TTL: the `reason` of a call denied because its approval expired before it was decided. */
export const APPROVAL_EXPIRED_REASON = 'approval expired';

/**
 * TTL: audits a call denied because its approval expired before it was
 * decided (resumeAfterApproval() applies the expiry) - a `'deny'` entry
 * like a rule's, when the run keeps an audit log.
 */
export function reportApprovalExpiry(runtime: PermissionRuntime, call: PermissionContext & { args: Record<string, unknown> }): void {
  if (!audited(runtime, permissionModeOf(runtime))) return;
  reportPermission(runtime, { ...decisionEntry(runtime, call, 'deny'), reason: APPROVAL_EXPIRED_REASON });
}

/**
 * Plan mode refuses a call a human approved before the switch to plan
 * mode (it is resumed by `resumeAfterApproval()`) when its tool is not
 * read-only. Returns the reason, after auditing the denial; undefined when
 * the call may run.
 */
export function planModeRefusal(
  runtime: PermissionRuntime,
  tool: ToolDescriptor | undefined,
  call: PermissionContext & { args: Record<string, unknown> }
): string | undefined {
  if (!tool || permissionModeOf(runtime) !== 'plan' || isReadOnlyTool(tool)) return undefined;
  reportPermission(runtime, { ...decisionEntry(runtime, call, 'deny'), reason: PLAN_MODE_REASON, mode: 'plan' });
  return PLAN_MODE_REASON;
}

/** Reports `entry` to `onPermissionDecision` and, for a streaming run, as a `permission.decision` event. */
export function reportPermission(runtime: PermissionRuntime, entry: PermissionDecisionEntry): void {
  runtime.onPermissionDecision?.(entry, { ...(runtime.principal && { principal: runtime.principal }) });
  runEventsOf(runtime as ExecuteOptions)?.permissionDecision(entry);
}
