// ============================================================
//  Windows 系统能力桥接 (媒体 / 通知 / 全局点击)
//  通过隐藏的 Python 进程运行 PyWinRT 桥接 (island-bridge.exe),
//  解析其 stdout JSON 行事件, 并提供媒体控制命令写入。
//  PyWinRT 是正规 WinRT 投影, 能读到 SMTC 封面流 (PowerShell 5.1 的 COM 投影读不到)。
//  绿色版: 所有临时数据写入 exe 同级 userdata 目录。
// ============================================================
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { app } = require('electron');

class WindowsBridge {
  constructor(options = {}) {
    this.onEvent = options.onEvent || (() => {});
    this.onLog = options.onLog || (() => {});
    this.userDataDir = options.userDataDir || __dirname;
    // 打包后桥接 exe 通过 extraResources 放到 resources/ 目录(asar 外部)
    this.scriptPath = app.isPackaged
      ? path.join(process.resourcesPath, 'island-bridge.exe')
      : path.join(__dirname, 'bridge-dist', 'island-bridge.exe');
    this.cmdFile = path.join(this.userDataDir, '.media-command');
    this.child = null;
    this.buffer = '';
    this.capabilities = { smtc: false, notif: false };
    this._restartTimer = null;
    this._stopped = false;
  }

  start() {
    if (!fs.existsSync(this.scriptPath)) {
      this.onLog('[bridge] 脚本不存在: ' + this.scriptPath);
      return;
    }
    try { fs.mkdirSync(this.userDataDir, { recursive: true }); } catch (e) {}
    this._stopped = false;
    this._spawn();
  }

  _spawn() {
    // PyWinRT 桥接是独立 exe (PyInstaller 打包, 自带 Python 运行时), 直接启动即可
    this.child = spawn(this.scriptPath, [this.cmdFile], {
      windowsHide: true,
      // 打包后 __dirname 在 app.asar 内(虚拟路径), 不能作为子进程 cwd, 否则 ENOENT
      cwd: app.isPackaged ? path.dirname(process.execPath) : __dirname,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 精简环境(如某些启动器)下 PATH 可能不含系统目录, 显式继承
      env: { ...process.env },
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this._onData(chunk));

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      const s = String(chunk).trim();
      if (s) this.onLog('[bridge:err] ' + s);
    });

    this.child.on('error', (err) => {
      this.onLog('[bridge] 启动失败: ' + err.message);
    });

    this.child.on('exit', (code) => {
      this.child = null;
      if (!this._stopped) {
        this.onLog('[bridge] 进程退出(code=' + code + '), 3 秒后重启');
        this._restartTimer = setTimeout(() => this._spawn(), 3000);
      }
    });
  }

  _onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const evt = JSON.parse(line);
        if (evt.type === 'ready') {
          this.capabilities.smtc = !!evt.smtc;
          this.capabilities.notif = !!evt.notif;
          this.onLog('[bridge] 就绪 SMTC=' + evt.smtc + ' 通知=' + evt.notif);
        }
        this.onEvent(evt);
      } catch (e) {
        // 忽略非 JSON 输出 (如 PowerShell 警告)
      }
    }
    // 防止缓冲区无限增长
    if (this.buffer.length > 65536) this.buffer = '';
  }

  // 发送媒体控制命令: toggle / next / previous / seek:<秒数>
  sendMediaCommand(action) {
    const ok = ['toggle', 'next', 'previous'].includes(action)
      || (typeof action === 'string' && /^seek:\d+(\.\d+)?$/.test(action));
    if (!ok) return;
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(this.cmdFile, action, 'utf8');
    } catch (e) {
      this.onLog('[bridge] 写命令失败: ' + e.message);
    }
  }

  stop() {
    this._stopped = true;
    if (this._restartTimer) clearTimeout(this._restartTimer);
    if (this.child) {
      const pid = this.child.pid;
      // Windows 上 child.kill() 常只结束 shell, stdio pipe 的引用会让 Node 事件循环卡住,
      // 导致 app.quit() 无法完成(托盘退出失效的根因)。用 taskkill /T /F 强杀整个进程树。
      try { this.child.kill(); } catch (e) {}
      if (pid) {
        try { require('child_process').execSync('taskkill /PID ' + pid + ' /T /F', { windowsHide: true, stdio: 'ignore', timeout: 3000 }); } catch (e) {}
      }
      this.child = null;
    }
    try { if (fs.existsSync(this.cmdFile)) fs.unlinkSync(this.cmdFile); } catch (e) {}
  }
}

module.exports = { WindowsBridge };
