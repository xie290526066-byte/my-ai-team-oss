import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PS1_PATH = join(ROOT, 'launch-desktop-console.ps1');
const VBS_PATH = join(ROOT, 'launch-desktop-console.vbs');
const APP_ICON_PATH = join(ROOT, 'public', 'app-icon.png');
const PNG_MAGIC_HEX = '89504e470d0a1a0a';

function decodePngCorners(pngBuf) {
  assert.equal(pngBuf.subarray(0, 8).toString('hex'), PNG_MAGIC_HEX, 'Invalid PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (type === 'IHDR') {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  assert.equal(bitDepth, 8, 'Expected 8-bit PNG');
  assert.equal(colorType, 6, 'Expected RGBA (colorType 6) PNG');

  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inPos++];
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[inPos++];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[rowOut - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[rowOut - stride + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paeth(a, b, c)) & 0xff;
      recon[rowOut + x] = val;
    }
  }

  const alphaAt = (x, y) => recon[(y * width + x) * bpp + 3];
  return {
    width,
    height,
    corners: {
      topLeft: alphaAt(0, 0),
      topRight: alphaAt(width - 1, 0),
      bottomLeft: alphaAt(0, height - 1),
      bottomRight: alphaAt(width - 1, height - 1)
    },
    centerAlpha: alphaAt(Math.floor(width / 2), Math.floor(height / 2))
  };
}

function resolveWindowsPowerShell() {
  for (const candidate of (process.platform === 'win32' ? ['pwsh.exe', 'powershell.exe'] : ['pwsh'])) {
    try {
      execFileSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
        stdio: 'pipe',
        timeout: 10_000,
        windowsHide: true
      });
      return candidate;
    } catch {
      // Try next shell
    }
  }
  return null;
}

test('launch-desktop-console.ps1 has a single UTF-8 BOM and launch-desktop-console.vbs is pure ASCII', () => {
  const ps1Buf = readFileSync(PS1_PATH);
  assert.ok(ps1Buf.length > 6, 'launch-desktop-console.ps1 must not be empty');
  assert.equal(ps1Buf[0], 0xef, 'Missing UTF-8 BOM byte 0');
  assert.equal(ps1Buf[1], 0xbb, 'Missing UTF-8 BOM byte 1');
  assert.equal(ps1Buf[2], 0xbf, 'Missing UTF-8 BOM byte 2');
  assert.equal(
    ps1Buf[3] === 0xef && ps1Buf[4] === 0xbb && ps1Buf[5] === 0xbf,
    false,
    'Double UTF-8 BOM detected on launch-desktop-console.ps1'
  );

  const vbsBuf = readFileSync(VBS_PATH);
  assert.ok(vbsBuf.length > 0, 'launch-desktop-console.vbs must not be empty');
  for (let i = 0; i < vbsBuf.length; i++) {
    assert.ok(
      vbsBuf[i] <= 0x7f,
      `launch-desktop-console.vbs must be pure 7-bit ASCII (found byte 0x${vbsBuf[i].toString(16)} at offset ${i})`
    );
  }
  const vbsText = vbsBuf.toString('ascii');
  assert.match(vbsText, /launch-desktop-console\.ps1/);
  assert.match(vbsText, /-WindowStyle Hidden/);
});

