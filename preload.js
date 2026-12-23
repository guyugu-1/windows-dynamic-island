// ============================================================
//  预加载脚本 - 安全地桥接主进程能力到渲染进程
// ============================================================
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('islandAPI', {
  // 窗口拖拽: 位置由主进程采样真实光标计算, 渲染层只发信号, 避免坐标反馈导致"向右跑"
  dragBegin: () => ipcRenderer.send('drag-begin'),
  dragMove: () => ipcRenderer.send('drag-move'),
  dragEnd: () => ipcRenderer.send('drag-end'),

  // 鼠标穿透控制: 灵动岛外区域让鼠标事件穿透到下层窗口
  setIgnoreMouse: (ignore) => ipcRenderer.send('set-ignore-mouse', ignore),

  // 文件选择
  openMusicFiles: () => ipcRenderer.invoke('open-music-files'),
  openMusicFolder: () => ipcRenderer.invoke('open-music-folder'),

  // 歌词读取
  loadLyrics: (params) => ipcRenderer.invoke('load-lyrics', params),

  // 接收主进程推送的消息
  onMessage: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('new-message', listener);
    return () => ipcRenderer.removeListener('new-message', listener);
  },

  // ===== 系统音乐 (SMTC) =====
  onSystemMedia: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('system-media', listener);
    return () => ipcRenderer.removeListener('system-media', listener);
  },
  mediaControl: (action) => ipcRenderer.send('media-control', action),

  // ===== 真实音频律动 (WASAPI 环回捕获) =====
  onAudioBeat: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('audio-beat', listener);
    return () => ipcRenderer.removeListener('audio-beat', listener);
  },

  // ===== 媒体会话存活心跳 (用于关闭音乐软件后自动退回闲置态) =====
  onMediaAlive: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('media-alive', listener);
    return () => ipcRenderer.removeListener('media-alive', listener);
  },

  // ===== 点击桌面收起 =====
  onOutsideClick: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('outside-click', listener);
    return () => ipcRenderer.removeListener('outside-click', listener);
  },

  // 自动收缩开关(托盘菜单)
  onAutoCollapseChange: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('set-auto-collapse', listener);
    return () => ipcRenderer.removeListener('set-auto-collapse', listener);
  },

  // 悬停展开开关(托盘菜单)
  onHoverExpandChange: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('set-hover-expand', listener);
    return () => ipcRenderer.removeListener('set-hover-expand', listener);
  },

  // 报告灵动岛当前矩形, 供主进程判断点击是否在岛外
  reportRect: (rect) => ipcRenderer.send('report-island-rect', rect),

  // 是否处于系统音乐接管模式
  reportMode: (mode) => ipcRenderer.send('report-mode', mode),

  // ===== 设置窗口 =====
  getSettings: () => ipcRenderer.invoke('settings-get'),
  setSettings: (patch) => ipcRenderer.send('settings-set', patch),
  resetSettings: () => ipcRenderer.send('settings-reset'),
  recenterIsland: () => ipcRenderer.send('settings-recenter'),
  reloadIsland: () => ipcRenderer.send('settings-reload'),
  toggleDevTools: () => ipcRenderer.send('settings-devtools'),
  testNotification: () => ipcRenderer.send('settings-test-notification'),
  closeSettings: () => ipcRenderer.send('settings-close'),
  minimizeSettings: () => ipcRenderer.send('settings-minimize'),
  // 设置窗口监听主进程回填的设置状态
  onSettingsState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('settings-state', listener);
    return () => ipcRenderer.removeListener('settings-state', listener);
  },
  // 岛体窗口监听设置变化(外观/固定/功能)
  onSettingsChanged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('settings-changed', listener);
    return () => ipcRenderer.removeListener('settings-changed', listener);
  },

  // 退出
  quit: () => ipcRenderer.send('quit-app'),
});
