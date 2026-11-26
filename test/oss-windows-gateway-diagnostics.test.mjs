import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('background startup keeps diagnostics local and reports only the known exit code on early exit', () => {
  const source = readFileSync(new URL('../start-team.ps1', import.meta.url), 'utf8');
  assert.ok(source.includes('> "%__MY_AI_TEAM_LAUNCH_OUT%" 2> "%__MY_AI_TEAM_LAUNCH_ERR%"'));

  const match = source.match(/while \(\(Get-Date\) -lt \$deadline\) \{\s*(if \(\$launcherProc\.HasExited\) \{[\s\S]*?)\s*\$realPid = Get-ListeningPid -TargetPort \$resolvedPort/);
  assert.ok(match, 'expected the background readiness loop');
  const loop = match[1];
  assert.doesNotMatch(loop, /\bGet-Content\b|\$(?:errPreview|errLog|outLog)\b/i);
  assert.match(loop, /^if \(\$launcherProc\.HasExited\) \{\s*throw "server\.mjs exited early \(code \$\(\$launcherProc\.ExitCode\)\)\."\s*\}/);
  assert.match(loop, /if \(-not \$ready\) \{\s*throw 'server\.mjs did not pass \/api\/health within 15s\.'\s*\}$/);
});
