import { spawn } from 'node:child_process';
import { stdin, stdout } from 'node:process';
import type { Interface as ReadlineInterface } from 'node:readline/promises';
import {
  type AuthContext,
  type AuthInteraction,
  type ConfigStore,
  type CredentialStore,
  getEffectiveProvider,
  listEffectiveProviders,
  listProviderStatuses,
  type ProviderDefinition,
} from '@wecle/ari-runtime/auth';

export function openBrowserBestEffort(url: string): void {
  let safeUrl: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
    safeUrl = parsed.toString();
  } catch {
    return;
  }

  try {
    const cmd =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'rundll32'
          : 'xdg-open';
    const args =
      process.platform === 'win32' ? ['url.dll,FileProtocolHandler', safeUrl] : [safeUrl];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // Headless / SSH environment where browser launcher does not exist — ignore safely.
    });
    child.unref();
  } catch {
    // Headless / SSH environment — user can click or copy the printed URL.
  }
}

/** Prompts for a secret on TTY without echoing plaintext characters; falls back to readline otherwise. */
async function promptSecret(
  rl: ReadlineInterface,
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return '';
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return (
      await (signal ? rl.question(label, { signal }) : rl.question(label)).catch(() => '')
    ).trim();
  }

  rl.pause();
  stdout.write(label);
  return new Promise<string>((resolve) => {
    let value = '';
    let done = false;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    const finish = (result: string) => {
      if (done) return;
      done = true;
      stdin.off('data', onData);
      stdin.off('end', onEof);
      stdin.off('close', onEof);
      signal?.removeEventListener('abort', onAbort);
      stdin.setRawMode(Boolean(wasRaw));
      stdout.write('\n');
      rl.resume();
      resolve(result.trim());
    };

    const onEof = () => finish('');
    const onAbort = () => finish('');

    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          finish(value);
          return;
        }
        if (ch === '\u0003' || ch === '\u0004') {
          // Ctrl+C or Ctrl+D
          finish('');
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          stdout.write('*');
        }
      }
    };

    stdin.on('data', onData);
    stdin.once('end', onEof);
    stdin.once('close', onEof);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function printAuthStatus(
  configStore: ConfigStore,
  credentialStore: CredentialStore,
  authContext: AuthContext,
): Promise<void> {
  const { defaultProvider, defaultModel, providers } = await listProviderStatuses(
    configStore,
    credentialStore,
    authContext,
  );
  console.log('\nProviders:');
  for (const p of providers) {
    const activeMark = p.id === defaultProvider ? '*' : ' ';
    const status = p.configured
      ? `\x1b[32mconfigured\x1b[0m (${p.authType}, ${p.source}, ${p.masked ?? 'set'})`
      : '\x1b[2mnot configured\x1b[0m';
    const oauthTag = p.supportsOAuth ? ' [OAuth]' : '';
    console.log(` ${activeMark} ${p.id.padEnd(15)} ${p.name}${oauthTag} — ${status}`);
  }
  if (defaultProvider) {
    console.log(
      `\nDefault: ${defaultProvider}/${defaultModel ?? providers.find((p) => p.id === defaultProvider)?.defaultModel ?? ''}\n`,
    );
  } else {
    console.log('\nNo default provider configured yet. Run /login to configure.\n');
  }
}

