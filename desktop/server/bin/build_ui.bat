@echo off
setlocal
set BIN_DIR=%~dp0
set CSC=

if exist "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" (
    set "CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
) else if exist "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe" (
    set "CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
) else (
    echo [MoodLink] ERROR: Could not locate .NET Framework 4.x csc.exe
    exit /b 1
)

echo [MoodLink] Using compiler: %CSC%

echo [MoodLink] Compiling ui.exe...
"%CSC%" /nologo /optimize+ /target:winexe /out:"%BIN_DIR%ui.exe" /reference:"%BIN_DIR%Microsoft.Web.WebView2.Core.dll" /reference:"%BIN_DIR%Microsoft.Web.WebView2.WinForms.dll" "%BIN_DIR%ui.cs"
if %ERRORLEVEL% NEQ 0 (
    echo [MoodLink] ERROR: ui.exe compilation failed.
    exit /b %ERRORLEVEL%
)

echo [MoodLink] Compiling mouse.exe...
"%CSC%" /nologo /optimize+ /target:winexe /out:"%BIN_DIR%mouse.exe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "%BIN_DIR%mouse.cs"
if %ERRORLEVEL% NEQ 0 (
    echo [MoodLink] ERROR: mouse.exe compilation failed.
    exit /b %ERRORLEVEL%
)

echo [MoodLink] Compiling bt-serial.exe...
"%CSC%" /nologo /optimize+ /target:winexe /out:"%BIN_DIR%bt-serial.exe" "%BIN_DIR%bt-serial.cs"
if %ERRORLEVEL% NEQ 0 (
    echo [MoodLink] ERROR: bt-serial.exe compilation failed.
    exit /b %ERRORLEVEL%
)

if exist "%BIN_DIR%..\SoundVolumeView.exe" (
    echo [MoodLink] Syncing SoundVolumeView.exe into bin...
    copy /Y "%BIN_DIR%..\SoundVolumeView.exe" "%BIN_DIR%SoundVolumeView.exe" >nul
)

echo [MoodLink] Successfully built ui.exe, mouse.exe, and bt-serial.exe.
exit /b 0
