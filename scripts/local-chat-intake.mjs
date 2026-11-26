import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { TEAM_ROOT } from '../lib/paths.mjs';

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    baseline: { type: 'string' }, 'data-dir': { type: 'string' }, home: { type: 'string' },
    provider: { type: 'string' }, since: { type: 'string' }
  } });
  const [command] = positionals;
  const dataDir = resolve(values['data-dir'] || process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'));
  if (positionals.length !== 1) throw new Error('Expected one command');
  if (command === 'grok-hook-config') {
    const hook = { type: 'command', command: process.execPath,
      args: ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), 'grok-hook', '--data-dir', dataDir] };
    console.log(JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [hook] }] } }, null, 2));
  } else if (command === 'grok-hook') {
    // A collector outage must not block, modify, or echo an interactive turn.
    let stage = 'collector load';
    try {
      const { recordGrokSubmit } = await import('../lib/local-chat-grok.mjs');
      stage = 'hook input';
      let size = 0;
      const chunks = [];
      for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size <= 65536) chunks.push(chunk);
      }
      if (size <= 65536) {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        stage = 'enrollment or submit verification';
        recordGrokSubmit(dataDir, input);
      }
    } catch {
      // Only a fixed stage label on stderr, never input, paths, argv or exception text.
      console.error('Local Grok intake skipped: ' + stage);
    }
  } else {
    const { getChatIntakeStatus, initializeChatIntake } = await import('../lib/local-chat-intake.mjs');
    if (command === 'init' && values.baseline && !values.provider) {
      const baseline = JSON.parse(readFileSync(values.baseline, 'utf8').replace(/^\uFEFF/, ''));
      initializeChatIntake(dataDir, baseline, values.home, values.since);
    } else if (command !== 'status' || values.baseline || values.home || values.since) {
      throw new Error('Use init --baseline FILE or status [--provider NAME]');
    }
    const status = getChatIntakeStatus(dataDir);
    if (values.provider && status.enabled) {
      const selected = status.providers.find(row => row.provider === values.provider);
      if (!selected) throw new Error('Unknown provider');
      status.providers = [selected];
    }
    console.log(JSON.stringify(status, null, 2));
  }
} catch (err) {
  console.error(err.code === 'EEXIST' ? 'Intake already initialized; checkpoints preserved' : 'Invalid request or unavailable local intake state');
  process.exitCode = 1;
}
