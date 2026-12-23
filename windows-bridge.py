# -*- coding: utf-8 -*-
"""
灵动岛 Windows 系统桥接 (PyWinRT 版)
============================================================
由 Electron 主进程以隐藏窗口方式启动, 通过 stdout 输出 JSON 行事件:
  {"type":"ready","smtc":true,"notif":true}
  {"type":"click"}
  {"type":"media","playing":true,"title":"...","artist":"...","album":"...","cover":"C:\\...","position":12,"duration":240,"source":"...","status":"Playing"}
  {"type":"notification","id":"...","app":"...","title":"...","body":"...","sender":"...","time":"21:30"}

参数: argv[1] = 媒体控制命令文件路径 (Electron 写入 toggle/next/previous/seek:<秒数>)
绿色版: 封面缓存写到命令文件同级的 userdata 目录, 不写 AppData。
"""
import sys
import os
import io
import base64
import json
import time
import math
import array
import asyncio
import threading
import ctypes
import ctypes.wintypes as wt
from datetime import datetime

# PyWinRT: 正规 WinRT 语言投影 (PowerShell 5.1 的 COM 投影读不到封面流)
try:
    from winrt.windows.media.control import (
        GlobalSystemMediaTransportControlsSessionManager as MediaManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
    )
    SMTC_OK = True
except Exception:
    SMTC_OK = False

try:
    from winrt.windows.ui.notifications.management import UserNotificationListener
    from winrt.windows.ui.notifications import NotificationKinds as NotifKinds
    NOTIF_OK = True
except Exception:
    NOTIF_OK = False

# 显式导入 ApplicationModel: 通知的 app_info/display_info 需要它。
# PyInstaller 静态分析看不到 n.app_info 这种属性访问, 不显式导入就不会打包,
# 导致打包后 display_name 读取失败 -> app 退回 'Windows' -> QQ 图标丢失。
try:
    import winrt.windows.applicationmodel  # noqa: F401
    APPMODEL_OK = True
except Exception:
    APPMODEL_OK = False

try:
    from PIL import Image
    HAS_PIL = True
except Exception:
    HAS_PIL = False


_emit_lock = threading.Lock()


def emit(obj):
    """输出一行 JSON (ensure_ascii=True 保证纯 ASCII 传输, Node 端 JSON.parse 自动还原中文)"""
    try:
        line = json.dumps(obj, ensure_ascii=True, separators=(',', ':'))
        with _emit_lock:
            sys.stdout.write(line + '\n')
            sys.stdout.flush()
    except Exception:
        pass


# ============================================================
#  WASAPI 音频能量捕获: 实时读取当前播放音乐的音频能量
#  纯 ctypes 实现, 不依赖 numpy/soundcard, 体积基本不变。
#  优先按"音频会话"分别取峰值, 只取 SMTC 当前音乐应用(如 QQMusic.exe)对应的会话,
#  这样语音软件(oopz/Discord/微信)、其他播放器的声音都不会触发律动。
#  会话匹配失败时回退到系统混音 loopback, 保证兼容性。
#  归一化成 0~1 的 beat, 以 {"type":"beat","value":0~1} 事件 ~25Hz 推送给 Electron。
# ============================================================
class GUID(ctypes.Structure):
    _fields_ = [("Data1", wt.DWORD), ("Data2", wt.WORD), ("Data3", wt.WORD),
                ("Data4", ctypes.c_ubyte * 8)]


def _make_guid(s):
    s = s.strip("{}")
    a, b, c, d, e = s.split("-")
    g = GUID()
    g.Data1 = int(a, 16)
    g.Data2 = int(b, 16)
    g.Data3 = int(c, 16)
    tail = d + e
    for i in range(8):
        g.Data4[i] = int(tail[i * 2:i * 2 + 2], 16)
    return g


_CLSID_MMDeviceEnumerator = _make_guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
_IID_IMMDeviceEnumerator = _make_guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
_IID_IAudioClient = _make_guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")
_IID_IAudioCaptureClient = _make_guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")
# 按会话取音量所需的 COM 接口 IID
_IID_IAudioSessionManager2 = _make_guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")
_IID_IAudioSessionEnumerator = _make_guid("E2F5BB12-F4BE-4C43-9261-B6E1B4C1B103")
_IID_IAudioSessionControl2 = _make_guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")
_IID_IAudioMeterInformation = _make_guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")


class WAVEFORMATEX(ctypes.Structure):
    _fields_ = [("wFormatTag", wt.WORD), ("nChannels", wt.WORD),
                ("nSamplesPerSec", wt.DWORD), ("nAvgBytesPerSec", wt.DWORD),
                ("nBlockAlign", wt.WORD), ("wBitsPerSample", wt.WORD),
                ("cbSize", wt.WORD)]


def _com(obj, index, restype, argtypes, *args):
    """手工调用 COM 接口方法 (按 vtable 序号)"""
    vtable_ptr = ctypes.cast(obj, ctypes.POINTER(ctypes.c_void_p)).contents.value
    method = ctypes.cast(vtable_ptr, ctypes.POINTER(ctypes.c_void_p))[index]
    fn = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(method)
    return fn(obj, *args)