export async function runInteractiveLogin(args: {
  rl: ReadlineInterface;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  providerId?: string;
}): Promise<{ provider: ProviderDefinition; modelId: string } | null> {
  const { rl, configStore, credentialStore } = args;
  const config = await configStore.read();
  const providers = listEffectiveProviders(config);

  let selected: ProviderDefinition | undefined;
  if (args.providerId) {
    selected = getEffectiveProvider(args.providerId, config);
    if (!selected) {
      console.log(`Unknown provider "${args.providerId}".`);
      return null;
    }
  } else {
    console.log('\nSelect a provider to configure:');
    providers.forEach((p, index) => {
      const tag = p.oauth ? ' (API Key or OAuth)' : ' (API Key)';
      console.log(`  ${index + 1}. ${p.id.padEnd(15)} — ${p.name}${tag}`);
    });
    const choice = (await rl.question('\nProvider number or id (empty to cancel): ')).trim();
    if (!choice) return null;
    const byNum = Number(choice);
    selected =
      Number.isInteger(byNum) && byNum >= 1 && byNum <= providers.length
        ? providers[byNum - 1]
        : providers.find((p) => p.id === choice);
    if (!selected) {
      console.log(`Unknown selection "${choice}".`);
      return null;
    }
  }

  let method: 'api_key' | 'oauth' = 'api_key';
  if (selected.oauth) {
    const picked = (
      await rl.question(
        `Auth method for ${selected.name} — [1] OAuth (browser), [2] API Key (default 1): `,
      )
    ).trim();
    method = picked === '2' || picked.toLowerCase() === 'api_key' ? 'api_key' : 'oauth';
  }

  let baseURL = selected.baseURL;
  let defaultModel = selected.defaultModel;

  if (method === 'oauth' && selected.oauth) {
    const controller = new AbortController();
    const interaction: AuthInteraction = {
      notify(notice) {
        if (notice.type === 'auth_url') {
          console.log(`\nAuthorize URL:\n  ${notice.url}`);
          if (notice.instructions) console.log(notice.instructions);
          openBrowserBestEffort(notice.url);
        } else if (notice.type === 'device_code') {
          console.log(`\nOpen: ${notice.verificationUri}`);
          console.log(`Code: ${notice.userCode}`);
          if (notice.message) console.log(notice.message);
          openBrowserBestEffort(notice.verificationUri);
        } else {
          console.log(`\x1b[2m${notice.message}\x1b[0m`);
        }
      },
      async prompt(p) {
        if (p.type === 'secret') {
          return promptSecret(rl, `${p.message}: `, p.signal);
        }
        return p.signal
          ? rl.question(`${p.message}: `, { signal: p.signal })
          : rl.question(`${p.message}: `);
      },
    };

    try {
      const credential = await selected.oauth.login(interaction, controller.signal);
      await credentialStore.modify(selected.id, async () => credential);
      console.log(
        `\x1b[32mSaved OAuth credential for ${selected.name} to ~/.ari/auth.json (0600).\x1b[0m`,
      );
    } catch (error) {
      console.log(
        `\x1b[31mOAuth login failed: ${error instanceof Error ? error.message : String(error)}\x1b[0m`,
      );
      return null;
    }
  } else {
    if (selected.allowCustomBaseUrl) {
      const enteredUrl = (await rl.question(`Base URL [${baseURL}]: `)).trim();
      if (enteredUrl) baseURL = enteredUrl;
    }
    const key = await promptSecret(rl, `API Key for ${selected.name} (or $ENV_VAR): `);
    if (!key) {
      console.log('Cancelled (empty API key).');
      return null;
    }
    await credentialStore.modify(selected.id, async () => ({
      type: 'api_key',
      key,
    }));
    console.log(`\x1b[32mSaved API key for ${selected.name} to ~/.ari/auth.json (0600).\x1b[0m`);
  }

  const enteredModel = (await rl.question(`Default model [${defaultModel}]: `)).trim();
  if (enteredModel) defaultModel = enteredModel;

  const updated = await configStore.update((current) => ({
    ...current,
    defaultProvider: selected.id,
    defaultModel,
    providers: {
      ...current.providers,
      [selected.id]: {
        ...current.providers?.[selected.id],
        ...(baseURL !== selected.baseURL ? { baseURL } : {}),
        defaultModel,
      },
    },
  }));

  const effective = getEffectiveProvider(selected.id, updated) ?? {
    ...selected,
    baseURL,
    defaultModel,
  };
  console.log(`\x1b[32mActive provider set to ${effective.id}/${defaultModel}.\x1b[0m\n`);
  return { provider: effective, modelId: defaultModel };
}
