import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  type AgentEvent,
  type AgentProfile,
  buildSystemPrompt,
  fromAiSdk,
  type Hooks,
  type ModelPort,
  runTurn,
  type SkillProvider,
  skillCatalogPipe,
  type TurnResult,
  toolCatalogPipe,
} from '@wecle/ari-kernel';
import { createMemorySessionStore, type SessionStore } from '@wecle/ari-runtime';
import {
  type AuthContext,
  type ConfigStore,
  type CredentialStore,
  createNodeAuthContext,
  defaultAuthFilePath,
  defaultConfigFilePath,
  FileConfigStore,
  FileCredentialStore,
  getEffectiveProvider,
  resolveActiveModel,
  resolveAriHome,
} from '@wecle/ari-runtime/auth';
import { createSkillProvider } from '@wecle/ari-skills';
import { loadSkillRegistry } from '@wecle/ari-skills/fs';
import type { UIMessage } from 'ai';
import { printAuthStatus, runInteractiveLogin } from './auth-flow';
import { builtinTuiTools, type TuiContext } from './tools';

export interface CreateTuiProfileOptions {
  model: ModelPort;
  modelLabel?: string;
  skills?: SkillProvider<TuiContext>;
  confirmTool?: (toolName: string, input: unknown) => Promise<boolean>;
}

export function createTuiProfile(options: CreateTuiProfileOptions): AgentProfile<TuiContext> {
  const tools = builtinTuiTools;
  const hooks: Hooks<TuiContext> = {
    async beforeToolCall(call) {
      if (call.toolName !== 'run_command') return { type: 'allow' };
      if (!options.confirmTool) return { type: 'allow' };
      const approved = await options.confirmTool(call.toolName, call.input);
      return approved ? { type: 'allow' } : { type: 'deny', reason: 'User rejected command.' };
    },
  };

  return {
    name: 'ari-tui',
    model: options.model,
    ...(options.modelLabel ? { modelLabel: options.modelLabel } : {}),
    tools,
    ...(options.skills ? { skills: options.skills } : {}),
    prompt: {
      system: {
        static: [
          {
            id: 'identity',
            render: () =>
              'You are Ari, a concise and capable terminal AI assistant. Use tools when inspecting files or executing workspace commands.',
          },
        ],
        session: [
          toolCatalogPipe(tools),
          ...(options.skills ? [skillCatalogPipe(options.skills)] : []),
        ],
      },
    },
    limits: {
      contextWindowTokens: 128_000,
      maxOutputTokensPerStep: 8_192,
    },
    budget: {
      maxSteps: 16,
      maxToolCalls: 40,
      maxTotalTokens: 200_000,
      maxWallMs: 300_000,
    },
    hooks,
    generateId: () => randomUUID(),
  };
}

export async function runTuiTurn(args: {
  profile: AgentProfile<TuiContext>;
  store: SessionStore;
  sessionId: string;
  ctx: TuiContext;
  text: string;
  explicitSkills?: string[];
  signal: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}): Promise<TurnResult> {
  let session = await args.store.get(args.sessionId);
  if (!session) {
    const system = buildSystemPrompt(args.profile.prompt, args.ctx);
    session = await args.store.create(args.sessionId, system);
  }

  const userMessage: UIMessage = {
    id: randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text: args.text }],
  };

  const appended: UIMessage[] = [userMessage];
  let lastAnchor = session.anchor;

  const gen = runTurn({
    profile: args.profile,
    ctx: args.ctx,
    system: session.systemPrompt,
    history: session.messages,
    userMessage,
    ...(args.explicitSkills?.length ? { explicitSkills: args.explicitSkills } : {}),
    ...(lastAnchor ? { initialAnchor: lastAnchor } : {}),
    signal: args.signal,
    runId: randomUUID(),
  });

  let next = await gen.next();
  while (!next.done) {
    const event = next.value;
    args.onEvent?.(event);
    if (event.type === 'step_end') {
      appended.push(...event.messages);
      const assistant = [...event.messages].reverse().find((m) => m.role === 'assistant');
      if (assistant && event.usage.inputTokens > 0) {
        lastAnchor = {
          tokens: event.usage.inputTokens + event.usage.outputTokens,
          afterMessageId: assistant.id,
        };
      }
    }
    next = await gen.next();
  }

  await args.store.append(args.sessionId, appended, lastAnchor);
  return next.value;
}