def _hr(v):
    return (v & 0xFFFFFFFF) < 0x80000000


_HRESULT = ctypes.c_long


def _qi(obj, iid):
    """COM QueryInterface: 返回 (ptr, success)"""
    p = ctypes.c_void_p()
    try:
        hr = _com(obj, 0, _HRESULT,
                  [ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)],
                  ctypes.byref(iid), ctypes.byref(p))
        return p, _hr(hr)
    except Exception:
        return None, False


def _release(obj):
    """释放 COM 接口指针 (IUnknown::Release = vtable idx=2)"""
    if obj and getattr(obj, 'value', 0):
        try:
            _com(obj, 2, _HRESULT, [])
        except Exception:
            pass


_PROC_NAME_CACHE = {}


def _proc_name(pid):
    """PID -> 进程名(小写, 不含 .exe)。失败返回 ''。
    同一 PID 的进程名不会变, 缓存结果避免 25Hz 反复 OpenProcess/CloseHandle。"""
    if not pid:
        return ''
    cached = _PROC_NAME_CACHE.get(pid)
    if cached is not None:
        return cached
    try:
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ''
        buf = ctypes.create_unicode_buffer(260)
        size = wt.DWORD(260)
        k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
        k.CloseHandle(h)
        name = os.path.basename(buf.value).lower()
        name = name[:-4] if name.endswith('.exe') else name
        if len(_PROC_NAME_CACHE) > 256:
            _PROC_NAME_CACHE.clear()
        _PROC_NAME_CACHE[pid] = name
        return name
    except Exception:
        return ''


_PEAKS_CACHE = {'ts': 0.0, 'data': {}}


def session_peaks():
    """枚举系统渲染音频会话, 返回 {进程名(小写无.exe): peak(0~1)}。
    每个进程取所有会话中的最大 peak。必须在已 CoInitialize 的线程调用。
    峰值缓存 80ms: beat 约 25Hz, 避免每次都重建 COM 枚举器与进程名查询。"""
    now = time.time()
    if now - _PEAKS_CACHE['ts'] < 0.08:
        return _PEAKS_CACHE['data']
    result = {}
    pEnum = pDev = pMgr = pSes = None
    try:
        ole = ctypes.windll.ole32
        pEnum = ctypes.c_void_p()
        if not _hr(ole.CoCreateInstance(ctypes.byref(_CLSID_MMDeviceEnumerator), None, 1,
                                        ctypes.byref(_IID_IMMDeviceEnumerator), ctypes.byref(pEnum))):
            return result
        pDev = ctypes.c_void_p()
        if not _hr(_com(pEnum, 4, _HRESULT,
                        [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)],
                        0, 1, ctypes.byref(pDev))):  # eRender, eMultimedia
            return result
        pMgr = ctypes.c_void_p()
        if not _hr(_com(pDev, 3, _HRESULT,
                        [ctypes.POINTER(GUID), wt.DWORD, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)],
                        ctypes.byref(_IID_IAudioSessionManager2), 1, None, ctypes.byref(pMgr))):
            return result
        # GetSessionEnumerator 在本机实测 vtable idx=5 (标准定义 idx=3 返回 E_INVALIDARG)。
        # 依次尝试 5/3, 取第一个成功且返回非空指针的。
        pSes = None
        for idx in (5, 3):
            cand = ctypes.c_void_p()
            try:
                if _hr(_com(pMgr, idx, _HRESULT, [ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(cand))) and cand.value:
                    pSes = cand
                    break
            except Exception:
                pass
        if not pSes:
            return result
        cnt = ctypes.c_int(0)
        if not _hr(_com(pSes, 3, _HRESULT, [ctypes.POINTER(ctypes.c_int)], ctypes.byref(cnt))):
            return result
        for i in range(max(0, cnt.value)):
            pCtl = ctypes.c_void_p()
            if not _hr(_com(pSes, 4, _HRESULT,
                            [ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)], i, ctypes.byref(pCtl))):
                continue
            pCtl2 = pMeter = None
            try:
                pCtl2, ok2 = _qi(pCtl, _IID_IAudioSessionControl2)
                name = ''
                if ok2 and pCtl2:
                    pid = wt.DWORD(0)
                    if _hr(_com(pCtl2, 14, _HRESULT,
                                [ctypes.POINTER(wt.DWORD)], ctypes.byref(pid))):
                        name = _proc_name(pid.value)
                pMeter, okm = _qi(pCtl, _IID_IAudioMeterInformation)
                if okm and pMeter and name:
                    peak = ctypes.c_float(0.0)
                    if _hr(_com(pMeter, 3, _HRESULT,
                                [ctypes.POINTER(ctypes.c_float)], ctypes.byref(peak))):
                        v = max(0.0, float(peak.value))
                        if v > result.get(name, 0.0):
                            result[name] = v
            except Exception:
                pass
            finally:
                _release(pMeter)
                _release(pCtl2)
                _release(pCtl)
    except Exception:
        pass
    finally:
        _release(pSes)
        _release(pMgr)
        _release(pDev)
        _release(pEnum)
    _PEAKS_CACHE['ts'] = now
    _PEAKS_CACHE['data'] = result
    return result


