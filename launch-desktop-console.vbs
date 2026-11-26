Option Explicit

Function QuoteArg(ByVal s)
  Dim i, ch, bsCount, out
  If Len(s) = 0 Then
    QuoteArg = """"""
    Exit Function
  End If
  out = """"
  bsCount = 0
  For i = 1 To Len(s)
    ch = Mid(s, i, 1)
    If ch = "\" Then
      bsCount = bsCount + 1
    ElseIf ch = """" Then
      out = out & String(bsCount * 2 + 1, "\") & """"
      bsCount = 0
    Else
      If bsCount > 0 Then
        out = out & String(bsCount, "\")
        bsCount = 0
      End If
      out = out & ch
    End If
  Next
  If bsCount > 0 Then
    out = out & String(bsCount * 2, "\")
  End If
  out = out & """"
  QuoteArg = out
End Function

Function TrimChars(ByVal s)
  Dim startIdx, endIdx, ch
  startIdx = 1
  endIdx = Len(s)
  Do While startIdx <= endIdx
    ch = Mid(s, startIdx, 1)
    If ch <> " " And ch <> vbTab Then Exit Do
    startIdx = startIdx + 1
  Loop
  Do While endIdx >= startIdx
    ch = Mid(s, endIdx, 1)
    If ch <> " " And ch <> vbTab Then Exit Do
    endIdx = endIdx - 1
  Loop
  If endIdx < startIdx Then
    TrimChars = ""
  Else
    TrimChars = Mid(s, startIdx, endIdx - startIdx + 1)
  End If
End Function

Function ResolvePowerShellExe(ByVal fso, ByVal sh)
  Dim envPwsh
  Dim progFiles, progW6432, candidate, pathEnv, pathParts, part, cleaned, sysRoot

  envPwsh = TrimChars(sh.Environment("PROCESS")("WF_PWSH_BIN"))
  If Len(envPwsh) > 0 Then
    If fso.FileExists(envPwsh) Then
      ResolvePowerShellExe = envPwsh
      Exit Function
    End If
  End If

  progFiles = sh.ExpandEnvironmentStrings("%ProgramFiles%")
  If Len(progFiles) > 0 And progFiles <> "%ProgramFiles%" Then
    candidate = fso.BuildPath(progFiles, "PowerShell\7\pwsh.exe")
    If fso.FileExists(candidate) Then
      ResolvePowerShellExe = candidate
      Exit Function
    End If
    candidate = fso.BuildPath(progFiles, "PowerShell\7-preview\pwsh.exe")
    If fso.FileExists(candidate) Then
      ResolvePowerShellExe = candidate
      Exit Function
    End If
  End If

  progW6432 = sh.ExpandEnvironmentStrings("%ProgramW6432%")
  If Len(progW6432) > 0 And progW6432 <> "%ProgramW6432%" Then
    candidate = fso.BuildPath(progW6432, "PowerShell\7\pwsh.exe")
    If fso.FileExists(candidate) Then
      ResolvePowerShellExe = candidate
      Exit Function
    End If
    candidate = fso.BuildPath(progW6432, "PowerShell\7-preview\pwsh.exe")
    If fso.FileExists(candidate) Then
      ResolvePowerShellExe = candidate
      Exit Function
    End If
  End If

  pathEnv = sh.Environment("PROCESS")("PATH")
  If Len(pathEnv) > 0 Then
    pathParts = Split(pathEnv, ";")
    For Each part In pathParts
      cleaned = TrimChars(part)
      If Len(cleaned) >= 2 Then
        If Left(cleaned, 1) = """" And Right(cleaned, 1) = """" Then
          cleaned = Mid(cleaned, 2, Len(cleaned) - 2)
        End If
      End If
      If Len(cleaned) > 0 Then
        candidate = fso.BuildPath(cleaned, "pwsh.exe")
        If fso.FileExists(candidate) Then
          ResolvePowerShellExe = candidate
          Exit Function
        End If
      End If
    Next
  End If

  sysRoot = sh.ExpandEnvironmentStrings("%SystemRoot%")
  If Len(sysRoot) = 0 Or sysRoot = "%SystemRoot%" Then
    sysRoot = "C:\Windows"
  End If
  ResolvePowerShellExe = fso.BuildPath(sysRoot, "System32\WindowsPowerShell\v1.0\powershell.exe")
End Function

Dim fso, sh, scriptDir, ps1Path, psExe, cmd, args, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1Path = fso.BuildPath(scriptDir, "launch-desktop-console.ps1")
If Not fso.FileExists(ps1Path) Then
  WScript.Quit 2
End If

psExe = ResolvePowerShellExe(fso, sh)
cmd = QuoteArg(psExe) & " -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(ps1Path)

Set args = WScript.Arguments
For i = 0 To args.Count - 1
  cmd = cmd & " " & QuoteArg(args.Item(i))
Next

Call sh.Run(cmd, 0, False)
WScript.Quit 0