async function resolveModelPort(
  configStore: ConfigStore,
  credentialStore: CredentialStore,
  authContext: AuthContext,
): Promise<{ port: ModelPort; label: string; source: string; providerId: string } | null> {
  const active = await resolveActiveModel(configStore, credentialStore, authContext);
  if (!active) return null;
  const provider = createOpenAICompatible({
    name: active.provider.id,
    apiKey: active.auth.auth.apiKey,
    baseURL: active.auth.auth.baseUrl ?? active.provider.baseURL,
    ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
  });
  return {
    port: fromAiSdk(provider.chatModel(active.modelId)),
    label: `${active.provider.id}/${active.modelId}`,
    source: active.auth.source,
    providerId: active.provider.id,
  };
}

async function main() {
  const cwd = process.cwd();
  const ariHome = resolveAriHome();
  const configStore = new FileConfigStore(defaultConfigFilePath(ariHome));
  const credentialStore = new FileCredentialStore(defaultAuthFilePath(ariHome));
  const authContext = createNodeAuthContext({ cwd, ariHome });

  const [subcommand, subArg] = process.argv.slice(2);
  const rl = createInterface({ input: stdin, output: stdout });

  try {
    if (subcommand === 'auth' || subcommand === 'status') {
      await printAuthStatus(configStore, credentialStore, authContext);
      return;
    }
    if (subcommand === 'login') {
      await runInteractiveLogin({ rl, configStore, credentialStore, providerId: subArg });
      return;
    }
    if (subcommand === 'logout') {
      const target = subArg ?? (await configStore.read()).defaultProvider;
      if (!target) {
        console.log('Specify a provider to log out, e.g. `ari logout deepseek`.');
        return;
      }
      await credentialStore.delete(target);
      console.log(`Removed stored credential for "${target}".`);
      return;
    }

    const skillsDir = process.env.ARI_SKILLS_DIR
      ? resolve(cwd, process.env.ARI_SKILLS_DIR)
      : resolve(cwd, 'skills');
    const registry = await loadSkillRegistry(skillsDir);
    const skills = registry.all().length > 0 ? createSkillProvider(registry) : undefined;
    const autoApprove = process.env.ARI_AUTO_APPROVE === '1';

    let current = await resolveModelPort(configStore, credentialStore, authContext);
    if (!current) {
      console.log('No API key or OAuth login found yet. Starting first-time setup...');
      const configured = await runInteractiveLogin({ rl, configStore, credentialStore });
      if (!configured) {
        console.log('No provider configured. Run `/login` anytime to configure.');
        return;
      }
      current = await resolveModelPort(configStore, credentialStore, authContext);
    }

    const store = createMemorySessionStore();
    const sessionId = 'tui-main';

    console.log(
      `Ari TUI ready (${current ? `${current.label} via ${current.source}` : 'unconfigured'}, cwd: ${cwd}, skills: ${registry.all().length})`,
    );
    console.log(
      'Commands: /login [provider], /logout [provider], /model [provider/model], /auth, /skills, /clear, /exit\n',
    );

    for (;;) {
      const line = (await rl.question('you> ')).trim();
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        console.log(
          [
            'Commands:',
            '  /login [provider]         Configure API key or OAuth login (saved to ~/.ari/auth.json)',
            '  /logout [provider]        Remove stored credential',
            '  /model [provider/model]   View or switch active provider/model',
            '  /auth                     Show configured providers & masked credentials',
            '  /skills                   List loaded skills',
            '  /clear                    Reset conversation history',
            '  /exit                     Quit',
          ].join('\n'),
        );
        continue;
      }
      if (line === '/auth') {
        await printAuthStatus(configStore, credentialStore, authContext);
        continue;
      }
      if (line === '/login' || line.startsWith('/login ')) {
        const providerId = line.slice('/login'.length).trim() || undefined;
        await runInteractiveLogin({ rl, configStore, credentialStore, providerId });
        current = await resolveModelPort(configStore, credentialStore, authContext);
        continue;
      }
      if (line === '/logout' || line.startsWith('/logout ')) {
        const target =
          line.slice('/logout'.length).trim() || (await configStore.read()).defaultProvider;
        if (!target) {
          console.log('Usage: /logout <provider>');
          continue;
        }
        await credentialStore.delete(target);
        console.log(`Logged out "${target}".`);
        current = await resolveModelPort(configStore, credentialStore, authContext);
        continue;
      }
      if (line === '/model' || line.startsWith('/model ')) {
        const arg = line.slice('/model'.length).trim();
        if (!arg) {
          console.log(
            current
              ? `Active: ${current.label} (${current.source})`
              : 'No active model configured.',
          );
          continue;
        }
        const config = await configStore.read();
        const slash = arg.indexOf('/');
        const nextProvider =
          slash > 0 ? arg.slice(0, slash) : (config.defaultProvider ?? current?.providerId);
        const nextModel = slash > 0 ? arg.slice(slash + 1) : arg;
        if (!nextProvider || !getEffectiveProvider(nextProvider, config)) {
          console.log(
            `Unknown provider "${nextProvider ?? ''}". Try /model deepseek/deepseek-chat`,
          );
          continue;
        }
        await configStore.update((c) => ({
          ...c,
          defaultProvider: nextProvider,
          defaultModel: nextModel,
        }));
        current = await resolveModelPort(configStore, credentialStore, authContext);
        console.log(
          current
            ? `Switched to ${current.label} (${current.source}).`
            : `Saved ${nextProvider}/${nextModel}, but no credential found — run /login ${nextProvider}.`,
        );
        continue;
      }
      if (line === '/skills') {
        const list = registry.all();
        console.log(
          list.length === 0
            ? 'No skills loaded. Set ARI_SKILLS_DIR or place SKILL.md files under ./skills.'
            : list.map((s) => `  /${s.name} — ${s.description}`).join('\n'),
        );
        continue;
      }
      if (line === '/clear') {
        await store.clear(sessionId);
        console.log('Session cleared.');
        continue;
      }

      // Resolve fresh before every turn so OAuth tokens auto-refresh transparently.
      current = await resolveModelPort(configStore, credentialStore, authContext);
      if (!current) {
        console.log('No active credentials. Run /login to configure a provider.\n');
        continue;
      }

      const profile = createTuiProfile({
        model: current.port,
        modelLabel: current.label,
        ...(skills ? { skills } : {}),
        confirmTool: async (toolName, input) => {
          if (autoApprove) return true;
          const answer = await rl.question(
            `\n[approve] Allow ${toolName}(${JSON.stringify(input)})? [y/N] `,
          );
          return answer.trim().toLowerCase() === 'y';
        },
      });

      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.once('SIGINT', onSigint);
      let wroteReasoning = false;
      let wroteText = false;

      try {
        const result = await runTuiTurn({
          profile,
          store,
          sessionId,
          ctx: { cwd },
          text: line,
          signal: controller.signal,
          onEvent(event) {
            switch (event.type) {
              case 'reasoning_delta':
                if (!wroteReasoning) {
                  stdout.write('\x1b[2m[thinking] ');
                  wroteReasoning = true;
                }
                stdout.write(event.text);
                break;
              case 'text_delta':
                if (wroteReasoning && !wroteText) {
                  stdout.write('\x1b[0m\n');
                }
                wroteText = true;
                stdout.write(event.text);
                break;
              case 'tool_call':
                stdout.write(
                  `\n\x1b[36m[tool] ${event.toolName}(${JSON.stringify(event.input)})\x1b[0m\n`,
                );
                break;
              case 'tool_progress':
                stdout.write(`\x1b[2m[progress] ${event.message}\x1b[0m\n`);
                break;
              case 'tool_result':
                stdout.write(
                  `\x1b[2m[result:${event.toolName}] ${event.isError ? 'ERROR: ' : ''}${event.content.slice(0, 160)}\x1b[0m\n`,
                );
                break;
              case 'compaction_start':
                stdout.write('\n\x1b[33m[compacting conversation...]\x1b[0m\n');
                break;
            }
          },
        });
        if (wroteReasoning && !wroteText) stdout.write('\x1b[0m');
        stdout.write(
          `\n\x1b[2m(${result.end.reason} | steps=${result.steps} in=${result.usage.inputTokens} out=${result.usage.outputTokens})\x1b[0m\n\n`,
        );
      } finally {
        process.off('SIGINT', onSigint);
      }
    }
  } finally {
    rl.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