class AudioLoopback:
    """在独立线程捕获系统输出混音, 计算能量包络, emit beat 事件。
    捕获失败(无声卡/权限)时静默降级, 不影响媒体/通知等主功能。"""

    def __init__(self):
        self.stopped = False
        self.thread = None
        self.available = False
        self.peak_ref = 0.02       # 自适应峰值参考, 用于把绝对 RMS 归一到 0~1
        self.smooth = 0.0          # 平滑后的 beat 值
        self.silence_ticks = 0
        self.last_zero_beat = 0.0  # 静音时 beat 事件降频时间戳
        # 当前 SMTC 音乐应用进程名(小写无.exe), 由 Bridge.poll_media 更新。
        # 只取该进程的音频会话 peak, 过滤语音软件/其他播放器的声音。
        self.target_proc = ''
        self.lock = threading.Lock()

    def start(self):
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def stop(self):
        self.stopped = True
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=1.5)

    def _run(self):
        # COM 必须在每个线程独立初始化 (MTA)
        try:
            ctypes.windll.ole32.CoInitializeEx(None, 2)
        except Exception:
            return
        try:
            self._capture()
        except Exception:
            pass
        finally:
            try:
                ctypes.windll.ole32.CoUninitialize()
            except Exception:
                pass

    def _capture(self):
        ole = ctypes.windll.ole32
        pEnum = ctypes.c_void_p()
        r = ole.CoCreateInstance(ctypes.byref(_CLSID_MMDeviceEnumerator), None, 1,
                                 ctypes.byref(_IID_IMMDeviceEnumerator), ctypes.byref(pEnum))
        if not _hr(r):
            return
        pDev = ctypes.c_void_p()
        # IMMDeviceEnumerator::GetDefaultAudioEndpoint = 4 (eRender=0, eMultimedia=1)
        r = _com(pEnum, 4, _HRESULT,
                 [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)],
                 0, 1, ctypes.byref(pDev))
        if not _hr(r):
            return
        pClient = ctypes.c_void_p()
        # IMMDevice::Activate = 3
        r = _com(pDev, 3, _HRESULT,
                 [ctypes.POINTER(GUID), wt.DWORD, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)],
                 ctypes.byref(_IID_IAudioClient), 1, None, ctypes.byref(pClient))
        if not _hr(r):
            return
        # GetMixFormat = 8
        ppFmt = ctypes.POINTER(WAVEFORMATEX)()
        r = _com(pClient, 8, _HRESULT,
                 [ctypes.POINTER(ctypes.POINTER(WAVEFORMATEX))], ctypes.byref(ppFmt))
        if not _hr(r) or not ppFmt:
            return
        fmt = ppFmt.contents
        bits = fmt.wBitsPerSample
        block = fmt.nBlockAlign
        # IAudioClient::Initialize = 3, share=0, flags=LOOPBACK(0x20000), 传设备实际混音格式
        r = _com(pClient, 3, _HRESULT,
                 [ctypes.c_int, wt.DWORD, ctypes.c_longlong, ctypes.c_longlong,
                  ctypes.POINTER(WAVEFORMATEX), ctypes.c_void_p],
                 0, 0x00020000, 0, 0, ppFmt, None)
        if not _hr(r):
            return
        pCapture = ctypes.c_void_p()
        # GetService = 14
        r = _com(pClient, 14, _HRESULT,
                 [ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)],
                 ctypes.byref(_IID_IAudioCaptureClient), ctypes.byref(pCapture))
        if not _hr(r):
            return
        # IAudioClient::Start = 10
        r = _com(pClient, 10, _HRESULT, [])
        if not _hr(r):
            return
        self.available = True
        self._pump(pCapture, bits, block)
        # IAudioClient::Stop = 11
        try:
            _com(pClient, 11, _HRESULT, [])
        except Exception:
            pass

    def _pump(self, pCapture, bits, block):
        """~25Hz 采样窗口内的能量峰值, 归一化 + 平滑后 emit。"""
        last_emit = time.time()
        win_max = 0.0
        while not self.stopped:
            n = ctypes.c_uint32(0)
            _com(pCapture, 5, _HRESULT, [ctypes.POINTER(ctypes.c_uint32)], ctypes.byref(n))
            pkt = n.value
            if pkt == 0:
                now = time.time()
                if (now - last_emit) >= 0.04:
                    self._emit_beat(win_max)
                    win_max = 0.0
                    last_emit = now
                else:
                    time.sleep(0.004)
                continue
            while pkt > 0 and not self.stopped:
                buf = ctypes.POINTER(ctypes.c_ubyte)()
                frames = ctypes.c_uint32(0)
                flags = ctypes.c_uint32(0)
                devpos = ctypes.c_uint64(0)
                qpcpos = ctypes.c_uint64(0)
                # IAudioCaptureClient::GetBuffer = 3
                r = _com(pCapture, 3, _HRESULT,
                         [ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte)), ctypes.POINTER(ctypes.c_uint32),
                          ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint64),
                          ctypes.POINTER(ctypes.c_uint64)],
                         ctypes.byref(buf), ctypes.byref(frames), ctypes.byref(flags),
                         ctypes.byref(devpos), ctypes.byref(qpcpos))
                if _hr(r) and frames.value > 0:
                    data = ctypes.string_at(buf, frames.value * block)
                    arr = array.array('f') if bits == 32 else array.array('h')
                    arr.frombytes(data)
                    step = max(1, len(arr) // 1024)
                    sumsq = 0.0
                    cnt = 0
                    for i in range(0, len(arr), step):
                        v = arr[i] if bits == 32 else arr[i] / 32768.0
                        sumsq += v * v
                        cnt += 1
                    if cnt:
                        rms = math.sqrt(sumsq / cnt)
                        if rms > win_max:
                            win_max = rms
                # IAudioCaptureClient::ReleaseBuffer = 4
                _com(pCapture, 4, _HRESULT, [ctypes.c_uint32], ctypes.c_uint32(frames.value))
                _com(pCapture, 5, _HRESULT, [ctypes.POINTER(ctypes.c_uint32)], ctypes.byref(n))
                pkt = n.value
            now = time.time()
            if (now - last_emit) >= 0.04:
                self._emit_beat(win_max)
                win_max = 0.0
                last_emit = now

    # UWP/特殊播放器的 source id 与进程名不同, 这里做精确映射
    _UWP_PROC_MAP = (
        ('zunemusic', 'musicui'),   # Groove 音乐 -> MusicUI.exe
        ('groove', 'musicui'),
    )

    def set_target(self, source_id):
        """由 Bridge.poll_media 更新: 把 SMTC source id 规范化为进程名。
        如 'QQMusic.exe' -> 'qqmusic'; 'com.spotify.Client' -> 'com.spotify.client'。"""
        name = ''
        try:
            s = (source_id or '').strip().lower()
            if s:
                # UWP 特例优先
                for key, proc in self._UWP_PROC_MAP:
                    if key in s:
                        name = proc
                        break
                if not name:
                    name = s.split('\\')[-1].split('/')[-1]
                    if name.endswith('.exe'):
                        name = name[:-4]
        except Exception:
            pass
        with self.lock:
            if name != self.target_proc:
                self.target_proc = name
                # 切换目标进程: 重置自适应峰值, 避免沿用上一首/其他软件的量纲
                self.peak_ref = 0.02

    def _current_level(self, sys_rms):
        """选择本次 beat 的能量输入:
        - 有目标音乐进程 -> 只取该进程的音频会话 peak; 会话缺失/匹配不到 -> 0(严格过滤语音/其他软件)
        - 无目标进程 -> 用系统混音 RMS 兜底(兼容极少数不走会话的播放器)
        """
        with self.lock:
            target = self.target_proc
        if not target:
            return sys_rms
        try:
            peaks = session_peaks()
        except Exception:
            return 0.0
        if not peaks:
            return 0.0
        # 精确匹配
        if target in peaks:
            return peaks[target]
        # 模糊匹配: 目标名与会话进程名互为子串(>=4 字符), 兼容 QQMusic/qqmusic 等差异。
        # 不再用"music 类会话"宽松兜底 —— 那会把无关播放器的声音也算进来。
        for name, v in peaks.items():
            if len(target) >= 4 and (target in name or name in target):
                return v
        return 0.0

    def _emit_beat(self, rms):
        level = self._current_level(rms)
        # 自适应增益: 峰值快速跟上, 缓慢回落, 让安静/大声的歌都能有满幅跳动
        if level > self.peak_ref:
            self.peak_ref = level
        else:
            self.peak_ref = max(0.012, self.peak_ref * 0.999)
        if level < 0.004:
            target = 0.0  # 静音门限
        else:
            target = max(0.0, min(1.0, level / self.peak_ref))
        # attack 快 / release 慢, 视觉上更有鼓点感且不抖动
        if target > self.smooth:
            self.smooth += (target - self.smooth) * 0.5
        else:
            self.smooth += (target - self.smooth) * 0.18
        v = round(self.smooth, 3)
        # 静音降频: 连续为 0 时每 0.5s 只发一次, 避免 25Hz 空转 IPC 与渲染层 rAF 开销;
        # 有声音则立即恢复 25Hz 全速。
        if v <= 0.001:
            now = time.time()
            if now - self.last_zero_beat < 0.5:
                return
            self.last_zero_beat = now
        emit({'type': 'beat', 'value': v})


def app_name_from_id(source_id):
    """把 SourceAppUserModelId 转成可读的播放器名"""
    if not source_id:
        return '系统播放器'
    s = source_id.lower()
    mapping = [
        ('qqmusic', 'QQ音乐'), ('netease', '网易云音乐'), ('cloudmusic', '网易云音乐'),
        ('spotify', 'Spotify'), ('kugou', '酷狗音乐'), ('kuwo', '酷我音乐'),
        ('groove', 'Groove 音乐'), ('wmplayer', 'Windows Media Player'),
        ('bilibili', '哔哩哔哩'), ('foobar', 'foobar2000'), ('itunes', 'iTunes'),
        ('apple', 'Apple Music'), ('music', '音乐'),
    ]
    for key, name in mapping:
        if key in s:
            return name
    base = source_id.split('!')[0].split('\\')[-1]
    return base.replace('.exe', '') or '系统播放器'


class Bridge:
    def __init__(self, cmd_file):
        self.cmd_file = cmd_file
        self.userdata = os.path.dirname(os.path.abspath(cmd_file)) if cmd_file else os.path.dirname(os.path.abspath(__file__))
        self.cover_cache = os.path.join(self.userdata, 'cover-current.jpg')
        self.manager = None
        self.listener = None
        self.current_session = None
        self.last_media_key = ''
        self.last_cover_song = None
        self.cached_cover = ''
        self.last_alive_emit = 0.0  # 媒体存活心跳节流时间戳
        # 僵尸会话检测: 音乐软件关闭后 SMTC 常残留旧元数据并继续发心跳。
        # 若进度长时间不动且系统混音也无声音, 判定会话已失效并主动发 Closed。
        self.last_pos = -1
        self.last_pos_change_ts = time.time()
        self.last_loud_ts = time.time()
        self.ever_loud = False
        self.stale_session_emitted = False
        # 真实播放证据: 开机自启后音乐软件常建立 Opened 会话并残留上次歌曲元数据,
        # 但并未真正播放。要求"进度推进"或"目标进程出声"才认定在播, 否则歌词会空转。
        self.opened_song_key = ''
        self.opened_first_ts = 0.0
        self.playback_confirmed = False
        self.opened_closed = False
        # 封面版本号: 每次真正重新解码封面 +1, 主进程据此只在换封面时推送 data URL,
        # 避免渲染层用同一个 file:// URL 命中 Chromium 内存缓存而显示旧图。
        self.cover_version = 0
        # 封面解码重试: 切歌瞬间 thumbnail 常未就绪, 解码失败时保留上一张封面并短暂重试,
        # 避免"概率性没有封面"。只在真正解码成功时才推进 cover_version。
        self.cover_retry_song = None
        self.cover_retry_count = 0
        # 空元数据宽限: 切歌瞬间 title/artist 会短暂全空, 连续 N 次才确认真关闭
        self.empty_meta_streak = 0
        self.last_click = False
        self.seen_notif = {}
        self.notif_init = False
        self.stopped = False
        self.audio = AudioLoopback()

    # ---------- 封面: 从 SMTC Thumbnail 流读取并保存为本地文件 ----------
    def decode_cover(self, props):
        if not HAS_PIL:
            return ''
        try:
            thumb = props.thumbnail
            if thumb is None:
                return ''
            # PyWinRT 的 open_read_async 返回协程, 需在事件循环里 await
            stream = _run_sync(thumb.open_read_async())
            if stream is None or stream.size <= 0:
                return ''
            reader = _winrt_DataReader(stream)
            n = _run_sync(reader.load_async(stream.size))
            if n <= 0:
                return ''
            buf = bytearray(n)
            reader.read_bytes(buf)
            img = Image.open(io.BytesIO(bytes(buf))).convert('RGB')
            img.save(self.cover_cache, 'JPEG', quality=88)
            return self.cover_cache if os.path.exists(self.cover_cache) else ''
        except Exception:
            return ''

    # ---------- 会话选择: 优先正在播放 -> 当前 -> 第一个 ----------
    def pick_session(self):
        if self.manager is None:
            return None
        try:
            sessions = list(self.manager.get_sessions())
        except Exception:
            return None
        for s in sessions:
            try:
                if int(s.get_playback_info().playback_status) == int(PlaybackStatus.PLAYING):
                    return s
            except Exception:
                pass
        try:
            cur = self.manager.get_current_session()
            if cur is not None:
                return cur
        except Exception:
            pass
        return sessions[0] if sessions else None

    # ---------- 媒体轮询 ----------
    def poll_media(self):
        session = self.pick_session()
        self.current_session = session
        if session is None:
            # 切歌/播放器重建会话时会短暂无会话, 连续 4 次(约 2s)都无会话才确认真关闭
            self.empty_meta_streak += 1
            if self.empty_meta_streak >= 4 and self.last_media_key != '':
                emit({'type': 'media', 'playing': False, 'title': '', 'artist': '', 'album': '',
                      'cover': '', 'position': 0, 'duration': 0, 'source': '', 'status': 'Closed'})
                self.last_media_key = ''
                self.last_cover_song = None
                self.cached_cover = ''
                self.audio.set_target('')
            return
        try:
            info = session.get_playback_info()
            # PyWinRT 枚举 ToString() 返回数字字符串, 映射到标准状态名
            # 枚举值: 0=Closed 1=Opened 2=Changing 3=Stopped 4=Playing 5=Paused
            status_val = int(info.playback_status)
            status = _PLAYBACK_NAMES.get(status_val, 'Closed')
            props = _run_sync(session.try_get_media_properties_async())
            title = (props.title or '').strip() if props else ''
            artist = (props.artist or '').strip() if props else ''
            album = (props.album_title or '').strip() if props else ''
            source = ''
            try:
                source = session.source_app_user_model_id or ''
            except Exception:
                pass
            if not title and not artist:
                # 切歌过渡帧: 连续 4 次(约 2s)都空才确认真关闭; 期间保留当前会话数据
                self.empty_meta_streak += 1
                if self.empty_meta_streak >= 4 and self.last_media_key != '':
                    emit({'type': 'media', 'playing': False, 'title': '', 'artist': '', 'album': '',
                          'cover': '', 'position': 0, 'duration': 0, 'source': '', 'status': 'Closed'})
                    self.last_media_key = ''
                    self.last_cover_song = None
                    self.cached_cover = ''
                    self.audio.set_target('')
                return
            # 拿到有效元数据: 清空空计数
            self.empty_meta_streak = 0
            # QQ音乐等常上报 OPENED(1) 而非 PLAYING(4), 但开机自启时软件只打开了
            # 没播歌也会带 Opened + 上次歌曲元数据。真实播放需见"进度推进"或"该进程出声",
            # 下面计算 pos 后再校验; 这里先按候选播放态锁定音源, 以便能测到该进程电平。
            # 注意: playing 必须在 set_target 之前算好, 否则这里引用未赋值变量会抛
            # UnboundLocalError, 被外层 try 吞掉后 media 事件永远发不出去(不识别音乐)。
            playing = status in ('Playing', 'Opened')
            # 律动音源锁定: 只取当前 SMTC 音乐应用对应音频会话的 peak,
            # 过滤语音软件说话和其他播放器声音(见 AudioLoopback._current_level)。
            self.audio.set_target(source if playing else '')
            # 封面: 按 (标题,艺人) 缓存, 切歌才解码一次。
            # 关键修复: 切歌瞬间 SMTC 的 thumbnail 常还没就绪, decode_cover 返回空。
            # 旧逻辑无论成功失败都推进 last_cover_song/cover_version, 导致这一首
            # 再也不会重试 -> 概率性没有封面, 且主进程会推一个 coverData 为空的更新清掉封面。
            # 新逻辑: 只在真正解码成功时推进版本; 失败则保留上一张封面并在后续轮询重试。
            song = (title, artist)
            if song != self.last_cover_song:
                decoded = self.decode_cover(props) if props else ''
                if decoded:
                    self.last_cover_song = song
                    self.cover_version += 1
                    self.cached_cover = decoded
                    self.cover_retry_song = None
                    self.cover_retry_count = 0
                else:
                    # 解码失败: 记住待重试的歌曲, 保留上一张封面
                    self.cover_retry_song = song
                    self.cover_retry_count = 0
            elif self.cover_retry_song == song and self.cover_retry_count < 12:
                # 同一首歌在切歌过渡期重试(每 ~0.5s 一次, 上限 12 次≈6s)
                self.cover_retry_count += 1
                decoded = self.decode_cover(props) if props else ''
                if decoded:
                    self.last_cover_song = song
                    self.cover_version += 1
                    self.cached_cover = decoded
                    self.cover_retry_song = None
                    self.cover_retry_count = 0
            cover = self.cached_cover
            pos = 0
            dur = 0
            try:
                tl = session.get_timeline_properties()
                pos = int(round(tl.position.total_seconds()))
                dur = int(round(tl.end_time.total_seconds()))
            except Exception:
                pass
            now = time.time()
            # 真实播放证据校验(修复开机自启后"没播歌却滚歌词"):
            # 开机时音乐软件常随系统启动, SMTC 建立 Opened 会话并残留上次歌曲元数据,
            # 但并没有真正播放。Opened 态必须见到"进度推进"或"目标进程出声"才算在播,
            # 否则 4 秒宽限后主动发 Closed 回闲时, 避免歌词/封面/律动空转。
            if status == 'Opened':
                opened_key = '%s|%s|%s' % (title, artist, source)
                if opened_key != self.opened_song_key:
                    self.opened_song_key = opened_key
                    self.opened_first_ts = now
                    self.playback_confirmed = False
                    self.opened_closed = False
                evidence = (pos != self.last_pos and pos > 0) or (self.audio.smooth > 0.02)
                if evidence:
                    self.playback_confirmed = True
                    self.opened_closed = False
                if not self.playback_confirmed:
                    if not self.opened_closed and now - self.opened_first_ts > 4.0:
                        emit({'type': 'media', 'playing': False, 'title': '', 'artist': '', 'album': '',
                              'cover': '', 'position': 0, 'duration': 0, 'source': '', 'status': 'Closed'})
                        self.last_media_key = ''
                        self.last_cover_song = None
                        self.cached_cover = ''
                        self.stale_session_emitted = True
                        self.audio.set_target('')
                        self.opened_closed = True  # 只发一次, 避免残留会话反复空转
                    # 宽限期内或已发过 Closed: 不发表任何媒体事件, 保持闲时
                    return
            else:
                self.opened_song_key = ''
                self.playback_confirmed = False
                self.opened_closed = False
            # 僵尸会话检测: 关闭音乐软件后 SMTC 会话常残留旧标题/封面, 状态不变,
            # 心跳也会继续, 渲染层看门狗因此永远不超时。用"进度冻结 + 无音频"兜底。
            if playing:
                if pos != self.last_pos:
                    self.last_pos = pos
                    self.last_pos_change_ts = now
                    self.stale_session_emitted = False
                if self.audio.smooth > 0.05:
                    self.last_loud_ts = now
                    self.ever_loud = True
                    if self.stale_session_emitted:
                        # 重新听到声音: 说明是新会话在播放, 允许再次上报媒体
                        self.stale_session_emitted = False
                        self.last_media_key = ''
                # 不再要求 ever_loud: 开机残留 Playing 会话从未出声时也要能判死。
                # 真正播放时 pos 会持续推进, last_pos_change_ts 随之刷新, 不会误判。
                if (not self.stale_session_emitted and
                        now - self.last_pos_change_ts > 8 and now - self.last_loud_ts > 8):
                    emit({'type': 'media', 'playing': False, 'title': '', 'artist': '', 'album': '',
                          'cover': '', 'position': 0, 'duration': 0, 'source': '', 'status': 'Closed'})
                    # 记住当前 key, 避免同一个残留会话每轮都重复发 Closed/重新展开
                    self.last_media_key = '%s|%s|%s|%d|%d|%s|%s|%d' % (
                        title, artist, status, pos, dur, cover, source, self.cover_version)
                    self.last_cover_song = None
                    self.cached_cover = ''
                    self.stale_session_emitted = True
                    self.audio.set_target('')
                    return
            else:
                self.last_pos_change_ts = now
                self.last_loud_ts = now
            # 媒体存活心跳: 有效会话每 ~1.5s 推一次; 僵尸会话已由上面的检测发 Closed。
            if now - self.last_alive_emit >= 1.5:
                emit({'type': 'media-alive'})
                self.last_alive_emit = now
            key = '%s|%s|%s|%d|%d|%s|%s|%d' % (title, artist, status, pos, dur, cover, source, self.cover_version)
            if key != self.last_media_key:
                emit({'type': 'media', 'playing': playing, 'title': title, 'artist': artist,
                      'album': album, 'cover': cover, 'coverVersion': self.cover_version,
                      'position': pos, 'duration': dur, 'source': source, 'status': status})
                self.last_media_key = key
        except Exception:
            pass

    # ---------- 控制命令 ----------
    def poll_command(self):
        if not self.cmd_file or not os.path.exists(self.cmd_file):
            return
        action = ''
        try:
            with open(self.cmd_file, 'r', encoding='utf-8') as f:
                action = f.read().strip()
        except Exception:
            pass
        try:
            os.remove(self.cmd_file)
        except Exception:
            pass
        session = self.current_session
        if not action or session is None:
            return
        try:
            if action.startswith('seek:'):
                try:
                    sec = float(action[5:])
                    if sec < 0:
                        sec = 0
                    # PyWinRT: 参数是 TimeSpan (100ns ticks), 用 timedelta 构造
                    from datetime import timedelta
                    _run_sync(session.try_change_playback_position_async(_timespan(sec)))
                except Exception:
                    pass
            elif action == 'toggle':
                _run_sync(session.try_toggle_play_pause_async())
            elif action == 'next':
                _run_sync(session.try_skip_next_async())
            elif action == 'previous':
                _run_sync(session.try_skip_previous_async())
        except Exception:
            pass

    # ---------- 通知轮询 ----------
    def poll_notifications(self):
        if self.listener is None:
            return
        try:
            notifs = _run_sync(self.listener.get_notifications_async(NotifKinds.TOAST))
            if notifs is None:
                return
            current = {}
            for n in notifs:
                try:
                    nid = str(n.id)
                    current[nid] = True
                    if nid in self.seen_notif:
                        continue
                    self.seen_notif[nid] = True
                    if not self.notif_init:
                        continue
                    self.emit_notification(n, nid)
                except Exception:
                    pass
            for k in list(self.seen_notif.keys()):
                if k not in current:
                    self.seen_notif.pop(k, None)
            self.notif_init = True
        except Exception:
            pass

    def app_icon_dataurl(self, n):
        """尽力提取通知来源应用的图标, 返回 data:image/png;base64,... 或 ''。
        多数 Win32 应用(QQ 等)的 toast 没有 logo, 取不到时返回空, 渲染层用字形兜底。"""
        if not HAS_PIL:
            return ''
        try:
            from winrt.windows.foundation import Size
            di = n.app_info.display_info
            logo = di.get_logo(Size(64, 64))
            if logo is None:
                return ''
            stream = _run_sync(logo.open_read_async())
            if stream is None or stream.size <= 0:
                return ''
            reader = _winrt_DataReader(stream)
            nread = _run_sync(reader.load_async(stream.size))
            if nread <= 0:
                return ''
            buf = bytearray(nread)
            reader.read_bytes(buf)
            img = Image.open(io.BytesIO(bytes(buf))).convert('RGBA')
            out = io.BytesIO()
            img.save(out, 'PNG')
            return 'data:image/png;base64,' + base64.b64encode(out.getvalue()).decode('ascii')
        except Exception:
            return ''

    def emit_notification(self, n, nid):
        app = 'Windows'
        try:
            app = n.app_info.display_info.display_name or 'Windows'
        except Exception:
            pass
        icon = self.app_icon_dataurl(n)
        texts = []
        try:
            notif_obj = n.notification
            if notif_obj is not None and notif_obj.visual is not None:
                for binding in notif_obj.visual.bindings:
                    for el in binding.get_text_elements():
                        tv = (el.text or '').strip()
                        if tv:
                            texts.append(tv)
        except Exception:
            pass
        if not texts:
            try:
                xml = n.content.get_xml()
                for node in xml.get_elements_by_tag_name('text'):
                    tv = (node.inner_text or '').strip()
                    if tv:
                        texts.append(tv)
            except Exception:
                pass
        title = ''
        body = ''
        sender = ''
        if texts:
            first = texts[0]
            rest = ' '.join(texts[1:]) if len(texts) > 1 else ''
            # 场景A: 首行就是 "发送人: 内容"
            m = _split_sender(first)
            if m:
                sender, body = m
            else:
                sender = first
                body = rest
            # 场景B: 内容里还带 "发送人：内容"
            m2 = _split_sender(body)
            if m2:
                sender, body = m2
            title = sender or first
        created = ''
        try:
            created = n.creation_time.strftime('%H:%M')
        except Exception:
            pass
        emit({'type': 'notification', 'id': nid, 'app': app, 'title': title,
              'body': body, 'sender': sender, 'time': created, 'icon': icon})

    # ---------- 全局点击检测 (点击桌面 -> 收起) ----------
    def poll_click(self):
        try:
            user32 = ctypes.windll.user32
            down = (user32.GetAsyncKeyState(0x01) & 0x8000) != 0  # VK_LBUTTON
            if down and not self.last_click:
                emit({'type': 'click'})
            self.last_click = down
        except Exception:
            pass

    def init(self):
        if SMTC_OK:
            try:
                self.manager = _run_sync(MediaManager.request_async())
            except Exception:
                self.manager = None
        if NOTIF_OK:
            try:
                self.listener = UserNotificationListener.current
                acc = _run_sync(self.listener.request_access_async())
                # PyWinRT 枚举是数值: 0=Unspecified 1=Allowed 2=Denied
                if acc is None or int(acc) != 1:
                    self.listener = None
            except Exception:
                self.listener = None

    def run(self):
        self.init()
        emit({'type': 'ready', 'smtc': self.manager is not None, 'notif': self.listener is not None})
        # 启动 WASAPI 环回音频捕获线程, 实时推送 beat; 失败则静默降级
        self.audio.start()
        tick = 0
        while not self.stopped:
            time.sleep(0.05)
            tick += 1
            self.poll_click()
            self.poll_command()
            if tick % 10 == 0:  # 每 ~0.5 秒轮询媒体(提升进度/歌词同步精度)
                self.poll_media()
            if tick % 40 == 0:  # 每 ~2 秒轮询通知(无需高频)
                self.poll_notifications()


# ---------- WinRT 异步辅助 ----------
_PLAYBACK_NAMES = {0: 'Closed', 1: 'Opened', 2: 'Changing', 3: 'Stopped', 4: 'Playing', 5: 'Paused'}
_loop = None
_DataReader = None


def _get_loop():
    global _loop
    if _loop is None:
        _loop = asyncio.new_event_loop()
        asyncio.set_event_loop(_loop)
    return _loop


def _run_sync(aw):
    """在专用事件循环里运行 WinRT 协程并同步等待结果"""
    loop = _get_loop()
    try:
        return loop.run_until_complete(aw)
    except RuntimeError:
        # 事件循环已在运行: 用线程执行
        import concurrent.futures
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex:
            return ex.submit(lambda: asyncio.new_event_loop().run_until_complete(aw)).result()


def _winrt_DataReader(stream):
    global _DataReader
    if _DataReader is None:
        from winrt.windows.storage.streams import DataReader
        _DataReader = DataReader
    return _DataReader(stream)


def _timespan(seconds):
    """PyWinRT TryChangePlaybackPositionAsync 接受 TimeSpan (timedelta)"""
    from datetime import timedelta
    return timedelta(seconds=seconds)


def _split_sender(text):
    """拆分 '发送人: 内容', 兼容中英文冒号。成功返回 (sender, body), 否则 None。"""
    if not text:
        return None
    for colon in ('：', ':'):
        idx = text.find(colon)
        if 0 < idx <= 24:
            sender = text[:idx].strip()
            body = text[idx + 1:].strip()
            if sender and body and not any(c in sender for c in '[]@【】'):
                return sender, body
    return None


def main():
    cmd_file = sys.argv[1] if len(sys.argv) > 1 else ''
    Bridge(cmd_file).run()


if __name__ == '__main__':
    main()
