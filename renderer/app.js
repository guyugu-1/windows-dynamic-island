/* ============================================================
   灵动岛 · Dynamic Island — 渲染进程逻辑
   状态机 / 音乐播放 / 消息处理 / 拖拽 / 鼠标穿透
   ============================================================ */
(function () {
  'use strict';

  const API = window.islandAPI || {};

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const island = $('island');
  const stage = $('stage');
  const aura = $('islandAura');

  // ============ 状态机 ============
  const State = { IDLE: 'idle', MINI: 'mini', MUSIC: 'music', NOTIFICATION: 'notification', CALL: 'call', TOAST: 'toast' };
  let currentState = State.IDLE;
  let stateTimer = null;          // 临时状态(通知/来电/提示)的返回计时器
  let returnState = State.MUSIC;  // 临时状态结束后回到哪个状态
  let rectTimer = null;           // 岛屿矩形报告防抖计时器
  let autoCollapseTimer = null;   // 音乐态展开后自动收缩计时器
  let AUTO_COLLAPSE_MS = 3000;    // 展开后自动收缩延时(设置可调)
  let autoCollapseEnabled = true; // 自动收缩开关(设置可关)
  let islandLocked = false;       // 固定位置: 不允许拖动 + 整窗鼠标穿透(设置可开)
  let lockHoverExpand = true;     // 固定穿透态下, 鼠标悬停是否仍触发展开(展开后依旧穿透)
  let mouseIgnoring = false;      // 当前窗口是否处于鼠标穿透状态(与 API.setIgnoreMouse 同步)
  // 统一穿透控制: 固定态强制整窗穿透, 点击穿透到下层应用
  function applyMouseIgnore(ignore) {
    if (mouseIgnoring === ignore) return;
    mouseIgnoring = ignore;
    if (API.setIgnoreMouse) API.setIgnoreMouse(ignore);
  }
  let islandHovered = false;      // 鼠标是否悬停在岛上(悬停时暂停自动收缩)
  let hoverExpandEnabled = true;  // 悬停展开开关(托盘可关): 移到岛上展开, 移开收缩
  let hoverExpanded = false;      // 当前展开是否由悬停触发(只有这类展开才在移开时收缩)
  let draggingWindow = false;     // 是否正在拖拽窗口(拖拽期间暂停悬停展开/收缩, 避免边拖边变形)
  let suppressClickUntil = 0;     // 拖拽结束后短暂抑制 click, 避免松手误展开
  let suppressHoverUntil = 0;     // 拖拽结束后短暂抑制 hover 收缩, 避免居中岛体右移("向右跑")

  // 系统音乐(SMTC)接管: 为 true 时音乐态展示系统曲目, 控制按钮走 SMTC
  let systemMedia = null;
  let systemMode = false;
  let systemPlaying = false;
  // 用户主动收起标志: 收起后系统媒体轮询不再自动展开, 直到切歌或用户主动点击
  let userCollapsed = false;
  let lastSystemTitle = '';
  // 暂停回闲时会清空封面 DOM 与主色; 主进程对同一 coverVersion 不重复推送 coverData,
  // 因此渲染层保留最近一次封面/曲目信息, 供恢复播放或悬停展开时还原。
  let cachedCoverSrc = '';
  let cachedCoverRgb = null;
  let cachedMediaMeta = null;
  // 媒体存活心跳: 音乐软件关闭后 SMTC 会话常残留旧元数据, 不再有心跳。
  // 超过阈值未收到心跳则视为音乐已关闭, 自动退回闲置态(清理封面/歌词/律动)。
  let lastMediaAliveTs = 0;
  const MEDIA_ALIVE_TIMEOUT = 5000;

  // ============ 律动光效驱动 ============
  // 优先使用 WASAPI 环回捕获的真实音频能量 (API.onAudioBeat, ~25Hz): 随音乐强弱实时跳动。
  // 若捕获不可用(超过 1.5s 无音频事件), 自动降级到节拍算法模拟, 保证始终有律动。
  let beatRaf = null;
  let fadeRaf = null;         // 暂停时 --beat 平滑衰减动画句柄
  let beatCur = 0;            // 当前实际渲染的 --beat(插值后)
  let audioBeat = 0;          // 桥接推送的真实能量 0~1
  let lastAudioTs = 0;        // 最近一次收到真实音频事件的时间戳
  let beatStart = 0;
  let coverSpinImg = null;      // 缓存封面 img 节点, 避免每帧 querySelector
  let lastBeatCss = '';         // 上一次写入的 --beat, 避免相同值触发样式重算
  // 封面旋转: 统一累积角度驱动, 固定转速, 迷你↔展开缩放不重置相位
  let spinAngle = 0;          // 当前旋转角度(度), 单调累积
  let spinLastTs = 0;         // 上一帧时间戳(用于计算 dt)
  const SPIN_DEG_PER_SEC = 30; // 12 秒一圈
  function beatFrame(now) {
    if (!systemMode || !systemPlaying) { stopBeat(); return; }
    // 封面旋转: 按真实经过时间累加角度, 暂停/恢复与状态切换都不跳变
    if (spinLastTs) {
      const dt = Math.min(0.1, (now - spinLastTs) / 1000); // 限幅, 防后台标签页跳变
      spinAngle = (spinAngle + dt * SPIN_DEG_PER_SEC) % 360;
      if (!coverSpinImg || !coverSpinImg.isConnected) {
        const host = $('sharedCover');
        coverSpinImg = host && host.querySelector('img');
      }
      if (coverSpinImg) coverSpinImg.style.transform = 'rotate(' + spinAngle.toFixed(2) + 'deg)';
    }
    spinLastTs = now;
    let target;
    if ((now - lastAudioTs) < 1500) {
      target = audioBeat;                         // 真实音频能量
    } else {
      // 降级模拟: 124BPM 鼓点 + 旋律起伏 + 微颤
      const t = (now - beatStart) / 1000;
      const beatDur = 60 / 124;
      const phase = (t % beatDur) / beatDur;
      const kick = Math.pow(1 - phase, 2.6);
      const melodic = (Math.sin(t * 2.7) * 0.5 + 0.5) * 0.32;
      const shimmer = (Math.sin(t * 8.3) * 0.5 + 0.5) * 0.12;
      target = Math.max(0, Math.min(1, kick * 0.66 + melodic + shimmer));
    }
    // attack 快 / release 慢, 视觉更像鼓点且不抖动
    beatCur += (target - beatCur) * (target > beatCur ? 0.55 : 0.16);
    const cssBeat = beatCur.toFixed(3);
    if (cssBeat !== lastBeatCss) {
      lastBeatCss = cssBeat;
      document.documentElement.style.setProperty('--beat', cssBeat);
    }
    beatRaf = requestAnimationFrame(beatFrame);
  }
  function startBeat() {
    if (fadeRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(fadeRaf); // 取消暂停衰减, 从当前 beatCur 平滑回升
      fadeRaf = null;
    }
    if (beatRaf !== null) return;
    beatStart = performance.now();
    spinLastTs = 0; // 重置计时基准, 但保留 spinAngle 使相位连续
    if (typeof requestAnimationFrame === 'function') {
      beatRaf = requestAnimationFrame(beatFrame);
    }
  }
  function stopBeat() {
    if (beatRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(beatRaf);
    beatRaf = null;
    spinLastTs = 0;
    // 不再瞬间把 --beat 归零(律动条会突兀压平), 而是平滑衰减到 0。
    // 若已在衰减中则不重复启动。恢复播放时 startBeat 会取消衰减。
    if (fadeRaf !== null || typeof requestAnimationFrame !== 'function') {
      if (typeof requestAnimationFrame !== 'function') document.documentElement.style.setProperty('--beat', '0');
      return;
    }
    const FADE_TAU = 190; // 时间常数(ms): 约 400~500ms 平滑收敛, 律动条不会瞬间压平
    let fadeLast = 0;
    const fadeStep = (now) => {
      if (!fadeLast) fadeLast = now;
      const dt = Math.min(0.064, (now - fadeLast) / 1000); // 限幅防跳变
      fadeLast = now;
      beatCur *= Math.exp(-dt / (FADE_TAU / 1000));
      if (beatCur < 0.01) {
        beatCur = 0;
        document.documentElement.style.setProperty('--beat', '0');
        fadeRaf = null;
        return;
      }
      document.documentElement.style.setProperty('--beat', beatCur.toFixed(3));
      fadeRaf = requestAnimationFrame(fadeStep);
    };
    fadeRaf = requestAnimationFrame(fadeStep);
  }
  function onAudioBeat(evt) {
    audioBeat = Math.max(0, Math.min(1, Number(evt && evt.value) || 0));
    lastAudioTs = performance.now();
  }

  // 展开音乐态后 3 秒自动收缩; 仅在真正"进入"音乐态时重置, 避免轮询刷新导致永不收缩
  // 鼠标悬停在岛上时暂停收缩(方便看歌词/操作), 移开后继续计时
  function scheduleAutoCollapse() {
    clearTimeout(autoCollapseTimer);
    if (!autoCollapseEnabled) return;
    const started = Date.now();
    const tick = () => {
      if (currentState !== State.MUSIC) return; // 已离开音乐态
      if (islandHovered) {
        autoCollapseTimer = setTimeout(tick, 300); // 悬停中, 稍后复查
        return;
      }
      const elapsed = Date.now() - started;
      const remain = AUTO_COLLAPSE_MS - elapsed;
      if (remain <= 0) {
        userCollapsed = true;
        setState(collapsedState());
      } else {
        autoCollapseTimer = setTimeout(tick, Math.min(remain, 300));
      }
    };
    autoCollapseTimer = setTimeout(tick, AUTO_COLLAPSE_MS);
  }
  function clearAutoCollapse() {
    clearTimeout(autoCollapseTimer);
    autoCollapseTimer = null;
  }

  // 悬停展开: 鼠标进入岛 -> 展开到 music 态; 移开 -> 立即收缩回 idle。
  // 只在 idle/music 之间切换, 不打扰通知/来电/toast 等临时态。
  let hoverLeaveTimer = null; // 移开后极短延时收缩, 避免展开动画期间鼠标短暂划过边界抖动
  function onHoverEnter() {
    if (!hoverExpandEnabled || draggingWindow) return;
    clearTimeout(hoverLeaveTimer);
    // 临时态(通知/来电/toast)不因悬停而切换到 music, 避免打断消息展示
    if (currentState === State.NOTIFICATION || currentState === State.CALL || currentState === State.TOAST) return;
    if (currentState === State.IDLE || currentState === State.MINI) {
      hoverExpanded = true;
      userCollapsed = false;
      // 暂停 5 秒已自动回闲时, 但 SMTC 会话仍在: 悬停展开时还原最近曲目信息/封面,
      // 否则展开后只剩音符占位图, 且播放按钮无法使用。
      if (!systemMode) restoreCachedMusic();
      setState(State.MUSIC);
      // 悬停展开后不启动 3 秒自动收缩, 由"移开"直接控制收缩
      clearAutoCollapse();
    }
  }
  function onHoverLeave() {
    if (!hoverExpandEnabled || draggingWindow || Date.now() < suppressHoverUntil) return;
    clearTimeout(hoverLeaveTimer);
    // 只有由悬停触发的展开才在移开时收缩; 点击/消息触发的展开交给各自的返回逻辑
    if (!hoverExpanded) return;
    hoverLeaveTimer = setTimeout(() => {
      // 稍作延迟后确认鼠标确实已离开, 避免展开动画期间的边界抖动
      if (!islandHovered && hoverExpanded && currentState === State.MUSIC && Date.now() >= suppressHoverUntil) {
        hoverExpanded = false;
        userCollapsed = true;
        clearAutoCollapse();
        // 悬停查看的是暂停中的旧曲目: 移开后继续回闲时(只显示时间), 不留 mini 胶囊
        if (systemMode && !systemPlaying) exitSystemMedia(true);
        else setState(collapsedState());
      }
    }, 120);
  }

  function setState(next, opts = {}) {
    // 拖拽期间禁止状态切换: 媒体轮询/心跳/关闭事件每 0.5s 都会调 setState,
    // 若此刻把 music 切成 mini/idle, 岛体宽度(即使被内联冻结)的 state 类与内部视图会变,
    // 松手瞬间跳到新尺寸 -> 岛体左边缘横跳("向右跑")。拖拽只更新内容, 不改状态/尺寸。
    if (typeof draggingWindow !== 'undefined' && draggingWindow && next !== currentState) return;
    const prev = currentState;
    currentState = next;
    island.dataset.state = next;
    island.className = 'island state-' + next + (isPlaying() ? ' playing' : '') + (systemMode ? ' system-media' : '');
    // 光晕与岛体在同一帧切换状态类, 共用 CSS transition 同步展开/收缩(无追帧延迟)
    if (aura) aura.className = 'island-aura state-' + next;

    // 展开态用完整歌词行(不切分), 迷你态用分段行; 同一帧切换数据源保持丝滑
    if (next !== prev && (next === State.MUSIC || prev === State.MUSIC)) switchLyricSource();

    // 自动收缩: 从非音乐态进入音乐态时启动; 离开音乐态时清除
    if (next === State.MUSIC && prev !== State.MUSIC) {
      scheduleAutoCollapse();
    } else if (next !== State.MUSIC) {
      clearAutoCollapse();
    }

    if (opts.temp) {
      // 临时态: 记录返回目标, 设置自动返回
      returnState = opts.returnTo || (hasMusic() ? State.MUSIC : State.IDLE);
      clearTimeout(stateTimer);
      if (opts.duration && opts.duration > 0) {
        stateTimer = setTimeout(() => {
          setState(returnState);
        }, opts.duration);
      }
    } else if (next !== State.TOAST) {
      clearTimeout(stateTimer);
    }
    // 报告岛屿矩形供主进程判断点击命中(延迟到布局稳定 + 动画结束各报告一次)
    clearTimeout(rectTimer);
    rectTimer = setTimeout(reportRect, 40);
  }

  function hasMusic() {
    return systemMode && !!systemMedia;
  }
  function isPlaying() {
    return systemMode && systemPlaying;
  }
  // 收缩目标态: 有系统音乐时收为迷你胶囊(圆封面+律动条), 否则回闲置态
  function collapsedState() {
    return hasMusic() ? State.MINI : State.IDLE;
  }

  // 报告当前灵动岛矩形(CSS 像素)给主进程
  function reportRect() {
    if (!API.reportRect) return;
    const r = island.getBoundingClientRect();
    API.reportRect({ x: r.left, y: r.top, width: r.width, height: r.height });
  }

  // ============ 时钟 ============
  function updateClock() {
    const now = new Date();
    $('idleTime').textContent = now.getHours() + ':' + String(now.getMinutes()).padStart(2, '0');
  }
  updateClock();
  setInterval(updateClock, 15000);

  // ============================================================
  //  音乐控制 (仅系统媒体 SMTC, 不含本地文件播放)
  // ============================================================
  function fileToUrl(filePath) {
    // Windows 路径 -> file:/// URL (系统媒体封面本地路径用)
    const normalized = filePath.replace(/\\/g, '/');
    const encoded = normalized.split('/').map((seg, i) => {
      if (i === 0 && seg === '') return ''; // 保留开头(C:/)
      return encodeURIComponent(seg);
    }).join('/');
    return 'file:///' + encoded;
  }

  function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function togglePlay() {
    if (systemMode) API.mediaControl && API.mediaControl('toggle');
  }
  function nextTrack() {
    if (systemMode) API.mediaControl && API.mediaControl('next');
  }
  function prevTrack() {
    if (systemMode) API.mediaControl && API.mediaControl('previous');
  }

  // ---------- 音乐按钮绑定 ----------
  $('btnPlay').addEventListener('click', togglePlay);
  $('btnPrev').addEventListener('click', prevTrack);
  $('btnNext').addEventListener('click', nextTrack);

  // ============ 进度条拖动跳转 (系统媒体 seek) ============
  // 拖动时先本地"乐观"更新进度显示, 松手后把目标秒数经 preload -> 主进程 -> PowerShell
  // 桥接的 TryChangePlaybackPositionAsync 真正跳转; 随后系统媒体轮询会回灌真实进度。
  (function setupSeek() {
    const track = $('progressTrack');
    const fill = $('progressFill');
    if (!track || !fill) return;
    let seeking = false;
    let seekSec = 0;

    function updateFromEvent(e) {
      const dur = (systemMedia && systemMedia.duration) || 0;
      if (!dur || !systemMode) return;
      const r = track.getBoundingClientRect();
      if (!r.width) return;
      let ratio = (e.clientX - r.left) / r.width;
      if (ratio < 0) ratio = 0;
      if (ratio > 1) ratio = 1;
      seekSec = Math.round(ratio * dur);
      fill.style.width = (ratio * 100) + '%';
      $('timeCur').textContent = formatTime(seekSec);
    }

    track.addEventListener('pointerdown', (e) => {
      if (!systemMode) return;
      const dur = (systemMedia && systemMedia.duration) || 0;
      if (!dur) return; // 无时长信息时不可 seek
      e.preventDefault();
      e.stopPropagation(); // 不要触发窗口拖拽
      seeking = true;
      document.body.classList.add('is-seeking');
      try { if (track.setPointerCapture) track.setPointerCapture(e.pointerId); } catch (err) {}
      updateFromEvent(e);
    });

    track.addEventListener('pointermove', (e) => {
      if (!seeking) return;
      e.preventDefault();
      updateFromEvent(e);
    }, { passive: false });

    const finish = (e) => {
      if (!seeking) return;
      seeking = false;
      document.body.classList.remove('is-seeking');
      if (e && typeof e.clientX === 'number') updateFromEvent(e);
      if (systemMode) API.mediaControl && API.mediaControl('seek:' + seekSec);
      // 立即刷新歌词到目标位置, 重置本地推算锚点, 不必等下一次轮询
      resetPosAnchor(seekSec, systemPlaying);
      syncLyric(seekSec);
    };
    track.addEventListener('pointerup', finish);
    track.addEventListener('pointercancel', () => {
      if (!seeking) return;
      seeking = false;
      document.body.classList.remove('is-seeking');
    });
  })();

  // ============================================================
  //  歌词 (LRC): 解析 / 加载 / 逐行同步
  // ============================================================
  let lyricMode = 'wrap';   // 长歌词显示方式: wrap=双行显示整句 / split=按词切分逐段推进
  let lyricFull = [];       // 完整歌词行(不切分)
  let lyricSeg = [];        // 分段歌词行(按词切分, split 模式的迷你态用)
  let lyricLines = [];      // 当前生效的数据源, 由 pickLyricSource() 按模式+状态选择
  let lyricIndex = -1;      // 当前高亮行
  let lyricReqId = 0;       // 防止异步加载竞态
  const LYRIC_LEAD = 0.3;   // 歌词提前量(秒): 抵消 SMTC 上报延迟, 让歌词不慢于演唱
  // 本地进度推算锚点: 桥接每 ~0.5s 上报整数秒 position, 本地时钟在两次上报间平滑推进
  let posAnchor = { pos: 0, ts: 0 };
  let anchorPos = -1;        // 上次锚定的 position
  let anchorPlaying = null;
  function resetPosAnchor(pos, playing) {
    posAnchor = { pos: pos || 0, ts: performance.now() };
    anchorPos = pos || 0;
    anchorPlaying = playing;
  }
  function estimatedPos() {
    if (!systemMode || !systemPlaying) return anchorPos >= 0 ? anchorPos : 0;
    return posAnchor.pos + (performance.now() - posAnchor.ts) / 1000;
  }
  // 进度条独立刷新: 不再只等桥接 ~0.5s 的 media 事件,
  // 用与歌词相同的本地推算在 120ms ticker 里平滑推进, 启动/切歌时立即可见进度。
  function paintProgress() {
    // 注意: seeking 是 setupSeek() IIFE 的局部变量, 此处不可直接引用(会 ReferenceError
    // 中断 onSystemMedia 导致歌词全部丢失)。改用 seek 时挂在 body 上的 class 判断, 等价且安全。
    if (!systemMedia || document.body.classList.contains('is-seeking')) return;
    const dur = systemMedia.duration || 0;
    const pos = estimatedPos();
    $('timeCur').textContent = formatTime(pos);
    $('progressFill').style.width = (dur ? Math.min(100, (pos / dur) * 100) : 0) + '%';
  }

  function parseLrc(text) {
    if (!text) return [];
    const lines = [];
    const timeTag = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    text.split(/\r?\n/).forEach((raw) => {
      const tags = [];
      let m;
      timeTag.lastIndex = 0;
      while ((m = timeTag.exec(raw)) !== null) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) : 0;
        tags.push(min * 60 + sec + frac / 1000);
      }
      if (!tags.length) return;
      // 去掉所有时间标签, 剩下歌词正文
      const content = raw.replace(timeTag, '').trim();
      if (!content) return;
      tags.forEach((t) => lines.push({ time: t, text: content }));
    });
    lines.sort((a, b) => a.time - b.time);
    return lines; // 保留完整行; 迷你态所需分段由 splitLongLines 另行生成
  }

  // 把过长歌词按标点切成短段, 在时间窗内逐段显示(像正常歌词一句句推进, 不滚动)。
  // 目标段长 <= 12 字, 保证迷你态(约168px)与展开态都能完整显示。
  const SEG_MAX_CHARS = 12;
  function splitLongLines(lines) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const start = line.time;
      const end = (i + 1 < lines.length && lines[i + 1].time > start) ? lines[i + 1].time : start + 4;
      const segs = splitText(line.text);
      if (segs.length <= 1) {
        out.push(line);
        continue;
      }
      // 按每段字数比例分配时间窗, 保证节奏自然
      const total = segs.reduce((n, s) => n + s.length, 0) || 1;
      let acc = 0;
      for (const s of segs) {
        const t = start + (end - start) * (acc / total);
        acc += s.length;
        out.push({ time: t, text: s });
      }
    }
    return out;
  }
  // 按"词语"切分: 用浏览器原生中文分词 Intl.Segmenter, 只在词边界断句,
  // 不再像旧逻辑那样按字数硬切把词劈成两半(用户反馈"切成莫名其妙的")。
  // 分词器把连续词按不超过 SEG_MAX_CHARS 组装成段; 标点自身成词, 会自然附在上一段末尾。
  const ZH_SEGMENTER = (typeof Intl !== 'undefined' && Intl.Segmenter)
    ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
  function splitText(text) {
    // 先按强标点断句, 每句内部再按词组装
    const clauses = text.split(/(?<=[，。！？；、,!?;：:])|\s{2,}/).map((s) => s.trim()).filter(Boolean);
    const segs = [];
    for (const clause of clauses) {
      if (clause.length <= SEG_MAX_CHARS) { segs.push(clause); continue; }
      if (ZH_SEGMENTER) {
        // 按词逐term组装, 超长才在词边界换行; 单个词超长则独立成段(不劈词)
        let cur = '';
        for (const { segment } of ZH_SEGMENTER.segment(clause)) {
          if (!segment) continue;
          if (cur && (cur + segment).length > SEG_MAX_CHARS) {
            segs.push(cur.trim());
            cur = segment;
          } else {
            cur += segment;
          }
        }
        if (cur.trim()) segs.push(cur.trim());
      } else {
        // 兜底: 无分词器时按标点切, 尽量不硬切
        segs.push(clause);
      }
    }
    return segs.length ? segs : [text];
  }

  // 按当前模式+状态选择歌词数据源:
  // wrap 模式: 展开/迷你都用完整行(整句双行显示, 不切分)
  // split 模式: 展开用完整行, 迷你用按词切分段(逐段推进)
  function pickLyricSource() {
    if (lyricMode === 'wrap') return lyricFull;
    return (currentState === State.MUSIC) ? lyricFull : lyricSeg;
  }

  async function loadLyricsFor({ trackPath, title, artist }) {
    const req = ++lyricReqId;
    if (!API.loadLyrics) return;
    try {
      const res = await API.loadLyrics({ trackPath, title, artist });
      if (req !== lyricReqId) return; // 已有更新的请求, 丢弃旧结果
      if (res && res.lrc) {
        lyricFull = parseLrc(res.lrc);
        lyricSeg = splitLongLines(lyricFull);
      } else {
        lyricFull = [];
        lyricSeg = [];
      }
      lyricLines = pickLyricSource();
      lyricIndex = -1;
      renderLyric(-1);
      // 歌词异步加载完成后立即按当前进度同步, 不必等下一次轮询才显示首句
      if (systemMedia) syncLyric(estimatedPos());
    } catch (e) {
      lyricLines = [];
    }
  }

  function clearLyrics() {
    lyricReqId++;
    lyricFull = [];
    lyricSeg = [];
    lyricLines = [];
    lyricIndex = -1;
    renderLyric(-1);
  }

  // 迷你态<->展开态切换数据源: 同一时间点的完整行与分段行不同, 强制重渲染一次,
  // 借原有的 slide-in/out(0.5s)与几何变形同步, 保持衔接丝滑。
  function switchLyricSource() {
    const next = pickLyricSource();
    if (next === lyricLines) return;
    lyricLines = next;
    lyricIndex = -2; // 强制与任何真实行号都不等, 触发重渲染
    if (systemMode) syncLyric(estimatedPos());
  }

  let lyricSlot = 0; // 当前显示的槽位(0/1), 两句交替实现上下滑动

  function renderLyric(index) {
    const shared = $('sharedLyric');
    const reel = $('lyricReel');
    if (!shared || !reel) return;
    const lines = reel.querySelectorAll('.lyric-line');
    if (!lines.length) return;
    if (index < 0 || !lyricLines.length) {
      lines.forEach((l) => {
        l.className = 'lyric-line';
        const t = l.querySelector('.lyric-text');
        if (t) t.textContent = '';
      });
      shared.classList.remove('has-lyric');
      return;
    }
    const text = lyricLines[index].text;
    const outIdx = lyricSlot;
    const inIdx = 1 - lyricSlot;
    const outgoing = lines[outIdx];
    const incoming = lines[inIdx];
    const inText = incoming.querySelector('.lyric-text');
    if (!inText) return;
    inText.textContent = text;
    // 旧段向上滑出, 新段从下滑入 —— 逐段显示, 丝滑衔接
    outgoing.className = 'lyric-line slide-out';
    incoming.className = 'lyric-line slide-in';
    lyricSlot = inIdx;
    shared.classList.add('has-lyric');
  }

  function syncLyric(seconds) {
    if (!lyricLines.length) return;
    const t = seconds + LYRIC_LEAD;
    let idx = -1;
    // 找到 <= 当前时间 的最后一行
    for (let i = 0; i < lyricLines.length; i++) {
      if (lyricLines[i].time <= t) idx = i;
      else break;
    }
    if (idx !== lyricIndex) {
      lyricIndex = idx;
      renderLyric(idx);
    }
  }

  // 本地推算 ticker: 在两次 SMTC 上报之间平滑推进歌词, 播放时 ~120ms 一次
  setInterval(() => {
    if (!systemMode || !systemPlaying) return;
    paintProgress();
    if (!lyricLines.length) return;
    syncLyric(estimatedPos());
  }, 120);

  // ============================================================
  //  系统音乐 (Windows SMTC)
  //  检测到任意播放器正在播放时, 灵动岛音乐态展示系统曲目,
  //  播放/暂停/切歌按钮转为向系统发送媒体控制命令。
  // ============================================================
  function sourceLabel(src) {
    if (!src) return '系统播放器';
    const map = {
      'QQMusic.exe': 'QQ音乐', '网易云音乐.exe': '网易云音乐', 'cloudmusic.exe': '网易云音乐',
      'Spotify.exe': 'Spotify', 'AppleMusic.exe': 'Apple Music', 'wmplayer.exe': 'Windows Media Player',
      'Groove.exe': 'Groove 音乐', 'msedge.exe': 'Edge 浏览器', 'chrome.exe': 'Chrome 浏览器',
      'violin.exe': '酷狗音乐', 'kugou.exe': '酷狗音乐', 'QQMusic': 'QQ音乐',
    };
    const base = src.split(/[\\/]/).pop();
    return map[src] || map[base] || base.replace(/\.exe$/i, '') || '系统播放器';
  }

  // 从封面图提取主题色, 写入 CSS 变量供光效使用。
  // 参考 Pillow quantize(colors=6) 思路: 把图缩到 44x44, 量化到 6 个色簇,
  // 取占比最高的簇作为主色; 过暗则提亮、再提饱和, 让深色玻璃上的光效更明显。
  function extractCoverColor(img) {
    try {
      const size = 44;
      const cv = document.createElement('canvas');
      cv.width = size; cv.height = size;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, size, size);
      const data = ctx.getImageData(0, 0, size, size).data;
      // 量化到 6 个色簇: 每通道 3 级(0/128/255 附近) -> 最多 27 个桶
      // 过滤过暗/过亮/低饱和像素, 统计每个量化桶的像素数与分量和
      const LEVELS = 3;
      const counts = new Map();
      const sums = new Map();
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
        if (a < 128) continue;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const v = mx / 255, sat = mx === 0 ? 0 : (mx - mn) / mx;
        if (v < 0.16 || v > 0.97 || sat < 0.18) continue; // 过滤黑/白/灰
        const lr = Math.round(r / 255 * (LEVELS - 1));
        const lg = Math.round(g / 255 * (LEVELS - 1));
        const lb = Math.round(b / 255 * (LEVELS - 1));
        const key = (lr * LEVELS + lg) * LEVELS + lb;
        counts.set(key, (counts.get(key) || 0) + 1);
        const s = sums.get(key) || [0, 0, 0];
        s[0] += r; s[1] += g; s[2] += b;
        sums.set(key, s);
      }
      let bestKey = -1, bestCount = 0;
      counts.forEach((n, k) => { if (n > bestCount) { bestCount = n; bestKey = k; } });
      if (bestKey < 0 || bestCount <= 0) return null; // 取色失败回退默认色
      const s = sums.get(bestKey);
      let r = Math.round(s[0] / bestCount), g = Math.round(s[1] / bestCount), b = Math.round(s[2] / bestCount);
      // 过暗提亮: 亮度 <100 时按比例提亮(与 Python 版一致)
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < 100 && Math.max(r, g, b) > 0) {
        const f = 100 / Math.max(lum, 1);
        r = Math.min(255, Math.round(r * f)); g = Math.min(255, Math.round(g * f)); b = Math.min(255, Math.round(b * f));
      }
      // 提升饱和度: 偏离均值的部分放大 1.4 倍
      const avg = (r + g + b) / 3;
      const satBoost = (c) => Math.min(255, Math.max(0, Math.round(avg + (c - avg) * 1.4)));
      r = satBoost(r); g = satBoost(g); b = satBoost(b);
      return [r, g, b];
    } catch (e) {
      return null; // file:// 图片污染 canvas 等情况, 用默认色
    }
  }

  function applyCoverColor(rgb) {
    const root = document.documentElement;
    if (rgb) {
      root.style.setProperty('--cover-rgb', rgb.join(', '));
      root.style.setProperty('--cover-color', 'rgb(' + rgb.join(', ') + ')');
      document.body.classList.add('has-cover-color');
    } else {
      // 删除内联覆盖, 让 CSS :root 的默认蓝光接管, 不残留上一首歌的主色
      root.style.removeProperty('--cover-rgb');
      root.style.removeProperty('--cover-color');
      document.body.classList.remove('has-cover-color');
    }
  }

  function setCoverFromSystem(coverPath, opts = {}) {
    // 迷你态与展开态共用同一个封面元素, 由 CSS 状态类驱动几何连续变形
    // keepCache=true: 仅清空可见 DOM(暂停回闲时), 保留缓存供悬停/恢复播放还原
    const keepCache = !!opts.keepCache;
    const el = $('sharedCover');
    if (!el) return;
    el.classList.remove('has-image');
    let src = '';
    if (coverPath && /^https?:|^data:|^file:/.test(coverPath)) {
      src = coverPath;
    } else if (coverPath) {
      src = fileToUrl(coverPath);  // 本地路径 -> file URL
    }
    if (!src) {
      el.innerHTML = '<svg viewBox="0 0 24 24" class="cover-note"><path d="M9 18V5l10-2v13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="6" cy="18" r="3" fill="currentColor"/><circle cx="16" cy="16" r="3" fill="currentColor"/></svg>';
      applyCoverColor(null);
      if (!keepCache) { cachedCoverSrc = ''; cachedCoverRgb = null; }
      return;
    }
    cachedCoverSrc = src;
    cachedCoverRgb = null;
    el.innerHTML = '<img src="' + src + '" alt="cover" />';
    // 新封面立即继承当前旋转角度, 切歌/缩放开合都不跳相位
    const img = el.querySelector('img');
    if (img && spinAngle) img.style.transform = 'rotate(' + spinAngle.toFixed(2) + 'deg)';
    if (img) {
      const done = () => {
        el.classList.add('has-image');
        const rgb = extractCoverColor(img);
        applyCoverColor(rgb);
        cachedCoverRgb = rgb;
      };
      if (img.complete && img.naturalWidth) {
        setTimeout(done, 0);
      } else {
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', () => {
          applyCoverColor(null);
          if (!keepCache) { cachedCoverSrc = ''; cachedCoverRgb = null; }
        }, { once: true });
      }
    }
  }

  // 暂停回闲时后悬停展开: 用缓存还原最近曲目的封面/主色/标题, 并恢复 SMTC 接管
  // (此时系统会话仍在但处于 Paused, 点击播放按钮即可直接续播)
  function restoreCachedMusic() {
    if (!cachedMediaMeta || !cachedCoverSrc) return false;
    const el = $('sharedCover');
    if (el && !el.querySelector('img')) setCoverFromSystem(cachedCoverSrc, { keepCache: true });
    if (cachedCoverRgb) applyCoverColor(cachedCoverRgb);
    const m = cachedMediaMeta;
    $('musicTitle').textContent = m.title || '未在播放';
    $('musicArtist').textContent = (m.artist ? m.artist + ' · ' : '') + sourceLabel(m.source);
    $('timeTotal').textContent = formatTime(m.duration || 0);
    document.body.classList.add('system-music-mode');
    systemMode = true;
    systemMedia = m;
    systemPlaying = false;
    lastSystemTitle = m.title || '';
    API.reportMode && API.reportMode(true);
    resetPosAnchor(m.position || 0, false);
    loadLyricsFor({ title: m.title, artist: m.artist });
    syncLyric(estimatedPos());
    return true;
  }

  // 切歌过渡期保护: 播放器切歌瞬间 SMTC 常短暂进入 Stopped/Changing 或空标题,
  // 若立即按"关闭"处理会误回闲时并清掉封面。用延迟确认: 关闭信号需持续一段时间
  // 才真正退出系统接管, 期间若收到有效播放事件则取消。
  let mediaCloseTimer = null;
  const MEDIA_CLOSE_DELAY = 2200; // 毫秒, 大于切歌过渡帧的典型持续时间
  // 暂停后自动退出系统接管回闲时(清封面/主色/歌词/律动), 时长与开关可在设置中调整
  let pauseIdleTimer = null;
  let pauseIdleEnabled = true;
  let pauseIdleMs = 5000;

  // keepCoverCache=true 仅用于"暂停 5 秒自动回闲时"及悬停查看后移开:
  // SMTC 会话与曲目未变, 保留封面/主色缓存, 恢复播放或再次悬停时可直接还原。
  function exitSystemMedia(keepCoverCache) {
    clearTimeout(pauseIdleTimer); pauseIdleTimer = null;
    // 回闲时是系统行为而非用户主动收起: 清除收起标志, 否则再次播放时
    // onSystemMedia 会因 userCollapsed=true 拒绝自动展开为播放态。
    userCollapsed = false;
    hoverExpanded = false;
    if (!systemMode) {
      if (!keepCoverCache) { cachedCoverSrc = ''; cachedCoverRgb = null; cachedMediaMeta = null; }
      return;
    }
    systemMode = false;
    systemMedia = null;
    systemPlaying = false;
    stopBeat();
    API.reportMode && API.reportMode(false);
    clearLyrics();
    // 关键: 共享封面层在 idle 态虽被 CSS 隐藏, 但 DOM 里仍留着上一首的 img 与
    // --cover-rgb 主色。若不清空, 下次短暂无封面会话/过渡帧会闪出旧封面与旧光效。
    setCoverFromSystem('', { keepCache: !!keepCoverCache });
    if (!keepCoverCache) { cachedCoverSrc = ''; cachedCoverRgb = null; cachedMediaMeta = null; }
    document.body.classList.remove('system-music-mode');
    lastSystemTitle = '';
    resetPosAnchor(0, false);
    $('musicTitle').textContent = '未在播放';
    $('musicArtist').textContent = '等待系统媒体';
    // 迷你态也是音乐展示态: 关闭音乐软件时必须一起退回闲置态,
    // 否则会残留上一首的封面/歌词/律动条("展开状态依旧保持之前播放音乐")。
    if (currentState === State.MUSIC || currentState === State.MINI) setState(State.IDLE);
    else setState(currentState);
  }

  function onSystemMedia(evt) {
    const wasPlaying = systemPlaying;
    const isClosing = !evt || !evt.title || ['Closed', 'Stopped', 'Off'].includes(evt.status);
    // Off 是用户主动关闭音乐识别功能: 立即执行, 不走延迟
    if (evt && evt.status === 'Off') {
      clearTimeout(mediaCloseTimer); mediaCloseTimer = null;
      exitSystemMedia();
      return;
    }
    if (isClosing) {
      clearTimeout(pauseIdleTimer); pauseIdleTimer = null;
      // 延迟确认关闭: 切歌过渡帧(Stopped/空标题)通常在 1~2 秒内被下一首的有效事件覆盖
      if (!mediaCloseTimer && systemMode) {
        mediaCloseTimer = setTimeout(() => { mediaCloseTimer = null; exitSystemMedia(); }, MEDIA_CLOSE_DELAY);
      }
      return;
    }
    // 收到有效播放事件: 取消待确认的关闭, 保留当前会话(封面/歌词不被误清)
    if (mediaCloseTimer) { clearTimeout(mediaCloseTimer); mediaCloseTimer = null; }

    const wasSystem = systemMode;
    systemMedia = evt;
    systemPlaying = !!evt.playing;
    systemMode = true;
    API.reportMode && API.reportMode(true);
    lastMediaAliveTs = Date.now(); // 有效会话即视为存活, 刷新心跳
    // 播放中启动律动并取消暂停倒计时; 暂停归零并启动 5 秒回闲时倒计时。
    // 用 !pauseIdleTimer 防止暂停期间切歌/重复事件不断顺延计时。
    if (systemPlaying) {
      clearTimeout(pauseIdleTimer); pauseIdleTimer = null;
      startBeat();
    } else {
      stopBeat();
      if (pauseIdleEnabled && !pauseIdleTimer) {
        // 暂停回闲时保留封面缓存(曲目未变), 再次播放/悬停展开可还原
        pauseIdleTimer = setTimeout(() => { pauseIdleTimer = null; exitSystemMedia(true); }, pauseIdleMs);
      }
    }
    // 从暂停恢复播放: 解除此前(含暂停期间)的收起标志, 让灵动岛自动回到播放态
    if (systemPlaying && !wasPlaying) {
      userCollapsed = false;
      hoverExpanded = false;
    }
    const trackChanged = evt.title !== lastSystemTitle;
    // 切歌(标题变化): 记录新标题并加载歌词, 但不再重置收起标志 -> 切歌不会自动展开
    if (trackChanged) {
      lastSystemTitle = evt.title;
    }

    // 更新音乐态 UI
    $('musicTitle').textContent = evt.title || '未知曲目';
    $('musicArtist').textContent = (evt.artist ? evt.artist + ' · ' : '') + sourceLabel(evt.source);
    // 主进程只在封面版本变化时附带 coverData(data URL), 避免重复设置同一个
    // file:// URL 命中内存缓存; data URL 也不会污染 canvas, 主色提取能正常拿到。
    if (evt.coverData) {
      setCoverFromSystem(evt.coverData);
    } else if (evt.cover) {
      // 恢复播放同一首歌时 coverVersion 未变, 主进程不会重发 coverData;
      // 若此前暂停回闲时清空了封面 DOM, 则从渲染层缓存还原, 避免封面丢失。
      const coverEl = $('sharedCover');
      if (coverEl && !coverEl.querySelector('img') && cachedCoverSrc) {
        setCoverFromSystem(cachedCoverSrc, { keepCache: true });
        if (cachedCoverRgb) applyCoverColor(cachedCoverRgb);
      }
    } else {
      setCoverFromSystem('');
    }
    const dur = evt.duration || 0;
    const pos = evt.position || 0;
    cachedMediaMeta = { title: evt.title, artist: evt.artist, source: evt.source, duration: dur, position: pos };
    // 每次 media 事件都无条件重置本地推算锚点。
    // 不能在 pos 不变时跳过: SMTC/QQ音乐切歌或缓冲时 position 会短暂停滞(连续上报同一个值),
    // 此时 120ms ticker 仍按 (now-ts) 累加, 锚点不刷新就会越跑越远 —— 曾出现显示 2:40 而
    // 实际才 00:03。无条件重置后误差最多一个上报间隔(~0.5s), ticker 仍在间隔内平滑推进。
    resetPosAnchor(pos, systemPlaying);
    $('timeTotal').textContent = formatTime(dur);
    paintProgress();

    // 系统模式下隐藏本地专属控件(随机/循环/音量), 显示"系统媒体"标识
    document.body.classList.add('system-music-mode');

    // 切歌时加载新歌词; 首次接管也加载
    if (trackChanged || !wasSystem) {
      loadLyricsFor({ title: evt.title, artist: evt.artist });
    }
    // 同步歌词进度(用推算位置, 抵消上报延迟)
    syncLyric(estimatedPos());

    // 若当前是闲置态且用户未主动收起, 直接展开为音乐态显示曲目与歌词(不再用 toast 打断);
    // 其它态(通知/来电)不打断
    if ((currentState === State.IDLE || currentState === State.MINI) && !userCollapsed) setState(State.MUSIC);
    else setState(currentState); // 仅刷新 playing 样式和矩形
  }

  // ============================================================
  //  消息接收: 通知 / 来电
  // ============================================================
  const messageQueue = [];
  let messageBusy = false;
  let messageReturnState = null;  // 本轮消息到来前的状态(队列空时清空)
  let currentMsgTimer = null;     // 当前消息计时器(统一由它到期恢复, 避免双定时器竞态)
  let toastPrevState = null;      // toast 出现前的状态

  function getAppGlyph(app) {
    const name = String(app || '').trim();
    const map = {
      '微信': '💬', 'WeChat': '💬', 'QQ': '🐧', 'QQ音乐': '🎵', '短信': '✉️', '邮件': '📧',
      '系统': '⚙️', 'Windows': '⊞', '日历': '📅', '提醒': '⏰', '电话': '📞', '抖音': '🎵',
      '钉钉': '📌', '企业微信': '💼', 'GitHub': '🐙', '网易云音乐': '🎵', '酷狗音乐': '🎵',
      '支付宝': '💰', '淘宝': '🛒', 'Chrome': '🌐', 'Microsoft Edge': '🌐',
    };
    if (map[name]) return map[name];
    // 包含匹配: WinRT 的 display_name 可能带版本/后缀, 如 "QQ", "QQNT"
    const lower = name.toLowerCase();
    if (lower.includes('qq')) return '🐧';
    if (lower.includes('wechat') || name.includes('微信')) return '💬';
    if (lower.includes('chrome') || lower.includes('edge') || lower.includes('browser')) return '🌐';
    if (lower.includes('music') || name.includes('音乐')) return '🎵';
    return name ? name.charAt(0).toUpperCase() : '🔔';
  }

  function setNotifIcon(iconEl, icon, app) {
    if (icon) {
      const img = document.createElement('img');
      img.src = icon;
      img.onerror = () => { iconEl.textContent = getAppGlyph(app); };
      iconEl.innerHTML = '';
      iconEl.appendChild(img);
    } else {
      iconEl.textContent = getAppGlyph(app);
    }
  }

  function onIncomingMessage(msg) {
    messageQueue.push(msg);
    processMessageQueue();
  }

  function processMessageQueue() {
    if (messageBusy || !messageQueue.length) return;
    // 记录本轮消息到来前的状态; 队列连续出消息时不覆盖, 队列清空后才重置
    if (messageReturnState === null) {
      if (currentState === State.TOAST && toastPrevState) messageReturnState = toastPrevState;
      else if (currentState === State.NOTIFICATION || currentState === State.CALL) messageReturnState = returnState;
      else messageReturnState = currentState;
    }
    messageBusy = true;
    const msg = messageQueue.shift();

    const done = () => {
      messageBusy = false;
      if (!messageQueue.length) messageReturnState = null;
      processMessageQueue();
    };
    if (msg.type === 'call') {
      showCall(msg, done);
    } else {
      showNotification(msg, done);
    }
  }

  function showNotification(msg, done) {
    $('notifApp').textContent = msg.app;
    $('notifTitle').textContent = msg.title;
    $('notifBody').textContent = msg.body;
    const now = new Date();
    $('notifTime').textContent = now.getHours() + ':' + String(now.getMinutes()).padStart(2, '0');
    setNotifIcon($('notifIcon'), msg.icon, msg.app);

    // duration 传 0: 不让 setState 自带 stateTimer, 统一由下方 currentMsgTimer 到期立即恢复,
    // 避免两个定时器竞态导致恢复慢一拍或恢复后被覆盖。
    setState(State.NOTIFICATION, { temp: true, duration: 0, returnTo: returnTargetForMessage() });

    // 进度条动画
    const bar = $('notifProgress');
    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(1)';
    void bar.offsetWidth;
    bar.style.transition = 'transform ' + msg.duration + 'ms linear';
    bar.style.transform = 'scaleX(0)';

    clearTimeout(currentMsgTimer);
    currentMsgTimer = setTimeout(() => {
      currentMsgTimer = null;
      if (currentState === State.NOTIFICATION) setState(returnTargetForMessage());
      done();
    }, msg.duration);
  }

  // 恢复到消息接收前的状态; 若期间音乐已关闭, 音乐态需退回闲置态
  function returnTargetForMessage() {
    let target = messageReturnState || collapsedState();
    if ((target === State.MUSIC || target === State.MINI) && !hasMusic()) target = State.IDLE;
    return target;
  }

  function showCall(msg, done) {
    $('callName').textContent = msg.title || '来电';
    $('callSub').textContent = msg.body || '正在呼叫…';
    if (msg.icon) {
      const img = document.createElement('img');
      img.src = msg.icon;
      $('callAvatar').innerHTML = '';
      $('callAvatar').appendChild(img);
    } else {
      $('callAvatar').innerHTML = '<svg viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z" fill="currentColor"/></svg>';
    }
    setState(State.CALL, { temp: true, duration: 0 });

    // 来电铃声(用 Web Audio 生成简单节拍)
    startRingtone();

    const finish = () => {
      stopRingtone();
      if (currentMsgTimer) { clearTimeout(currentMsgTimer); currentMsgTimer = null; }
      if (currentState === State.CALL) setState(returnTargetForMessage());
      done();
    };
    // 先恢复消息前状态再 toast, 否则 toast 会把当前态改成 TOAST 导致 finish 跳过恢复
    $('btnDecline').onclick = () => { finish(); toast('已拒接'); };
    $('btnAccept').onclick = () => { finish(); toast('已接听'); };
    currentMsgTimer = setTimeout(finish, 20000); // 20 秒无人接听
  }

  $('notifClose').addEventListener('click', () => {
    clearTimeout(currentMsgTimer);
    currentMsgTimer = null;
    setState(returnTargetForMessage());
    messageBusy = false;
    if (!messageQueue.length) messageReturnState = null;
    processMessageQueue();
  });

  // ---------- 来电铃声 ----------
  let ringCtx = null, ringTimer = null;
  function startRingtone() {
    try {
      ringCtx = ringCtx || new (window.AudioContext || window.webkitAudioContext)();
      let step = 0;
      const ring = () => {
        if (!ringCtx) return;
        const o = ringCtx.createOscillator();
        const g = ringCtx.createGain();
        o.connect(g); g.connect(ringCtx.destination);
        o.frequency.value = step % 2 === 0 ? 660 : 880;
        g.gain.setValueAtTime(0.0001, ringCtx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.12, ringCtx.currentTime + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ringCtx.currentTime + 0.35);
        o.start(); o.stop(ringCtx.currentTime + 0.36);
        step++;
      };
      ring();
      ringTimer = setInterval(ring, 700);
    } catch (e) { /* 忽略音频错误 */ }
  }
  function stopRingtone() {
    clearInterval(ringTimer);
    ringTimer = null;
  }

  // ---------- 轻提示 ----------
  let toastTimer = null;
  function toast(text) {
    // 消息展示期间不被轻提示打断(否则通知/来电会被 TOAST 覆盖)
    if (messageBusy) return;
    const prev = currentState;
    toastPrevState = prev === State.TOAST ? toastPrevState : prev;
    $('toastText').textContent = text;
    setState(State.TOAST);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      // 回到 toast 前的状态; 若期间音乐已关闭则回闲置态
      let target = toastPrevState || collapsedState();
      if ((target === State.MUSIC || target === State.MINI) && !hasMusic()) target = State.IDLE;
      toastPrevState = null;
      setState(target);
    }, 1800);
  }

  // ---------- 测试面板 ----------
  $('btnSendTest').addEventListener('click', () => {
    onIncomingMessage({
      id: Date.now(),
      app: $('tApp').value || '通知',
      title: $('tTitle').value || '标题',
      body: $('tBody').value || '',
      icon: '',
      duration: Number($('tDuration').value) || 5000,
      type: $('tType').value,
    });
    closePanel('testPanel');
  });
  $('btnCloseTest').addEventListener('click', () => closePanel('testPanel'));

  // ============ 面板开关 ============
  function togglePanel(id) {
    const el = $(id);
    const willOpen = !el.classList.contains('open');
    closeAllPanels();
    if (willOpen) el.classList.add('open');
  }
  function closePanel(id) { $(id).classList.remove('open'); }
  function closeAllPanels() {
    const tp = $('testPanel');
    if (tp) tp.classList.remove('open');
  }

  // ============ 点击闲置岛展开 ============
  island.addEventListener('click', (e) => {
    // 拖拽刚结束的松手不算点击
    if (Date.now() < suppressClickUntil) return;
    // 若点击的是交互控件, 不处理
    if (e.target.closest('button, input, .progress-track, .pl-item, .panel')) return;
    if (currentState === State.IDLE || currentState === State.MINI) {
      userCollapsed = false; // 用户主动展开, 恢复自动接管
      if (!systemMode) restoreCachedMusic(); // 暂停回闲时后手动点开也还原封面/曲目
      setState(State.MUSIC);
    }
  });

  // ============ 窗口拖拽 ============
  // 彻底修复"缩小态向右拖自动向右跑":
  //  旧实现用渲染层 e.screenX + 异步 getPosition 计算绝对位置, 窗口移动会反过来改变
  //  渲染层坐标采样, 形成正反馈(越拖越往右), 且 IPC 等待期间 draggingWindow 仍为 false,
  //  岛会因 hover 在 300<->720 间切换(居中定位导致左边缘跳动 210px)。
  //  新实现: pointerdown 同步锁定 draggingWindow 并冻结状态/停止自动收缩; 位置交给主进程
  //  用 screen.getCursorScreenPoint() 采样真实光标基准计算, 渲染层只发 begin/move/end 信号。
  (function setupDrag() {
    let dragging = false;
    let dragMoved = false;
    let frozenGeometry = null;

    // 岛体在 960px 窗口内居中(left:50% + translateX(-50%))。
    // 若按下时正处于 300<->720 的宽度过渡中, 即使状态不再变化, 宽度继续动画也会让左边缘自己横移,
    // 视觉上就是"按住展开态拖拽仍向右跑"。按下瞬间把当前计算尺寸写成内联样式冻结,
    // 松手后移除内联样式, CSS 再从冻结值平滑过渡到目标状态, 不影响正常展开/收缩动画。
    function freezeGeometry() {
      const ir = island.getBoundingClientRect();
      const ar = aura ? aura.getBoundingClientRect() : null;
      const cs = getComputedStyle(island);
      frozenGeometry = { island: { w: ir.width, h: ir.height }, aura: ar ? { w: ar.width, h: ar.height } : null };
      // 同时冻结圆角与 transition: 避免按下瞬间若有未结束的宽度过渡继续推进,
      // 以及松手后残留过渡让岛体在恢复态尺寸前先回到中间态。
      island.style.transition = 'none';
      island.style.width = ir.width + 'px';
      island.style.height = ir.height + 'px';
      island.style.borderRadius = cs.borderRadius;
      if (aura && ar) {
        aura.style.transition = 'none';
        aura.style.width = ar.width + 'px';
        aura.style.height = ar.height + 'px';
        aura.style.borderRadius = getComputedStyle(aura).borderRadius;
      }
    }
    function restoreGeometry() {
      if (!frozenGeometry) return;
      island.style.transition = '';
      island.style.width = '';
      island.style.height = '';
      island.style.borderRadius = '';
      if (aura) {
        aura.style.transition = '';
        aura.style.width = '';
        aura.style.height = '';
        aura.style.borderRadius = '';
      }
      frozenGeometry = null;
    }

    island.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button, input, .progress-track, .pl-item, .panel')) return;
      if (e.button !== 0) return;
      if (islandLocked) return; // 固定模式: 不接受拖拽
      e.preventDefault();
      dragging = true;
      dragMoved = false;
      // 同步锁定: 立即阻止 hover 展开/收缩与穿透切换, 杜绝拖拽期间的状态跳变
      draggingWindow = true;
      clearTimeout(hoverLeaveTimer);
      clearAutoCollapse();
      freezeGeometry();
      // 指针捕获: 鼠标移出窗口也能收到 move/up, 避免穿透时丢失 mouseup 导致拖拽卡死
      try { if (island.setPointerCapture) island.setPointerCapture(e.pointerId); } catch (err) {}
      if (API.dragBegin) API.dragBegin();
    });

    window.addEventListener('pointermove', () => {
      if (!dragging) return;
      dragMoved = true;
      // 只发信号; 具体位置由主进程按真实光标采样, 不受窗口移动影响
      if (API.dragMove) API.dragMove();
    }, { passive: true });

    function endDrag() {
      if (!dragging) return;
      dragging = false;
      draggingWindow = false;
      if (API.dragEnd) API.dragEnd();
      restoreGeometry();
      // 拖拽后短暂抑制 click 与 hover 收缩:
      //  岛体居中于 960px 窗口, 展开态 720px -> 迷你态 300px 时左边缘会右移 210px。
      //  松手瞬间若立刻按 hover leave 收缩, 看起来就是"向右跑"。给一个缓冲窗口,
      //  让鼠标真正移开后才收缩, 衔接更稳。
      if (dragMoved) {
        suppressClickUntil = Date.now() + 450;
        suppressHoverUntil = Date.now() + 450;
      }
      dragMoved = false;
    }
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
    // 注意: 不绑定 document.masic/ mouseleave -> endDrag。
    // 快速拖动时窗口会短暂滞后于光标, 光标落到窗口外触发 mouseleave,
    // 若据此结束拖拽, draggingWindow 变 false -> hover-leave 收缩 -> 岛体右移("向右跑")。
    // 指针捕获已保证 pointerup 可靠到达, 无需靠 mouseleave 兜底。
  })();

  // ============ 鼠标穿透 + 悬停检测 ============
  // 灵动岛/面板外让点击穿透; 同时更新悬停状态(悬停时暂停自动收缩)。
  // 注意: 窗口处于鼠标穿透时收不到 mouseleave, 因此统一用 document 的 mousemove 判断,
  // 并在穿透切换为 true 时明确把悬停状态清零。
  (function setupMousePassThrough() {
    // 穿透态下仍可点击的交互控件: 音乐按钮/进度条/通知关闭/来电按钮/面板。
    // 鼠标落在这些控件上时临时取消穿透, 移开立即恢复穿透。
    const CTRL_SEL = '.music-controls button, .progress-track, .notif-close, .call-actions button, .panel';
    // 用 e.target 判断鼠标是否落在岛/面板上。窗口穿透(forward)时 mousemove 仍会转发到渲染进程,
    // 因此即使 ignoring=true 也能感知鼠标进入岛区域 —— 这是 hover 展开能触发的前提。
    let lastMouseX = 0, lastMouseY = 0;
    document.addEventListener('mousemove', (e) => {
      lastMouseX = e.clientX; lastMouseY = e.clientY;
      // 拖拽期间强制保持"非穿透", 否则指针捕获/持续拖拽会异常(向右跑的根因之一)
      if (draggingWindow) {
        applyMouseIgnore(false);
        return;
      }
      // 固定模式: 整窗鼠标穿透, 点击直接落到下层应用;
      // 仅当鼠标落在音乐控制等交互控件上时临时取消穿透, 让按钮/进度条可点。
      // 开启 lockHoverExpand 时, 穿透态下仍用转发的 mousemove 检测悬停展开/收起。
      if (islandLocked) {
        if (lockHoverExpand && hoverExpandEnabled) {
          const overIsland = !!e.target.closest('#island');
          const overInteractive = !!e.target.closest('#island, .panel');
          if (overInteractive && !islandHovered) {
            islandHovered = true;
            onHoverEnter();
          } else if (!overIsland && islandHovered) {
            islandHovered = false;
            onHoverLeave();
          }
        } else if (islandHovered) {
          islandHovered = false;
          onHoverLeave();
        }
        const overControl = !!e.target.closest(CTRL_SEL);
        applyMouseIgnore(!overControl);
        return;
      }
      const overIsland = !!e.target.closest('#island');
      const overInteractive = !!e.target.closest('#island, .panel');

      // 悬停边沿检测: 进入岛 -> 展开; 离开岛 -> 收缩。
      // 用 overInteractive(true) 作为"进入"判据(含面板), 用严格的 overIsland(false) 作为"离开"判据,
      // 避免鼠标移到面板上时误判为离开而把岛收起。
      if (overInteractive && !islandHovered) {
        islandHovered = true;
        onHoverEnter();
      } else if (!overIsland && islandHovered) {
        islandHovered = false;
        onHoverLeave();
      }

      applyMouseIgnore(!overInteractive);
    });
    // 点击控件后控件可能因状态切换而消失(如通知关闭、展开态收缩), 延迟按当前命中元素刷新穿透
    document.addEventListener('click', () => {
      if (!islandLocked || draggingWindow) return;
      setTimeout(() => {
        if (!islandLocked || draggingWindow) return;
        const el = document.elementFromPoint(lastMouseX, lastMouseY);
        applyMouseIgnore(!(el && el.closest && el.closest(CTRL_SEL)));
      }, 60);
    });
    // 鼠标离开窗口: 穿透态下收不到 mouseleave, 但在非穿透(刚点完控件)时能收到, 及时恢复穿透
    document.addEventListener('mouseleave', () => {
      if (!islandLocked || draggingWindow) return;
      if (islandHovered) { islandHovered = false; onHoverLeave(); }
      applyMouseIgnore(true);
    });
  })();

  // ============ 监听主进程消息 ============
  if (API.onMessage) {
    API.onMessage((msg) => onIncomingMessage(msg));
  }

  // 系统音乐 (SMTC)
  if (API.onSystemMedia) {
    API.onSystemMedia((evt) => onSystemMedia(evt));
  }

  // 真实音频律动 (WASAPI 环回)
  if (API.onAudioBeat) {
    API.onAudioBeat((evt) => onAudioBeat(evt));
  }

  // 媒体会话存活心跳: 刷新时间戳
  if (API.onMediaAlive) {
    API.onMediaAlive(() => { lastMediaAliveTs = Date.now(); });
  }
  // 心跳看门狗: 音乐软件关闭后会话残留旧元数据, 不会再有心跳/媒体事件,
  // 超时则强制退出系统接管并退回闲置态, 避免"展开状态依旧保持之前播放音乐"。
  setInterval(() => {
    if (!systemMode || !lastMediaAliveTs) return;
    if (Date.now() - lastMediaAliveTs > MEDIA_ALIVE_TIMEOUT) {
      onSystemMedia({ title: '', status: 'Closed' });
    }
  }, 1000);

  // 自动收缩开关(托盘)
  if (API.onAutoCollapseChange) {
    API.onAutoCollapseChange(({ enabled }) => {
      autoCollapseEnabled = !!enabled;
      if (autoCollapseEnabled && currentState === State.MUSIC) scheduleAutoCollapse();
      else if (!autoCollapseEnabled) clearAutoCollapse();
    });
  }

  // 悬停展开开关(托盘)
  if (API.onHoverExpandChange) {
    API.onHoverExpandChange(({ enabled }) => {
      hoverExpandEnabled = !!enabled;
      if (!hoverExpandEnabled) {
        // 关掉悬停展开时, 若正处于悬停展开态则收起
        clearTimeout(hoverLeaveTimer);
        if (hoverExpanded && currentState === State.MUSIC) {
          hoverExpanded = false;
          userCollapsed = true;
          clearAutoCollapse();
          setState(collapsedState());
        }
      }
    });
  }

  // ===== 设置窗口统一下发(功能开关 / 外观 / 固定) =====
  if (API.onSettingsChanged) {
    API.onSettingsChanged((s) => {
      if (!s) return;
      const f = s.features || {};
      const a = s.appearance || {};
      const b = s.behavior || {};
      // 功能开关
      if (typeof f.autoCollapse === 'boolean') {
        autoCollapseEnabled = f.autoCollapse;
        if (autoCollapseEnabled && currentState === State.MUSIC) scheduleAutoCollapse();
        else if (!autoCollapseEnabled) clearAutoCollapse();
      }
      if (typeof f.hoverExpand === 'boolean') {
        hoverExpandEnabled = f.hoverExpand;
        if (!hoverExpandEnabled) {
          clearTimeout(hoverLeaveTimer);
          if (hoverExpanded && currentState === State.MUSIC) {
            hoverExpanded = false;
            userCollapsed = true;
            clearAutoCollapse();
            setState(collapsedState());
          }
        }
      }
      // 自动收起时长
      if (isFinite(b.autoCollapseMs) && b.autoCollapseMs >= 500) {
        AUTO_COLLAPSE_MS = Number(b.autoCollapseMs);
      }
      // 暂停回闲时: 开关与时长
      if (typeof b.pauseIdleEnabled === 'boolean') {
        pauseIdleEnabled = b.pauseIdleEnabled;
        if (!pauseIdleEnabled) { clearTimeout(pauseIdleTimer); pauseIdleTimer = null; }
      }
      if (isFinite(b.pauseIdleMs) && b.pauseIdleMs >= 500) {
        pauseIdleMs = Number(b.pauseIdleMs);
      }
      // 固定穿透态下是否允许悬停展开
      if (typeof b.lockHoverExpand === 'boolean') {
        lockHoverExpand = b.lockHoverExpand;
        if (!lockHoverExpand && islandLocked) {
          // 关闭穿透悬停展开: 立即收起由悬停触发的展开态
          clearTimeout(hoverLeaveTimer);
          if (islandHovered) islandHovered = false;
          if (hoverExpanded && currentState === State.MUSIC) {
            hoverExpanded = false;
            userCollapsed = true;
            clearAutoCollapse();
            setState(collapsedState());
          }
        }
      }
      // 固定位置: 不允许拖动 + 整窗鼠标穿透(点击穿透到下层应用)
      if (typeof b.locked === 'boolean') {
        islandLocked = b.locked;
        island.classList.toggle('locked', islandLocked);
        if (islandLocked) {
          // 固定瞬间: 仅在不允许穿透悬停展开时清除展开态;
          // 允许时保留当前展开态, 由后续 mousemove 自然接管。
          if (!lockHoverExpand || !hoverExpandEnabled) {
            clearTimeout(hoverLeaveTimer);
            if (hoverExpanded && currentState === State.MUSIC) {
              hoverExpanded = false;
              userCollapsed = true;
              clearAutoCollapse();
              setState(collapsedState());
            }
            if (islandHovered) islandHovered = false;
          }
          applyMouseIgnore(true);
        } else {
          // 解除固定: 恢复鼠标交互, 由 mousemove 按实际位置接管
          applyMouseIgnore(false);
        }
      }
      // 歌词显示方式: wrap=整句双行 / split=按词切分逐段推进
      if (a.lyricMode === 'wrap' || a.lyricMode === 'split') {
        const modeChanged = a.lyricMode !== lyricMode;
        lyricMode = a.lyricMode;
        document.body.classList.toggle('lyric-wrap-mode', lyricMode === 'wrap');
        if (modeChanged) {
          lyricLines = pickLyricSource();
          lyricIndex = -2; // 强制重渲染当前句, 切换动画与几何同步
          if (systemMode) syncLyric(estimatedPos());
        }
      }
      // 光效强度 / 面积: 写入 CSS 变量, 由样式表乘到所有光晕上
      const root = document.documentElement;
      const intensity = isFinite(a.glowStrength) ? a.glowStrength : 1;
      const scale = isFinite(a.glowArea) ? a.glowArea : 1;
      root.style.setProperty('--glow-intensity', String(intensity));
      root.style.setProperty('--glow-scale', String(scale));
    });
  }

  // 点击桌面/岛外 -> 收起; 若临时态(通知/来电)则先结束它
  if (API.onOutsideClick) {
    API.onOutsideClick(() => {
      // 拖拽期间的鼠标事件是"按下岛体开始拖", 不是点击桌面; 忽略以免收缩导致岛体右移
      if (draggingWindow || Date.now() < suppressHoverUntil) return;
      // 固定态: 整窗鼠标穿透, 点击落到下层应用; 不应因此收起被固定的灵动岛
      if (islandLocked) return;
      if (currentState === State.CALL) {
        // 来电不因点击外部而消失(需明确接听/拒接)
        return;
      }
      closeAllPanels();
      if (currentState === State.MUSIC || currentState === State.NOTIFICATION || currentState === State.TOAST) {
        clearTimeout(stateTimer);
        userCollapsed = true; // 阻止系统媒体轮询再次自动展开
        setState(collapsedState());
      }
    });
  }

  // 窗口尺寸/状态变化时重新报告矩形 (如展开动画进行中)
  island.addEventListener('transitionend', reportRect);
  window.addEventListener('resize', reportRect);

  // ============ 快捷键 ============
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && (currentState === State.MUSIC)) { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowRight') nextTrack();
    if (e.code === 'ArrowLeft') prevTrack();
    if (e.code === 'Escape') { closeAllPanels(); if (currentState === State.MUSIC) setState(collapsedState()); }
  });

  // 初始进入闲置态
  setState(State.IDLE);

  // 暴露给测试用
  window.__island = { setState, onIncomingMessage, toast, onSystemMedia };
})();
