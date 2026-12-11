export interface SlashCommandItem {
  name: string;
  usage?: string;
  description: string;
  kind: 'command' | 'skill';
  /** If true, completing/executing keeps a trailing space for arguments instead of running immediately. */
  takesArg?: boolean;
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  {
    name: '/new',
    description: 'Create and switch to a new session',
    kind: 'command',
  },
  {
    name: '/sessions',
    description: 'Focus or toggle the left sessions sidebar',
    kind: 'command',
  },
  {
    name: '/resume',
    usage: '<session-id>',
    description: 'Switch to a saved session by id',
    kind: 'command',
    takesArg: true,
  },
  {
    name: '/fork',
    usage: '[title]',
    description: 'Fork the current session into a new branch',
    kind: 'command',
  },
  {
    name: '/rewind',
    usage: '[turns]',
    description: 'Revert recent turn(s) and restore workspace file checkpoints',
    kind: 'command',
  },
  {
    name: '/compact',
    usage: '[focus]',
    description: 'Compact conversation context into a summary',
    kind: 'command',
  },
  {
    name: '/context',
    description: 'Show detailed context window token usage',
    kind: 'command',
  },
  {
    name: '/login',
    usage: '[provider]',
    description: 'Configure API key or OAuth (OpenRouter / Copilot / Codex)',
    kind: 'command',
  },
  {
    name: '/logout',
    usage: '[provider]',
    description: 'Remove stored credential for a provider',
    kind: 'command',
  },
  {
    name: '/model',
    usage: '[provider/model]',
    description: 'Open model picker or switch provider and model',
    kind: 'command',
  },
  {
    name: '/rules',
    usage: '[reload]',
    description: 'Show loaded AGENTS.md / ARI.md instruction files',
    kind: 'command',
  },
  {
    name: '/auth',
    description: 'Show provider credential status (masked)',
    kind: 'command',
  },
  {
    name: '/approve',
    usage: '[on|off]',
    description: 'Toggle auto-approve mode (same as Shift+Tab)',
    kind: 'command',
  },
  {
    name: '/permissions',
    usage: '[reload|trust|allow|deny]',
    description: 'Inspect or manage layered tool permission rules',
    kind: 'command',
  },
  {
    name: '/mouse',
    usage: '[on|off]',
    description: 'Toggle mouse scroll & sidebar click tracking',
    kind: 'command',
  },
  {
    name: '/mcp',
    description: 'Show connected MCP servers and discovered tools',
    kind: 'command',
  },
  {
    name: '/skills',
    description: 'List loaded skills in the workspace',
    kind: 'command',
  },
  {
    name: '/clear',
    description: 'Clear current session history',
    kind: 'command',
  },
  {
    name: '/help',
    description: 'Show keyboard shortcuts and slash commands',
    kind: 'command',
  },
  {
    name: '/exit',
    description: 'Exit Ari TUI cleanly',
    kind: 'command',
  },
];

export interface SkillMeta {
  name: string;
  description: string;
}

/**
 * Returns matching slash commands (and workspace skills) when the input starts with `/`
 * and has no whitespace yet (command completion phase).
 */
export function filterSlashCommands(
  input: string,
  skills: readonly SkillMeta[] = [],
): SlashCommandItem[] {
  if (!input.startsWith('/')) return [];
  if (input.includes(' ') || input.includes('\n')) return [];
  const query = input.slice(1).toLowerCase();

  const all: SlashCommandItem[] = [
    ...BUILTIN_SLASH_COMMANDS,
    ...skills.map((s) => ({
      name: `/${s.name}`,
      description: s.description || 'Run workspace skill',
      kind: 'skill' as const,
      takesArg: true,
    })),
  ];

  if (!query) return all;

  const prefixMatches: SlashCommandItem[] = [];
  const nameMatches: SlashCommandItem[] = [];
  const descMatches: SlashCommandItem[] = [];
  for (const item of all) {
    const bare = item.name.slice(1).toLowerCase();
    if (bare.startsWith(query)) prefixMatches.push(item);
    else if (bare.includes(query)) nameMatches.push(item);
    else if (item.description.toLowerCase().includes(query)) descMatches.push(item);
  }
  const byName = [...prefixMatches, ...nameMatches];
  return byName.length > 0 ? byName : descMatches;
}
