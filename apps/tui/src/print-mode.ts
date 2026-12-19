import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  type AgentEvent,
  type AgentProfile,
  type BeforeToolCallResult,
  type ContextUsageSnapshot,
  estimateContextUsage,
  type Hooks,
  type ModelPort,
  type ReasoningReplay,
  type SkillProvider,
  type TelemetrySink,
  type ToolDef,
  type TurnEnd,
  type TurnResult,
  type Usage,
} from '@wecle/ari-kernel';
import type { McpManager } from '@wecle/ari-mcp';
import {
  buildModelPort,
  resolveReasoningReplay,
  resolveSummaryModelPort,
} from '@wecle/ari-providers';
import {
  type AriBudgetConfig,
  type AriCompactionConfig,
  type CustomAgentDefinition,
  evaluatePermissionPolicy,
  getDefaultPrefixDriftTracker,
  getDefaultPrefixWarmthTracker,
  type LoadedAriSettings,
  loadAriSettings,
  loadCustomAgents,
  type PrefixDriftTracker,
  type PrefixWarmthTracker,
  type ProjectRulesBundle,
  type ResolvedSubagentModel,
  resolveHostTelemetrySink,
  type SessionStore,
} from '@wecle/ari-runtime';
import {
  type AuthContext,
  type ConfigStore,
  type CredentialStore,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
  getEffectiveProvider,
  resolveActiveModel,
  supportsDefaultSummaryCompaction,
  type WireApi,
} from '@wecle/ari-runtime/auth';
import { createSkillProvider } from '@wecle/ari-skills';
import { discoverSkillRegistry } from '@wecle/ari-skills/fs';
import type { FileCheckpointStore } from '@wecle/ari-tools-local';
import type { OutputFormat } from './cli-args';
import { parseModelOverride } from './cli-args';
import type { TuiContext } from './tools';
import { resolveMentionedFilesContext } from './ui/file-mentions';

export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;

export interface PrintModeToolCallRecord {
  toolCallId: string;
  toolName: string;
  input: unknown;
  content?: string;
  isError?: boolean;
}

export interface PrintModeJsonOutput {
  ok: boolean;
  sessionId?: string;
  model?: string;
  text?: string;
  reasoning?: string;
  toolCalls?: PrintModeToolCallRecord[];
  end?: TurnEnd;
  steps?: number;
  usage?: Usage;
  estimatedUsage?: ContextUsageSnapshot;
  error?: string;
  code?: string;
}

