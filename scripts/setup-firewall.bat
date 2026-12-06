@echo off
setlocal
echo [MoodLink] Configuring Windows Defender Firewall for TCP 3847 and UDP 3848...

net session >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [MoodLink] Requesting Administrator privileges...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

powershell -NoProfile -NonInteractive -Command "Get-NetFirewallRule -DisplayName 'MoodLink Server (TCP)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue; Get-NetFirewallRule -DisplayName 'MoodLink Discovery (UDP)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'MoodLink Server (TCP)' -Direction Inbound -Protocol TCP -LocalPort 3847 -Action Allow -Profile Any | Out-Null; New-NetFirewallRule -DisplayName 'MoodLink Discovery (UDP)' -Direction Inbound -Protocol UDP -LocalPort 3848 -Action Allow -Profile Any | Out-Null; Write-Host '[MoodLink] Firewall rules successfully configured for Private and Public networks.'"

if %ERRORLEVEL% NEQ 0 (
    echo [MoodLink] Failed to configure firewall rules.
    pause
    exit /b 1
)

echo.
echo Done! Your phone can now connect to MoodLink on this PC.
pause
exit /b 0

