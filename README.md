# 灵动岛 · Dynamic Island for Windows

参考苹果 iPhone 灵动岛设计的 Windows 桌面悬浮窗应用。无边框、透明、始终置顶于屏幕顶部中央，支持系统音乐识别与歌词同步、Windows 通知与 QQ 消息、液态玻璃质感与真实音频律动。

只提供绿色版：不写注册表、不写 AppData、不在其他盘产生文件（开机自启为可选功能，开启时会弹警告确认）。

## 功能特性

### 系统音乐与歌词
- 通过 Windows SMTC 自动识别 QQ 音乐、网易云、Spotify、浏览器等任意播放器的曲目、歌手、专辑、封面与播放进度
- 播放/暂停、上一首/下一首、进度条拖动跳转
- 歌词：自动读取本地 `.lrc` 或从 QQ 音乐 / 网易云在线匹配，支持「双行显示」与「按词切分」两种模式
- 切歌不自动展开；关闭音乐后自动清空封面与歌词回到闲时
- 缩小时显示封面 + 律动条 + 滚动歌词，展开时显示圆形封面、歌词、进度与控件

### 视觉与律动
- 液态玻璃 / 水滴透镜效果、封面主色四周光效、可调节光强与光效面积
- 真实音频律动：通过 WASAPI 环回 + 按音频会话 peak 锁定当前音乐进程，只响应正在播放的音乐，不误识别语音软件或其他程序
- 可自定义主题色（调色盘）、展开回弹强度、歌词显示方式
- 浅色设置窗口，含常规 / 外观 / 交互 / 高级分类

### 消息与交互
- 捕获 Windows 系统通知与 QQ 消息，显示来源应用、发送人及内容
- 通知按队列依次弹出，结束后立即恢复到消息出现前的状态
- 本地 HTTP 服务接收任意程序推送的消息，支持来电模拟
- 点击桌面收起；展开 3 秒自动收缩（悬停暂停）；拖拽移动
- 固定 + 鼠标穿透模式：穿透时仍可通过悬停展开，并保留音乐按钮 / 进度条等控件的可点击性
- 托盘右键：设置、归位、固定、光效调节、开机自启（可选，带警告）、退出

## 绿色版下载

编译好的免安装绿色版在仓库的 **Releases** 页面：
- `灵动岛-绿色版.zip`（约 118 MB）
- `灵动岛-绿色版.7z`（约 91 MB，体积更小）

下载后**完整解压到任意文件夹**，再双击 `灵动岛.exe`。不要直接在压缩浏览器里双击运行。

## 从源码运行

需要 Windows 10/11、Node.js 18+、Python 3.8+。

```bash
npm install
python -m pip install pyinstaller winrt-runtime winrt-Windows.Media.Control
npm start
```

开发调试模式（打开开发者工具）：`npm run dev`

> 若报错 `Cannot read properties of undefined (reading 'requestSingleInstanceLock')`，说明环境变量 `ELECTRON_RUN_AS_NODE=1` 被设置。运行 `启动灵动岛.bat`，或先执行 `set ELECTRON_RUN_AS_NODE=` 再启动。

浏览器直接打开 `renderer/preview.html` 可预览 UI，无需启动 Electron。

## 打包绿色版

```bash
npm run build
```

脚本会先用 PyInstaller 把 `windows-bridge.py` 编译为独立 `island-bridge.exe`，再用 electron-builder 生成 `dist/win-unpacked/`。内置国内镜像设置。

> 打包前请关闭正在运行的灵动岛进程，避免文件占用。

## 发送消息到灵动岛

应用运行时在 `127.0.0.1:17321` 启动本地消息服务。

```bash
node send-message.js
node send-message.js 微信 "在吗" "晚上一起吃个饭？"
node send-message.js 电话 "张三" "正在呼叫…" call
```

HTTP POST（PowerShell）：

```powershell
$body = @{
  app = "微信"
  title = "新消息"
  body = "晚上一起吃个饭？"
  icon = ""
  duration = 6000
  type = "normal"
} | ConvertTo-Json

Invoke-RestMethod -Uri "http://127.0.0.1:17321/notify" -Method Post -Body $body -ContentType "application/json"
```

或用 curl：

```bash
curl -X POST http://127.0.0.1:17321/notify \
  -H "Content-Type: application/json" \
  -d '{"app":"微信","title":"新消息","body":"在吗？","duration":6000}'
```

浏览器访问 `http://127.0.0.1:17321` 可查看 API 说明。

| 字段 | 说明 | 示例 |
|------|------|------|
| `app` | 来源应用名 | `"微信"` |
| `title` | 通知标题 / 来电姓名 | `"新消息"` |
| `body` | 通知内容 / 来电副标题 | `"晚上吃饭？"` |
| `icon` | 图标 URL 或 data URI（可选） | `"https://..."` |
| `duration` | 显示时长（毫秒） | `6000` |
| `type` | `normal` 通知 / `call` 来电 | `"normal"` |

## 项目结构

```
dynamic-island/
├── main.js              # Electron 主进程：窗口、托盘、IPC、设置持久化
├── preload.js           # contextBridge 安全桥接
├── server.js            # 本地 HTTP 消息服务
├── windows-native.js    # Windows 桥接进程封装
├── windows-bridge.py    # PyWinRT / WASAPI 桥接(SMTC、封面、通知、音频会话峰值)
├── build-portable.js    # 绿色版一键构建脚本
├── launch.js            # 启动器(环境变量兼容)
├── send-message.js      # 消息发送测试脚本
├── renderer/
│   ├── index.html       # 灵动岛 UI
│   ├── style.css        # 液态玻璃、光效与动画
│   ├── app.js           # 状态机、进度、歌词、交互
│   ├── settings.*       # 设置窗口(HTML/CSS/JS)
│   └── preview.html     # 浏览器预览版
├── assets/              # 图标
├── package.json
└── 使用说明.txt
```

## 说明

- 绿色版把所有缓存、配置和封面缓存写在 exe 同级的 `userdata/`，删除该目录即可清空数据。
- 开机自启默认关闭；开启时会弹警告，因为它需要写入当前用户的注册表 Run 项。移动或重命名程序目录后需重新开关一次以刷新路径。
- 本项目仅支持 Windows。

## License

MIT