export interface RunPrintModeOptions {
  prompt?: string;
  outputFormat: OutputFormat;
  modelOverride?: string;
  /** Optional injected ModelPort (primarily for automated tests). */
  injectedModel?: {
    port: ModelPort;
    label: string;
    providerId?: string;
    modelId?: string;
    limits?: { contextWindowTokens: number; maxOutputTokensPerStep: number };
    wireApi?: WireApi;
  };
  sessionId: string;
  autoApprove: boolean;
  readOnly: boolean;
  cwd: string;
  ariHome?: string;
  projectRules: ProjectRulesBundle;
  settings?: LoadedAriSettings;
  checkpointStore?: FileCheckpointStore;
  includeWebTools?: boolean;
  includeSubagent?: boolean;
  store: SessionStore;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  authContext: AuthContext;
  prefixDrift?: PrefixDriftTracker;
  prefixWarmth?: PrefixWarmthTracker;
  mcp?: McpManager;
  skills?: SkillProvider<TuiContext>;
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable;
  stderr: Writable;
  signal?: AbortSignal;
  createProfile: (opts: {
    model: ModelPort;
    modelLabel?: string;
    providerId?: string;
    modelId?: string;
    reasoningReplay?: ReasoningReplay;
    budget?: AriBudgetConfig;
    compactionConfig?: AriCompactionConfig;
    summaryModel?: ModelPort;
    isSharedPrefixWarm?: () => boolean;
    telemetry?: TelemetrySink;
    extraTools?: ToolDef<TuiContext>[];
    skills?: SkillProvider<TuiContext>;
    projectRules?: ProjectRulesBundle;
    limits?: { contextWindowTokens: number; maxOutputTokensPerStep: number };
    wireApi?: WireApi;
    readOnly?: boolean;
    includeWebTools?: boolean;
    includeSubagent?: boolean;
    subagentModel?:
      | ModelPort
      | ((ctx: TuiContext) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel);
    customAgents?: readonly CustomAgentDefinition[];
    customAgentModel?:
      | ModelPort
      | ((
          ctx: TuiContext,
          modelOverride?: string,
        ) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel);
    interactivePermissions?: boolean;
    settings?:
      | Pick<LoadedAriSettings, 'hooks'>
      | (() => Pick<LoadedAriSettings, 'hooks'> | undefined);
    externalHooks?: Hooks<TuiContext>;
    cwd?: string;
    sessionId?: string;
    preferredSearchProvider?: 'tavily' | 'brave' | 'exa';
    evaluateToolPermission?: (
      toolName: string,
      input: unknown,
      ctx: TuiContext,
      options?: { headless?: boolean },
    ) => Promise<BeforeToolCallResult>;
    confirmTool?: (toolName: string, input: unknown) => Promise<boolean>;
    denyReason?: string;
  }) => AgentProfile<TuiContext>;
  runTurnFn: (args: {
    profile: AgentProfile<TuiContext>;
    store: SessionStore;
    sessionId: string;
    ctx: TuiContext;
    text: string;
    extraContextText?: string;
    checkpointStore?: FileCheckpointStore;
    headless?: boolean;
    prefixDrift?: PrefixDriftTracker;
    prefixWarmth?: PrefixWarmthTracker;
    telemetry?: TelemetrySink;
    signal: AbortSignal;
    onEvent?: (event: AgentEvent) => void;
    onContextUsage?: (usage: ContextUsageSnapshot) => void;
  }) => Promise<TurnResult>;
}

async function readPipedStdin(
  stream: Readable & { isTTY?: boolean },
): Promise<{ ok: true; text: string | null } | { ok: false; error: string }> {
  if (stream.isTTY) {
    return { ok: true, text: null };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      return {
        ok: false,
        error: `Piped stdin exceeds ${MAX_STDIN_BYTES} byte limit.`,
      };
    }
    chunks.push(buf);
  }
  if (total === 0) return { ok: true, text: null };
  const combined = Buffer.concat(chunks, total);
  const probeLen = Math.min(combined.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i += 1) {
    if (combined[i] === 0) {
      return {
        ok: false,
        error: 'Piped stdin appears to contain binary data (NUL byte detected).',
      };
    }
  }
  return { ok: true, text: combined.toString('utf8') };
}

function writeError(
  opts: Pick<RunPrintModeOptions, 'outputFormat' | 'stdout' | 'stderr'>,
  code: string,
  error: string,
  exitCode: number,
): number {
  if (opts.outputFormat === 'json') {
    const payload: PrintModeJsonOutput = { ok: false, code, error };
    opts.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    opts.stderr.write(`Error (${code}): ${error}\n`);
  }
  return exitCode;
}

/**
 * Executes a single non-interactive Ari turn (`ari -p "..."` or `stdin | ari -p`),
 * enforcing layered permission rules (`settings.json`), safe defaults, clean stdout,
 * and standard POSIX exit codes.
 */
