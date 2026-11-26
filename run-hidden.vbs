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

Dim args, i, cmd, sh, rc
Set args = WScript.Arguments
If args.Count < 1 Then
  WScript.Quit 2
End If

cmd = ""
For i = 0 To args.Count - 1
  If i > 0 Then cmd = cmd & " "
  cmd = cmd & QuoteArg(args.Item(i))
Next

Set sh = CreateObject("WScript.Shell")
rc = sh.Run(cmd, 0, True)
WScript.Quit rc
