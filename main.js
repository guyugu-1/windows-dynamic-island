// ============================================================
//  灵动岛 (Dynamic Island) - Electron 主进程
//  负责: 透明置顶窗口、系统托盘、进程间通信、窗口拖拽
// ============================================================
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, screen, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { startMessageServer } = require('./server');
const { WindowsBridge } = require('./windows-native');

// ============================================================
//  绿色版(Portable)配置 —— 必须在 app ready 之前设置
//  将 Electron 所有用户数据重定向到 exe 所在目录, 不写 %APPDATA%
// ============================================================
const portableDir = app.isPackaged ? path.dirname(process.execPath) : __dirname;
const userDataDir = path.join(portableDir, 'userdata');
app.setPath('userData', userDataDir);
app.setPath('cache', path.join(userDataDir, 'Cache'));
app.setPath('logs', path.join(userDataDir, 'Logs'));
app.setPath('crashDumps', path.join(userDataDir, 'CrashDumps'));

// 内存/后台开销优化: 关闭与灵动岛无关的 Chromium 后台服务, 限制 V8 堆上限。
// 保留 GPU 合成(液态玻璃 backdrop-filter 依赖), 不影响透明置顶与视觉质感。
// 内存/后台开销优化: 仅关闭与灵动岛无关的 Chromium 后台服务。
// 不限制 renderer-process-limit / V8 堆上限, 避免部分机器上渲染进程启动失败。
for (const sw of [
  'disable-background-networking', 'disable-component-update', 'disable-default-apps',
  'disable-sync', 'disable-breakpad', 'metrics-recording-only', 'no-first-run',
  'force-color-profile=srgb',
]) {
  try { app.commandLine.appendSwitch(sw); } catch (e) {}
}
try {
  app.commandLine.appendSwitch('disable-features',
    'Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions');
} catch (e) {}

let win = null;
let tray = null;
let bridge = null;
let settingsWin = null; // 设置窗口(液态玻璃风格)
const isDev = process.argv.includes('--dev');

// 灵动岛相对窗口的矩形(由渲染进程报告, CSS 像素), 用于判断点击是否在岛外
let islandRect = { x: 0, y: 0, width: 108, height: 46 };
// 系统音乐是否接管中
let systemMediaActive = false;
// 上次推送给渲染层的封面标识(版本号优先), 只在封面真正变化时读盘并转 data URL
let lastCoverKey = '';
// beat 静音去重: 连续 0 值只转发一次
let lastBeatZero = false;

// ============================================================
//  设置持久化 (绿色版: 存 exe 同级的 userdata/settings.json, 不写注册表/AppData)
// ============================================================
const settingsPath = path.join(userDataDir, 'settings.json');
// 默认配置已固化为当前使用的个性化设置(保存用户配置);
// autoLaunch 仍默认 false: 避免新解压实例未经警告就写入注册表自启。
const DEFAULT_SETTINGS = {
  features: { media: true, notifications: true, outsideClick: true, hoverExpand: true, autoCollapse: true, autoLaunch: false },
  appearance: { glowStrength: 0.3, glowArea: 0.5, bounce: 50, themeColor: '#0a84ff', lyricMode: 'wrap' },
  behavior: { locked: true, lockHoverExpand: true, autoCollapseMs: 3000, pauseIdleEnabled: true, pauseIdleMs: 5000 },
};
function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return {
      features: { ...DEFAULT_SETTINGS.features, ...(raw.features || {}) },
      appearance: { ...DEFAULT_SETTINGS.appearance, ...(raw.appearance || {}) },
      behavior: { ...DEFAULT_SETTINGS.behavior, ...(raw.behavior || {}) },
    };
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
}
let settings = loadSettings();
function saveSettings() {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) {}
}

// 开机自启: 绿色版写当前用户注册表 Run 项, 指向本 exe 绝对路径; 关闭时删除。
// 仅在打包后生效(开发模式 process.execPath 是 electron.exe, 写注册表无意义)。
// 警告确认在设置窗口渲染层完成, 主进程只忠实执行开关状态。
function applyAutoLaunch() {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: !!settings.features.autoLaunch,
      path: process.execPath,
      args: [],
    });
  } catch (e) {
    if (isDev) console.log('[autolaunch] failed:', e);
  }
}
// 功能开关(保留 features 引用, 与 settings.features 内容同步), handleBridgeEvent 继续用它
const features = { ...settings.features };

