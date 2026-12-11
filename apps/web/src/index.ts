import { resolve } from 'node:path';
import { createSkillProvider } from '@wecle/ari-skills';
import { loadSkillRegistry } from '@wecle/ari-skills/fs';
import { createAriWebServer } from './server';

async function main() {
  const port = Number(process.env.PORT ?? 3456);
  const skillsDir = process.env.ARI_SKILLS_DIR
    ? resolve(process.cwd(), process.env.ARI_SKILLS_DIR)
    : resolve(process.cwd(), 'skills');
  const registry = await loadSkillRegistry(skillsDir);
  const skills = registry.all().length > 0 ? createSkillProvider(registry) : undefined;

  const { server } = createAriWebServer({
    ...(skills ? { skills } : {}),
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Ari Web listening on http://127.0.0.1:${port}`);
    console.log(
      'Configure API keys or OAuth directly in the Settings drawer (saved to ~/.ari/auth.json).',
    );
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
