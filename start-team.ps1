param(
  [switch]$Lan,
  [switch]$Tunnel,
  [switch]$NoOpen,
  [switch]$Background,
  [switch]$DesktopConsole,
  [switch]$Stop,
  [switch]$Status,
  [switch]$InstallAutoStart,
  [switch]$UninstallAutoStart,
  [switch]$InstallRoutineTask,
  [switch]$UninstallRoutineTask,
  [int]$Port = 0,
  [string]$DataDir = '',
  [string]$AllowedHosts = '',
  [string]$TrustedProxies = '',
  [string]$TaskName = 'MyAITeam-Gateway',
  [string]$RoutineTaskName = 'MyAiTeam-ZeroToken-Routines'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

trap {
  if (-not $DesktopConsole) { break }
  [Console]::Error.WriteLine('[my-ai-team] Desktop gateway startup failed.')
  exit 1
}

# Validate mutually exclusive actions
if ($DesktopConsole -and (-not $Background -or -not $NoOpen)) {
  throw '-DesktopConsole requires -Background -NoOpen.'
}
$activeActions = @()
if ($Background) { $activeActions += '-Background' }
if ($Stop) { $activeActions += '-Stop' }
if ($Status) { $activeActions += '-Status' }
if ($InstallAutoStart) { $activeActions += '-InstallAutoStart' }
if ($UninstallAutoStart) { $activeActions += '-UninstallAutoStart' }
if ($InstallRoutineTask) { $activeActions += '-InstallRoutineTask' }
if ($UninstallRoutineTask) { $activeActions += '-UninstallRoutineTask' }

if ($activeActions.Count -gt 1) {
  [Console]::Error.WriteLine("[my-ai-team] Conflicting action flags: " + ($activeActions -join ', ') + ". Specify only one action at a time.")
  exit 2
}

# Resolve Port
$resolvedPort = 18980
if ($PSBoundParameters.ContainsKey('Port')) {
  if ($Port -lt 1 -or $Port -gt 65535) {
    [Console]::Error.WriteLine("[my-ai-team] Invalid -Port: $Port (must be 1..65535).")
    exit 2
  }
  $resolvedPort = $Port
} elseif ($env:MY_AI_TEAM_PORT) {
  $parsedPort = 0
  if ([int]::TryParse($env:MY_AI_TEAM_PORT, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
    $resolvedPort = $parsedPort
  }
}

# Resolve DataDir & runtime artifacts dir
if ($DataDir -and $DataDir.Trim().Length -gt 0) {
  $resolvedDataDir = [System.IO.Path]::GetFullPath($DataDir)
} elseif ($env:MY_AI_TEAM_DATA_DIR -and $env:MY_AI_TEAM_DATA_DIR.Trim().Length -gt 0) {
  $resolvedDataDir = [System.IO.Path]::GetFullPath($env:MY_AI_TEAM_DATA_DIR)
} else {
  $resolvedDataDir = Join-Path $root 'data'
}
if ($resolvedDataDir.Length -gt 3) {
  $resolvedDataDir = $resolvedDataDir.TrimEnd('\')
}

$runDir = Join-Path $resolvedDataDir 'tmp-runs'
$pidFile = Join-Path $runDir 'server.pid'
$outLog = Join-Path $runDir 'server.out.log'
$errLog = Join-Path $runDir 'server.err.log'
$teamScript = $PSCommandPath
$serverScript = Join-Path $root 'server.mjs'
$obligationScript = Join-Path $root 'lib\obligation-runner.mjs'
$hiddenLauncher = Join-Path $root 'run-hidden.vbs'
$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'

if (($Background -or $activeActions.Count -eq 0) -and -not (Test-Path -LiteralPath $serverScript -PathType Leaf -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine('[my-ai-team] Gateway server script unavailable.')
  exit 2
}

function Resolve-NodeExe {
  try {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    if ($env:ProgramFiles) {
      $pfNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
      if (Test-Path -LiteralPath $pfNode -PathType Leaf) { return $pfNode }
    }
  } catch {
    # Lookup errors have the same public category as a missing executable.
  }
  [Console]::Error.WriteLine('[my-ai-team] Node executable unavailable.')
  exit 1
}

function Resolve-PowerShellExe {
  $pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
  if ($pwsh) { return $pwsh.Source }
  $winPs = Get-Command powershell.exe -ErrorAction SilentlyContinue
  if ($winPs) { return $winPs.Source }
  return 'powershell.exe'
}

function Get-ListeningPid([int]$TargetPort) {
  try {
    $owners = @(Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction Stop | ForEach-Object { [int]$_.OwningProcess })
  } catch {
    $lines = & netstat -ano -p TCP 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Cannot determine listener on port $TargetPort." }
    $owners = @(foreach ($line in $lines) {
      if ($line -match "^\s*TCP\s+\S+:${TargetPort}\s+\S+\s+LISTENING\s+(\d+)\s*$") {
        [int]$Matches[1]
      }
    })
  }
  $unique = @($owners | Sort-Object -Unique)
  if ($unique.Count -eq 0) { return $null }
  if ($unique.Count -ne 1 -or $unique[0] -le 0) { throw "Cannot identify a single listener owner on port $TargetPort." }
  return $unique[0]
}

function Get-ProcessCommandInfo([int]$TargetPid) {
  if ($TargetPid -le 0) { return $null }
  try {
    return Get-CimInstance Win32_Process -Filter "ProcessId = $TargetPid" -ErrorAction SilentlyContinue
  } catch {
    return $null
  }
}

function Test-IsMyAiTeamServer([int]$TargetPid) {
  $info = Get-ProcessCommandInfo -TargetPid $TargetPid
  if (-not $info) { return $false }
  $name = [string]$info.Name
  $cmdLine = [string]$info.CommandLine
  if (($name -ine 'node.exe') -or [string]::IsNullOrWhiteSpace($cmdLine)) {
    return $false
  }

  $len = $cmdLine.Length
  $pos = 0
  while ($pos -lt $len -and ($cmdLine[$pos] -eq [char]32 -or $cmdLine[$pos] -eq [char]9)) {
    $pos++
  }
  if ($pos -ge $len) { return $false }

  $exeToken = ''
  if ($cmdLine[$pos] -eq [char]'"') {
    if (($pos + 1) -ge $len) { return $false }
    $closeQuote = $cmdLine.IndexOf([char]'"', $pos + 1)
    if ($closeQuote -lt 0) { return $false }
    $exeToken = $cmdLine.Substring($pos + 1, $closeQuote - $pos - 1)
    $pos = $closeQuote + 1
  } else {
    $exeStart = $pos
    while ($pos -lt $len -and $cmdLine[$pos] -ne [char]32 -and $cmdLine[$pos] -ne [char]9) {
      if ($cmdLine[$pos] -eq [char]'"') { return $false }
      $pos++
    }
    $exeToken = $cmdLine.Substring($exeStart, $pos - $exeStart)
  }

  if ([string]::IsNullOrWhiteSpace($exeToken) -or ($exeToken -match '^\s|\s$') -or ($exeToken -match '[\r\n]')) {
    return $false
  }
  try {
    $exeLeaf = [System.IO.Path]::GetFileName($exeToken)
  } catch {
    return $false
  }
  if (($exeLeaf -ine 'node.exe') -and ($exeLeaf -ine 'node')) {
    return $false
  }

  if ($pos -ge $len -or ($cmdLine[$pos] -ne [char]32 -and $cmdLine[$pos] -ne [char]9)) {
    return $false
  }
  while ($pos -lt $len -and ($cmdLine[$pos] -eq [char]32 -or $cmdLine[$pos] -eq [char]9)) {
    $pos++
  }
  if ($pos -ge $len) { return $false }

  $scriptArg = ''
  if ($cmdLine[$pos] -eq [char]'"') {
    $pos++
    $argStart = $pos
    $closeQuote = -1
    while ($pos -lt $len) {
      if ($cmdLine[$pos] -eq [char]'"') {
        $bsCount = 0
        $k = $pos - 1
        while ($k -ge $argStart -and $cmdLine[$k] -eq [char]'\') {
          $bsCount++
          $k--
        }
        if (($bsCount % 2) -eq 1) {
          return $false
        }
        $closeQuote = $pos
        break
      }
      $pos++
    }
    if ($closeQuote -lt 0) { return $false }
    $scriptArg = $cmdLine.Substring($argStart, $closeQuote - $argStart)
    $after = $closeQuote + 1
    if ($after -lt $len -and $cmdLine[$after] -ne [char]32 -and $cmdLine[$after] -ne [char]9) {
      return $false
    }
  } else {
    $argStart = $pos
    while ($pos -lt $len -and $cmdLine[$pos] -ne [char]32 -and $cmdLine[$pos] -ne [char]9) {
      if ($cmdLine[$pos] -eq [char]'"') { return $false }
      $pos++
    }
    $scriptArg = $cmdLine.Substring($argStart, $pos - $argStart)
  }

  if ([string]::IsNullOrWhiteSpace($scriptArg)) { return $false }
  if ($scriptArg.StartsWith('-')) { return $false }
  if (($scriptArg -match '^\s|\s$') -or ($scriptArg -match '[\r\n]') -or ($scriptArg -match '[\\/]$')) {
    return $false
  }
  if (-not ($scriptArg -match '^([A-Za-z]:[\\/]|(\\\\|//)[^\\/?*<>|"]+[\\/][^\\/?*<>|"]+)')) {
    return $false
  }

  try {
    $normScript = ([System.IO.Path]::GetFullPath($serverScript)).TrimEnd('\', '/')
    $normArg = [System.IO.Path]::GetFullPath($scriptArg)
  } catch {
    return $false
  }
  return [System.String]::Equals($normArg, $normScript, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-PinnedProcess([int]$TargetPid) {
  try {
    $p = [System.Diagnostics.Process]::GetProcessById($TargetPid)
  } catch [System.ArgumentException] {
    return $null # PID no longer exists
  }
  try {
    $null = $p.Handle # Acquire before checking identity; caller keeps it through Kill/WaitForExit.
    return $p
  } catch {
    $p.Dispose()
    throw
  }
}

function Get-PinnedLaunchChild($Launcher, [int]$ChildPid) {
  $child = Get-PinnedProcess -TargetPid $ChildPid
  if (-not $child) { return $null }
  $owned = $false
  try {
    $info = Get-ProcessCommandInfo -TargetPid $ChildPid
    $owned = $info -and ($info.ParentProcessId -eq $Launcher.Id) -and
      ($child.StartTime.ToFileTimeUtc() -ge $Launcher.StartTime.ToFileTimeUtc()) -and
      (Test-IsMyAiTeamServer -TargetPid $ChildPid)
    if ($owned) { return $child }
    return $null
  } finally {
    if (-not $owned) { $child.Dispose() }
  }
}

function Stop-GatewayLaunch($Launcher) {
  # Stop the creator first. A slow node child may not have opened the port yet.
  if (-not $Launcher.HasExited) { $Launcher.Kill() }
  if (-not $Launcher.WaitForExit(6000)) { throw 'Gateway launcher did not exit.' }
  $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($Launcher.Id)" -ErrorAction Stop
  foreach ($info in $children) {
    $child = Get-PinnedLaunchChild -Launcher $Launcher -ChildPid $info.ProcessId
    if ($child) {
      try {
        if (-not $child.HasExited) { $child.Kill() }
        if (-not $child.WaitForExit(6000)) { throw 'Gateway child did not exit.' }
      } finally {
        $child.Dispose()
      }
    }
  }
}

function Read-PidState {
  if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
  try {
    $raw = Get-Content -Raw -LiteralPath $pidFile -ErrorAction Stop
    if (-not $raw) { return $null }
    return ($raw | ConvertFrom-Json -ErrorAction Stop)
  } catch {
    return $null
  }
}

function Get-GatewaySettings {
  # Sample the environment used for the node launch, including inherited overrides.
  $settings = @{}
  foreach ($key in @('MY_AI_TEAM_ALLOW_LAN', 'MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN', 'MY_AI_TEAM_FORCE_REMOTE_REDACTION', 'MY_AI_TEAM_ALLOWED_HOSTS', 'MY_AI_TEAM_ALLOWED_HOSTS_FILE', 'MY_AI_TEAM_TRUSTED_PROXIES', 'MY_AI_TEAM_HOST', 'MY_AI_TEAM_CONFIG')) {
    $settings[$key] = [string][Environment]::GetEnvironmentVariable($key, 'Process')
  }
  return $settings
}

function Write-PidState([int]$TargetPid, $StartFileTimeUtc) {
  if (-not (Test-Path -LiteralPath $runDir)) {
    New-Item -ItemType Directory -Force -Path $runDir | Out-Null
  }
  $obj = @{
    pid = $TargetPid
    port = $resolvedPort
    dataDir = $resolvedDataDir
    startedAt = (Get-Date).ToUniversalTime().ToString('o')
    startTimeFileTimeUtc = $StartFileTimeUtc
    settings = Get-GatewaySettings
    outLog = $outLog
    errLog = $errLog
  }
  $json = $obj | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($pidFile, $json, [System.Text.UTF8Encoding]::new($false))
}

function Test-Health200([int]$TargetPort) {
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/api/health" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Apply-GatewayEnv {
  $env:MY_AI_TEAM_PORT = [string]$resolvedPort
  $env:MY_AI_TEAM_DATA_DIR = $resolvedDataDir
  if ($Tunnel) {
    $env:MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN = '1'
    $env:MY_AI_TEAM_FORCE_REMOTE_REDACTION = '1'
    Write-Host '[my-ai-team] Tunnel hardening enabled: loopback auto-login disabled (MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN=1) and remote outbound redaction forced (MY_AI_TEAM_FORCE_REMOTE_REDACTION=1).' -ForegroundColor Cyan
  }
  if ($AllowedHosts -and $AllowedHosts.Trim().Length -gt 0) {
    $env:MY_AI_TEAM_ALLOWED_HOSTS = $AllowedHosts.Trim()
  }
  if ($TrustedProxies -and $TrustedProxies.Trim().Length -gt 0) {
    $env:MY_AI_TEAM_TRUSTED_PROXIES = $TrustedProxies.Trim()
  }
  if ($Lan) {
    $env:MY_AI_TEAM_ALLOW_LAN = '1'
    Write-Host '[my-ai-team] LAN HTTP mode enabled for trusted LAN BROWSER debugging only (plaintext HTTP; requires data/session.token).' -ForegroundColor Yellow
    Write-Host '[my-ai-team] Android APK enforces HTTPS and rejects http://192.168.x.x:18980 - use Cloudflare Tunnel / Tailscale Serve / Caddy or Nginx reverse proxy (see docs/REMOTE_ACCESS.md).' -ForegroundColor Cyan
  }
}

function Show-GatewayStatus {
  $listenPid = Get-ListeningPid -TargetPort $resolvedPort
  $pidState = Read-PidState
  $healthOk = Test-Health200 -TargetPort $resolvedPort
  $autoTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $routineTask = Get-ScheduledTask -TaskName $RoutineTaskName -ErrorAction SilentlyContinue

  $autoStatus = if ($autoTask) { [string]$autoTask.State } else { 'NotInstalled' }
  $routineStatus = if ($routineTask) { [string]$routineTask.State } else { 'NotInstalled' }

  if ($listenPid) {
    $isServer = Test-IsMyAiTeamServer -TargetPid $listenPid
    if (-not $isServer) {
      Write-Host "[my-ai-team] Status: PORT_OCCUPIED_FOREIGN (port=$resolvedPort)" -ForegroundColor Red
      Write-Host "[my-ai-team] Tasks: $TaskName=$autoStatus, $RoutineTaskName=$routineStatus" -ForegroundColor Gray
      exit 2
    }
    $verified = (Test-PidRecord $pidState $listenPid) -and (Test-PinnedGatewayListener $pidState $listenPid)
    if ($verified) {
      Write-Host "[my-ai-team] Status: RUNNING (port=$resolvedPort, pid=$listenPid, healthOk=$healthOk, dataDir=$resolvedDataDir)" -ForegroundColor Green
      Write-Host "[my-ai-team] Logs: out=$outLog | err=$errLog" -ForegroundColor Gray
    } else {
      Write-Host "[my-ai-team] Status: RUNNING (port=$resolvedPort, healthOk=$healthOk; instance paths unverified)" -ForegroundColor Yellow
    }
    Write-Host "[my-ai-team] Tasks: $TaskName=$autoStatus, $RoutineTaskName=$routineStatus" -ForegroundColor Gray
    if ($verified -and $healthOk) { exit 0 } else { exit 1 }
  }

  Write-Host "[my-ai-team] Status: STOPPED (port=$resolvedPort)" -ForegroundColor Yellow
  Write-Host "[my-ai-team] Tasks: $TaskName=$autoStatus, $RoutineTaskName=$routineStatus" -ForegroundColor Gray
  exit 1
}

function Test-PidRecord($State, $Listener, [switch]$AnyPort) {
  try {
    $integerTypes = @([int], [long])
    return ($State.pid.GetType() -in $integerTypes -and $State.pid -gt 0 -and $State.pid -le [int]::MaxValue -and
      $State.port.GetType() -in $integerTypes -and $State.port -ge 1 -and $State.port -le 65535 -and
      ($AnyPort -or $State.port -eq $resolvedPort) -and
      $State.startTimeFileTimeUtc.GetType() -in $integerTypes -and $State.startTimeFileTimeUtc -gt 0 -and
      $State.dataDir -is [string] -and [string]::Equals($State.dataDir, $resolvedDataDir, [System.StringComparison]::OrdinalIgnoreCase) -and
      (-not $Listener -or $Listener -eq $State.pid))
  } catch { return $false }
}

function Test-PinnedGatewayListener($Record, [int]$Listener, [switch]$RequireHealth) {
  $proc = Get-PinnedProcess -TargetPid $Listener
  if (-not $proc) { return $false }
  try {
    return ($proc.StartTime.ToFileTimeUtc() -eq $Record.startTimeFileTimeUtc -and
      (Test-IsMyAiTeamServer -TargetPid $Listener) -and
      (-not $RequireHealth -or (Test-Health200 -TargetPort $resolvedPort)) -and
      (Get-ListeningPid -TargetPort $resolvedPort) -eq $Listener -and -not $proc.HasExited)
  } finally { $proc.Dispose() }
}

if ($Status) { Show-GatewayStatus }

function Stop-OwnedGateway {
  $listenPid = Get-ListeningPid -TargetPort $resolvedPort
  $state = Read-PidState
  $targetPid = $null
  if ($null -eq $state) {
    if ($listenPid -or (Test-Path -LiteralPath $pidFile)) {
      throw "Ownership unknown: no readable PID record at $pidFile for port $resolvedPort."
    }
  } else {
    if (-not (Test-PidRecord $state $listenPid)) { throw "Ownership unknown: invalid PID record or listener/launch settings disagree with $pidFile." }
    $targetPid = $state.pid
  }

  $stopped = $false
  if ($targetPid) {
    $proc = Get-PinnedProcess -TargetPid $targetPid
    if (-not $proc -and $listenPid) { throw "Ownership unknown: listener PID $listenPid disappeared during verification." }
    if ($proc) {
      try {
        if (-not (Test-IsMyAiTeamServer -TargetPid $targetPid)) { throw "Ownership unknown: cannot verify server.mjs for PID $targetPid." }
        if ($proc.StartTime.ToFileTimeUtc() -ne $state.startTimeFileTimeUtc) {
          throw "Ownership unknown: start time of PID $targetPid disagrees with $pidFile."
        }
        $current = Get-ListeningPid -TargetPort $resolvedPort
        if (($listenPid -or $current) -and $current -ne $targetPid) { throw "Ownership unknown: listener changed on port $resolvedPort." }
        $proc.Kill()
        if (-not $proc.WaitForExit(6000)) { throw "PID $targetPid did not exit." }
        $stopped = $true
      } finally {
        $proc.Dispose()
      }
    }
  }
  if (Get-ListeningPid -TargetPort $resolvedPort) { throw "Port $resolvedPort is still occupied." }
  if ($null -ne $state) { Remove-Item -LiteralPath $pidFile -Force }
  if ($stopped) {
    Write-Host "[my-ai-team] Stopped cleanly (port $resolvedPort free)." -ForegroundColor Green
  } else {
    Write-Host "[my-ai-team] Already stopped on port $resolvedPort." -ForegroundColor Yellow
  }
}

function Enter-GatewayStartLock {
  if (-not (Test-Path -LiteralPath $runDir)) {
    New-Item -ItemType Directory -Force -Path $runDir | Out-Null
  }
  # Leave the lock file in place. Ownership lasts only as long as the exclusive handle.
  $path = Join-Path $runDir 'server.start.lock'
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ($true) {
    try {
      return [System.IO.File]::Open($path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch [System.IO.IOException] {
      if (($_.Exception.GetBaseException().HResult -band 0xffff) -ne 32 -or [DateTime]::UtcNow -ge $deadline) { throw }
      Start-Sleep -Milliseconds 250
    }
  }
}

if ($Stop) {
  try {
    $stopLock = Enter-GatewayStartLock
    try { Stop-OwnedGateway } finally { $stopLock.Dispose() }
  } catch {
    [Console]::Error.WriteLine('[my-ai-team] Stop not confirmed.')
    exit 3
  }
  exit 0
}

function Get-TaskArgumentPrefix([string]$Kind) {
  if ($Kind -eq 'Gateway') {
    return ('//B //Nologo "{0}" "{1}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{2}" -Background -NoOpen' -f $hiddenLauncher, (Resolve-PowerShellExe), $teamScript)
  }
  return ('//B //Nologo "{0}" "{1}" "{2}"' -f $hiddenLauncher, (Resolve-NodeExe), $obligationScript)
}

function Update-OwnedTask([string]$Name, [string]$Kind, [hashtable]$Registration) {
  if ([System.Management.Automation.WildcardPattern]::ContainsWildcardCharacters($Name)) { throw 'Expected a literal task name.' }
  try {
    $tasks = @(Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction Stop)
  } catch {
    if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
    $tasks = @()
  }
  if ($tasks.Count) {
    $task = $tasks[0]
    $actions = @($task.Actions)
    $prefix = [regex]::Escape((Get-TaskArgumentPrefix $Kind))
    $suffix = if ($Kind -eq 'Gateway') {
      '(?: -Lan)?(?: -Tunnel)?(?: -Port \d+)?(?: -(?:DataDir|AllowedHosts|TrustedProxies) "[^"\r\n]+")*'
    } else { '(?: --data-dir "[^"\r\n]+")?' }
    if ($tasks.Count -ne 1 -or $task.TaskName -ine $Name -or $task.TaskPath -ne '\' -or $actions.Count -ne 1 -or
        $actions[0].Execute -ine $wscriptExe -or $actions[0].WorkingDirectory -ine $root -or
        $actions[0].Arguments -notmatch ('\A' + $prefix + $suffix + '\z')) {
      throw "Task '$Name' is not this installation's $Kind task; leaving it unchanged."
    }
  }
  if ($null -ne $Registration) {
    Register-ScheduledTask -TaskPath '\' -TaskName $Name @Registration -Force:($tasks.Count -eq 1) | Out-Null
  } elseif ($tasks.Count) {
    Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop
  }
}

if ($InstallAutoStart) {
  trap { [Console]::Error.WriteLine('[my-ai-team] Gateway task setup failed.'); exit 1 }
  $null = Resolve-NodeExe
  foreach ($reqPath in @($hiddenLauncher, $wscriptExe, $serverScript)) {
    if (-not (Test-Path -LiteralPath $reqPath -PathType Leaf)) {
      [Console]::Error.WriteLine('[my-ai-team] Gateway task dependency unavailable.')
      exit 2
    }
  }
  $taskUserId = ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
  if (-not $taskUserId -or $taskUserId.Trim().Length -eq 0) {
    $taskUserId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\$($env:USERNAME)" } else { $env:USERNAME }
  } else {
    $taskUserId = $taskUserId.Trim()
  }
  $argTokens = @((Get-TaskArgumentPrefix 'Gateway'))
  if ($Lan) { $argTokens += '-Lan' }
  if ($Tunnel) { $argTokens += '-Tunnel' }
  if ($Port -gt 0) { $argTokens += @('-Port', [string]$Port) }
  if ($DataDir -and $DataDir.Trim().Length -gt 0) { $argTokens += @('-DataDir', "`"$resolvedDataDir`"") }
  if ($AllowedHosts -and $AllowedHosts.Trim().Length -gt 0) { $argTokens += @('-AllowedHosts', "`"$($AllowedHosts.Trim())`"") }
  if ($TrustedProxies -and $TrustedProxies.Trim().Length -gt 0) { $argTokens += @('-TrustedProxies', "`"$($TrustedProxies.Trim())`"") }

  $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument ($argTokens -join ' ') -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $taskUserId
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -Hidden
  $principal = New-ScheduledTaskPrincipal -UserId $taskUserId -LogonType Interactive -RunLevel Limited
  Update-OwnedTask $TaskName 'Gateway' @{ Action = $action; Trigger = $trigger; Settings = $settings; Principal = $principal }
  Write-Host "[my-ai-team] Registered logon auto-start task '$TaskName' (windowless wscript + run-hidden.vbs, -Background -NoOpen)." -ForegroundColor Green
  exit 0
}

if ($UninstallAutoStart) {
  Update-OwnedTask $TaskName 'Gateway' $null
  Write-Host "[my-ai-team] Unregistered auto-start task '$TaskName' (if present)." -ForegroundColor Green
  exit 0
}

if ($InstallRoutineTask) {
  trap { [Console]::Error.WriteLine('[my-ai-team] Routine task setup failed.'); exit 1 }
  foreach ($reqPath in @($hiddenLauncher, $wscriptExe, $obligationScript)) {
    if (-not (Test-Path -LiteralPath $reqPath -PathType Leaf)) {
      [Console]::Error.WriteLine('[my-ai-team] Routine task dependency unavailable.')
      exit 2
    }
  }
  $taskUserId = ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
  if (-not $taskUserId -or $taskUserId.Trim().Length -eq 0) {
    $taskUserId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\$($env:USERNAME)" } else { $env:USERNAME }
  } else {
    $taskUserId = $taskUserId.Trim()
  }
  $argTokens = @((Get-TaskArgumentPrefix 'Routine'))
  if ($DataDir -and $DataDir.Trim().Length -gt 0) {
    $argTokens += @('--data-dir', "`"$resolvedDataDir`"")
  }
  $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument ($argTokens -join ' ') -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 15)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -Hidden
  $principal = New-ScheduledTaskPrincipal -UserId $taskUserId -LogonType Interactive -RunLevel Limited
  Update-OwnedTask $RoutineTaskName 'Routine' @{ Action = $action; Trigger = $trigger; Settings = $settings; Principal = $principal }
  Write-Host "[my-ai-team] Registered 0-token routine task '$RoutineTaskName' (every 15m, windowless wscript + 10m limit via obligation-runner.mjs)." -ForegroundColor Green
  exit 0
}

if ($UninstallRoutineTask) {
  Update-OwnedTask $RoutineTaskName 'Routine' $null
  Write-Host "[my-ai-team] Unregistered 0-token routine task '$RoutineTaskName' (if present)." -ForegroundColor Green
  exit 0
}

function Test-VerifiedDesktopGateway([int]$Listener) {
  if ($Listener -le 0) { return $false }
  $record = Read-PidState
  if (-not (Test-PidRecord $record $Listener)) { return $false }
  $expected = Get-GatewaySettings
  try {
    foreach ($key in $expected.Keys) {
      $value = $record.settings.$key
      if ($value -isnot [string] -or -not [string]::Equals($value, $expected[$key], [StringComparison]::Ordinal)) { return $false }
    }
  } catch { return $false }

  return (Test-PinnedGatewayListener $record $Listener -RequireHealth)
}

function Start-MatchingDesktopTask {
  if ($Tunnel -or $Lan -or $AllowedHosts -or $TrustedProxies -or $resolvedPort -ne 18980 -or
      -not [string]::Equals($resolvedDataDir, (Join-Path $root 'data'), [StringComparison]::OrdinalIgnoreCase)) { return $false }
  # The checked task command does not carry the caller's process environment.
  foreach ($value in (Get-GatewaySettings).Values) {
    if ($value) { return $false }
  }
  $name = 'MyAITeam-Gateway'
  $cmp = [StringComparison]::OrdinalIgnoreCase
  try {
    $tasks = @(Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction Stop)
    if ($tasks.Count -ne 1) { return $false }
    $task = $tasks[0]
    $actions = @($task.Actions)
    if (-not [string]::Equals($task.TaskName, $name, $cmp) -or $task.TaskPath -ne '\' -or $actions.Count -ne 1) { return $false }
    $action = $actions[0]
    if (-not [string]::Equals($action.Execute, $wscriptExe, $cmp) -or -not [string]::Equals($action.WorkingDirectory, $root, $cmp)) { return $false }
    $prefix = Get-TaskArgumentPrefix 'Gateway'
    $dataArg = ' -DataDir "{0}"' -f $resolvedDataDir
    $matches = $false
    foreach ($suffix in @('', ' -Port 18980', $dataArg, (' -Port 18980' + $dataArg))) {
      if ([string]::Equals($action.Arguments, ($prefix + $suffix), $cmp)) { $matches = $true; break }
    }
    if (-not $matches) { return $false }
  } catch { return $false }
  Start-ScheduledTask -InputObject $task -ErrorAction Stop
  return $true
}

function Use-DesktopGateway {
  $listener = Get-ListeningPid -TargetPort $resolvedPort
  if ($listener) {
    if (Test-VerifiedDesktopGateway $listener) { return $true }
    throw "Refusing desktop reuse: cannot confirm the owner, settings and health on port $resolvedPort. Stop the existing listener first."
  }
  if (-not (Start-MatchingDesktopTask)) { return $false } # Clean direct launch.
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    if (Test-VerifiedDesktopGateway (Get-ListeningPid -TargetPort $resolvedPort)) { return $true }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "Scheduled gateway on port $resolvedPort did not establish verified ownership, settings and health."
}

function Assert-GatewayRecordAvailable {
  if (-not (Test-Path -LiteralPath $pidFile)) { return }
  $state = Read-PidState
  if (-not (Test-PidRecord $state $null -AnyPort)) { throw "Ownership unknown: invalid PID record." }
  $proc = Get-PinnedProcess -TargetPid $state.pid
  if ($proc) {
    $proc.Dispose()
    throw "Ownership conflict: PID record refers to a live PID $($state.pid); refusing to replace its logs or state."
  }
  if (Get-ListeningPid -TargetPort $state.port) { throw "Ownership unknown: recorded port $($state.port) is still occupied." }
  # A well-formed record with neither PID nor listener is stale. Replace it only on commit.
}

function Confirm-GatewayStartPort {
  $existingPid = Get-ListeningPid -TargetPort $resolvedPort
  if (-not $existingPid) { return }
  if (-not (Test-IsMyAiTeamServer -TargetPid $existingPid)) {
    Write-Host "[my-ai-team] Refusing to start: port $resolvedPort is occupied by foreign PID $existingPid (not node.exe server.mjs)." -ForegroundColor Red
    exit 2
  }
  $hasHardeningOrOverride = (
    [bool]$Tunnel -or
    [bool]$Lan -or
    ($AllowedHosts -and $AllowedHosts.Trim().Length -gt 0) -or
    ($TrustedProxies -and $TrustedProxies.Trim().Length -gt 0) -or
    ($DataDir -and $DataDir.Trim().Length -gt 0)
  )
  if ($Background) {
    if (-not $DesktopConsole -and $hasHardeningOrOverride) {
      Write-Host "[my-ai-team] Refusing to reuse existing server.mjs (PID $existingPid) on port ${resolvedPort}: hardening/override flags (-Tunnel/-Lan/-AllowedHosts/-TrustedProxies/-DataDir) require a clean restart. Run -Stop first." -ForegroundColor Red
      exit 2
    }
    if (Test-VerifiedDesktopGateway $existingPid) {
      Write-Host "[my-ai-team] Already running in background on http://127.0.0.1:$resolvedPort (PID $existingPid)." -ForegroundColor Green
      exit 0
    }
    Write-Host "[my-ai-team] Refusing reuse on port ${resolvedPort}: cannot verify PID $existingPid, its recorded settings and health." -ForegroundColor Yellow
    exit 2
  }
  Write-Host "[my-ai-team] Gateway is already running on http://127.0.0.1:$resolvedPort (PID $existingPid). Use -Stop first to restart." -ForegroundColor Yellow
  exit 2
}

$nodeExe = Resolve-NodeExe
if (-not $Background) { Confirm-GatewayStartPort }

$gatewayEnvKeys = @(
  'MY_AI_TEAM_PORT',
  'MY_AI_TEAM_DATA_DIR',
  'MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN',
  'MY_AI_TEAM_FORCE_REMOTE_REDACTION',
  'MY_AI_TEAM_ALLOWED_HOSTS',
  'MY_AI_TEAM_TRUSTED_PROXIES',
  'MY_AI_TEAM_ALLOW_LAN',
  '__MY_AI_TEAM_LAUNCH_NODE',
  '__MY_AI_TEAM_LAUNCH_SCRIPT',
  '__MY_AI_TEAM_LAUNCH_OUT',
  '__MY_AI_TEAM_LAUNCH_ERR'
)
$startLock = $null
$savedGatewayEnv = @{}
foreach ($k in $gatewayEnvKeys) {
  $savedGatewayEnv[$k] = [System.Environment]::GetEnvironmentVariable($k, 'Process')
}

try {
  Apply-GatewayEnv
  $url = "http://127.0.0.1:$resolvedPort"

  if ($Background) {
    if ($DesktopConsole -and (Use-DesktopGateway)) { exit 0 }
    # Task delegation must finish before taking the lock: the task runs this starter too.
    $startLock = Enter-GatewayStartLock
    Confirm-GatewayStartPort
    Assert-GatewayRecordAvailable
    # Use env-var indirection with cmd.exe /d /s /c (no -RedirectStandard* pipes and immune to % / & in paths).
    $env:__MY_AI_TEAM_LAUNCH_NODE = $nodeExe
    $env:__MY_AI_TEAM_LAUNCH_SCRIPT = $serverScript
    $env:__MY_AI_TEAM_LAUNCH_OUT = $outLog
    $env:__MY_AI_TEAM_LAUNCH_ERR = $errLog
    $cmdSpec = '/d /s /c ""%__MY_AI_TEAM_LAUNCH_NODE%" "%__MY_AI_TEAM_LAUNCH_SCRIPT%" > "%__MY_AI_TEAM_LAUNCH_OUT%" 2> "%__MY_AI_TEAM_LAUNCH_ERR%""'
    $launcherProc = Start-Process -FilePath 'cmd.exe' `
      -ArgumentList $cmdSpec `
      -WorkingDirectory $root `
      -WindowStyle Hidden `
      -PassThru

    $null = $launcherProc.Handle
    $committed = $false
    try {
      $ready = $false
      $deadline = (Get-Date).AddSeconds(15)
      while ((Get-Date) -lt $deadline) {
        if ($launcherProc.HasExited) {
          throw "server.mjs exited early (code $($launcherProc.ExitCode))."
        }
        if (Test-Health200 -TargetPort $resolvedPort) {
          $ready = $true
          break
        }
        Start-Sleep -Milliseconds 200
      }
      if (-not $ready) { throw 'server.mjs did not pass /api/health within 15s.' }

      $realPid = Get-ListeningPid -TargetPort $resolvedPort
      $child = if ($realPid) { Get-PinnedLaunchChild -Launcher $launcherProc -ChildPid $realPid }
      if (-not $child) { throw "Healthy listener on port $resolvedPort is not the launched server.mjs." }
      try {
        Write-PidState -TargetPid $realPid -StartFileTimeUtc ($child.StartTime.ToFileTimeUtc())
        if ($DesktopConsole -and -not (Test-VerifiedDesktopGateway $realPid)) { throw 'Direct desktop launch could not be verified.' }
        $committed = $true
      } finally {
        $child.Dispose()
      }
    } finally {
      try {
        if (-not $committed) { Stop-GatewayLaunch $launcherProc }
      } finally {
        $launcherProc.Dispose()
      }
    }

    Write-Host "[my-ai-team] Background gateway READY: $url (PID $realPid, dataDir=$resolvedDataDir)" -ForegroundColor Green
    Write-Host "[my-ai-team] Logs: out=$outLog | err=$errLog" -ForegroundColor Gray
    if (-not $NoOpen) {
      Start-Process $url
    }
    exit 0
  }

  if (-not $NoOpen) {
    Start-Job -ScriptBlock {
      param($u)
      Start-Sleep -Milliseconds 900
      Start-Process $u
    } -ArgumentList $url | Out-Null
  }

  & $nodeExe $serverScript
  exit $LASTEXITCODE
} finally {
  if ($null -ne $startLock) { $startLock.Dispose() }
  foreach ($k in $gatewayEnvKeys) {
    [System.Environment]::SetEnvironmentVariable($k, $savedGatewayEnv[$k], 'Process')
  }
}