test('desktop launch requires a verified listener for reuse and after a checked task start', (t) => {
  const psExe = resolveWindowsPowerShell();
  if (!psExe && process.platform !== 'win32') return t.skip('PowerShell not available');
  assert.ok(psExe);
  const cases = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function LoadFunctions($file, $names) {
  $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) $file), [ref]$null, [ref]$errors)
  if ($errors.Count) { throw ($errors -join '; ') }
  foreach ($name in $names) {
    $fn = $ast.Find({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $name }, $false)
    . ([scriptblock]::Create($fn.Extent.Text))
  }
}
. LoadFunctions 'launch-desktop-console.ps1' @('Stop-DesktopConsole', 'Ensure-GatewayRunning', 'Ensure-ConsoleIcon', 'Install-ConsoleShortcuts')
. LoadFunctions 'start-team.ps1' @('Get-ListeningPid', 'Test-PidRecord', 'Get-GatewaySettings', 'Test-PinnedGatewayListener', 'Test-VerifiedDesktopGateway', 'Get-TaskArgumentPrefix', 'Start-MatchingDesktopTask', 'Use-DesktopGateway')
function Check($ok, $reason) { if (-not $ok) { throw $reason } }
function Refuses($operation, $reason) {
  try { & $operation } catch { if (-not $_.Exception.Message.Contains($reason)) { throw }; return }
  throw "Expected refusal: $reason"
}
$root = Join-Path ([IO.Path]::GetTempPath()) 'Desktop Test Team'
$resolvedPort = 18980
$resolvedDataDir = Join-Path $root 'data'
$hiddenLauncher = Join-Path $root 'run-hidden.vbs'
$teamScript = Join-Path $root 'start-team.ps1'
$wscriptExe = Join-Path $root 'system-wscript.exe'
$shell = Join-Path $root 'system-powershell.exe'
function Resolve-PowerShellExe { return $shell }
function Test-Path($LiteralPath, $PathType) { return $LiteralPath -eq $teamScript }
function Test-GatewayHealth { return $true }
$starter = [pscustomobject]@{ ExitCode = 0; Waited = $false }
$starter | Add-Member ScriptMethod WaitForExit { $this.Waited = $true }
$starter | Add-Member ScriptMethod Dispose { }
function Start-Process($FilePath, $ArgumentList, $WindowStyle, [switch]$PassThru) {
  Check ($FilePath -eq $shell -and $ArgumentList -contains '"PLACEHOLDER"'.Replace('PLACEHOLDER', $teamScript)) 'starter path'
  Check ($ArgumentList -contains '-DesktopConsole' -and $ArgumentList -contains '-Background' -and $ArgumentList -contains '-NoOpen') 'desktop decision mode'
  Check (($ArgumentList -join ' ').Contains((' -Port 18980 -DataDir "{0}"' -f $resolvedDataDir))) 'explicit port and data directory'
  Check (($ArgumentList -contains '-Tunnel') -eq $wantTunnel) 'tunnel forwarding'
  return $starter
}
$wantTunnel = $false
Ensure-GatewayRunning $root $resolvedPort $resolvedDataDir
Check $starter.Waited 'healthy response must not bypass the starter'
$wantTunnel = $true
$starter.ExitCode = 2
function Stop-DesktopConsole($Category, $ExitCode) {
  Check ($ExitCode -eq 2) 'forward the failing starter status'
  throw $Category
}
Refuses { Ensure-GatewayRunning $root $resolvedPort $resolvedDataDir $true } 'exit code 2'

