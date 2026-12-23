/* ============================================================
   灵动岛设置窗口逻辑
   - 液态玻璃导航栏: 弹簧物理 + 鼠标跟随 + Q弹形变 (参考实现方法文档)
   - 设置项读写: preload.islandAPI -> 主进程 settings.json 持久化
   ============================================================ */
(function () {
  'use strict';
  const API = window.islandAPI || {};
  const $ = (s, root) => (root || document).querySelector(s);
  const $$ = (s, root) => Array.from((root || document).querySelectorAll(s));

  // ==================== 液态玻璃导航栏 ====================
  // 弹簧参数: Q弹程度 0~100 映射。所有玻璃组件共用这一套参数(视觉统一)。
  function springParams() {
    const raw = currentSettings.appearance.bounce;
    const n = Number(raw);
    const b = (Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 65) / 100;
    return {
      stiffness: 170 + b * 300,
      damping: 23 - b * 15,
      stretch: 0.03 + b * 0.13,
      pop: 1 + b * 0.30,
    };
  }

  const nav = $('#nav');
  const glider = nav && nav.querySelector('.nav-glider');
  const navSpring = { x: 0, v: 0, target: 0, width: 0, raf: 0, last: 0, ready: false };

  function springFrame(now) {
    if (!glider || !nav) { navSpring.raf = 0; return; }
    const p = springParams();
    const dt = navSpring.last ? Math.min((now - navSpring.last) / 1000, 0.032) : 0.016;
    navSpring.last = now;

    const dx = navSpring.target - navSpring.x;
    const accel = p.stiffness * dx - p.damping * navSpring.v;
    navSpring.v += accel * dt;
    navSpring.x += navSpring.v * dt;

    // 边界约束: 药丸不冲出导航栏, 撞边衰减反弹
    const maxX = Math.max(0, nav.clientWidth - navSpring.width);
    if (navSpring.x < 0) { navSpring.x = 0; navSpring.v *= -0.35; }
    else if (navSpring.x > maxX) { navSpring.x = maxX; navSpring.v *= -0.35; }

    // 收敛吸附, 避免无限微抖
    if (Math.abs(dx) < 0.15 && Math.abs(navSpring.v) < 0.6) {
      navSpring.x = navSpring.target; navSpring.v = 0;
    }

    // Q弹形变: 速度驱动横向拉伸 / 纵向挤压, 靠边收紧防越界
    let wobble = Math.max(-1, Math.min(1, navSpring.v / 900)) * p.stretch;
    if (wobble > 0 && navSpring.width > 0) {
      const byLeft = (2 * navSpring.x) / navSpring.width;
      const byRight = (2 * (nav.clientWidth - navSpring.x - navSpring.width)) / navSpring.width;
      wobble = Math.min(wobble, Math.max(0, Math.min(byLeft, byRight)));
    }
    glider.style.setProperty('--gx', navSpring.x.toFixed(1) + 'px');
    glider.style.setProperty('--gs', (1 + wobble).toFixed(3));
    glider.style.setProperty('--gsy', (1 - wobble * 0.55).toFixed(3));

    if (navSpring.x === navSpring.target && navSpring.v === 0) {
      navSpring.raf = 0; navSpring.last = 0; return;
    }
    navSpring.raf = requestAnimationFrame(springFrame);
  }
  function kickSpring() {
    if (nav && !navSpring.raf) { navSpring.last = 0; navSpring.raf = requestAnimationFrame(springFrame); }
  }
  function updateNavGlider() {
    if (!nav || !glider) return;
    const active = nav.querySelector('.nav-item.active');
    if (!active) return;
    navSpring.width = active.offsetWidth;
    glider.style.width = active.offsetWidth + 'px';
    navSpring.target = active.offsetLeft;
    if (!navSpring.ready) {
      navSpring.ready = true;
      navSpring.x = navSpring.target; navSpring.v = 0;
      glider.style.setProperty('--gx', navSpring.x + 'px');
    } else if (!nav.classList.contains('is-hovering')) {
      kickSpring();
    }
    glider.style.opacity = '1';
  }

  function setupNavHover() {
    if (!nav || !glider) return;
    let target = null;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    function nearest(px) {
      let best = null, bestD = Infinity;
      nav.querySelectorAll('.nav-item').forEach((it) => {
        const d = Math.abs(it.offsetLeft + it.offsetWidth / 2 - px);
        if (d < bestD) { bestD = d; best = it; }
      });
      return best;
    }
    function paint(px, clientX) {
      const w = navSpring.width || parseFloat(glider.style.width) || 64;
      navSpring.target = clamp(px - w / 2, 0, Math.max(0, nav.clientWidth - w));
      kickSpring();
      const it = nearest(px);
      if (it !== target) {
        if (target) { target.classList.remove('drag-over'); target.style.removeProperty('--label-x'); }
        target = it;
        if (target) target.classList.add('drag-over');
      }
      if (target) {
        const center = target.offsetLeft + target.offsetWidth / 2;
        const leftRoom = target.offsetLeft + 4;
        const rightRoom = nav.clientWidth - (target.offsetLeft + target.offsetWidth) + 4;
        const lx = clamp((px - center) * 0.16, -8, 8);
        target.style.setProperty('--label-x', clamp(lx, -leftRoom, rightRoom).toFixed(1) + 'px');
        // 文字放大倍数跟随 Q弹程度
        target.style.setProperty('--nav-pop', springParams().pop.toFixed(3));
      }
      const r = nav.getBoundingClientRect();
      nav.style.setProperty('--mx', clamp((px / r.width) * 100, 0, 100).toFixed(1) + '%');
      nav.style.setProperty('--my', '50%');
      if (clientX != null) {
        glider.style.setProperty('--mx', clamp(((clientX - r.left - navSpring.x) / w) * 100, 0, 100).toFixed(1) + '%');
        glider.style.setProperty('--my', '50%');
      }
    }
    nav.addEventListener('pointerenter', (e) => {
      nav.classList.add('is-hovering');
      const r = nav.getBoundingClientRect();
      paint(e.clientX - r.left, e.clientX);
    });
    nav.addEventListener('pointermove', (e) => {
      const r = nav.getBoundingClientRect();
      paint(e.clientX - r.left, e.clientX);
    }, { passive: true });
    nav.addEventListener('pointerleave', () => {
      nav.classList.remove('is-hovering');
      if (target) { target.classList.remove('drag-over'); target.style.removeProperty('--label-x'); target = null; }
      if (glider) { glider.style.setProperty('--gs', '1'); glider.style.setProperty('--gsy', '1'); }
      updateNavGlider();
    });
  }

  // 页面切换
  function switchPage(page) {
    $$('.page').forEach((p) => p.classList.toggle('active', p.dataset.page === page));
    $$('.nav-item').forEach((it) => it.classList.toggle('active', it.dataset.page === page));
    updateNavGlider();
  }
  $$('.nav-item').forEach((it) => {
    it.addEventListener('click', () => switchPage(it.dataset.page));
  });

  // ==================== 设置项读写 ====================
  // 预设主题色: 用于主进程无该字段时的兜底, 与 settings.html 的色点保持一致
  const DEFAULT_THEME_COLOR = '#0a84ff';
  let currentSettings = {
    features: { media: true, notifications: true, outsideClick: true, hoverExpand: true, autoCollapse: true, autoLaunch: false },
    appearance: { glowStrength: 0.3, glowArea: 0.5, bounce: 50, themeColor: DEFAULT_THEME_COLOR, lyricMode: 'wrap' },
    behavior: { locked: true, lockHoverExpand: true, autoCollapseMs: 3000, pauseIdleEnabled: true, pauseIdleMs: 5000 },
  };

  // 把主题色应用到 CSS 变量(设置窗口实时生效); 同时标记激活的预设色点
  function applyThemeColor(color) {
    const c = /^#[0-9a-fA-F]{6}$/.test(color || '') ? color : DEFAULT_THEME_COLOR;
    document.documentElement.style.setProperty('--accent', c);
    $$('.color-dot').forEach((d) => d.classList.toggle('active', d.dataset.color.toLowerCase() === c.toLowerCase()));
    const picker = $('[data-setting="appearance.themeColor"]');
    if (picker && picker.value.toLowerCase() !== c.toLowerCase()) picker.value = c;
  }

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), obj);
  }
  function setPath(obj, path, value) {
    const keys = path.split('.');
    let o = obj;
    for (let i = 0; i < keys.length - 1; i++) { o = o[keys[i]]; }
    o[keys[keys.length - 1]] = value;
  }
  function fmtBadge(path, value) {
    if (path === 'appearance.glowStrength' || path === 'appearance.glowArea') {
      return Math.round(Number(value) * 100) + '%';
    }
    if (path === 'behavior.autoCollapseMs') return String(value);
    return String(value);
  }
  function refreshRangeFill(input) {
    const min = Number(input.min), max = Number(input.max), val = Number(input.value);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--fill', pct.toFixed(1) + '%');
  }
  function fillControls(s) {
    $$('[data-setting]').forEach((el) => {
      const path = el.dataset.setting;
      const value = getPath(s, path);
      if (value === undefined) return;
      if (el.type === 'checkbox') el.checked = !!value;
      else if (el.type === 'radio') el.checked = (el.value === value);
      else if (el.type === 'color') el.value = value;
      else {
        el.value = value;
        refreshRangeFill(el);
        $$('[data-value-for="' + path + '"]').forEach((b) => { b.textContent = fmtBadge(path, value); });
      }
    });
    // 注入导航栏 Q弹程度 -> CSS 变量
    document.documentElement.style.setProperty('--nav-bounce', s.appearance.bounce);
    // 注入主题色 -> CSS 变量
    applyThemeColor(s.appearance && s.appearance.themeColor);
  }

  // 控件变更 -> 保存(带防抖, 滑块拖动时聚合)
  let saveTimer = null;
  function commit(patch) {
    if (API.setSettings) API.setSettings(patch);
  }

  // 开机自启警告: 确认后才真正开启, 取消则保持关闭
  function showAutoLaunchModal(onConfirm) {
    const mask = $('#autoLaunchModal');
    const yes = $('#alConfirm');
    const no = $('#alCancel');
    if (!mask || !yes || !no) { if (onConfirm) onConfirm(); return; }
    const cleanup = () => {
      mask.classList.remove('show');
      mask.setAttribute('aria-hidden', 'true');
      yes.removeEventListener('click', onYes);
      no.removeEventListener('click', onNo);
      mask.removeEventListener('click', onMask);
      document.removeEventListener('keydown', onKey);
    };
    const onYes = () => { cleanup(); if (onConfirm) onConfirm(); };
    const onNo = () => { cleanup(); };
    const onMask = (e) => { if (e.target === mask) onNo(); };
    const onKey = (e) => { if (e.key === 'Escape') onNo(); };
    yes.addEventListener('click', onYes);
    no.addEventListener('click', onNo);
    mask.addEventListener('click', onMask);
    document.addEventListener('keydown', onKey);
    mask.classList.add('show');
    mask.setAttribute('aria-hidden', 'false');
  }

  $$('[data-setting]').forEach((el) => {
    const path = el.dataset.setting;
    if (el.type === 'checkbox') {
      el.addEventListener('change', () => {
        // 开机自启: 开启前弹警告确认, 取消则回滚开关
        if (path === 'features.autoLaunch' && el.checked) {
          el.checked = false; // 先回滚, 等确认
          showAutoLaunchModal(() => {
            el.checked = true;
            setPath(currentSettings, path, true);
            commit({ features: currentSettings.features });
            toast('开机自启已开启');
          });
          return;
        }
        setPath(currentSettings, path, el.checked);
        const group = path.split('.')[0];
        commit({ [group]: currentSettings[group] });
        toast(path === 'features.autoLaunch' ? '开机自启已关闭' : (el.checked ? '已开启' : '已关闭'));
      });
    } else if (el.type === 'radio') {
      el.addEventListener('change', () => {
        if (!el.checked) return;
        setPath(currentSettings, path, el.value);
        const group = path.split('.')[0];
        commit({ [group]: currentSettings[group] });
        toast(el.value === 'wrap' ? '长歌词双行显示' : '长歌词按词切分');
      });
    } else if (el.type === 'color') {
      const handler = () => {
        setPath(currentSettings, path, el.value);
        applyThemeColor(el.value);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          const group = path.split('.')[0];
          commit({ [group]: currentSettings[group] });
        }, 120);
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    } else {
      const handler = () => {
        const value = Number(el.value);
        setPath(currentSettings, path, value);
        refreshRangeFill(el);
        $$('[data-value-for="' + path + '"]').forEach((b) => { b.textContent = fmtBadge(path, value); });
        if (path === 'appearance.bounce') document.documentElement.style.setProperty('--nav-bounce', value);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          const group = path.split('.')[0];
          commit({ [group]: currentSettings[group] });
        }, 120);
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    }
  });

  // ==================== 预设色点 ====================
  $$('.color-dot').forEach((dot) => {
    dot.addEventListener('click', () => {
      const c = dot.dataset.color;
      setPath(currentSettings, 'appearance.themeColor', c);
      applyThemeColor(c);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => commit({ appearance: currentSettings.appearance }), 120);
      toast('主题色已更换');
    });
  });

  // ==================== 动作按钮 ====================
  function toast(msg) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 1600);
  }
  $$('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      switch (action) {
        case 'show':
          if (API.recenterIsland) API.recenterIsland();
          toast('已显示灵动岛');
          break;
        case 'recenter':
          if (API.recenterIsland) API.recenterIsland();
          toast('已归位到顶部中央');
          break;
        case 'test':
          if (API.testNotification) API.testNotification();
          toast('测试通知已发送');
          break;
        case 'reload':
          if (API.reloadIsland) API.reloadIsland();
          toast('灵动岛已重新加载');
          break;
        case 'devtools':
          if (API.toggleDevTools) API.toggleDevTools();
          toast('开发者工具已打开');
          break;
        case 'reset':
          if (API.resetSettings) API.resetSettings();
          toast('已恢复默认设置');
          break;
        case 'quit':
          if (API.quit) API.quit();
          break;
      }
    });
  });

  // 标题栏按钮
  const btnClose = $('#btnClose');
  const btnMin = $('#btnMin');
  if (btnClose) btnClose.addEventListener('click', () => API.closeSettings && API.closeSettings());
  if (btnMin) btnMin.addEventListener('click', () => {
    // 无边框窗口最小化由 IPC 处理; 若未提供则忽略
    if (API.minimizeSettings) API.minimizeSettings();
  });

  // ==================== 主进程回填 ====================
  if (API.onSettingsState) {
    API.onSettingsState((s) => {
      if (!s) return;
      currentSettings = JSON.parse(JSON.stringify(s));
      fillControls(currentSettings);
    });
  }

  // ==================== 初始化 ====================
  async function init() {
    try {
      if (API.getSettings) {
        const s = await API.getSettings();
        if (s) { currentSettings = s; fillControls(s); }
      }
    } catch (e) {}
    setupNavHover();
    // 等布局稳定后对齐滑杆
    requestAnimationFrame(() => requestAnimationFrame(updateNavGlider));
    window.addEventListener('resize', updateNavGlider);
  }
  init();
})();
