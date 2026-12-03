import type * as Sdk from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import type * as Local from './protocol';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const same: {
  contentBlock: Same<Local.ContentBlock, Sdk.ContentBlock>;
  toolCall: Same<Local.ToolCall, Sdk.ToolCall>;
  toolCallUpdate: Same<Local.ToolCallUpdate, Sdk.ToolCallUpdate>;
  planEntry: Same<Local.PlanEntry, Sdk.PlanEntry>;
  outcome: Same<Local.RequestPermissionOutcome, Sdk.RequestPermissionOutcome>;
  stopReason: Same<Local.StopReason, Sdk.StopReason>;
  sessionUpdate: Same<Local.SessionUpdate, Sdk.SessionUpdate>;
  permissionOption: Same<Local.PermissionOption, Sdk.PermissionOption>;
  permissionOptionKind: Same<Local.PermissionOptionKind, Sdk.PermissionOptionKind>;
  implementation: Same<Local.Implementation, Sdk.Implementation>;
  agentCapabilities: Same<Local.AgentCapabilities, Sdk.AgentCapabilities>;
  authMethod: Same<Local.AuthMethod, Sdk.AuthMethod>;
  mcpServer: Same<Local.McpServer, Sdk.McpServer>;
} = {
  contentBlock: true,
  toolCall: true,
  toolCallUpdate: true,
  planEntry: true,
  outcome: true,
  stopReason: true,
  sessionUpdate: true,
  permissionOption: true,
  permissionOptionKind: true,
  implementation: true,
  agentCapabilities: true,
  authMethod: true,
  mcpServer: true,
};

describe('vendored ACP protocol types', () => {
  it('match the pinned SDK types both ways', () => {
    expect(Object.values(same).every(Boolean)).toBe(true);
  });
});