// 窗口逻辑尺寸(足够容纳展开态); 灵动岛本体在窗口内居中
const WIN_W = 960;
const WIN_H = 300;

// 窗口归位: 顶部居中(与 createWindow 初始位置一致)
function centerTopPosition() {
  const display = screen.getPrimaryDisplay();
  const work = display.workArea;
  return {
    x: Math.round(work.x + (work.width - WIN_W) / 2),
    y: work.y,
  };
}

// 单实例锁: 防止重复启动
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.moveTop();
      win.focus();
    }
  });
}

function createWindow() {
  const pos = centerTopPosition();

  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x: pos.x,
    y: pos.y, // 贴屏幕顶部中央
    transparent: true,          // 透明背景, 只显示灵动岛本体
    frame: false,               // 无边框
    resizable: false,
    movable: false,             // 由渲染进程手动拖拽
    minimizable: false,
    maximizable: false,
    closable: false,
    alwaysOnTop: true,
    skipTaskbar: true,          // 不显示在任务栏
    hasShadow: false,
    focusable: false,           // 不抢占当前工作窗口焦点
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 最强置顶级别, 全屏应用之上也可见
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  if (isDev) {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  win.on('closed', () => {
    win = null;
  });
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 });
  tray = new Tray(icon);
  tray.setToolTip('灵动岛 · 右键打开设置');

  // 右键菜单精简为入口: 所有功能已迁移到液态玻璃设置窗口
  const contextMenu = Menu.buildFromTemplate([
    { label: '设置…', click: () => openSettingsWindow() },
    { label: '显示灵动岛', click: () => win && win.show() },
    { type: 'separator' },
    { label: '退出灵动岛', click: () => quitApp() },
  ]);
  tray.setContextMenu(contextMenu);
  // 左键单击托盘也打开设置窗口
  tray.on('click', () => openSettingsWindow());
}

// ---------- 设置窗口(液态玻璃风格) ----------
function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 940,
    height: 700,
    minWidth: 800,
    minHeight: 560,
    title: '灵动岛 · 设置',
    transparent: true,       // 圆角液态玻璃, 无系统边框
    frame: false,
    hasShadow: false,        // 关掉系统矩形投影, 避免圆角外一圈矩形阴影
    resizable: true,
    minimizable: true,
    maximizable: false,
    show: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  settingsWin.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWin.once('ready-to-show', () => {
    settingsWin.show();
    settingsWin.focus();
  });
  // 关闭时真正销毁, 释放常驻 renderer 进程(~40-90MB); 下次从托盘打开会重建并从 settings.json 回填
  settingsWin.on('closed', () => { settingsWin = null; });
  if (isDev) settingsWin.webContents.openDevTools({ mode: 'detach' });
}

// 把当前设置下发给设置窗口(用于回填控件)
function sendSettingsToWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.webContents.send('settings-state', settings);
  }
}

// 应用设置: 同步功能开关到渲染层 + 外观参数
function applySettingsToRenderer() {
  sendToRenderer('settings-changed', {
    features: { ...features },
    appearance: { ...settings.appearance },
    behavior: { ...settings.behavior },
  });
}

function sendToRenderer(channel, data) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, data);
  }
}

// 统一退出: 先同步停掉系统桥接子进程(否则其 stdio 会拖住 app.quit 导致托盘退出失效),
// 再用 app.exit 强制立即退出, 跳过 before-quit 的异步等待。
function quitApp() {
  app.isQuitting = true; // 让设置窗口的 close 拦截放行
  try { if (bridge) bridge.stop(); } catch (e) {}
  try { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.destroy(); } catch (e) {}
  try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) {}
  app.exit(0);
}

