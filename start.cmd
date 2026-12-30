@echo off
chcp 65001 >nul
title 月读 LunarRead
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js，请先安装 Node.js 22.5 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)

if not exist node_modules (
  echo 首次启动，安装依赖...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

echo 月读正在启动：http://127.0.0.1:7788   （关闭本窗口即停止）
start "" http://127.0.0.1:7788
node server/main.js
pause
