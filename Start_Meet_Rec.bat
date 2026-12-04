@echo off
title Meet Rec Studio Server (HTTPS Port 3050)
echo =========================================================
echo   Starting Meet Rec Studio Server on Port 3050...
echo =========================================================
echo.
cd /d "%~dp0"

if not exist "certs\cert.pem" (
    echo Generating local HTTPS certificate for Phone Mic access...
    mkdir certs 2>nul
    "C:\laragon\bin\git\usr\bin\openssl.exe" req -x509 -newkey rsa:2048 -keyout certs\key.pem -out certs\cert.pem -days 365 -nodes -subj "/CN=MeetRecLocal"
    echo.
)

"C:\laragon\bin\nodejs\node-v22\node.exe" server.js
pause