// ---------- IPC 处理 ----------
// 窗口拖拽由主进程驱动。锚点是**岛体屏幕左上角**, 不是窗口左上角:
//   岛体在 960px 窗口内居中(left:50% + translateX(-50%)), 其在窗口内的横向偏移 islandRect.x
//   随状态宽度变化(idle 108 / mini 300 / music 720)。若锚定窗口左上角, 一旦拖拽期间状态变化
//   (媒体关闭/暂停/心跳收缩), islandRect.x 改变会让岛体左边缘横跳 210~306px —— 这就是"向右跑"。
//   锚定岛体本身后, 岛体屏幕位置始终 = 当前光标 - 抓取偏移, 与 islandRect 变化完全解耦:
//   状态不变时新旧公式数学等价; 状态变化时新公式保证岛体依旧精确跟手。
let dragAnchor = null; // { grabX, grabY } 光标相对岛体屏幕左上角的偏移
let dragEndedAt = 0;   // 拖拽结束时刻, 用于抑制松手瞬间的 outside-click 误判
ipcMain.on('drag-begin', () => {
  if (!win || win.isDestroyed()) return;
  if (settings.behavior.locked) return; // 固定模式: 不允许拖动
  const [wx, wy] = win.getPosition();
  const cur = screen.getCursorScreenPoint();
  const islandLeft = wx + islandRect.x;
  const islandTop = wy + islandRect.y;
  dragAnchor = { grabX: cur.x - islandLeft, grabY: cur.y - islandTop };
});
ipcMain.on('drag-move', () => {
  if (!dragAnchor || !win || win.isDestroyed()) return;
  const cur = screen.getCursorScreenPoint();
  // 目标: 岛体屏幕左上角 = 当前光标 - 抓取偏移
  // 窗口位置 = 岛体目标位置 - 岛体在窗口内的偏移(islandRect.x/y)
  const targetIslandLeft = cur.x - dragAnchor.grabX;
  const targetIslandTop = cur.y - dragAnchor.grabY;
  win.setPosition(Math.round(targetIslandLeft - islandRect.x), Math.round(targetIslandTop - islandRect.y));
});
ipcMain.on('drag-end', () => {
  dragAnchor = null;
  dragEndedAt = Date.now();
});

ipcMain.on('set-ignore-mouse', (event, ignore) => {
  if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(ignore, { forward: true });
});

ipcMain.handle('open-music-files', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '选择音乐文件',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '音频文件', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled) return [];
  return result.filePaths;
});

ipcMain.handle('open-music-folder', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '选择音乐文件夹',
    properties: ['openDirectory'],
  });
  if (result.canceled) return [];
  return result.filePaths;
});

