@echo off
title Allow Port 3050 in Windows Firewall

:: Auto-request Administrator privileges if not already elevated
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Requesting Administrator permission...
    powershell -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

echo Adding Windows Firewall Inbound Rule for TCP Port 3050...
netsh advfirewall firewall delete rule name="Meet Rec Studio 3050" >nul 2>&1
netsh advfirewall firewall add rule name="Meet Rec Studio 3050" dir=in action=allow protocol=TCP localport=3050
echo.
if %errorlevel%==0 (
    echo =========================================================
    echo   SUCCESS: Port 3050 is now OPEN in Windows Firewall!
    echo =========================================================
) else (
    echo FAILED: Your company IT policy may restrict Firewall changes.
)
echo.
pause