export async function runPrintMode(opts: RunPrintModeOptions): Promise<number> {
  const stdinResult = await readPipedStdin(opts.stdin);
  if (!stdinResult.ok) {
    return writeError(opts, 'invalid_input', stdinResult.error, 2);
  }

  const promptArg = opts.prompt?.trim() ?? '';
  const pipedText = stdinResult.text?.trim() ?? '';

  if (!promptArg && !pipedText) {
    return writeError(
      opts,
      'missing_prompt',
      'Provide a prompt argument (ari -p "...") or pipe text via stdin.',
      2,
    );
  }

  const config = await opts.configStore.read();

  let port: ModelPort;
  let modelLabel: string;
  let resolvedProviderId: string | undefined;
  let resolvedModelId: string | undefined;
  let limits: { contextWindowTokens: number; maxOutputTokensPerStep: number };
  let wireApi: WireApi;

  if (opts.injectedModel) {
    port = opts.injectedModel.port;
    modelLabel = opts.injectedModel.label;
    resolvedProviderId = opts.injectedModel.providerId;
    resolvedModelId = opts.injectedModel.modelId;
    limits = opts.injectedModel.limits ?? {
      contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
      maxOutputTokensPerStep: DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
    };
    wireApi = opts.injectedModel.wireApi ?? 'chat-completions';
  } else {
    let providerId: string | undefined;
    let modelId: string | undefined;
    if (opts.modelOverride) {
      const parsed = parseModelOverride(opts.modelOverride, config);
      providerId = parsed.providerId;
      modelId = parsed.modelId;
      if (providerId && !getEffectiveProvider(providerId, config)) {
        return writeError(
          opts,
          'invalid_model',
          `Unknown provider "${providerId}" in --model "${opts.modelOverride}".`,
          2,
        );
      }
    }
    const active = await resolveActiveModel(
      opts.configStore,
      opts.credentialStore,
      opts.authContext,
      {
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
      },
    );
    if (!active) {
      return writeError(
        opts,
        'auth_missing',
        providerId
          ? `No credentials configured for provider "${providerId}". Run \`ari login ${providerId}\` first.`
          : 'No provider credentials configured. Run `ari login` or set an API key env var.',
        3,
      );
    }
    port = buildModelPort(active, opts.credentialStore, opts.authContext);
    modelLabel = `${active.provider.id}/${active.modelId}`;
    resolvedProviderId = active.provider.id;
    resolvedModelId = active.modelId;
    limits = {
      contextWindowTokens: active.limits.contextWindowTokens,
      maxOutputTokensPerStep: active.limits.maxOutputTokensPerStep,
    };
    wireApi = active.auth.auth.wireApi ?? active.provider.wireApi ?? 'chat-completions';
  }

  const loadedSettings =
    opts.settings ??
    (await loadAriSettings({
      cwd: opts.cwd,
      ...(opts.ariHome ? { ariHome: opts.ariHome } : {}),
    }));

  // Combine piped stdin & `@file` mentions into bounded `data-context` parts
  const contextBlocks: string[] = [];
  let promptText: string;
  if (promptArg && pipedText) {
    contextBlocks.push(`<stdin>\n${pipedText}\n</stdin>`);
    promptText = promptArg;
  } else {
    promptText = promptArg || pipedText;
  }

  const mentioned = await resolveMentionedFilesContext(opts.cwd, promptText);
  if (mentioned) {
    contextBlocks.push(mentioned.contextText);
  }
  const extraContextText = contextBlocks.length > 0 ? contextBlocks.join('\n\n') : undefined;

  const extraTools =
    !opts.readOnly && opts.mcp ? opts.mcp.toKernelTools<TuiContext>({ exposure: 'deferred' }) : [];

  const evaluateToolPermission = async (
    toolName: string,
    input: unknown,
    callCtx: TuiContext,
  ): Promise<BeforeToolCallResult> => {
    const evalRes = evaluatePermissionPolicy(loadedSettings.entries, {
      toolName,
      input,
      cwd: callCtx.cwd,
      readOnly: opts.readOnly,
      autoApprove: opts.autoApprove && !opts.readOnly,
    });
    if (evalRes.decision === 'allow') return { type: 'allow' };
    if (evalRes.decision === 'deny') return { type: 'deny', reason: evalRes.reason };
    return {
      type: 'deny',
      reason: `Non-interactive mode denied "${toolName}" (${evalRes.reason}). Re-run with --auto-approve or add an allow rule in ~/.ari/settings.json.`,
    };
  };

  const prefixDrift = opts.prefixDrift ?? getDefaultPrefixDriftTracker();
  const prefixWarmth = opts.prefixWarmth ?? getDefaultPrefixWarmthTracker();
  const [summaryModel, telemetry, discoveredSkills, loadedCustomAgents] = await Promise.all([
    supportsDefaultSummaryCompaction(limits)
      ? resolveSummaryModelPort({
          summaryModel: config.compaction?.summaryModel,
          config,
          configStore: opts.configStore,
          credentialStore: opts.credentialStore,
          authContext: opts.authContext,
        })
      : Promise.resolve(undefined),
    resolveHostTelemetrySink({
      telemetry: config.telemetry,
      authContext: opts.authContext,
      defaultServiceName: 'ari-tui',
    }),
    opts.skills
      ? Promise.resolve(undefined)
      : discoverSkillRegistry({
          cwd: opts.cwd,
          ...(opts.ariHome ? { ariHome: opts.ariHome } : {}),
          ...(process.env.ARI_SKILLS_DIR
            ? { extraDirs: [resolve(opts.cwd, process.env.ARI_SKILLS_DIR)] }
            : {}),
        })
          .then((reg) =>
            reg.all().length > 0
              ? (createSkillProvider(reg) as SkillProvider<TuiContext>)
              : undefined,
          )
          .catch(() => undefined),
    opts.includeSubagent
      ? loadCustomAgents({
          cwd: opts.cwd,
          ...(opts.ariHome ? { ariHome: opts.ariHome } : {}),
          workspaceTrusted: loadedSettings.workspaceTrusted,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const effectiveSkills = opts.skills ?? discoveredSkills;
  const resolvePrintSubagentModel = async (
    _ctx: TuiContext,
    modelOverride?: string,
  ): Promise<ResolvedSubagentModel> => {
    const spec = modelOverride ?? loadedSettings.subagentModel;
    if (spec && !opts.injectedModel) {
      const parsed = parseModelOverride(spec, config);
      const subActive = await resolveActiveModel(
        opts.configStore,
        opts.credentialStore,
        opts.authContext,
        {
          ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
          modelId: parsed.modelId,
        },
      ).catch(() => null);
      if (subActive) {
        const subWireApi =
          subActive.auth.auth.wireApi ?? subActive.provider.wireApi ?? 'chat-completions';
        return {
          port: buildModelPort(subActive, opts.credentialStore, opts.authContext),
          label: `${subActive.provider.id}/${subActive.modelId}`,
          providerId: subActive.provider.id,
          modelId: subActive.modelId,
          wireApi: subWireApi,
          reasoningReplay: resolveReasoningReplay({
            providerId: subActive.provider.id,
            wireApi: subWireApi,
            modelId: subActive.modelId,
          }),
          limits: {
            contextWindowTokens: subActive.limits.contextWindowTokens,
            maxOutputTokensPerStep: subActive.limits.maxOutputTokensPerStep,
          },
        };
      }
    }
    return {
      port,
      label: modelLabel,
      ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
      ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
      wireApi,
      limits,
    };
  };

  const profile = opts.createProfile({
    model: port,
    modelLabel,
    ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
    ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
    ...(config.budget ? { budget: config.budget } : {}),
    ...(config.compaction ? { compactionConfig: config.compaction } : {}),
    ...(summaryModel ? { summaryModel } : {}),
    isSharedPrefixWarm: () =>
      prefixWarmth.isWarm(opts.sessionId, modelLabel, config.compaction?.warmTtlMs),
    telemetry,
    extraTools,
    ...(effectiveSkills ? { skills: effectiveSkills } : {}),
    projectRules: opts.projectRules,
    limits,
    wireApi,
    readOnly: opts.readOnly,
    ...(opts.includeWebTools !== undefined ? { includeWebTools: opts.includeWebTools } : {}),
    ...(opts.includeSubagent !== undefined ? { includeSubagent: opts.includeSubagent } : {}),
    ...(loadedCustomAgents ? { customAgents: loadedCustomAgents.agents } : {}),
    customAgentModel: resolvePrintSubagentModel,
    interactivePermissions: false,
    settings: loadedSettings,
    cwd: opts.cwd,
    sessionId: opts.sessionId,
    ...(loadedSettings.webSearchProvider
      ? { preferredSearchProvider: loadedSettings.webSearchProvider }
      : {}),
    evaluateToolPermission,
  });

  const controller = new AbortController();
  const externalSignal = opts.signal;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let textOut = '';
  let reasoningOut = '';
  let lastUsageSnapshot: ContextUsageSnapshot | undefined;
  const toolCalls: PrintModeToolCallRecord[] = [];
  const toolById = new Map<string, PrintModeToolCallRecord>();

  const turnCtx: TuiContext = {
    cwd: opts.cwd,
    resolveEnv: async (name) => (await opts.authContext.env(name))?.value,
    checkUrlPermission: async (targetUrl) => {
      const res = evaluatePermissionPolicy(loadedSettings.entries, {
        toolName: 'web_fetch',
        input: { url: targetUrl.toString() },
        cwd: opts.cwd,
        readOnly: opts.readOnly,
        autoApprove: opts.autoApprove && !opts.readOnly,
      });
      return { allowed: res.decision === 'allow', reason: res.reason };
    },
  };

  try {
    const result = await opts.runTurnFn({
      profile,
      store: opts.store,
      sessionId: opts.sessionId,
      ctx: turnCtx,
      text: promptText,
      ...(extraContextText ? { extraContextText } : {}),
      ...(opts.checkpointStore ? { checkpointStore: opts.checkpointStore } : {}),
      headless: true,
      prefixDrift,
      prefixWarmth,
      telemetry,
      signal: controller.signal,
      onContextUsage(snapshot) {
        lastUsageSnapshot = snapshot;
      },
      onEvent(event) {
        if (event.type === 'text_delta') {
          textOut += event.text;
          if (opts.outputFormat === 'text') {
            opts.stdout.write(event.text);
          }
        } else if (event.type === 'reasoning_delta') {
          reasoningOut += event.text;
        } else if (event.type === 'tool_call') {
          const rec: PrintModeToolCallRecord = {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
          };
          toolCalls.push(rec);
          toolById.set(event.toolCallId, rec);
        } else if (event.type === 'tool_result') {
          const rec = toolById.get(event.toolCallId);
          if (rec) {
            rec.content = event.content;
            rec.isError = event.isError;
          }
        }
      },
    });

    if (!lastUsageSnapshot) {
      const persisted = await opts.store.get(opts.sessionId).catch(() => null);
      if (persisted) {
        lastUsageSnapshot = estimateContextUsage({
          system: persisted.systemPrompt,
          messages: persisted.messages,
          contextWindowTokens: limits.contextWindowTokens,
          ...(persisted.anchor ? { anchor: persisted.anchor } : {}),
        });
      }
    }

    const ok = result.end.reason === 'completed';
    if (opts.outputFormat === 'json') {
      const payload: PrintModeJsonOutput = {
        ok,
        sessionId: opts.sessionId,
        model: modelLabel,
        text: textOut,
        ...(reasoningOut ? { reasoning: reasoningOut } : {}),
        toolCalls,
        end: result.end,
        steps: result.steps,
        usage: result.usage,
        ...(lastUsageSnapshot ? { estimatedUsage: lastUsageSnapshot } : {}),
      };
      opts.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      if (textOut.length > 0 && !textOut.endsWith('\n')) {
        opts.stdout.write('\n');
      }
      if (!ok) {
        const msg =
          result.end.reason === 'error'
            ? `${result.end.code}: ${result.end.message}`
            : `Turn ended: ${result.end.reason}`;
        opts.stderr.write(`${msg}\n`);
      }
    }

    if (result.end.reason === 'completed') return 0;
    if (result.end.reason === 'aborted') return 130;
    if (result.end.reason === 'error' && result.end.code === 'auth') return 3;
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return writeError(opts, 'turn_failed', message, 1);
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
