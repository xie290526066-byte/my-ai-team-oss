import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('../start-team.ps1', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function body(name) {
  const match = source.match(new RegExp(`^function ${name}\\b[\\s\\S]*?^}`, 'm'));
  assert.ok(match, name);
  return match[0];
}

test('direct background launch owns the data-directory lock from preflight through commit or cleanup', () => {
  assert.match(body('Enter-GatewayStartLock'), /Join-Path \$runDir 'server\.start\.lock'[\s\S]*?\[System\.IO\.FileShare\]::None/);
  const launch = source.slice(source.indexOf('\ntry {\n  Apply-GatewayEnv'));
  let pos = 0;
  for (const step of ['Apply-GatewayEnv', 'if ($DesktopConsole -and (Use-DesktopGateway))',
    '$startLock = Enter-GatewayStartLock', 'Confirm-GatewayStartPort', 'Assert-GatewayRecordAvailable',
    "$launcherProc = Start-Process -FilePath 'cmd.exe'", 'Write-PidState -TargetPid $realPid',
    'Stop-GatewayLaunch $launcherProc', '} finally {\n  if ($null -ne $startLock) { $startLock.Dispose() }']) {
    const next = launch.indexOf(step, pos);
    assert.notEqual(next, -1, step);
    pos = next + step.length;
  }
});

const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const args = ['-NoProfile', '-NonInteractive', '-Command'];
const skip = spawnSync(shell, [...args, 'exit 0']).error?.code === 'ENOENT' && 'PowerShell not installed';
const functions = ['Get-GatewaySettings', 'Test-PidRecord', 'Test-PinnedGatewayListener',
  'Test-VerifiedDesktopGateway', 'Confirm-GatewayStartPort', 'Assert-GatewayRecordAvailable',
  'Show-GatewayStatus', 'Stop-OwnedGateway'].map(body).join('\n');

// Run only the decision functions. All listener, process, task and PID-file operations are doubles.
const fixture = String.raw`
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$resolvedPort = 18980
$resolvedDataDir = 'fixture-data'
$pidFile = 'fixture-pid'
$outLog = 'fixture-out'
$errLog = 'fixture-err'
$TaskName = 'gateway'
$RoutineTaskName = 'routine'
$Background = $true
$DesktopConsole = $Tunnel = $Lan = $DataDir = $AllowedHosts = $TrustedProxies = $null
$healthy = $server = $present = $live = $true
$p = [pscustomobject]@{ StartTime = [DateTime]::UtcNow; HasExited = $false; Listener = 73; Removed = $false }
$p | Add-Member ScriptMethod Dispose {}
$p | Add-Member ScriptMethod Kill { $this.HasExited = $true; $this.Listener = $null }
$p | Add-Member ScriptMethod WaitForExit { return $this.HasExited }
$record = [pscustomobject]@{ pid = 73; port = $resolvedPort; dataDir = $resolvedDataDir;
  startTimeFileTimeUtc = $p.StartTime.ToFileTimeUtc(); settings = [pscustomobject](Get-GatewaySettings) }
function Get-ListeningPid($TargetPort) { if ($TargetPort -eq $resolvedPort) { return $p.Listener } }
function Get-PinnedProcess($TargetPid) { if ($live -and $TargetPid -eq 73) { return $p } }
function Test-IsMyAiTeamServer($TargetPid) { return $server }
function Test-Health200($TargetPort) { return $healthy }
function Read-PidState { return $record }
function Test-Path { return $present }
function Remove-Item { $p.Removed = $true }
function Get-ScheduledTask { return [pscustomobject]@{ State = 'Ready' } }
function Resolve-NodeExe { throw 'fixture: missing node' }
function Update-OwnedTask { throw 'fixture: unexpected registration' }
`;
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^MY_AI_TEAM_/i.test(key)));
function exercise(code, expected, pattern, stderrPattern, env = cleanEnv) {
  const result = spawnSync(shell, [...args, '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
    input: `${functions}\n${fixture}\ntry {\n${code}\n} catch { Write-Output $_.Exception.Message; exit 1 }`,
    encoding: 'utf8', timeout: 15000, env,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  if (pattern) assert.match(result.stdout, pattern);
  if (stderrPattern) assert.match(result.stderr, stderrPattern);
  return result.stdout;
}

test('ordinary reuse requires the same verified PID, settings and health, without explicit overrides', { skip }, () => {
  const reuse = 'Confirm-GatewayStartPort; exit 99';
  exercise(reuse, 0);
  exercise(`$env:MY_AI_TEAM_ALLOWED_HOSTS = $record.settings.MY_AI_TEAM_ALLOWED_HOSTS + 'changed'; ${reuse}`, 2);
  for (const key of ['MY_AI_TEAM_HOST', 'MY_AI_TEAM_CONFIG']) {
    const override = `$env:${key} = $record.settings.${key} + 'changed';`;
    exercise(`${override} ${reuse}`, 2);
    exercise(`${override} $record.settings.${key} = $env:${key}; ${reuse}`, 0);
  }
  exercise(`$DataDir = $resolvedDataDir; ${reuse}`, 2);
  exercise(`$record.startTimeFileTimeUtc--; ${reuse}`, 2);
  exercise(`$healthy = $false; ${reuse}`, 2);
});

test('ordinary startup compares the hosts-file setting, not the contents of the file', { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'hosts.txt');
  writeFileSync(file, 'example.com\n');
  const env = { ...cleanEnv, MY_AI_TEAM_ALLOWED_HOSTS_FILE: file };
  const reuse = 'Confirm-GatewayStartPort; exit 99';
  const changed = exercise(`$env:MY_AI_TEAM_ALLOWED_HOSTS_FILE += '.other'; ${reuse}`, 2, undefined, undefined, env);
  assert.ok(!changed.includes(file), 'refusal must not print the hosts-file setting');
  const matched = exercise(`[IO.File]::WriteAllText($env:MY_AI_TEAM_ALLOWED_HOSTS_FILE, 'example.org'); ${reuse}`, 0, undefined, undefined, env);
  assert.ok(!matched.includes(file), 'confirmed reuse must not print the hosts-file setting');
  exercise(`$record.settings.PSObject.Properties.Remove('MY_AI_TEAM_ALLOWED_HOSTS_FILE'); ${reuse}`, 2);
});

test('status prints instance paths only for the recorded listener', { skip }, () => {
  const status = 'Show-GatewayStatus; exit 99';
  const proven = exercise(status, 0, /dataDir=fixture-data/);
  assert.match(proven, /Logs: out=fixture-out \| err=fixture-err/);
  const unproven = exercise(`$record.startTimeFileTimeUtc--; ${status}`, 1, /instance paths unverified/);
  assert.match(proven, /port=18980, pid=73/);
  const foreign = exercise(`$server = $false; ${status}`, 2, /PORT_OCCUPIED_FOREIGN \(port=18980\)/);
  const stale = exercise(`$p.Listener = $null; $record.pid = 'untrusted'; ${status}`, 1, /STOPPED \(port=18980\)/);
  const absent = exercise(`$p.Listener = $null; $record = $null; ${status}`, 1, /STOPPED \(port=18980\)/);
  for (const output of [unproven, foreign, stale, absent]) {
    assert.doesNotMatch(output, /fixture-(?:out|err|data)|pid=|\b73\b|untrusted|Logs:/i);
  }
});

test('a free launch port is not sufficient to replace shared logs and state', { skip }, () => {
  const otherPort = '$p.Listener = $null; $record.port++;';
  assert.doesNotMatch(exercise(`${otherPort} Assert-GatewayRecordAvailable`, 1, /live PID 73/), /fixture-pid/);
  exercise(`${otherPort} $live = $false; Assert-GatewayRecordAvailable`, 0);
  assert.doesNotMatch(exercise('$p.Listener = $null; $record = $null; Assert-GatewayRecordAvailable', 1, /Ownership unknown: invalid PID record/), /fixture-pid/);
  assert.doesNotMatch(exercise('$p.Listener = $null; $live = $false; $record.pid = "73"; Assert-GatewayRecordAvailable', 1, /Ownership unknown: invalid PID record/), /fixture-pid/);
});

test('stop still requires the original instance and cleans up verified or stale state', { skip }, () => {
  exercise('Stop-OwnedGateway; if (-not ($p.HasExited -and $p.Removed)) { exit 99 }', 0);
  exercise('$live = $false; $p.Listener = $null; Stop-OwnedGateway; if (-not $p.Removed -or $p.HasExited) { exit 99 }', 0);
  exercise('$record.port++; try { Stop-OwnedGateway } finally { if ($p.Removed -or $p.HasExited) { exit 99 } }', 1, /Ownership unknown/);
});

test('stop takes the start lock before lookup and releases it after cleanup or refusal', { skip }, () => {
  const action = source.match(/^if \(\$Stop\) \{\n[\s\S]*?^}/m);
  assert.ok(action);
  const stop = `$Stop = $true\n${action[0]}`;
  const failure = /^\[my-ai-team\] Stop not confirmed\.\s*$/;
  const lock = `function Enter-GatewayStartLock {
    $handle = [pscustomobject]@{}
    $handle | Add-Member ScriptMethod Dispose { [Console]::WriteLine("unlocked: removed=$($p.Removed)") }
    return $handle
  }`;
  exercise(`${lock}\n${stop}`, 0, /unlocked: removed=True/);
  exercise(`${lock}\n$record.port++\n${stop}`, 3, /^unlocked: removed=False\s*$/, failure);
  exercise(`function Enter-GatewayStartLock { [Console]::WriteLine('busy'); throw 'private fixture path' }
function Get-ListeningPid { exit 99 }
function Read-PidState { exit 99 }
${stop}`, 3, /^busy\s*$/, failure);
});

test('missing Node fails before gateway task registration', { skip }, () => {
  const install = source.match(/^if \(\$InstallAutoStart\) \{\n[\s\S]*?^}/m);
  assert.ok(install);
  exercise(`$InstallAutoStart = $true\n${install[0]}`, 1, /^$/, /^\[my-ai-team\] Gateway task setup failed\.\s*$/);
  const missingNode = `${body('Resolve-NodeExe')}\nfunction Get-Command { return $null }\n$env:ProgramFiles = $null`;
  exercise(`${missingNode}\n$InstallAutoStart = $true\n${install[0]}`, 1, /^$/, /^\[my-ai-team\] Node executable unavailable\.\s*$/);
});

test('setup reports missing files by category without echoing the selected file', { skip }, () => {
  const files = `$tmp = [IO.Path]::GetTempPath()
$hiddenLauncher = Join-Path $tmp 'hidden.vbs'
$wscriptExe = Join-Path $tmp 'host.exe'
$serverScript = Join-Path $tmp 'server.mjs'
$obligationScript = Join-Path $tmp 'routine.mjs'
function Test-Path($LiteralPath) { return $LiteralPath -ne $missing }
function Resolve-NodeExe { return 'node' }
function New-ScheduledTaskAction { throw 'unexpected task action' }`;
  const normal = source.match(/^if \(\(\$Background -or \$activeActions\.Count -eq 0\)[^\n]+\n[\s\S]*?^}/m);
  assert.ok(normal);
  exercise(`${files}\n$Background = $false; $activeActions = @(); $missing = $serverScript\n${normal[0]}`, 2, /^$/, /^\[my-ai-team\] Gateway server script unavailable\.\s*$/);
  for (const [flag, script, diagnostic] of [
    ['InstallAutoStart', '$serverScript', /^\[my-ai-team\] Gateway task dependency unavailable\.\s*$/],
    ['InstallRoutineTask', '$obligationScript', /^\[my-ai-team\] Routine task dependency unavailable\.\s*$/],
  ]) {
    const action = source.match(new RegExp(`^if \\(\\$${flag}\\) \\{\\n[\\s\\S]*?^}`, 'm'));
    assert.ok(action, flag);
    for (const missing of ['$hiddenLauncher', '$wscriptExe', script]) {
      exercise(`${files}\n$${flag} = $true; $missing = ${missing}\n${action[0]}`, 2, /^$/, diagnostic);
    }
  }
});
