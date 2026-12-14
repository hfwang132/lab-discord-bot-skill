' Zero-window launcher for the Discord ACP bridge daemon.
' Invoked via: wscript.exe //B //NoLogo "<runtime>\run-hidden.vbs" "<workdir>" "<state_dir>" "<exe>" "<arg1>" ...
' Window style 0 runs the child completely hidden with no console flash.
Option Explicit

Dim sh, fso, args, workDir, stateDir, cmd, i, rc, logFile

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set args = WScript.Arguments

If args.Count < 3 Then
    WScript.Quit 2
End If

workDir = args(0)
stateDir = args(1)

Function QuoteArg(s)
    QuoteArg = """" & Replace(s, """", """""") & """"
End Function

cmd = QuoteArg(args(2))
For i = 3 To args.Count - 1
    cmd = cmd & " " & QuoteArg(args(i))
Next

On Error Resume Next
sh.CurrentDirectory = workDir
rc = sh.Run(cmd, 0, False)
If Err.Number <> 0 Then
    If Not fso.FolderExists(stateDir) Then fso.CreateFolder stateDir
    Set logFile = fso.OpenTextFile(stateDir & "\launcher.log", 8, True)
    If Not logFile Is Nothing Then
        logFile.WriteLine Now & " run-hidden failed (" & Err.Number & "): " & Err.Description & " | cmd=" & cmd
        logFile.Close
    End If
    WScript.Quit 1
End If
On Error GoTo 0
WScript.Quit rc
