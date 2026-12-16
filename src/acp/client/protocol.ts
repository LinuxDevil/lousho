export type Role = 'assistant' | 'user';
export type Annotations = {
  audience?: Array<Role> | null;
  lastModified?: string | null;
  priority?: number | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type TextContent = {
  annotations?: Annotations | null;
  text: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ImageContent = {
  annotations?: Annotations | null;
  data: string;
  mimeType: string;
  uri?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AudioContent = {
  annotations?: Annotations | null;
  data: string;
  mimeType: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ResourceLink = {
  annotations?: Annotations | null;
  description?: string | null;
  mimeType?: string | null;
  name: string;
  size?: number | null;
  title?: string | null;
  uri: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type TextResourceContents = {
  mimeType?: string | null;
  text: string;
  uri: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type BlobResourceContents = {
  blob: string;
  mimeType?: string | null;
  uri: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type EmbeddedResourceResource = TextResourceContents | BlobResourceContents;
export type EmbeddedResource = {
  annotations?: Annotations | null;
  resource: EmbeddedResourceResource;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ContentBlock = (TextContent & {
  type: 'text';
}) | (ImageContent & {
  type: 'image';
}) | (AudioContent & {
  type: 'audio';
}) | (ResourceLink & {
  type: 'resource_link';
}) | (EmbeddedResource & {
  type: 'resource';
});
export type ToolCallId = string;
export type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';
export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
export type Content = {
  content: ContentBlock;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type Diff = {
  path: string;
  oldText?: string | null;
  newText: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type TerminalId = string;
export type SessionReference = {
  sessionId: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type Terminal = {
  terminalId: TerminalId;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ToolCallContent = (Content & {
  type: 'content';
}) | (Diff & {
  type: 'diff';
}) | (Terminal & {
  type: 'terminal';
}) | (SessionReference & {
  type: 'session';
});
export type ToolCallLocation = {
  path: string;
  line?: number | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ToolCall = {
  toolCallId: ToolCallId;
  title: string;
  name?: string | null;
  kind?: ToolKind;
  status?: ToolCallStatus;
  content?: Array<ToolCallContent>;
  locations?: Array<ToolCallLocation>;
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ToolCallUpdate = {
  toolCallId: ToolCallId;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  title?: string | null;
  name?: string | null;
  content?: Array<ToolCallContent> | null;
  locations?: Array<ToolCallLocation> | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PlanEntryPriority = 'high' | 'medium' | 'low';
export type PlanEntryStatus = 'pending' | 'in_progress' | 'completed';
export type PlanEntry = {
  content: string;
  priority: PlanEntryPriority;
  status: PlanEntryStatus;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PermissionOptionId = string;
export type SelectedPermissionOutcome = {
  optionId: PermissionOptionId;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type RequestPermissionOutcome = {
  outcome: 'cancelled';
} | (SelectedPermissionOutcome & {
  outcome: 'selected';
});
export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
export type MessageId = string;
export type ContentChunk = {
  content: ContentBlock;
  messageId?: MessageId | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type Plan = {
  entries: Array<PlanEntry>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type UnstructuredCommandInput = {
  hint: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AvailableCommandInput = UnstructuredCommandInput;
export type AvailableCommand = {
  name: string;
  description: string;
  input?: AvailableCommandInput | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AvailableCommandsUpdate = {
  availableCommands: Array<AvailableCommand>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionModeId = string;
export type CurrentModeUpdate = {
  currentModeId: SessionModeId;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionConfigValueId = string;
export type SessionConfigSelectOption = {
  value: SessionConfigValueId;
  name: string;
  description?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionConfigGroupId = string;
export type SessionConfigSelectGroup = {
  group: SessionConfigGroupId;
  name: string;
  options: Array<SessionConfigSelectOption>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionConfigSelectOptions = Array<SessionConfigSelectOption> | Array<SessionConfigSelectGroup>;
export type SessionConfigSelect = {
  currentValue: SessionConfigValueId;
  options: SessionConfigSelectOptions;
};
export type SessionConfigBoolean = {
  currentValue: boolean;
};
export type SessionConfigId = string;
export type SessionConfigOptionCategory = 'mode' | 'model' | 'model_config' | 'thought_level' | string;
export type SessionConfigOption = ((SessionConfigSelect & {
  type: 'select';
}) | (SessionConfigBoolean & {
  type: 'boolean';
})) & {
  id: SessionConfigId;
  name: string;
  description?: string | null;
  category?: SessionConfigOptionCategory | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ConfigOptionUpdate = {
  configOptions: Array<SessionConfigOption>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionInfoUpdate = {
  title?: string | null;
  updatedAt?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type Cost = {
  amount: number;
  currency: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type UsageUpdate = {
  used: number;
  size: number;
  cost?: Cost | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type NoticeSeverity = 'info' | 'warning' | 'error' | string;
export type Notice = {
  severity: NoticeSeverity;
  title: string;
  description?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type CompactionId = string;
export type CompactionStatus = 'in_progress' | 'completed' | 'failed' | 'cancelled' | string;
export type CompactionUpdate = {
  compactionId: CompactionId;
  status: CompactionStatus;
  summary?: Array<ContentBlock> | null;
  error?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type CompactionSummaryChunk = {
  compactionId: CompactionId;
  content: ContentBlock;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PlanId = string;
export type PlanItems = {
  planId: PlanId;
  entries: Array<PlanEntry>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PlanMarkdown = {
  planId: PlanId;
  content: string;
  path?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PlanUpdateContent = (PlanItems & {
  type: 'items';
}) | (PlanMarkdown & {
  type: 'markdown';
});
export type PlanUpdate = {
  plan: PlanUpdateContent;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PlanRemoved = {
  planId: PlanId;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type ErrorCode = -32700 | -32600 | -32601 | -32602 | -32603 | -32800 | -32000 | -32002 | number;
export type ProtocolError = {
  code: ErrorCode;
  message: string;
  data?: unknown;
};
export type ErrorStopReason = {
  error?: ProtocolError | null;
};
export type RunningStateUpdate = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type IdleStateUpdate = ({
  stopReason: 'end_turn';
} | {
  stopReason: 'max_tokens';
} | {
  stopReason: 'max_turn_requests';
} | {
  stopReason: 'refusal';
} | {
  stopReason: 'cancelled';
} | (ErrorStopReason & {
  stopReason: 'error';
}) | {
  stopReason: string;
  [key: string]: unknown;
} | {
  stopReason?: null;
}) & {
  _meta?: {
    [key: string]: unknown;
  } | null;
  stopReason?: string | null;
};
export type RequiresActionStateUpdate = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type UnknownStateUpdate = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type StateUpdate = (RunningStateUpdate & {
  state: 'running';
}) | (IdleStateUpdate & {
  state: 'idle';
}) | (RequiresActionStateUpdate & {
  state: 'requires_action';
}) | (UnknownStateUpdate & {
  state: 'unknown';
}) | {
  state: string;
  [key: string]: unknown;
};
export type SessionCancelCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SubagentSessionCapabilities = {
  cancel?: SessionCancelCapabilities | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SubagentUpdate = {
  sessionId: string;
  title?: string | null;
  description?: string | null;
  capabilities?: SubagentSessionCapabilities | null;
  state?: StateUpdate | null;
  cwd?: string | null;
  additionalDirectories?: Array<string> | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionMessage = {
  messageId: MessageId;
  senderSessionId?: string | null;
  recipientSessionId?: string | null;
  senderMessageId?: MessageId | null;
  recipientMessageId?: MessageId | null;
  content?: Array<ContentBlock> | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionMessageChunk = {
  messageId: MessageId;
  content: ContentBlock;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionUpdate = (ContentChunk & {
  sessionUpdate: 'user_message_chunk';
}) | (ContentChunk & {
  sessionUpdate: 'agent_message_chunk';
}) | (ContentChunk & {
  sessionUpdate: 'agent_thought_chunk';
}) | (ToolCall & {
  sessionUpdate: 'tool_call';
}) | (ToolCallUpdate & {
  sessionUpdate: 'tool_call_update';
}) | (Plan & {
  sessionUpdate: 'plan';
}) | (PlanUpdate & {
  sessionUpdate: 'plan_update';
}) | (PlanRemoved & {
  sessionUpdate: 'plan_removed';
}) | (AvailableCommandsUpdate & {
  sessionUpdate: 'available_commands_update';
}) | (CurrentModeUpdate & {
  sessionUpdate: 'current_mode_update';
}) | (ConfigOptionUpdate & {
  sessionUpdate: 'config_option_update';
}) | (SessionInfoUpdate & {
  sessionUpdate: 'session_info_update';
}) | (UsageUpdate & {
  sessionUpdate: 'usage_update';
}) | (Notice & {
  sessionUpdate: 'notice';
}) | (CompactionUpdate & {
  sessionUpdate: 'compaction_update';
}) | (CompactionSummaryChunk & {
  sessionUpdate: 'compaction_summary_chunk';
}) | (SubagentUpdate & {
  sessionUpdate: 'subagent_update';
}) | (SessionMessage & {
  sessionUpdate: 'session_message';
}) | (SessionMessageChunk & {
  sessionUpdate: 'session_message_chunk';
});
export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
export type PermissionOption = {
  optionId: PermissionOptionId;
  name: string;
  kind: PermissionOptionKind;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type Implementation = {
  name: string;
  title?: string | null;
  version: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type PromptCapabilities = {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type McpCapabilities = {
  http?: boolean;
  sse?: boolean;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionListCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionDeleteCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionAdditionalDirectoriesCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionSystemPromptOverrideCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionSystemPromptModeCapabilities = {
  override?: SessionSystemPromptOverrideCapabilities | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionSystemPromptCapabilities = {
  mode?: SessionSystemPromptModeCapabilities | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionResumeCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionCloseCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type SessionCapabilities = {
  list?: SessionListCapabilities | null;
  delete?: SessionDeleteCapabilities | null;
  additionalDirectories?: SessionAdditionalDirectoriesCapabilities | null;
  systemPrompt?: SessionSystemPromptCapabilities | null;
  resume?: SessionResumeCapabilities | null;
  close?: SessionCloseCapabilities | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type LogoutCapabilities = {
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AgentAuthCapabilities = {
  logout?: LogoutCapabilities | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AgentCapabilities = {
  loadSession?: boolean;
  promptCapabilities?: PromptCapabilities;
  mcpCapabilities?: McpCapabilities;
  sessionCapabilities?: SessionCapabilities;
  auth?: AgentAuthCapabilities;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AuthMethodId = string;
export type AuthMethodTerminal = {
  id: AuthMethodId;
  name: string;
  description?: string | null;
  args?: Array<string>;
  env?: {
    [key: string]: string;
  };
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AuthMethodAgent = {
  id: AuthMethodId;
  name: string;
  description?: string | null;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type AuthMethod = (AuthMethodTerminal & {
  type: 'terminal';
}) | AuthMethodAgent;
export type HttpHeader = {
  name: string;
  value: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type McpServerHttp = {
  name: string;
  url: string;
  headers: Array<HttpHeader>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type McpServerSse = {
  name: string;
  url: string;
  headers: Array<HttpHeader>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type EnvVariable = {
  name: string;
  value: string;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type McpServerStdio = {
  name: string;
  command: string;
  args: Array<string>;
  env: Array<EnvVariable>;
  _meta?: {
    [key: string]: unknown;
  } | null;
};
export type McpServer = (McpServerHttp & {
  type: 'http';
}) | (McpServerSse & {
  type: 'sse';
}) | McpServerStdio;
