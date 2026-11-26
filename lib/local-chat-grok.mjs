import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveToolPath } from './paths.mjs';
import { digest, openChatIntake, eligibleText } from './local-chat-intake.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Only plain native TUI launches and a small allowlist of data-only options. Never log argv.
export function isGrokInteractiveProcess(proc, expectedExe, openedMs) {
  if (!Number.isFinite(proc?.started) || !Number.isFinite(openedMs) || proc.started > openedMs) return false;
  if (!expectedExe || !proc?.ExecutablePath || typeof proc.CommandLine !== 'string' ||
      resolve(proc.ExecutablePath).toLowerCase() !== resolve(expectedExe).toLowerCase()) return false;
  const words = proc.CommandLine.match(/"[^"]*"|[^\s"]+/g);
  if (!words?.length || words.join(' ') !== proc.CommandLine.trim().replace(/\s+/g, ' ')) return false;
  const [exe, ...args] = words.map(s => s.replace(/^"(.*)"$/, '$1'));
  if (resolve(exe).toLowerCase() !== resolve(expectedExe).toLowerCase() && !/^grok(?:\.exe)?$/i.test(exe)) return false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['--continue','-c','--fullscreen','--no-alt-screen','--minimal','--no-plan','--no-subagents','--disable-web-search'].includes(arg)) continue;
    if (arg === '--resume' || arg === '-r') {
      if (uuid.test(args[i + 1])) i++;
      continue;
    }
    if (!['--cwd','--model','-m','--session-id','-s','--reasoning-effort','--sandbox'].includes(arg) ||
        !args[i + 1] || /^-/.test(args[i + 1])) return false;
    i++;
  }
  return true;
}

function inspectGrokPid(pid, openedMs) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const res = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter "ProcessId = ' +
    pid + '" | Select-Object ExecutablePath,CommandLine,@{n="started";e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true, timeout: 6000, maxBuffer: 32768 });
  if (res.status !== 0) throw new Error('Process inspection unavailable');
  if (!res.stdout.trim()) return false;
  const proc = JSON.parse(res.stdout.replace(/^\uFEFF/, ''));
  return isGrokInteractiveProcess(proc, resolveToolPath('grok'), openedMs);
}

export function recordGrokSubmit(dataDir, input, env = process.env, inspect = inspectGrokPid, now = Date.now()) {
  const db = openChatIntake(dataDir);
  if (!db) return;
  try {
    if (env.GROK_HOOK_EVENT !== 'user_prompt_submit' || env.GROK_SESSION_ID !== input?.sessionId ||
        input?.hookEventName !== 'user_prompt_submit' || !uuid.test(input.sessionId) ||
        typeof input.promptId !== 'string' || !input.promptId || input.promptId.length > 150 ||
        typeof input.prompt !== 'string' || !eligibleText(input.prompt) ||
        Object.keys(input).some(k => !['hookEventName','sessionId','cwd','workspaceRoot','timestamp','promptId',
          'permissionMode','prompt','hook_event_name','session_id','permission_mode'].includes(k))) return;
    const { home, since } = db.prepare('SELECT home,since FROM enrollment').get();
    const ts = Date.parse(input.timestamp);
    if (!Number.isFinite(ts) || ts < Date.parse(since) || ts > now || now - ts > 120000) return;
    const registry = join(home, '.grok', 'active_sessions.json');
    if (realpathSync.native(registry).toLowerCase() !== resolve(registry).toLowerCase() ||
        statSync(registry).size > 4 * 1024 * 1024) return;
    const data = JSON.parse(readFileSync(registry, 'utf8'));
    const rows = (Array.isArray(data) ? data : data?.sessions)?.filter(row => row?.session_id === input.sessionId);
    if (rows?.length !== 1) return;
    const openedMs = Date.parse(rows[0].opened_at);
    if (!Number.isFinite(openedMs) || openedMs > ts || !inspect(rows[0].pid, openedMs)) return;
    db.prepare('INSERT OR IGNORE INTO grok_submits(session,event,signature,ts) VALUES(?,?,?,?)')
      .run(input.sessionId, digest(JSON.stringify([input.sessionId, input.promptId])), digest(input.prompt), ts);
    db.prepare("UPDATE stats SET last_verified_submit=? WHERE provider='grok'").run(new Date(ts).toISOString());
  } finally { db.close(); }
}
