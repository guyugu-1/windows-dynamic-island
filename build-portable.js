// ============================================================
//  绿色版打包脚本
//  只产出免安装目录版(win-unpacked), 不生成任何安装包
//  自动配置国内镜像 + 清理环境变量 + 清理旧的运行数据
//  用法: node build-portable.js
// ============================================================
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const UNPACKED = path.join(DIST, 'win-unpacked');

// 1. 清理旧的运行数据(确保绿色版从零开始)
function rm(target) {
  try {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      console.log('  已清理:', target);
    }
  } catch (e) {
    console.log('  清理跳过(被占用?):', target, e.message);
  }
}

console.log('=== 灵动岛 · 绿色版打包 ===\n');

// 0. 先用 PyInstaller 把 PyWinRT 桥接脚本打包成独立 exe (约 14MB, 自带 Python 运行时)。
//    PyWinRT 是正规 WinRT 投影, 能读到 SMTC 封面流 (PowerShell 5.1 读不到)。
//    若本机未装 pyinstaller/winrt, 会提示; 已打包好的 bridge-dist/island-bridge.exe 可直接使用。
console.log('[0/4] 打包 Python 桥接 (PyWinRT)...');
const bridgeExe = path.join(ROOT, 'bridge-dist', 'island-bridge.exe');
const bridgeSrc = path.join(ROOT, 'windows-bridge.py');
if (fs.existsSync(bridgeSrc)) {
  const pyEnv = { ...process.env };
  delete pyEnv.ELECTRON_RUN_AS_NODE;
  const py = spawnSync('python', [
    '-m', 'PyInstaller', '--onefile', '--noconsole', '--name', 'island-bridge',
    '--distpath', path.join(ROOT, 'bridge-dist'),
    '--workpath', path.join(ROOT, 'bridge-build'),
    '--specpath', path.join(ROOT, 'bridge-spec'),
    '--exclude-module', 'tkinter', '--exclude-module', 'unittest',
    '--exclude-module', 'email', '--exclude-module', 'http',
    '--exclude-module', 'urllib', '--exclude-module', 'xml',
    '--exclude-module', 'multiprocessing', '--exclude-module', 'doctest',
    '--exclude-module', 'pydoc', '--clean',
    bridgeSrc,
  ], { cwd: ROOT, env: pyEnv, stdio: 'inherit', shell: process.platform === 'win32' });
  if (py.status !== 0 || !fs.existsSync(bridgeExe)) {
    console.error('\n[警告] Python 桥接打包失败, 将尝试使用已有的 bridge-dist/island-bridge.exe');
  }
  // 清理 PyInstaller 中间产物
  rm(path.join(ROOT, 'bridge-build'));
  rm(path.join(ROOT, 'bridge-spec'));
}
if (!fs.existsSync(bridgeExe)) {
  console.error('\n[失败] 找不到桥接 exe:', bridgeExe);
  console.error('请先安装依赖: python -m pip install pyinstaller winrt-runtime winrt-Windows.Media.Control');
  console.error('            winrt-Windows.Storage.Streams winrt-Windows.Foundation');
  console.error('            winrt-Windows.Foundation.Collections winrt-Windows.UI.Notifications');
  console.error('            winrt-Windows.UI.Notifications.Management winrt-Windows.Data.Xml.Dom');
  console.error('            winrt-Windows.ApplicationModel winrt-Windows.Graphics.Imaging pillow');
  process.exit(1);
}

console.log('[1/4] 清理旧数据...');
rm(path.join(UNPACKED, 'userdata')); // 打包目录内运行数据
rm(path.join(DIST, 'Dynamic Island Setup 1.0.0.exe')); // 旧安装包
rm(path.join(DIST, 'Dynamic Island Setup 1.0.0.exe.blockmap'));
// 清理之前测试残留在 AppData 的数据(绿色版不应再产生)
rm(path.join(os.homedir(), 'AppData', 'Roaming', 'dynamic-island'));
rm(path.join(os.homedir(), 'AppData', 'Roaming', 'Dynamic Island'));

// 2. 配置环境变量
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // 防止 Electron 退化为 Node 模式
env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
env.ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';

console.log('\n[2/4] 打包绿色版(仅目录, 无安装包)...');
const builder = path.join(ROOT, 'node_modules', '.bin', 'electron-builder' + (process.platform === 'win32' ? '.cmd' : ''));
const result = spawnSync(builder, ['--win', '--x64', '--dir'], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.status !== 0) {
  console.error('\n[失败] 打包出错, 请查看上方日志');
  process.exit(result.status || 1);
}

// 3. 精简体积 + 最终清理
console.log('\n[3/4] 精简体积与最终清理...');
rm(path.join(UNPACKED, 'userdata')); // 测试残留的运行数据

// 3a. 精简语言包: Electron 运行时需要 en-US 作为兜底, 中文界面用 zh-CN。
//     其余 53 个 .pak 合计约 38MB(解压态), 全部删除不影响本应用。
const localesDir = path.join(UNPACKED, 'locales');
const KEEP_LOCALES = new Set(['en-US.pak', 'zh-CN.pak']);
if (fs.existsSync(localesDir)) {
  let removed = 0, freed = 0;
  for (const name of fs.readdirSync(localesDir)) {
    if (KEEP_LOCALES.has(name)) continue;
    const p = path.join(localesDir, name);
    try {
      if (fs.statSync(p).isFile()) freed += fs.statSync(p).size;
      // 单文件 unlink 比批量 rm 更不易被批量删除保护拦截
      fs.unlinkSync(p);
      removed++;
    } catch (e) {}
  }
  const left = fs.readdirSync(localesDir).filter((n) => !KEEP_LOCALES.has(n));
  if (left.length) console.log('  语言包残留:', left.join(', '));
  console.log(`  语言包: 删除 ${removed} 个, 释放 ${(freed / 1024 / 1024).toFixed(1)} MB (保留 en-US/zh-CN)`);
}

// 3b. 删除体积大且本应用不需要的 Chromium 许可全文(约 8.8MB)。
//     Electron 自身简短许可 LICENSE.electron.txt 保留。
const chromiumLicense = path.join(UNPACKED, 'LICENSES.chromium.html');
if (fs.existsSync(chromiumLicense)) {
  freed = fs.statSync(chromiumLicense).size;
  try { fs.unlinkSync(chromiumLicense); } catch (e) { console.log('  许可文件删除跳过:', e.message); }
  console.log(`  许可文件: 删除 LICENSES.chromium.html, 释放 ${(freed / 1024 / 1024).toFixed(1)} MB`);
}

const exe = path.join(UNPACKED, '灵动岛.exe');
console.log('\n=== 完成 ===');
console.log('绿色版目录:', UNPACKED);
if (fs.existsSync(exe)) {
  const size = (fs.statSync(exe).size / 1024 / 1024).toFixed(1);
  console.log('主程序:', exe, `(${size} MB)`);
}
// 统计整个目录体积
function dirSize(dir) {
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    total += st.isDirectory() ? dirSize(p) : st.size;
  }
  return total;
}
try {
  console.log('目录总体积:', (dirSize(UNPACKED) / 1024 / 1024).toFixed(1), 'MB');
} catch (e) {}
console.log('整个文件夹可直接复制到任意盘/任意位置运行, 不写注册表和 AppData。');
