@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动灵动岛...
set ELECTRON_RUN_AS_NODE=
start "" "%~dp0node_modules\electron\dist\electron.exe" .
timeout /t 2 >nul
echo 灵动岛已启动，请查看屏幕顶部。
echo 系统托盘中可找到灵动岛图标。
pause
