@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo  WorkBuddy exec node : sign in (one time)
echo  Type /login , finish sign-in, then /exit
echo ============================================
"runtime\node.exe" "C:\Program Files\WorkBuddy\versions\5.13.2\resources\app.asar.unpacked\cli\bin\codebuddy"
pause
