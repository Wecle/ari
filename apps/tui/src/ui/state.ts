import { type ContextUsageSnapshot, compactionDataSchema } from '@wecle/ari-kernel';
import type { ProviderDefinition } from '@wecle/ari-runtime/auth';
import type { UIMessage } from 'ai';
import type { SkillMeta } from './commands';

export interface SessionSummary {
  id: string;
  title?: string;
  messageCount: number;
  updatedAt: number;
}

export interface ToolActivityEntry {
  id: string;
  toolName: string;
  inputPreview: string;
  progress?: string;
  outputPreview?: string;
  isError?: boolean;
  done: boolean;
}

export type ChatItem =
  | {
      kind: 'user';
      id: string;
      text: string;
    }
  | {
      kind: 'assistant';
      id: string;
      reasoning: string;
      tools: ToolActivityEntry[];
      text: string;
      meta?: string;
      streaming: boolean;
      startedAt?: number;
    }
  | {
      kind: 'system';
      id: string;
      tone: 'info' | 'ok' | 'warn' | 'error';
      title?: string;
      text: string;
    };

export interface PendingApproval {
  toolName: string;
  inputPreview: string;
  resolve: (decision: 'yes' | 'no' | 'always') => void;
}

export type LoginModalStep =
  | {
      kind: 'select_provider';
      providers: ProviderDefinition[];
      selectedIndex: number;
    }
  | {
      kind: 'select_method';
      provider: ProviderDefinition;
      selectedIndex: number; // 0 = OAuth, 1 = API Key
    }
  | {
      kind: 'input_text';
      title: string;
      subtitle?: string;
      prompt: string;
      value: string;
      secret: boolean;
      placeholder?: string;
      allowEmpty?: boolean;
      onSubmit: (value: string) => void;
    }
  | {
      kind: 'oauth_progress';
      provider: ProviderDefinition;
      authUrl?: string;
      deviceCode?: { verificationUri: string; userCode: string };
      status: string;
      prompt?: {
        message: string;
        secret: boolean;
        value: string;
        placeholder?: string;
        resolve: (val: string) => void;
      };
      error?: string;
    };

export interface TuiState {
  version: string;
  cwd: string;
  modelLabel: string | null;
  authSource: string | null;
  mcpServerCount: number;
  mcpToolCount: number;
  skills: SkillMeta[];
  contextUsage: ContextUsageSnapshot;

  focus: 'input' | 'sessions';
  sidebarOpen: boolean;
  sessions: SessionSummary[];
  activeSessionId: string;
  selectedSessionIndex: number;

  items: ChatItem[];
  /** Number of rendered lines scrolled upward from the bottom (`0` = pinned to bottom). */
  scrollOffset: number;
  /** Maximum valid scrollOffset observed in the last render pass. */
  maxScrollOffset: number;

  busy: boolean;
  spinnerFrame: number;
  statusMessage: string | null;
  autoApprove: boolean;
  pendingApproval: PendingApproval | null;

  input: string;
  /** Character index inside `input` (UTF-16 / code-point aware via `[...input]`). */
  cursor: number;
  inputHistory: string[];
  historyIndex: number;
  slashIndex: number;

  modal: LoginModalStep | null;
  ctrlCPressedAt: number;
}

/** Converts persisted AI SDK `UIMessage[]` into displayable `ChatItem[]` for the chat pane. */
export function uiMessagesToChatItems(messages: readonly UIMessage[]): ChatItem[] {
  const out: ChatItem[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      const compactionParts = msg.parts.filter((p) => p.type === 'data-compaction');
      if (compactionParts.length > 0 && compactionParts.length === msg.parts.length) {
        const parsed = compactionDataSchema.safeParse(
          (compactionParts[0] as { data?: unknown }).data,
        );
        if (parsed.success) {
          out.push({
            kind: 'system',
            id: msg.id,
            tone: 'info',
            title: 'Context compacted',
            text: parsed.data.summary,
          });
        }
        continue;
      }
      const text = msg.parts
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('');
      if (text) out.push({ kind: 'user', id: msg.id, text });
      continue;
    }
    if (msg.role === 'assistant') {
      let reasoning = '';
      let text = '';
      const tools: ToolActivityEntry[] = [];
      for (const part of msg.parts) {
        if (part.type === 'reasoning' && 'text' in part && typeof part.text === 'string') {
          reasoning += part.text;
        } else if (part.type === 'text' && 'text' in part && typeof part.text === 'string') {
          text += part.text;
        } else if (typeof part.type === 'string' && part.type.startsWith('tool-')) {
          const p = part as unknown as {
            toolCallId?: string;
            toolName?: string;
            input?: unknown;
            output?: unknown;
            state?: string;
            errorText?: string;
          };
          const toolName = p.toolName ?? part.type.slice(5);
          const outputStr =
            typeof p.output === 'string'
              ? p.output
              : p.output !== undefined
                ? JSON.stringify(p.output)
                : p.errorText;
          tools.push({
            id: p.toolCallId ?? `${msg.id}-t-${tools.length}`,
            toolName,
            inputPreview: JSON.stringify(p.input ?? {}).slice(0, 140),
            ...(outputStr ? { outputPreview: outputStr.slice(0, 160) } : {}),
            isError: p.state === 'output-error',
            done: true,
          });
        }
      }
      if (reasoning || text || tools.length > 0) {
        out.push({
          kind: 'assistant',
          id: msg.id,
          reasoning,
          tools,
          text,
          streaming: false,
        });
      }
    }
  }
  return out;
}
