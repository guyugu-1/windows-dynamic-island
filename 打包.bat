@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ========================================
echo   灵动岛 - 打包绿色版（无安装包）
echo ========================================
echo.

set ELECTRON_RUN_AS_NODE=

echo 正在打包绿色版，首次打包需要下载工具，请稍候...
echo.

node build-portable.js

echo.
if %ERRORLEVEL%==0 (
  echo [成功] 绿色版已生成: dist\win-unpacked\灵动岛.exe
  echo [成功] 整个文件夹可直接复制到任意盘运行，不写系统盘。
) else (
  echo [失败] 打包出错，请查看上方日志。
)
pause
