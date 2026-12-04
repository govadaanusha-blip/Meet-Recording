@echo off
title Meet Rec Studio - Public HTTPS Tunnel (ngrok)
echo =========================================================
echo   Starting Ngrok HTTPS Tunnel for Port 3050...
echo   (Make sure Start_Meet_Rec.bat is running first!)
echo =========================================================
echo.
if exist "C:\laragon\bin\ngrok\ngrok.exe" (
    "C:\laragon\bin\ngrok\ngrok.exe" http 3050
) else (
    echo Ngrok not found at C:\laragon\bin\ngrok\ngrok.exe
    pause
)