# Assertions and stubs mutate the same object, regardless of the calling scope.
$fixture = @{
  Owners = @(41, 41)
  Healthy = $true
  IsServer = $true
  Swap = $false
  Starts = 0
  Sleeps = 0
}
$p = [pscustomobject]@{ StartTime = [DateTime]::UtcNow; HasExited = $false; Disposed = $false }
$p | Add-Member ScriptMethod Dispose { $this.Disposed = $true }
function Get-NetTCPConnection($LocalPort, $State, $ErrorAction) { foreach ($owner in $fixture.Owners) { @{ OwningProcess = $owner } } }
function netstat { throw 'Unexpected fallback' }
function Read-PidState { return $fixture.Record }
function Get-PinnedProcess($TargetPid) { if ($TargetPid -eq 41) { return $p } }
function Test-IsMyAiTeamServer($TargetPid) { return ($fixture.IsServer -and $TargetPid -eq 41) }
function Test-Health200($TargetPort) { if ($fixture.Swap) { $fixture.Owners = @(42) }; return $fixture.Healthy }
$overrideKeys = @('MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN', 'MY_AI_TEAM_FORCE_REMOTE_REDACTION', 'MY_AI_TEAM_ALLOW_LAN', 'MY_AI_TEAM_ALLOWED_HOSTS', 'MY_AI_TEAM_ALLOWED_HOSTS_FILE', 'MY_AI_TEAM_TRUSTED_PROXIES', 'MY_AI_TEAM_HOST', 'MY_AI_TEAM_CONFIG')
foreach ($key in $overrideKeys) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
$fixture.Record = @{ pid = 41; port = $resolvedPort; dataDir = $resolvedDataDir; startTimeFileTimeUtc = $p.StartTime.ToFileTimeUtc(); settings = Get-GatewaySettings }
$Tunnel = $Lan = $false
$AllowedHosts = $TrustedProxies = ''
$prefix = '//B //Nologo "{0}" "{1}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{2}" -Background -NoOpen' -f $hiddenLauncher, $shell, $teamScript
$action = @{ Execute = $wscriptExe; Arguments = $prefix; WorkingDirectory = $root }
$fixture.Task = @{ TaskPath = '\'; TaskName = 'MyAITeam-Gateway'; Actions = @($action) }
function Get-ScheduledTask($TaskPath, $TaskName, $ErrorAction) {
  Check ($TaskPath -eq '\' -and $TaskName -eq 'MyAITeam-Gateway') 'literal root task lookup'
  return $fixture.Task
}
function Start-ScheduledTask($InputObject, $ErrorAction) {
  Check ($InputObject -eq $fixture.Task) 'start only the checked object'
  $fixture.Starts++
  $fixture.Owners = @(41)
}
Check (Use-DesktopGateway) 'matching live record must allow normal reuse'
Check ($p.Disposed -and $fixture.Starts -eq 0) 'reuse releases the pin and does not start a task'
$saved = $fixture.Record
$fixture.Record.settings.Remove('MY_AI_TEAM_ALLOWED_HOSTS_FILE')
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$env:MY_AI_TEAM_ALLOWED_HOSTS_FILE = Join-Path $root 'hosts.txt'
$fixture.Record.settings = Get-GatewaySettings
Check (Use-DesktopGateway) 'matching hosts-file setting allows desktop reuse'
$env:MY_AI_TEAM_ALLOWED_HOSTS_FILE = Join-Path $root 'other-hosts.txt'
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$env:MY_AI_TEAM_ALLOWED_HOSTS_FILE = $null
$fixture.Record.settings = Get-GatewaySettings
$fixture.Record = $null
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Record = $saved
$fixture.Record.startTimeFileTimeUtc--
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Record.startTimeFileTimeUtc++
$fixture.IsServer = $false
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.IsServer = $true
$fixture.Record.port++
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Record.port--
$fixture.Record.dataDir = $root
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Record.dataDir = $resolvedDataDir
$fixture.Owners = @(42)
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Owners = @(41, 42)
Refuses { Use-DesktopGateway } 'single listener owner'
$fixture.Owners = @(41)
$fixture.Swap = $true
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Swap = $false
$fixture.Owners = @(41)
$fixture.Healthy = $false
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Healthy = $true
$fixture.Record.Remove('settings')
Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
$fixture.Record.settings = Get-GatewaySettings
foreach ($key in $overrideKeys) {
  $prior = [Environment]::GetEnvironmentVariable($key, 'Process')
  try {
    [Environment]::SetEnvironmentVariable($key, ($prior + 'different'), 'Process')
    Refuses { Use-DesktopGateway } 'Refusing desktop reuse'
    $fixture.Owners = @()
    Check (-not (Use-DesktopGateway)) "inherited $key must use direct startup"
  } finally {
    $fixture.Owners = @(41)
    [Environment]::SetEnvironmentVariable($key, $prior, 'Process')
  }
}
Check ($fixture.Starts -eq 0) 'occupied port must not dispatch a task'
$fixture.Owners = @()
$ownedTask = $fixture.Task
$fixture.Task = $null
Check (-not (Use-DesktopGateway)) 'clean first direct startup'
$fixture.Task = $ownedTask
foreach ($bad in @($prefix.Replace($hiddenLauncher, ($hiddenLauncher + '.other')), $prefix.Replace($shell, ($shell + '.other')), $prefix.Replace($teamScript, ($teamScript + '.other')), ($prefix + ' -Lan'), ($prefix + ' -Tunnel'), ($prefix + ' -Port 18981'), ($prefix + ' -DataDir "other"'), ($prefix + ' -AllowedHosts "other"'), ($prefix + ' -TrustedProxies "other"'))) {
  $action.Arguments = $bad
  Check (-not (Use-DesktopGateway)) 'wrong managed command or settings'
}
$action.Arguments = $prefix
$action.Execute = $shell
Check (-not (Use-DesktopGateway)) 'wrong executable'
$action.Execute = $wscriptExe
$action.WorkingDirectory = $resolvedDataDir
Check (-not (Use-DesktopGateway)) 'wrong working directory'
$action.WorkingDirectory = $root
$fixture.Task.Actions = @($action, $action)
Check (-not (Use-DesktopGateway)) 'extra action'
$fixture.Task.Actions = @($action)
$fixture.Task.TaskPath = '\Other\'
Check (-not (Use-DesktopGateway)) 'wrong task folder'
$fixture.Task.TaskPath = '\'
$Tunnel = $true
Check (-not (Use-DesktopGateway)) 'tunnel first startup must use direct launch'
$Tunnel = $false
$env:MY_AI_TEAM_ALLOWED_HOSTS_FILE = Join-Path $root 'hosts.txt'
Check (-not (Use-DesktopGateway)) 'hosts-file override requires direct startup'
$env:MY_AI_TEAM_ALLOWED_HOSTS_FILE = $null
Check ($fixture.Starts -eq 0) 'ineligible tasks left untouched'
function Start-Sleep($Milliseconds) {
  $fixture.Sleeps++
  Check ($fixture.Sleeps -eq 1) 'unexpected wait'
  $fixture.Record = $saved
}
$fixture.Record = $null
Check (Use-DesktopGateway) 'default scheduled command'
Check ($fixture.Sleeps -eq 1 -and $fixture.Starts -eq 1) 'wait for ownership, not merely health'
foreach ($suffix in @(' -Port 18980', (' -DataDir "{0}"' -f $resolvedDataDir), (' -Port 18980 -DataDir "{0}"' -f $resolvedDataDir))) {
  $fixture.Owners = @()
  $action.Arguments = $prefix + $suffix
  Check (Use-DesktopGateway) 'explicit matching default settings'
}
Check ($fixture.Starts -eq 4) 'matching task variants dispatched'
Write-Output 'desktop decisions passed'
`;
  // Run the extracted desktop error boundary at top level, as in the launcher script.
  const run = (input) => execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', '. ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
    input, cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000, windowsHide: true
  });
  assert.match(run(cases), /desktop decisions passed/);

  const desktop = readFileSync(PS1_PATH, 'utf8').replace(/\r\n/g, '\n');
  const boundary = desktop.match(/^\$desktopFailure = [^\n]+\ntrap \{[^\n]+}/m);
  assert.ok(boundary, 'desktop error boundary');
  const launchAt = desktop.lastIndexOf('\nEnsure-ConsoleIcon -SourcePngPath');
  assert.notEqual(launchAt, -1, 'desktop launch action');
  const prelude = cases.slice(0, cases.indexOf('$wantTunnel = $false'));
  const failures = String.raw`
$env:SystemRoot = $root
$Port = $resolvedPort
$wantTunnel = $Tunnel = $NoLaunch = $false
$sourcePng = Join-Path $root 'icon.png'
$resolvedIconPath = Join-Path $root 'icon.ico'
$resolvedProfileDir = Join-Path $root 'profile'
$appUrl = 'https://example.org/'
$edgeExe = if ($mode -ne 'missing browser') { Join-Path $root 'browser.exe' }
function Test-Path($LiteralPath, $PathType) {
  if ($mode -eq 'missing icon') { return $LiteralPath -ne $sourcePng }
  if ($mode -eq 'missing launcher') { return $LiteralPath -ne (Join-Path $root 'launch-desktop-console.vbs') }
  if ($mode -eq 'missing script host') { return [IO.Path]::GetFileName($LiteralPath) -ne 'wscript.exe' -and -not $LiteralPath.EndsWith('\wscript.exe') }
  if ($mode -eq 'missing starter') { return $LiteralPath -ne $teamScript }
  return $true
}
function Resolve-AsciiShortcutStageDir { throw 'unexpected shortcut staging' }
function Add-Type { throw 'unexpected drawing operation' }
function New-Item { throw 'unexpected filesystem operation' }
if ($mode -ne 'missing icon') {
  function Ensure-ConsoleIcon { if ($mode -eq 'setup error') { throw $sourcePng } }
}
function Start-Process($FilePath, $ArgumentList, $WindowStyle, [switch]$PassThru) {
  if ($FilePath -eq $edgeExe -or $mode -eq 'starter error') { throw $FilePath }
  if ($mode -eq 'no process') { return $null }
  if ($mode -eq 'failed starter') { $starter.ExitCode = 2 }
  return $starter
}
if ($mode -in @('missing icon', 'missing launcher', 'missing script host')) {
  $tmp = [IO.Path]::GetTempPath()
  Install-ConsoleShortcuts $root $sourcePng $resolvedIconPath $tmp $tmp
  exit 99
}
`;
  for (const [mode, category, status = 1] of [
    ['missing icon', 'Console icon source unavailable.'],
    ['missing launcher', 'Desktop launcher unavailable.'],
    ['missing script host', 'Windows script host unavailable.'],
    ['setup error', 'Desktop console setup failed.'],
    ['missing starter', 'Gateway starter script unavailable.'],
    ['starter error', 'Desktop gateway startup failed.'],
    ['no process', 'Gateway starter process unavailable.'],
    ['failed starter', 'start-team.ps1 failed with exit code 2.', 2],
    ['missing browser', 'Microsoft Edge unavailable.'],
    ['browser error', 'Desktop browser launch failed.'],
  ]) {
    const input = `${prelude}\n${boundary[0]}\n$mode = '${mode}'\n${failures}\n${desktop.slice(launchAt)}`;
    assert.throws(() => run(input), (error) => {
      assert.equal(error.status, status, mode);
      assert.equal(error.stdout.trim(), '', mode);
      assert.equal(error.stderr.trim(), `[my-ai-team] ${category}`, mode);
      return true;
    });
  }
});

test('start-team lifecycle decisions use the verified process, launch parent and task action', (t) => {
  const psExe = resolveWindowsPowerShell();
  if (!psExe && process.platform !== 'win32') return t.skip('PowerShell not available');
  assert.ok(psExe, 'Expected PowerShell for lifecycle stub tests');

  // Load only the decision functions, not start-team.ps1 top-level actions. All OS lookups
  // and mutations in these paths use local stubs, including the managed process methods.
  const cases = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) 'start-team.ps1'), [ref]$null, [ref]$errors)
if ($errors.Count) { throw ($errors -join '; ') }
$names = @('Test-PidRecord', 'Stop-OwnedGateway', 'Get-PinnedLaunchChild', 'Stop-GatewayLaunch', 'Get-TaskArgumentPrefix', 'Update-OwnedTask')
foreach ($name in $names) {
  $fn = $ast.Find({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $name }, $false)
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Check($ok, $why) { if (-not $ok) { throw $why } }
function Refuses([scriptblock]$op, [string]$reason) {
  try { & $op } catch {
    if ($reason -and -not $_.Exception.Message.Contains($reason)) { throw }
    return
  }
  throw 'Expected refusal'
}
function FakeProcess($id, $time) {
  $p = [pscustomobject]@{ Id = $id; StartTime = $time; HasExited = $false; Disposed = $false }
  $p | Add-Member ScriptMethod Kill { $this.HasExited = $true }
  $p | Add-Member ScriptMethod WaitForExit { param($ms) return $this.HasExited }
  $p | Add-Member ScriptMethod Dispose { $this.Disposed = $true }
  return $p
}
$tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$root = Join-Path $tempRoot 'Lifecycle Team'
$foreignRoot = Join-Path $tempRoot 'Lifecycle Team Other'
$resolvedDataDir = Join-Path $root 'data'
$pidFile = 'stub.pid'
$resolvedPort = 18980
$now = [datetime]::UtcNow
$p = FakeProcess 41 $now
$state = @{ pid = 41; port = 18980; dataDir = $resolvedDataDir; startTimeFileTimeUtc = $now.ToFileTimeUtc() - 1 }
$hasFile = $true
$listener = 41
$isServer = $true
function Get-PinnedProcess($TargetPid) { if ($TargetPid -eq $p.Id) { return $p } }
function Test-IsMyAiTeamServer($TargetPid) { return ($isServer -and $TargetPid -eq $p.Id) }
function Get-ListeningPid($TargetPort) { if (-not $p.HasExited) { return $listener } }
function Read-PidState { return $state }
function Test-Path($LiteralPath) { return $hasFile }
function Remove-Item($LiteralPath, [switch]$Force) { $script:hasFile = $false }
Refuses { Stop-OwnedGateway } 'Ownership unknown'
Check ($p.Disposed -and -not $p.HasExited -and $hasFile) 'Listener with wrong recorded start time'
$state.startTimeFileTimeUtc = $now.ToFileTimeUtc()
$state.dataDir = Join-Path $root 'other-data'
Refuses { Stop-OwnedGateway } 'Ownership unknown'
Check (-not $p.HasExited -and $hasFile) 'Same server script and listener but different recorded data directory'
$state.dataDir = $resolvedDataDir
$state.port = $resolvedPort + 1
Refuses { Stop-OwnedGateway } 'Ownership unknown'
Check (-not $p.HasExited -and $hasFile) 'Different recorded port'
$state.port = $resolvedPort
$listener = 42
Refuses { Stop-OwnedGateway }
Check (-not $p.HasExited -and $hasFile) 'Different listener'
$listener = $null
$isServer = $false
Refuses { Stop-OwnedGateway }
Check (-not $p.HasExited -and $hasFile) 'Live but unverified recorded PID'
$isServer = $true
Stop-OwnedGateway
Check ($p.HasExited -and -not $hasFile) 'Verified recorded PID without listener'
$p = FakeProcess 41 $now
$listener = 41
$record = $state
$state = $null
$hasFile = $true
Refuses { Stop-OwnedGateway } 'Ownership unknown'
Check (-not $p.HasExited -and $hasFile) 'Unreadable PID state'
$hasFile = $false
Refuses { Stop-OwnedGateway } 'Ownership unknown'
Check (-not $p.HasExited -and -not $hasFile) 'Same server script without a PID record in the requested data directory'
$state = $record
$hasFile = $true
Stop-OwnedGateway
Check ($p.HasExited -and $p.Disposed -and -not $hasFile) 'Verified listener with matching PID record'
$state = $null
Stop-OwnedGateway
Check (-not $hasFile) 'Repeated stop with no listener or record'

$launcher = FakeProcess 40 ($now.AddSeconds(-1))
$p = FakeProcess 41 $now
$parent = 40
function Get-ProcessCommandInfo($TargetPid) { return @{ ParentProcessId = $parent } }
function Get-CimInstance($class, $Filter, $ErrorAction) {
  Check ($launcher.HasExited -and $Filter -eq 'ParentProcessId = 40') 'Expected stopped creator and direct-child lookup'
  return @{ ProcessId = 41 }
}
$listener = $null
Stop-GatewayLaunch $launcher
Check ($p.HasExited -and $p.Disposed) 'Slow child without listener'
$p = FakeProcess 41 $now
$parent = 39
Stop-GatewayLaunch $launcher
Check (-not $p.HasExited -and $p.Disposed) 'Child lookup no longer agrees on parent'
$parent = 40
$isServer = $false
Stop-GatewayLaunch $launcher
Check (-not $p.HasExited) 'Non-server launch child'

$wscriptExe = Join-Path $tempRoot 'wscript.exe'
$shellExe = Join-Path $tempRoot 'powershell.exe'
$nodeExe = Join-Path $tempRoot 'node.exe'
function Resolve-PowerShellExe { return $shellExe }
function Resolve-NodeExe { return $nodeExe }
$hiddenLauncher = Join-Path $root 'hidden-launcher.vbs'
$teamScript = Join-Path $root 'start-team.ps1'
$obligationScript = Join-Path $root 'obligation.mjs'
$gatewayArgs = '//B //Nologo "{0}" "{1}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{2}" -Background -NoOpen -Port {3} -DataDir "{4}"' -f $hiddenLauncher, $shellExe, $teamScript, $resolvedPort, $resolvedDataDir
$routineArgs = '//B //Nologo "{0}" "{1}" "{2}"' -f $hiddenLauncher, $nodeExe, $obligationScript
$entry = $null
$calls = @()
function Get-ScheduledTask($TaskPath, $TaskName, $ErrorAction) { if ($entry) { return $entry } }
function Register-ScheduledTask($TaskPath, $TaskName, $Action, [switch]$Force) { $script:calls += "register:$($Force.IsPresent)" }
function Unregister-ScheduledTask($InputObject, [switch]$Confirm, $ErrorAction) {
  Check ($InputObject -eq $entry) 'Expected checked task object'
  $script:calls += 'remove'
}
$registration = @{ Action = 'stub' }
Update-OwnedTask 'Team' 'Gateway' $registration
Update-OwnedTask 'Team' 'Gateway' $null
Check (($calls -join ',') -eq 'register:False') 'Creation and absent removal'
$action = @{ Execute = $wscriptExe; WorkingDirectory = $root; Arguments = $gatewayArgs }
$entry = @{ TaskName = 'Team'; TaskPath = '\'; Actions = @($action) }
Update-OwnedTask 'Team' 'Gateway' $registration
Update-OwnedTask 'Team' 'Gateway' $null
$action.Arguments = $routineArgs
Update-OwnedTask 'Team' 'Routine' $registration
Update-OwnedTask 'Team' 'Routine' $null
Check (($calls -join ',') -eq 'register:False,register:True,remove,register:True,remove') 'Owned install/update/removal'
Refuses { Update-OwnedTask 'Team' 'Gateway' $registration }
$action.Arguments = $routineArgs.Replace($obligationScript, (Join-Path $foreignRoot 'obligation.mjs'))
Refuses { Update-OwnedTask 'Team' 'Routine' $null }
$action.Arguments = $gatewayArgs
$action.WorkingDirectory = $foreignRoot
Refuses { Update-OwnedTask 'Team' 'Gateway' $registration }
Refuses { Update-OwnedTask 'Team' 'Gateway' $null }
Check ($calls.Count -eq 5) 'Foreign tasks must not be changed'
Write-Output 'lifecycle cases passed'
`;
  const out = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cases, 'utf16le').toString('base64')], {
    cwd: ROOT, encoding: 'utf8', timeout: 20_000, windowsHide: true
  });
  assert.match(out, /lifecycle cases passed/);
});

