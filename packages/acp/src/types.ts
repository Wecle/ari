export const ACP_PROTOCOL_VERSION = 1;
export const ARI_ACP_VERSION = '0.2.0';

export type AcpPermissionMode = 'default' | 'auto' | 'read-only';

export type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'other';

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type AcpStopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';

export type AcpPermissionOptionKind =
  | 'allow_once'
  | 'allow_always'
  | 'reject_once'
  | 'reject_always';

export interface AcpTextContentBlock {
  type: 'text';
  text: string;
}

export interface AcpImageContentBlock {
  type: 'image';
  data: string;
  mimeType: string;
  uri?: string;
}

export interface AcpEmbeddedResource {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface AcpResourceContentBlock {
  type: 'resource';
  resource: AcpEmbeddedResource;
}

export interface AcpResourceLinkContentBlock {
  type: 'resource_link';
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export type AcpContentBlock =
  | AcpTextContentBlock
  | AcpImageContentBlock
  | AcpResourceContentBlock
  | AcpResourceLinkContentBlock;

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
  auth?: Record<string, unknown>;
}

export interface AcpImplementationInfo {
  name: string;
  title?: string;
  version: string;
}

export interface AcpAgentCapabilities {
  loadSession: boolean;
  promptCapabilities: {
    image: boolean;
    audio?: boolean;
    embeddedContext: boolean;
  };
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AcpInitializeParams {
  protocolVersion?: number | string;
  clientCapabilities?: AcpClientCapabilities;
  clientInfo?: AcpImplementationInfo;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo: AcpImplementationInfo;
  agentCapabilities: AcpAgentCapabilities;
  authMethods: AcpAuthMethod[];
}

export interface AcpAuthenticateParams {
  methodId?: string;
}

export type AcpAuthenticateResult = Record<string, never>;

export interface AcpKeyValuePair {
  name: string;
  value: string;
}

export interface AcpMcpStdioServerInput {
  type?: 'stdio';
  name: string;
  command: string;
  args?: string[];
  env?: AcpKeyValuePair[] | Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface AcpMcpRemoteServerInput {
  type: 'http' | 'sse' | 'streamable-http';
  name: string;
  url: string;
  headers?: AcpKeyValuePair[] | Record<string, string>;
  timeoutMs?: number;
}

export type AcpMcpServerInput = AcpMcpStdioServerInput | AcpMcpRemoteServerInput;

export interface AcpSessionMode {
  id: AcpPermissionMode;
  name: string;
  description?: string;
}

export interface AcpSessionModeState {
  currentModeId: AcpPermissionMode;
  availableModes: AcpSessionMode[];
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers?: AcpMcpServerInput[] | Record<string, unknown>;
}

export interface AcpNewSessionResult {
  sessionId: string;
  modes: AcpSessionModeState;
}

export interface AcpLoadSessionParams {
  sessionId: string;
  cwd?: string;
  mcpServers?: AcpMcpServerInput[] | Record<string, unknown>;
}

export interface AcpLoadSessionResult {
  modes: AcpSessionModeState;
}

export interface AcpSetModeParams {
  sessionId: string;
  modeId: AcpPermissionMode;
}

export type AcpSetModeResult = Record<string, never>;

export interface AcpPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
}

export interface AcpPromptResult {
  stopReason: AcpStopReason;
}

export interface AcpCancelParams {
  sessionId: string;
}

export interface AcpToolCallLocation {
  path: string;
  line?: number;
}

export interface AcpToolCallContentBlock {
  type: 'content';
  content: AcpContentBlock;
}

export interface AcpToolCallDiffBlock {
  type: 'diff';
  path: string;
  oldText?: string | null;
  newText: string;
}

export type AcpToolCallContent = AcpToolCallContentBlock | AcpToolCallDiffBlock;

export type AcpSessionUpdate =
  | {
      sessionUpdate: 'user_message_chunk';
      content: AcpContentBlock;
      messageId?: string;
    }
  | {
      sessionUpdate: 'agent_message_chunk';
      content: AcpContentBlock;
      messageId?: string;
    }
  | {
      sessionUpdate: 'agent_thought_chunk';
      content: AcpContentBlock;
      messageId?: string;
    }
  | {
      sessionUpdate: 'tool_call';
      toolCallId: string;
      title: string;
      name?: string;
      kind: AcpToolKind;
      status: AcpToolCallStatus;
      rawInput?: Record<string, unknown>;
      rawOutput?: Record<string, unknown>;
      locations?: AcpToolCallLocation[];
      content?: AcpToolCallContent[];
    }
  | {
      sessionUpdate: 'tool_call_update';
      toolCallId: string;
      title?: string;
      name?: string;
      kind?: AcpToolKind;
      status?: AcpToolCallStatus;
      rawInput?: Record<string, unknown>;
      rawOutput?: Record<string, unknown>;
      locations?: AcpToolCallLocation[];
      content?: AcpToolCallContent[];
    }
  | {
      sessionUpdate: 'current_mode_update';
      currentModeId: AcpPermissionMode;
    };

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: AcpSessionUpdate;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind;
}

export interface AcpRequestPermissionToolCall {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: AcpToolKind;
  status?: AcpToolCallStatus;
  rawInput?: Record<string, unknown>;
  locations?: AcpToolCallLocation[];
  content?: AcpToolCallContent[];
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: AcpRequestPermissionToolCall;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface AcpRequestPermissionResult {
  outcome: AcpPermissionOutcome;
}
