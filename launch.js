// ============================================================
//  启动器: 清除 ELECTRON_RUN_AS_NODE 后拉起 Electron 主进程
//  解决某些环境(如 AI 工具终端)预设该变量导致 Electron 以 Node 模式运行的问题
//  用法: node launch.js [--dev]
// ============================================================
const { spawn } = require('child_process');
const path = require('path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // 关键: 移除该变量, 否则 Electron 退化为纯 Node

const electronPath = require('electron'); // 返回 electron.exe 的路径
const args = [path.join(__dirname, 'main.js')];
if (process.argv.includes('--dev')) args.push('--dev');

const child = spawn(electronPath, args, {
  env,
  stdio: 'inherit',
  windowsHide: false,
});

child.on('close', (code) => {
  process.exit(code === null ? 0 : code);
});
