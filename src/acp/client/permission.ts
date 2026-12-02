import type { PermissionOption, PermissionOptionKind, RequestPermissionOutcome, ToolCallUpdate } from './protocol';

/** A `session/request_permission` call from an external ACP agent, as shown to the host approver. */
export type AcpPermissionRequest = {
  /** Agent definition id. */
  agentId: string;
  /** Local session id. */
  sessionId: string;
  /** The agent's session id. */
  remoteSessionId: string;
  /** Tool call the agent wants to run. */
  toolCall: ToolCallUpdate;
  /** Options the agent offers. */
  options: PermissionOption[];
};

/** The host's answer: an offered option id, an option kind, or cancelled. Anything else rejects. */
export type AcpPermissionDecision =
  | {
      /** An offered option id. */
      optionId: string;
    }
  | {
      /** The first offered option of this kind. */
      kind: PermissionOptionKind;
    }
  | {
      /** Cancel the request. */
      outcome: 'cancelled';
    };

/** Decides a permission request; the signal aborts when the turn is cancelled or the agent exits. */
export type AcpPermissionApprover = (
  request: AcpPermissionRequest,
  signal: AbortSignal
) => AcpPermissionDecision | undefined | Promise<AcpPermissionDecision | undefined>;

const REJECT_ORDER: PermissionOptionKind[] = ['reject_once', 'reject_always'];

function selected(option: PermissionOption): RequestPermissionOutcome {
  return { outcome: 'selected', optionId: option.optionId };
}

function rejection(options: readonly PermissionOption[]): RequestPermissionOutcome {
  for (const kind of REJECT_ORDER) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option) return selected(option);
  }
  return { outcome: 'cancelled' };
}

export function uniqueOptionIds(options: readonly PermissionOption[]): boolean {
  return new Set(options.map((option) => option.optionId)).size === options.length;
}

export function permissionOutcome(options: readonly PermissionOption[], decision: AcpPermissionDecision | undefined): RequestPermissionOutcome {
  if (!uniqueOptionIds(options)) return { outcome: 'cancelled' };
  if (!decision || typeof decision !== 'object') return rejection(options);
  if ('outcome' in decision && decision.outcome === 'cancelled') return { outcome: 'cancelled' };
  if ('optionId' in decision && typeof decision.optionId === 'string') {
    const option = options.find((candidate) => candidate.optionId === decision.optionId);
    return option ? selected(option) : rejection(options);
  }
  if ('kind' in decision && typeof decision.kind === 'string') {
    const option = options.find((candidate) => candidate.kind === decision.kind);
    return option ? selected(option) : rejection(options);
  }
  return rejection(options);
}