test('public/app-icon.png has valid PNG magic, 512x512 RGBA IHDR, and transparent rounded corners', () => {
  const pngBuf = readFileSync(APP_ICON_PATH);
  const info = decodePngCorners(pngBuf);
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
  assert.equal(info.corners.topLeft, 0);
  assert.equal(info.corners.topRight, 0);
  assert.equal(info.corners.bottomLeft, 0);
  assert.equal(info.corners.bottomRight, 0);
  assert.ok(info.centerAlpha > 200, 'Center pixel of app-icon.png should be opaque');
});

test('launch-desktop-console.ps1 DryRun JSON and isolated 4-frame ICO shortcut generation', () => {
  const ps1Text = readFileSync(PS1_PATH, 'utf8');
  assert.match(ps1Text, /\$sizes\s*=\s*@\(16,\s*32,\s*48,\s*256\)/);
  assert.match(ps1Text, /public\\app-icon\.png/);
  assert.match(ps1Text, /ConvertTo-Json/);

  if (process.platform !== 'win32') {
    // Non-Windows CI: verify CLI switches and isolated override parameters statically (no skipped tests)
    assert.match(ps1Text, /\[switch\]\$InstallShortcut/);
    assert.match(ps1Text, /\[switch\]\$NoLaunch/);
    assert.match(ps1Text, /\[switch\]\$DryRun/);
    assert.match(ps1Text, /\[string\]\$DesktopDir/);
    assert.match(ps1Text, /\[string\]\$ProgramsDir/);
    return;
  }

  const psExe = resolveWindowsPowerShell();
  assert.ok(psExe, 'Expected pwsh.exe or powershell.exe on Windows');

  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-oss-launcher-'));
  try {
    const tmpDataDir = join(workDir, 'data');
    const tmpIconPath = join(workDir, 'icons', 'console.ico');
    const tmpDesktopDir = join(workDir, 'Desktop');
    const tmpProgramsDir = join(workDir, 'Programs');

    // 1. Plain -DryRun -NoLaunch JSON contract
    const dryOut = execFileSync(
      psExe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', PS1_PATH,
        '-DryRun',
        '-NoLaunch',
        '-Port', '18991',
        '-DataDir', tmpDataDir,
        '-IconPath', tmpIconPath
      ],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true }
    );
    const dryJson = JSON.parse(dryOut.trim());
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.noLaunch, true);
    assert.equal(dryJson.appUrl, 'http://127.0.0.1:18991');
    assert.equal(dryJson.shortcutInstalled, false);
    assert.equal(existsSync(tmpIconPath), false, '-DryRun without -InstallShortcut should not write icon');

    // 2. Isolated -InstallShortcut -NoLaunch -DryRun (never touches live Desktop or Start Menu)
    const instOut = execFileSync(
      psExe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', PS1_PATH,
        '-InstallShortcut',
        '-NoLaunch',
        '-DryRun',
        '-Port', '18992',
        '-DataDir', tmpDataDir,
        '-IconPath', tmpIconPath,
        '-DesktopDir', tmpDesktopDir,
        '-ProgramsDir', tmpProgramsDir
      ],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true }
    );
    const instJson = JSON.parse(instOut.trim());
    assert.equal(instJson.ok, true);
    assert.equal(instJson.dryRun, true);
    assert.equal(instJson.noLaunch, true);
    assert.equal(instJson.shortcutInstalled, true);
    assert.equal(instJson.appUrl, 'http://127.0.0.1:18992');

    // Verify isolated shortcuts exist
    const desktopLnk = join(tmpDesktopDir, '我的AI小队 控制台.lnk');
    const programsLnk = join(tmpProgramsDir, '我的AI小队 控制台.lnk');
    assert.equal(existsSync(desktopLnk), true, 'Isolated Desktop shortcut must be created');
    assert.equal(existsSync(programsLnk), true, 'Isolated Start Menu shortcut must be created');

    // Verify 4-frame ICO binary structure (16, 32, 48, 256) with PNG payloads
    assert.equal(existsSync(tmpIconPath), true, 'ICO file must be generated');
    const icoBuf = readFileSync(tmpIconPath);
    assert.ok(icoBuf.length >= 6 + 4 * 16, 'ICO file too small');
    assert.equal(icoBuf.readUInt16LE(0), 0, 'ICONDIR idReserved must be 0');
    assert.equal(icoBuf.readUInt16LE(2), 1, 'ICONDIR idType must be 1 (ICO)');
    assert.equal(icoBuf.readUInt16LE(4), 4, 'ICONDIR idCount must be 4 frames');

    const expectedDims = [16, 32, 48, 0]; // 0 encodes 256px in ICO header
    for (let i = 0; i < 4; i++) {
      const entryOff = 6 + i * 16;
      const bWidth = icoBuf[entryOff];
      const bHeight = icoBuf[entryOff + 1];
      const wBitCount = icoBuf.readUInt16LE(entryOff + 6);
      const dwBytesInRes = icoBuf.readUInt32LE(entryOff + 8);
      const dwImageOffset = icoBuf.readUInt32LE(entryOff + 12);

      assert.equal(bWidth, expectedDims[i], `Frame ${i} width mismatch`);
      assert.equal(bHeight, expectedDims[i], `Frame ${i} height mismatch`);
      assert.equal(wBitCount, 32, `Frame ${i} must be 32bpp`);
      assert.ok(dwBytesInRes > 32, `Frame ${i} payload must be non-empty`);
      assert.ok(dwImageOffset + dwBytesInRes <= icoBuf.length, `Frame ${i} offset out of bounds`);
      assert.equal(
        icoBuf.subarray(dwImageOffset, dwImageOffset + 8).toString('hex'),
        PNG_MAGIC_HEX,
        `Frame ${i} must contain a valid PNG payload`
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
