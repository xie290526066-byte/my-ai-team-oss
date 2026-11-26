param(
  [int]$Port = 18980,
  [string]$DataDir = '',
  [string]$ProfileDir = '',
  [string]$IconPath = '',
  [switch]$InstallShortcut,
  [switch]$NoLaunch,
  [switch]$DryRun,
  [switch]$Tunnel,
  [string]$DesktopDir = '',
  [string]$ProgramsDir = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = $utf8NoBom
  $OutputEncoding = $utf8NoBom
} catch {
  # Ignore non-console host encoding failures
}

function Stop-DesktopConsole([string]$Category, [int]$ExitCode = 1) {
  [Console]::Error.WriteLine("[my-ai-team] $Category")
  exit $ExitCode
}

$desktopFailure = 'Desktop console setup failed.'
trap { Stop-DesktopConsole $desktopFailure }

if ($Port -lt 1 -or $Port -gt 65535) {
  [Console]::Error.WriteLine("[my-ai-team] Invalid -Port: $Port (must be 1..65535).")
  exit 2
}

$root = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$defaultDataDir = Join-Path $root 'data'
if ($defaultDataDir.Length -gt 3) {
  $defaultDataDir = $defaultDataDir.TrimEnd('\', '/')
}

if ($DataDir -and $DataDir.Trim().Length -gt 0) {
  $resolvedDataDir = [System.IO.Path]::GetFullPath($DataDir)
} else {
  $resolvedDataDir = $defaultDataDir
}
if ($resolvedDataDir.Length -gt 3) {
  $resolvedDataDir = $resolvedDataDir.TrimEnd('\', '/')
}

if ($ProfileDir -and $ProfileDir.Trim().Length -gt 0) {
  $resolvedProfileDir = [System.IO.Path]::GetFullPath($ProfileDir)
} else {
  $resolvedProfileDir = Join-Path $resolvedDataDir 'desktop-console-profile'
}
if ($resolvedProfileDir.Length -gt 3) {
  $resolvedProfileDir = $resolvedProfileDir.TrimEnd('\', '/')
}

if ($IconPath -and $IconPath.Trim().Length -gt 0) {
  $resolvedIconPath = [System.IO.Path]::GetFullPath($IconPath)
} elseif (-not ($DataDir -and $DataDir.Trim().Length -gt 0) -and $env:LocalAppData) {
  # Windows Shell refuses .lnk icons stored under Low Mandatory Level repo directories.
  $resolvedIconPath = Join-Path $env:LocalAppData 'MyAITeam\desktop-console.ico'
} else {
  $resolvedIconPath = Join-Path $resolvedDataDir 'desktop-console.ico'
}

function Resolve-PowerShellExe {
  if ($env:WF_PWSH_BIN -and (Test-Path -LiteralPath $env:WF_PWSH_BIN -PathType Leaf)) {
    return $env:WF_PWSH_BIN
  }
  $pwshCmd = Get-Command pwsh -ErrorAction SilentlyContinue
  if ($pwshCmd -and $pwshCmd.Source -and (Test-Path -LiteralPath $pwshCmd.Source -PathType Leaf)) {
    return $pwshCmd.Source
  }
  foreach ($base in @($env:ProgramFiles, $env:ProgramW6432)) {
    if ($base) {
      $stdCandidate = Join-Path $base 'PowerShell\7\pwsh.exe'
      if (Test-Path -LiteralPath $stdCandidate -PathType Leaf) {
        return $stdCandidate
      }
    }
  }
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  $winPs = Join-Path $sysRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (Test-Path -LiteralPath $winPs -PathType Leaf) {
    return $winPs
  }
  return 'powershell.exe'
}

function Ensure-ConsoleIcon {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePngPath,
    [Parameter(Mandatory = $true)][string]$TargetIconPath
  )

  if (-not (Test-Path -LiteralPath $SourcePngPath -PathType Leaf)) {
    Stop-DesktopConsole 'Console icon source unavailable.'
  }

  $iconParent = Split-Path -Parent $TargetIconPath
  if ($iconParent -and -not (Test-Path -LiteralPath $iconParent)) {
    New-Item -ItemType Directory -Path $iconParent -Force | Out-Null
  }

  Add-Type -AssemblyName System.Drawing

  $sizes = @(16, 32, 48, 256)
  $frames = New-Object 'System.Collections.Generic.List[object]'
  $srcImage = $null
  $tmpIconPath = "$TargetIconPath.tmp.$PID"

  try {
    $srcImage = [System.Drawing.Image]::FromFile($SourcePngPath)

    foreach ($sz in $sizes) {
      $bmp = $null
      $gfx = $null
      $ms = $null
      try {
        $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $gfx.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $gfx.Clear([System.Drawing.Color]::Transparent)
        $gfx.DrawImage($srcImage, 0, 0, $sz, $sz)

        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $pngBytes = $ms.ToArray()
        $frames.Add([pscustomobject]@{
          Size  = $sz
          Bytes = $pngBytes
        })
      } finally {
        if ($null -ne $ms) { $ms.Dispose() }
        if ($null -ne $gfx) { $gfx.Dispose() }
        if ($null -ne $bmp) { $bmp.Dispose() }
      }
    }

    $fs = $null
    $bw = $null
    try {
      $fs = New-Object System.IO.FileStream(
        $tmpIconPath,
        [System.IO.FileMode]::Create,
        [System.IO.FileAccess]::Write,
        [System.IO.FileShare]::None
      )
      $bw = New-Object System.IO.BinaryWriter($fs)

      # ICONDIR header: idReserved=0, idType=1 (ICO), idCount=4
      $bw.Write([uint16]0)
      $bw.Write([uint16]1)
      $bw.Write([uint16]$frames.Count)

      [uint32]$offset = 6 + (16 * $frames.Count)
      foreach ($frame in $frames) {
        [byte]$dim = if ($frame.Size -ge 256) { 0 } else { [byte]$frame.Size }
        $bw.Write($dim)                          # bWidth
        $bw.Write($dim)                          # bHeight
        $bw.Write([byte]0)                       # bColorCount
        $bw.Write([byte]0)                       # bReserved
        $bw.Write([uint16]1)                     # wPlanes
        $bw.Write([uint16]32)                    # wBitCount
        $bw.Write([uint32]$frame.Bytes.Length)   # dwBytesInRes
        $bw.Write($offset)                       # dwImageOffset
        $offset += [uint32]$frame.Bytes.Length
      }

      foreach ($frame in $frames) {
        $bw.Write([byte[]]$frame.Bytes)
      }
      $bw.Flush()
    } finally {
      if ($null -ne $bw) { $bw.Dispose() }
      if ($null -ne $fs) { $fs.Dispose() }
    }

    Move-Item -LiteralPath $tmpIconPath -Destination $TargetIconPath -Force
  } catch {
    if (Test-Path -LiteralPath $tmpIconPath) {
      Remove-Item -LiteralPath $tmpIconPath -Force -ErrorAction SilentlyContinue
    }
    throw
  } finally {
    if ($null -ne $srcImage) { $srcImage.Dispose() }
  }
}

function Resolve-AsciiShortcutStageDir {
  $candidates = New-Object 'System.Collections.Generic.List[string]'
  $netTmp = [System.IO.Path]::GetTempPath()
  if ($netTmp) { $candidates.Add($netTmp.TrimEnd('\', '/')) }
  if ($env:PUBLIC) { $candidates.Add($env:PUBLIC.TrimEnd('\', '/')) }
  $sysDrive = if ($env:SystemDrive) { $env:SystemDrive } else { 'C:' }
  $candidates.Add((Join-Path $sysDrive 'Windows\Temp'))

  foreach ($cand in $candidates) {
    if ($cand -and ($cand -notmatch '[^\x20-\x7E]')) {
      $stage = Join-Path $cand ("my-ai-team-lnk-" + [guid]::NewGuid().ToString('N').Substring(0, 12))
      try {
        [void][System.IO.Directory]::CreateDirectory($stage)
        return $stage
      } catch {
        # Try next ASCII candidate
      }
    }
  }

  throw 'Unable to create an ASCII staging directory for Windows shortcut generation.'
}

function Install-ConsoleShortcuts {
  param(
    [Parameter(Mandatory = $true)][string]$RepoRoot,
    [Parameter(Mandatory = $true)][string]$SourcePngPath,
    [Parameter(Mandatory = $true)][string]$TargetIconPath,
    [string]$DesktopOverride = '',
    [string]$ProgramsOverride = ''
  )

  Ensure-ConsoleIcon -SourcePngPath $SourcePngPath -TargetIconPath $TargetIconPath

  $vbsPath = Join-Path $RepoRoot 'launch-desktop-console.vbs'
  if (-not (Test-Path -LiteralPath $vbsPath -PathType Leaf)) {
    Stop-DesktopConsole 'Desktop launcher unavailable.'
  }

  $targetDesktop = if ($DesktopOverride -and $DesktopOverride.Trim().Length -gt 0) {
    [System.IO.Path]::GetFullPath($DesktopOverride)
  } else {
    [Environment]::GetFolderPath('Desktop')
  }
  $targetPrograms = if ($ProgramsOverride -and $ProgramsOverride.Trim().Length -gt 0) {
    [System.IO.Path]::GetFullPath($ProgramsOverride)
  } else {
    [Environment]::GetFolderPath('Programs')
  }

  if (-not $targetDesktop) { throw 'Failed to resolve Desktop folder path.' }
  if (-not $targetPrograms) { throw 'Failed to resolve Start Menu Programs folder path.' }

  foreach ($dir in @($targetDesktop, $targetPrograms)) {
    if (-not [System.IO.Directory]::Exists($dir)) {
      [void][System.IO.Directory]::CreateDirectory($dir)
    }
  }

  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  $wscriptExe = Join-Path $sysRoot 'System32\wscript.exe'
  if (-not (Test-Path -LiteralPath $wscriptExe -PathType Leaf)) {
    Stop-DesktopConsole 'Windows script host unavailable.'
  }

  $shortcutName = '我的AI小队 控制台.lnk'
  $shortcutDesc = '我的AI小队 控制台'
  $asciiStageDir = Resolve-AsciiShortcutStageDir
  $wshShell = $null
  try {
    $wshShell = New-Object -ComObject WScript.Shell
    $idx = 0
    foreach ($dir in @($targetDesktop, $targetPrograms)) {
      $idx += 1
      $lnkPath = Join-Path $dir $shortcutName
      $asciiTmpLnk = Join-Path $asciiStageDir ("console-$idx-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.lnk')
      $shortcut = $null
      try {
        $shortcut = $wshShell.CreateShortcut($asciiTmpLnk)
        $shortcut.TargetPath = $wscriptExe
        $shortcut.Arguments = "//B //Nologo `"$vbsPath`""
        $shortcut.WorkingDirectory = $RepoRoot
        $shortcut.IconLocation = "$TargetIconPath,0"
        $shortcut.Description = $shortcutDesc
        $shortcut.Save()
      } finally {
        if ($null -ne $shortcut) {
          [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut)
        }
      }
      [System.IO.File]::Copy($asciiTmpLnk, $lnkPath, $true)
      [System.IO.File]::Delete($asciiTmpLnk)
    }
  } finally {
    if ($null -ne $wshShell) {
      [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($wshShell)
    }
    if ($asciiStageDir -and [System.IO.Directory]::Exists($asciiStageDir)) {
      try {
        [System.IO.Directory]::Delete($asciiStageDir, $true)
      } catch {
        # Best-effort cleanup
      }
    }
  }
}

function Test-GatewayHealth {
  param([int]$TargetPort)
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/api/health" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Ensure-GatewayRunning {
  param(
    [Parameter(Mandatory = $true)][string]$RepoRoot,
    [Parameter(Mandatory = $true)][int]$TargetPort,
    [Parameter(Mandatory = $true)][string]$TargetDataDir,
    [bool]$UseTunnel = $false
  )

  $startTeamPs1 = Join-Path $RepoRoot 'start-team.ps1'
  if (-not (Test-Path -LiteralPath $startTeamPs1 -PathType Leaf)) {
    Stop-DesktopConsole 'Gateway starter script unavailable.'
  }
  $psExe = Resolve-PowerShellExe
  $startArgs = @(
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass',
    '-File', "`"$startTeamPs1`"",
    '-DesktopConsole', '-Background', '-NoOpen',
    '-Port', [string]$TargetPort,
    '-DataDir', ('"' + $TargetDataDir.TrimEnd('\') + ('\' * (2 * ($TargetDataDir.Length - $TargetDataDir.TrimEnd('\').Length))) + '"')
  )
  if ($UseTunnel) {
    $startArgs += '-Tunnel'
  }
  $proc = Start-Process -FilePath $psExe -ArgumentList $startArgs -WindowStyle Hidden -PassThru
  if ($null -ne $proc) {
    try {
      # Wait for the ownership decision, not for the background server's process tree.
      $proc.WaitForExit()
      if ($proc.ExitCode -ne 0) { Stop-DesktopConsole "start-team.ps1 failed with exit code $([int]$proc.ExitCode)." $proc.ExitCode }
      return
    } finally {
      $proc.Dispose()
    }
  }

  Stop-DesktopConsole 'Gateway starter process unavailable.'
}

function Find-EdgeExe {
  $candidates = New-Object 'System.Collections.Generic.List[string]'

  if (${env:ProgramFiles(x86)}) {
    $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'))
  }
  if ($env:ProgramFiles) {
    $candidates.Add((Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'))
  }
  if ($env:LocalAppData) {
    $candidates.Add((Join-Path $env:LocalAppData 'Microsoft\Edge\Application\msedge.exe'))
  }

  $edgeCmd = Get-Command msedge -ErrorAction SilentlyContinue
  if ($null -ne $edgeCmd -and $edgeCmd.Source) {
    $candidates.Add($edgeCmd.Source)
  }

  $hklmPath = [Microsoft.Win32.Registry]::GetValue(
    'HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe',
    '',
    $null
  )
  if ($hklmPath -is [string] -and $hklmPath.Trim().Length -gt 0) {
    $candidates.Add($hklmPath.Trim())
  }

  $hkcuPath = [Microsoft.Win32.Registry]::GetValue(
    'HKEY_CURRENT_USER\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe',
    '',
    $null
  )
  if ($hkcuPath -is [string] -and $hkcuPath.Trim().Length -gt 0) {
    $candidates.Add($hkcuPath.Trim())
  }

  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      return $candidate
    }
  }

  return $null
}

$sourcePng = Join-Path $root 'public\app-icon.png'
if (-not (Test-Path -LiteralPath $sourcePng -PathType Leaf)) {
  $sourcePng = Join-Path $root 'public\avatars\chief.png'
}
$shortcutInstalled = $false

if ($InstallShortcut) {
  Install-ConsoleShortcuts `
    -RepoRoot $root `
    -SourcePngPath $sourcePng `
    -TargetIconPath $resolvedIconPath `
    -DesktopOverride $DesktopDir `
    -ProgramsOverride $ProgramsDir
  $shortcutInstalled = $true
}

$edgeExe = Find-EdgeExe
$appUrl = "http://127.0.0.1:$Port"

if ($DryRun) {
  $plan = [ordered]@{
    ok                = $true
    dryRun            = $true
    noLaunch          = [bool]$NoLaunch
    appUrl            = $appUrl
    profileDir        = $resolvedProfileDir
    iconPath          = $resolvedIconPath
    edgeExe           = $edgeExe
    shortcutInstalled = $shortcutInstalled
  }
  $plan | ConvertTo-Json -Depth 4
  exit 0
}

Ensure-ConsoleIcon -SourcePngPath $sourcePng -TargetIconPath $resolvedIconPath
if (-not (Test-Path -LiteralPath $resolvedProfileDir)) {
  New-Item -ItemType Directory -Path $resolvedProfileDir -Force | Out-Null
}

if ($NoLaunch) {
  exit 0
}

$desktopFailure = 'Desktop gateway startup failed.'
Ensure-GatewayRunning `
  -RepoRoot $root `
  -TargetPort $Port `
  -TargetDataDir $resolvedDataDir `
  -UseTunnel ([bool]$Tunnel)

$desktopFailure = 'Desktop browser launch failed.'
if (-not $edgeExe) {
  Stop-DesktopConsole 'Microsoft Edge unavailable.'
}

$edgeArgs = @(
  "--app=$appUrl",
  "--user-data-dir=`"$resolvedProfileDir`"",
  '--new-window'
)
Start-Process -FilePath $edgeExe -ArgumentList $edgeArgs
exit 0