// 在线歌词兜底: 本地无 .lrc 时按歌名+歌手联网获取(仅内存缓存, 不写盘, 保持绿色版)
// 多源 + 匹配校验: QQ音乐优先 -> 网易云兜底; 结果必须歌手/歌名对得上, 宁缺毋滥(绝不拿错歌的歌词)
const onlineLyricCache = new Map();
function fetchOnlineLyric(title, artist) {
  const key = (String(title || '') + '|' + String(artist || '')).toLowerCase();
  if (onlineLyricCache.has(key)) return Promise.resolve(onlineLyricCache.get(key) || '');
  const https = require('https');
  const neteaseHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Referer': 'https://music.163.com',
    'Accept-Encoding': 'identity',
  };
  const qqHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Referer': 'https://y.qq.com/',
    'Accept-Encoding': 'identity',
  };
  const getJson = (url, headers) => new Promise((resolve) => {
    const req = https.get(url, { headers, timeout: 5000 }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
  const isLrc = (s) => typeof s === 'string' && /\[\d{1,2}:\d{2}/.test(s);
  // 规范化: 去括号后缀(Live/现场)、空白与标点, 转小写
  const norm = (s) => String(s || '').toLowerCase()
    .replace(/[（(][^)）]*[)）]/g, '').replace(/[\s\-_'"·+＋、&]/g, '').trim();
  const nameScore = (got, want) => {
    if (!want) return 1;
    const a = norm(got), b = norm(want);
    if (!a || !b) return 0;
    if (a === b) return 3;
    if (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) return 2;
    return 0;
  };
  // 歌手打分: SMTC 的 artist 可能是 "周杰伦/林俊杰", 拆分逐个比对取最高
  const artistScore = (gotArr, want) => {
    if (!want) return 1;
    const wants = String(want).split(/[\/,，;&]/).map(norm).filter(Boolean);
    let best = 0;
    for (const g of gotArr || []) {
      const gn = norm(g);
      for (const w of wants) {
        const s = nameScore(gn, w);
        if (s > best) best = s;
      }
    }
    return best;
  };
  // 从候选里挑出真正匹配的, 按 歌名*2 + 歌手*3 排序(歌手权重高, 避免拿翻唱/beat)
  const rank = (cands) => cands.map((c) => {
    const ts = nameScore(c.title, title);
    const as = artistScore(c.artists, artist);
    return { ...c, score: ts * 2 + as * 3, ts, as };
  }).filter((c) => c.ts > 0 && c.as > 0).sort((a, b) => b.score - a.score);

  return (async () => {
    const q = encodeURIComponent((String(title || '') + (artist ? ' ' + artist : '')).trim());

    // 源1: QQ音乐 —— 周杰伦等版权歌覆盖好, 搜索结果带歌手名便于校验
    try {
      const search = await getJson('https://c.y.qq.com/soso/fcgi-bin/client_search_cp?aggr=1&cr=1&flag_qc=0&p=1&n=15&w=' + q + '&format=json', qqHeaders);
      const list = (search && search.data && search.data.song && search.data.song.list) || [];
      const cands = rank(list.map((s) => ({
        title: s.songname,
        artists: (s.singer || []).map((g) => g.name),
        mid: s.songmid,
      }))).slice(0, 5);
      const results = await Promise.all(cands.map((c) =>
        getJson('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' + c.mid + '&format=json&nobase64=1&g_tk=5381', qqHeaders)));
      for (const lyric of results) {
        const lrc = (lyric && lyric.lyric) || '';
        if (isLrc(lrc)) { onlineLyricCache.set(key, lrc); return lrc; }
      }
    } catch (e) {}

    // 源2: 网易云兜底 —— 同样校验歌手/歌名, 过滤 beat/翻唱
    try {
      const search = await getJson('https://music.163.com/api/search/get/web?s=' + q + '&type=1&offset=0&limit=15', neteaseHeaders);
      const list = (search && search.result && search.result.songs) || [];
      const cands = rank(list.map((s) => ({
        title: s.name,
        artists: (s.artists || []).map((g) => g.name),
        id: s.id,
      }))).slice(0, 5);
      const results = await Promise.all(cands.map((c) =>
        getJson('https://music.163.com/api/song/lyric?id=' + c.id + '&lv=1&kv=1&tv=-1', neteaseHeaders)));
      for (const lyric of results) {
        const lrc = (lyric && lyric.lrc && lyric.lrc.lyric) || '';
        if (isLrc(lrc)) { onlineLyricCache.set(key, lrc); return lrc; }
      }
    } catch (e) {}

    onlineLyricCache.set(key, '');
    return '';
  })();
}

// 读取歌词: 本地音乐按同名 .lrc, 系统音乐按歌名在常见目录搜索
ipcMain.handle('load-lyrics', async (event, { trackPath, title, artist }) => {
  const fs = require('fs');
  const candidates = [];
  const clean = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '').trim();

  // 1) 本地音乐: 同名 .lrc (含大小写变体)
  if (trackPath) {
    const base = trackPath.replace(/\.[^.]+$/, '');
    candidates.push(base + '.lrc', base + '.LRC');
    // 同目录下按歌名匹配
    try {
      const dir = path.dirname(trackPath);
      const files = fs.readdirSync(dir);
      const target = clean(title).toLowerCase();
      const hit = files.find((f) => /\.lrc$/i.test(f) && clean(f.replace(/\.lrc$/i, '')).toLowerCase() === target);
      if (hit) candidates.push(path.join(dir, hit));
    } catch (e) {}
  }

  // 2) 系统音乐: 常见播放器歌词目录搜索
  if (title) {
    const home = process.env.USERPROFILE || '';
    const appdata = process.env.APPDATA || '';
    const localappdata = process.env.LOCALAPPDATA || '';
    const searchDirs = [
      path.join(appdata, 'Tencent', 'QQMusic', 'Lyrics'),
      path.join(appdata, 'Tencent', 'QQMusic', 'Cache'),
      path.join(localappdata, 'NetEase', 'CloudMusic', 'lyric'),
      path.join(appdata, 'NetEase', 'CloudMusic', 'lyric'),
      path.join(localappdata, 'Kugou', 'Lyrics'),
      path.join(home, 'Documents', 'KuGou', 'Lyrics'),
    ];
    const t = clean(title).toLowerCase();
    const a = clean(artist).toLowerCase();
    for (const dir of searchDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const files = fs.readdirSync(dir);
        const hit = files.find((f) => {
          if (!/\.lrc$/i.test(f)) return false;
          const n = clean(f.replace(/\.lrc$/i, '')).toLowerCase();
          // 不再用 t.includes(n): 串烧名("绿光+神奇+逆光")会被本地单曲 "绿光.lrc" 命中,
          // 导致拿到错歌歌词。只接受完整标题(或文件名包含完整标题)。
          return n === t || n === (a + t) || n === (a + '-' + t) || n.includes(t);
        });
        if (hit) candidates.push(path.join(dir, hit));
      } catch (e) {}
    }
  }

  // 依次尝试读取, 兼容 UTF-8 / GBK
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      let buf = fs.readFileSync(p);
      let text = buf.toString('utf8');
      // 检测乱码(替换字符)时尝试 GBK
      if (text.includes('\uFFFD')) {
        try { text = new TextDecoder('gbk').decode(buf); } catch (e) {}
      }
      if (/\[\d{1,2}:\d{2}/.test(text)) return { lrc: text, path: p };
    } catch (e) {}
  }

  // 3) 本地无歌词: 联网按歌名+歌手搜索(仅内存缓存, 不写盘)
  if (title) {
    const online = await fetchOnlineLyric(title, artist);
    if (/\[\d{1,2}:\d{2}/.test(online)) return { lrc: online, path: 'online' };
  }
  return { lrc: '', path: '' };
});

// 渲染进程报告灵动岛当前矩形(CSS 像素), 供点击命中判断
ipcMain.on('report-island-rect', (event, rect) => {
  if (rect && isFinite(rect.x) && isFinite(rect.y)) islandRect = rect;
});

// 渲染进程报告当前是否系统音乐接管
ipcMain.on('report-mode', (event, mode) => {
  systemMediaActive = !!mode;
});

// 媒体控制命令 -> 写入命令文件由 PowerShell 桥接执行
ipcMain.on('media-control', (event, action) => {
  if (bridge) bridge.sendMediaCommand(action);
});

ipcMain.on('quit-app', () => quitApp());

// ---------- 设置窗口 IPC ----------
ipcMain.handle('settings-get', () => {
  // 以系统真实自启状态校正开关(用户可能手动改过注册表或移动过程序)
  try {
    const login = app.getLoginItemSettings({ path: process.execPath });
    settings.features.autoLaunch = !!login.openAtLogin;
  } catch (e) {}
  return JSON.parse(JSON.stringify(settings));
});

// 设置窗口保存设置: 合并 -> 持久化 -> 同步功能开关到渲染层 -> 回填设置窗口
ipcMain.on('settings-set', (event, patch) => {
  if (!patch || typeof patch !== 'object') return;
  if (patch.features && typeof patch.features === 'object') {
    Object.assign(settings.features, patch.features);
    Object.assign(features, settings.features); // 同步到桥接事件守卫
    // 关闭音乐识别时立即清空当前媒体
    if (!features.media) sendToRenderer('system-media', { type: 'media', playing: false, title: '', status: 'Off' });
  }
  if (patch.appearance && typeof patch.appearance === 'object') Object.assign(settings.appearance, patch.appearance);
  if (patch.behavior && typeof patch.behavior === 'object') Object.assign(settings.behavior, patch.behavior);
  if (patch.features && 'autoLaunch' in patch.features) applyAutoLaunch();
  saveSettings();
  applySettingsToRenderer();
  sendSettingsToWindow();
});

// 恢复默认设置
ipcMain.on('settings-reset', () => {
  settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  Object.assign(features, settings.features);
  Object.assign(settings.features, DEFAULT_SETTINGS.features);
  applyAutoLaunch();
  saveSettings();
  applySettingsToRenderer();
  sendSettingsToWindow();
});

// 归位: 窗口回到屏幕顶部中央
ipcMain.on('settings-recenter', () => {
  if (!win || win.isDestroyed()) return;
  const pos = centerTopPosition();
  win.setPosition(pos.x, pos.y);
});

// 设置窗口关闭(隐藏)
ipcMain.on('settings-close', () => {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
});
// 设置窗口最小化
ipcMain.on('settings-minimize', () => {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.minimize();
});

// 设置窗口请求重新加载岛体
ipcMain.on('settings-reload', () => { if (win && !win.isDestroyed()) win.webContents.reload(); });
// 设置窗口请求开发者工具(针对岛体窗口)
ipcMain.on('settings-devtools', () => { if (win && !win.isDestroyed()) win.webContents.toggleDevTools(); });
// 设置窗口发送测试通知
ipcMain.on('settings-test-notification', () => {
  sendToRenderer('new-message', {
    id: Date.now(),
    app: '系统',
    title: '测试通知',
    body: '这是一条来自灵动岛的测试消息 👋',
    icon: '',
    duration: 5000,
    type: 'normal',
  });
});

// ---------- Windows 系统桥接事件 ----------
function handleBridgeEvent(evt) {
  if (evt.type === 'click') {
    if (!features.outsideClick || !win || win.isDestroyed()) return;
    // 拖拽期间/松手瞬间的鼠标事件是"按下岛体开始拖", 不是点击桌面;
    // 若不剔除, 会用滞后的 islandRect 误判为岛外点击 -> 收缩 -> 居中定位让岛向右跳 210px("向右跑")。
    if (dragAnchor || (Date.now() - dragEndedAt) < 500) return;
    // PowerShell 用 System.Windows.Forms.Cursor.Position 返回物理像素坐标;
    // 这里改用 Electron 的 getCursorScreenPoint() 直接取逻辑坐标, 与窗口坐标同系, 避免 DPI 换算。
    const pt = screen.getCursorScreenPoint();
    const [wx, wy] = win.getPosition();
    const l = wx + islandRect.x;
    const t = wy + islandRect.y;
    const r = l + islandRect.width;
    const b = t + islandRect.height;
    // 留 8px 容差, 避免岛边缘误判
    const inside = pt.x >= l - 8 && pt.x <= r + 8 && pt.y >= t - 8 && pt.y <= b + 8;
    if (!inside) {
      sendToRenderer('outside-click');
    }
  } else if (evt.type === 'media') {
    if (!features.media) return;
    // 封面始终写回同一个 cover-current.jpg, 渲染层若用同一个 file:// URL 会命中
    // Chromium 内存缓存而显示旧图; 且 file:// 图片会污染 canvas 导致主色提取失败。
    // 这里只在封面版本变化时把文件读成 data URL 推给渲染层, 一次换歌只传一次。
    if (evt.cover) {
      const coverKey = (evt.coverVersion !== undefined ? 'v' + evt.coverVersion : evt.cover);
      if (coverKey !== lastCoverKey) {
        lastCoverKey = coverKey;
        try {
          const buf = fs.readFileSync(evt.cover);
          evt.coverData = 'data:image/jpeg;base64,' + buf.toString('base64');
        } catch (e) {
          evt.coverData = '';
        }
      }
    } else {
      lastCoverKey = '';
    }
    sendToRenderer('system-media', evt);
  } else if (evt.type === 'media-alive') {
    // 媒体会话存活心跳: 渲染层据此判断音乐软件是否已被关闭(会话残留时不再有心跳)
    if (features.media) sendToRenderer('media-alive', evt);
  } else if (evt.type === 'beat') {
    // WASAPI 环回捕获的真实音频能量 (~25Hz), 转发给渲染层驱动 --beat
    // 连续相同的静音值不重复转发, 减少空转 IPC
    const v = Number(evt && evt.value) || 0;
    if (v === 0) {
      if (lastBeatZero) return;
      lastBeatZero = true;
    } else {
      lastBeatZero = false;
    }
    sendToRenderer('audio-beat', evt);
  } else if (evt.type === 'notification') {
    if (!features.notifications) return;
    // Windows 通知作为普通消息推送到灵动岛
    // 若解析出发送人(sender), 显示为"来源 · 发送人", 内容单独一行
    const appName = evt.app || 'Windows';
    const displayTitle = evt.sender ? evt.sender : (evt.title || '系统通知');
    sendToRenderer('new-message', {
      id: 'win-' + evt.id,
      app: appName,
      sourceApp: appName,
      sender: evt.sender || '',
      origTitle: evt.title || '',
      title: displayTitle,
      body: evt.body || '',
      // 桥接尽力提取的应用图标(data URL); 取不到时渲染层用 getAppGlyph 字形兜底
      icon: evt.icon || '',
      duration: 6000,
      type: 'normal',
      source: 'windows',
    });
  }
}

// ---------- 应用生命周期 ----------
app.whenReady().then(() => {
  // 以持久化的自启开关为准, 同步一次系统注册表启动项(纠正外部改动)
  applyAutoLaunch();
  createWindow();
  createTray();

  // 岛体页面加载完成后, 把持久化的设置(外观/固定/功能开关)下发给渲染层
  if (win) {
    win.webContents.on('did-finish-load', () => applySettingsToRenderer());
  }

  // 启动本地消息接收服务, 收到消息推送到渲染进程
  startMessageServer((msg) => {
    sendToRenderer('new-message', msg);
  });

  // 启动 Windows 系统桥接 (媒体 / 通知 / 点击)
  bridge = new WindowsBridge({
    userDataDir,
    onEvent: handleBridgeEvent,
    onLog: (s) => { if (isDev) console.log(s); },
  });
  bridge.start();
});

// 托盘应用: 关闭所有窗口不退出
app.on('window-all-closed', (e) => {
  e.preventDefault();
});

app.on('before-quit', () => {
  if (bridge) bridge.stop();
});
