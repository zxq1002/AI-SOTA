// 前台交互：主题切换、分享卡片、目录、阅读进度、代码复制、Mermaid 渲染与放大
(function () {
  'use strict';
  var root = document.documentElement;
  var ASSET_V = (document.currentScript && document.currentScript.src.split('?v=')[1]) || '1';

  // ---------- 主题 ----------
  function currentTheme() { return root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; }
  function applyTheme(t, persist) {
    root.setAttribute('data-theme', t);
    if (persist) { try { localStorage.setItem('theme', t); } catch (e) {} }
    document.dispatchEvent(new CustomEvent('themechange', { detail: t }));
  }
  document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
    btn.addEventListener('click', function () { applyTheme(currentTheme() === 'dark' ? 'light' : 'dark', true); });
  });
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onSys = function (e) {
      var stored = null;
      try { stored = localStorage.getItem('theme'); } catch (err) {}
      if (!stored) applyTheme(e.matches ? 'dark' : 'light', false);
    };
    if (mq.addEventListener) mq.addEventListener('change', onSys); else if (mq.addListener) mq.addListener(onSys);
  }

  // ---------- 中英对照显示模式：双语对照 / 仅中文 / 仅英文，选择记忆在本地 ----------
  var biProse = document.querySelector('.prose[data-bi-mode]');
  var biSwitch = document.querySelector('[data-bi-switch]');
  if (biProse && biSwitch) {
    var setBiMode = function (mode, persist) {
      if (!/^(all|zh|en)$/.test(mode)) mode = 'all';
      biProse.setAttribute('data-bi-mode', mode);
      biSwitch.querySelectorAll('[data-bi-mode-btn]').forEach(function (b) {
        b.setAttribute('aria-pressed', b.getAttribute('data-bi-mode-btn') === mode ? 'true' : 'false');
      });
      if (persist) { try { localStorage.setItem('bi-mode', mode); } catch (e) {} }
    };
    biSwitch.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-bi-mode-btn]');
      if (btn) setBiMode(btn.getAttribute('data-bi-mode-btn'), true);
    });
    var savedBiMode = null;
    try { savedBiMode = localStorage.getItem('bi-mode'); } catch (err) {}
    if (savedBiMode) setBiMode(savedBiMode, false);
  }

  // ---------- 分类说明提示：悬停/聚焦由 CSS 处理；触屏点按 ⓘ 切换；自动避开屏幕边缘 ----------
  // 窄屏的分类行横向滚动，其中的说明卡片固定定位：跟在触发项下方，下方放不下时移到上方
  function placeFixedTip(tip, anchor) {
    var b = anchor.getBoundingClientRect();
    var h = tip.offsetHeight;
    var bar = document.querySelector('.topbar');
    var min = bar ? bar.getBoundingClientRect().height + 8 : 12;
    var top = b.bottom + 10 + h > window.innerHeight - 12 ? b.top - 10 - h : b.bottom + 10;
    tip.style.setProperty('--tip-top', Math.round(Math.max(top, min)) + 'px');
  }
  function placeTip(wrap) {
    var tip = wrap.querySelector('.tip');
    if (!tip) return;
    tip.style.setProperty('--dx', '0px');
    // 有“说明”按钮时以按钮为基准；首页分类项没有按钮，以分类项自身为基准
    var anchor = wrap.querySelector('.tip-btn') || wrap;
    // 记下触发项此刻在视口里的位置：滚动后位置变了，说明就不再对着它（见 tipMoved）
    var b = anchor.getBoundingClientRect();
    wrap.tipAnchor = { top: b.top, left: b.left };
    if (getComputedStyle(tip).position === 'fixed') placeFixedTip(tip, anchor);
    var r = tip.getBoundingClientRect();
    var dx = 0;
    if (r.right > window.innerWidth - 12) dx = window.innerWidth - 12 - r.right;
    if (r.left + dx < 12) dx = 12 - r.left;
    tip.style.setProperty('--dx', Math.round(dx) + 'px');
  }
  // 收起点开的说明：点按后按钮仍保有焦点（触屏上还留着悬停态），只移除 open 挡不住 :focus-within 与 :hover，
  // 须一并标记 closed，并把说明里的焦点移走
  function dismissTip(w) {
    w.classList.remove('open');
    w.classList.add('closed');
    if (w.contains(document.activeElement)) document.activeElement.blur();
  }
  // 说明此刻是否显示着：点开的，或靠悬停、焦点显示且没有被收起（closed）的
  function tipIsShown(w) {
    if (w.classList.contains('open')) return true;
    return !w.classList.contains('closed') && (w.matches(':hover') || w.matches(':focus-within'));
  }
  // 触发项在视口里的位置变过了（页面或分类行滚动过），说明不再对着它
  function tipMoved(w) {
    if (!w.tipAnchor) return true;
    var anchor = w.querySelector('.tip-btn') || w;
    var b = anchor.getBoundingClientRect();
    return Math.abs(b.top - w.tipAnchor.top) > 0.5 || Math.abs(b.left - w.tipAnchor.left) > 0.5;
  }
  // 收起一条显示中的说明。Escape 与滚动对所有显示中的说明生效：点开的彻底收起；
  // 只靠焦点或悬停显示的只标记 closed，焦点与指针留在原处，等它们再次进入（focusin、指针移开后移回）或点按时才重新显示
  function hideTip(w) {
    if (w.classList.contains('open')) dismissTip(w);
    else w.classList.add('closed');
  }
  function closeTips(except) {
    document.querySelectorAll('.tip-wrap.open').forEach(function (w) { if (w !== except) hideTip(w); });
  }
  document.querySelectorAll('.tip-wrap').forEach(function (w) {
    w.addEventListener('mouseenter', function () { placeTip(w); });
    // 焦点移进来时清掉 closed：按 Escape 收起后，Tab 回来时说明随焦点重新显示。
    // 浏览器会为了让刚获得焦点的按钮露出而滚动（Chromium 先滚动后派发 focusin，WebKit、Gecko 相反）：下一帧再对一次位，
    // 位置和基准都按滚动后的算；在那之前到达的 scroll 事件不收起它（tipPlacing，见下面的滚动处理）
    w.addEventListener('focusin', function () {
      w.classList.remove('closed');
      placeTip(w);
      if (window.requestAnimationFrame) {
        w.tipPlacing = true;
        window.requestAnimationFrame(function () { w.tipPlacing = false; placeTip(w); });
      }
    });
  });
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('.tip-btn');
    if (btn) {
      var w = btn.closest('.tip-wrap');
      closeTips(w);
      w.classList.remove('closed');
      placeTip(w);
      w.classList.toggle('open');
      if (!w.classList.contains('open')) dismissTip(w);
      return;
    }
    // 点页面其他位置：同样彻底收起，触屏上点别处不一定会移走按钮的焦点与悬停态
    if (!e.target.closest('.tip')) closeTips(null);
  });
  document.addEventListener('mouseover', function (e) {
    var w = e.target.closest && e.target.closest('.tip-wrap.closed');
    if (w) return;
    // 焦点还在里面的不动：它靠焦点显示，清掉 closed 会立刻重新弹出
    document.querySelectorAll('.tip-wrap.closed').forEach(function (x) { if (!x.contains(document.activeElement)) x.classList.remove('closed'); });
  });
  // Escape：显示中的说明全部收起，无论它是点开的、靠焦点显示的还是靠悬停显示的
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('.tip-wrap').forEach(function (w) { if (tipIsShown(w)) hideTip(w); });
  });
  // 页面或分类行滚动后，说明不再对着它的图标，随手收起。焦点刚进来时浏览器为露出按钮而滚动的那一次不算：
  // 有的浏览器先派发 focusin 后滚动，这次滚动的 scroll 事件会赶在下一帧的对位之前到达
  document.addEventListener('scroll', function () {
    document.querySelectorAll('.tip-wrap').forEach(function (w) { if (tipIsShown(w) && tipMoved(w) && !w.tipPlacing) hideTip(w); });
  }, true);

  // ---------- 版本切换 ----------
  var verSel = document.querySelector('[data-version-select]');
  if (verSel) verSel.addEventListener('change', function () {
    var value = String(verSel.value || '');
    // 版本选项只应是本站报告路径，禁止 javascript:/data: 或跨站跳转
    if (!value.startsWith('/r/') || value.startsWith('//') || value.indexOf('\\') !== -1) return;
    try {
      var target = new URL(value, location.href);
      if (target.origin === location.origin && (target.protocol === 'http:' || target.protocol === 'https:')) {
        location.assign(target.href);
      }
    } catch (e) {}
  });

  // ---------- 复制到剪贴板：非安全上下文（如 http 本地预览）回退到 execCommand ----------
  function copyText(text, btn, label) {
    var done = function () { btn.textContent = '已复制'; setTimeout(function () { btn.textContent = label; }, 1500); };
    var fail = function () { btn.textContent = '复制失败'; };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, fail);
      return;
    }
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { fail(); }
    document.body.removeChild(ta);
  }

  // ---------- 分享卡片 ----------
  var sharePop = document.querySelector('[data-share-pop]');
  if (sharePop) {
    var shareUrl = sharePop.querySelector('[data-share-url]');
    var shareCopy = sharePop.querySelector('[data-share-copy]');
    // 站点未配置 PUBLIC_URL 时页面只给出站内路径，按当前站点补全
    if (shareUrl.value.charAt(0) === '/') shareUrl.value = location.origin + shareUrl.value;
    shareCopy.hidden = false;
    shareCopy.addEventListener('click', function () { copyText(shareUrl.value, shareCopy, '复制链接'); });
    shareUrl.addEventListener('focus', function () { shareUrl.select(); });
    // 不支持原生 popover 的旧浏览器：由按钮切换显示，Esc 或点卡片外关闭
    if (!Object.prototype.hasOwnProperty.call(HTMLElement.prototype, 'popover')) {
      document.addEventListener('click', function (e) {
        var t = e.target.closest && e.target.closest('[popovertarget="share-pop"]');
        if (t) { sharePop.classList.toggle('open', t.getAttribute('popovertargetaction') !== 'hide' && !sharePop.classList.contains('open')); return; }
        if (!sharePop.contains(e.target)) sharePop.classList.remove('open');
      });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') sharePop.classList.remove('open'); });
    }
  }

  // ---------- 窄屏分类行横向滚动提示与当前项可见 ----------
  var segBars = Array.prototype.slice.call(document.querySelectorAll('.seg'));
  function syncSegFade(seg) {
    var overflow = seg.scrollWidth > seg.clientWidth + 2;
    if (overflow && seg.scrollLeft > 2) seg.setAttribute('data-fade-left', '');
    else seg.removeAttribute('data-fade-left');
    if (overflow && seg.scrollLeft + seg.clientWidth < seg.scrollWidth - 2) seg.setAttribute('data-fade-right', '');
    else seg.removeAttribute('data-fade-right');
  }
  if (segBars.length) {
    segBars.forEach(function (seg) {
      seg.addEventListener('scroll', function () { syncSegFade(seg); }, { passive: true });
      var active = seg.querySelector('a[aria-current="true"]');
      if (active && seg.scrollWidth > seg.clientWidth + 2 && seg.getBoundingClientRect && active.getBoundingClientRect) {
        var sr = seg.getBoundingClientRect();
        var ar = active.getBoundingClientRect();
        if (ar.right > sr.right - 4) seg.scrollLeft += Math.ceil(ar.right - sr.right + 12);
        else if (ar.left < sr.left + 4) seg.scrollLeft -= Math.ceil(sr.left - ar.left + 12);
      }
      syncSegFade(seg);
    });
    window.addEventListener('resize', function () { segBars.forEach(syncSegFade); });
  }

  var prose = document.querySelector('[data-prose]');
  if (!prose) return;

  // ---------- 阅读布局与目录 ----------
  var reading = document.querySelector('[data-reading-layout]');
  var panel = document.getElementById('toc-panel');
  var fab = document.querySelector('[data-toc-open]');
  var tocToggle = document.querySelector('[data-toc-toggle]');
  var wideToggles = document.querySelectorAll('[data-reading-wide]');
  var scrim = document.querySelector('[data-scrim]');
  var topbar = document.querySelector('.topbar');
  var narrow = window.matchMedia('(max-width: 1099.98px)');
  var box = panel && panel.querySelector('.toc-scroll');
  var grip = document.querySelector('[data-toc-resize]');
  var allBtn = document.querySelector('[data-toc-all]');
  var links = Array.prototype.slice.call(document.querySelectorAll('[data-toc-link]'));
  var targets = links.map(function (a) { return document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1))); });
  var groups = panel ? Array.prototype.slice.call(panel.querySelectorAll('.toc-group')) : [];
  var userOpen = new Set();
  var allOpen = false;
  var collapsed = false;
  var tocWidth = 250;
  var readingTop = 80;
  var drawerOpener = null;
  var lastActive = null;
  var lastGroup = null;
  var ticking = false;
  var bar = document.querySelector('[data-progress]');
  var pctEl = document.querySelector('[data-read-pct]');
  var pctBar = document.querySelector('[data-read-bar]');
  var anchorNodes = Array.prototype.slice.call(prose.querySelectorAll('h1,h2,h3,h4,h5,p,tr,pre,figure'));
  function remember(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) {} }
  function stored(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  // 窄屏：文档头（含“打开目录”按钮）还在视口内时，不显示悬浮的目录按钮，首屏不遮挡正文；
  // 滚过文档头后按钮才出现。样式只在窄屏生效；脚本接管（toc-ready）之前样式先不显示按钮，
  // 慢网络下不会先闪现再消失。无法观察文档头（没有 IntersectionObserver）时按钮保持常显
  if (fab) {
    var docHead = document.querySelector('.doc-head');
    document.body.classList.add('toc-ready');
    if (docHead && 'IntersectionObserver' in window) {
      var barHeight = topbar ? Math.round(topbar.getBoundingClientRect().height) : 64;
      // 接管之初先按“文档头在视口内”处理，随后以观察结果为准
      document.body.classList.add('doc-head-inview');
      new IntersectionObserver(function (entries) {
        document.body.classList.toggle('doc-head-inview', entries[entries.length - 1].isIntersecting);
      }, { rootMargin: '-' + barHeight + 'px 0px 0px 0px' }).observe(docHead);
    }
  }
  function clampWidth(w) { return Math.max(200, Math.min(360, w)); }
  // 保留当前可见段落或表格行的位置，减少换行重排造成的阅读跳动。
  function preservePosition(change) {
    var anchor = null;
    if (prose.getBoundingClientRect().top < readingTop) {
      for (var i = 0; i < anchorNodes.length; i++) {
        if (anchorNodes[i].getBoundingClientRect().bottom > readingTop + 8) { anchor = anchorNodes[i]; break; }
      }
    }
    var oldTop = anchor && anchor.getBoundingClientRect().top;
    change();
    if (anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - oldTop);
    scheduleMeasure();
    queueScroll();
  }
  function syncControls() {
    var expanded = narrow.matches ? !!(panel && panel.classList.contains('open')) : !collapsed;
    if (tocToggle) {
      tocToggle.textContent = narrow.matches ? '打开目录' : collapsed ? '展开目录' : '收起目录';
      tocToggle.setAttribute('aria-expanded', String(expanded));
    }
    if (fab) fab.setAttribute('aria-expanded', String(expanded));
    if (panel) panel.inert = narrow.matches && !expanded;
  }
  function setCollapsed(value) {
    collapsed = value;
    preservePosition(function () { reading.classList.toggle('toc-hidden', value); });
    remember('reportTocCollapsed', value ? '1' : '0');
    syncControls();
  }
  function setWidth(value) {
    tocWidth = clampWidth(value);
    preservePosition(function () { reading.style.setProperty('--toc-width', tocWidth + 'px'); });
    if (grip) grip.setAttribute('aria-valuenow', String(tocWidth));
  }
  function visibleLink(a) {
    if (!box || !a) return;
    var ar = a.getBoundingClientRect(), br = box.getBoundingClientRect();
    if (ar.top < br.top + 8 || ar.bottom > br.bottom - 8) box.scrollTop += ar.top - br.top - box.clientHeight / 3;
  }
  function openToc(opener) {
    if (!panel) return;
    if (!narrow.matches) { setCollapsed(false); return; }
    drawerOpener = opener;
    panel.inert = false;
    panel.classList.add('open');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    scrim.hidden = false;
    root.style.overflowY = 'hidden';
    syncControls();
    var active = panel.querySelector('a.active') || panel.querySelector('a');
    visibleLink(active);
    requestAnimationFrame(function () {
      if (active && panel.classList.contains('open')) active.focus({ preventScroll: true });
    });
  }
  function closeToc(returnFocus) {
    if (!panel || !panel.classList.contains('open')) return;
    panel.classList.remove('open');
    panel.removeAttribute('role');
    panel.removeAttribute('aria-modal');
    scrim.hidden = true;
    root.style.overflowY = '';
    syncControls();
    if (returnFocus && drawerOpener) drawerOpener.focus({ preventScroll: true });
  }
  if (fab) fab.addEventListener('click', function () { openToc(fab); });
  if (tocToggle) tocToggle.addEventListener('click', function () {
    if (narrow.matches) openToc(tocToggle); else setCollapsed(!collapsed);
  });
  if (scrim) scrim.addEventListener('click', function () { closeToc(true); });
  document.querySelectorAll('[data-toc-close]').forEach(function (b) { b.addEventListener('click', function () { closeToc(true); }); });
  document.querySelectorAll('[data-toc-hide]').forEach(function (b) { b.addEventListener('click', function () {
    setCollapsed(true); if (fab) fab.focus({ preventScroll: true });
  }); });
  function syncWideControls() {
    var wide = reading.classList.contains('wide');
    wideToggles.forEach(function (b) {
      b.setAttribute('aria-pressed', String(wide));
      b.textContent = wide ? '切换标准阅读' : '切换宽幅阅读';
    });
  }
  wideToggles.forEach(function (b) { b.addEventListener('click', function () {
    preservePosition(function () { reading.classList.toggle('wide'); });
    syncWideControls();
    remember('reportReadWide', reading.classList.contains('wide') ? '1' : '0');
  }); });
  function expandGroup(group, expanded) {
    if (!group) return;
    var children = group.querySelector('.toc-children'), btn = group.querySelector('[data-toc-branch]');
    if (children) children.hidden = !expanded;
    if (btn) btn.setAttribute('aria-expanded', String(expanded));
  }
  groups.forEach(function (g) {
    var btn = g.querySelector('[data-toc-branch]');
    expandGroup(g, false);
    if (btn) {
      btn.hidden = false;
      btn.addEventListener('click', function () {
        var expanded = btn.getAttribute('aria-expanded') !== 'true';
        expandGroup(g, expanded);
        if (expanded) userOpen.add(g); else userOpen.delete(g);
        scheduleMeasure();
      });
    }
  });
  if (allBtn) allBtn.hidden = !panel.querySelector('.toc-children');
  if (allBtn) allBtn.addEventListener('click', function () {
    allOpen = !allOpen; userOpen.clear();
    groups.forEach(function (g) { expandGroup(g, allOpen || g === lastGroup); });
    allBtn.textContent = allOpen ? '收起子章节' : '展开全部';
    allBtn.setAttribute('aria-pressed', String(allOpen));
    scheduleMeasure();
  });
  if (panel) panel.addEventListener('click', function (e) {
    var a = e.target.closest('[data-toc-link]');
    if (a) {
      expandGroup(a.closest('.toc-group'), true);
      if (narrow.matches) closeToc(false);
    }
  });
  if (panel) panel.addEventListener('transitionend', function (e) {
    if (e.target === panel && e.propertyName === 'transform' && panel.classList.contains('open')) {
      var active = panel.querySelector('a.active') || panel.querySelector('a');
      if (active && !panel.contains(document.activeElement)) active.focus({ preventScroll: true });
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeToc(true); closeLightbox(); }
    if (e.key === 'Tab' && panel && narrow.matches && panel.classList.contains('open')) {
      var items = Array.prototype.slice.call(panel.querySelectorAll('button,a[href]')).filter(function (x) { return x.getClientRects().length && !x.hidden; });
      var first = items[0], last = items[items.length - 1];
      if (!panel.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  // 分隔线支持拖动、方向键与 Home；双击恢复默认宽度。
  if (grip) {
    var drag = null, dragFrame = 0, nextWidth = 250;
    function applyDrag() { dragFrame = 0; setWidth(nextWidth); }
    function finishDrag(e) {
      if (!drag) return;
      if (dragFrame) { cancelAnimationFrame(dragFrame); applyDrag(); }
      if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
      drag = null; document.body.classList.remove('toc-resizing');
      remember('reportTocWidth', tocWidth);
    }
    grip.hidden = false;
    grip.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || narrow.matches) return;
      e.preventDefault(); drag = { x: e.clientX, width: tocWidth }; nextWidth = tocWidth;
      grip.setPointerCapture(e.pointerId); document.body.classList.add('toc-resizing');
    });
    grip.addEventListener('pointermove', function (e) {
      if (!drag) return;
      nextWidth = clampWidth(drag.width + e.clientX - drag.x);
      if (!dragFrame) dragFrame = requestAnimationFrame(applyDrag);
    });
    grip.addEventListener('pointerup', finishDrag);
    grip.addEventListener('pointercancel', finishDrag);
    grip.addEventListener('lostpointercapture', function () { drag = null; document.body.classList.remove('toc-resizing'); });
    grip.addEventListener('keydown', function (e) {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
      e.preventDefault(); setWidth(e.key === 'Home' ? 250 : tocWidth + (e.key === 'ArrowRight' ? 10 : -10));
      remember('reportTocWidth', tocWidth);
    });
    grip.addEventListener('dblclick', function () { setWidth(250); remember('reportTocWidth', tocWidth); });
  }
  document.querySelectorAll('[data-toc-reset]').forEach(function (b) { b.addEventListener('click', function () { setWidth(250); remember('reportTocWidth', tocWidth); }); });

  // 短序号列收紧；仅在表格确实溢出时显示横向滚动说明。
  var tableHints = [];
  prose.querySelectorAll('.table-wrap').forEach(function (wrap) {
    var table = wrap.querySelector('table');
    if (!table) return;
    table.querySelectorAll('thead th').forEach(function (th, index) {
      if (!/^(#|序号|编号)$/.test(th.textContent.trim())) return;
      var cells = Array.prototype.map.call(table.rows, function (row) { return row.cells[index]; }).filter(Boolean);
      if (cells.every(function (cell) { return cell.textContent.trim().length <= 8; })) cells.forEach(function (cell) { cell.classList.add('compact-col'); });
    });
    var hint = document.createElement('p'); hint.className = 'table-scroll-hint'; hint.textContent = '表格可左右滚动'; hint.hidden = true;
    wrap.before(hint); tableHints.push({ wrap: wrap, hint: hint });
  });
  var measureFrame = 0;
  function scheduleMeasure() {
    if (!measureFrame) measureFrame = requestAnimationFrame(measureReading);
  }
  function measureReading() {
    measureFrame = 0;
    readingTop = (topbar ? topbar.getBoundingClientRect().height : 64) + 16;
    root.style.setProperty('--reading-top', readingTop + 'px');
    // 仅保留标题上的 scroll-margin，避免与根 scroll-padding 重复偏移。
    root.style.scrollPaddingTop = '0px';
    if (panel) {
      reading.style.setProperty('--toc-max-height', Math.max(0, Math.min(reading.querySelector('.doc-main').getBoundingClientRect().height, window.innerHeight - readingTop - 16)) + 'px');
      var hint = panel.querySelector('[data-toc-overflow]');
      hint.hidden = true;
      hint.hidden = box.scrollHeight <= box.clientHeight + 2;
    }
    tableHints.forEach(function (x) { x.hint.hidden = x.wrap.scrollWidth <= x.wrap.clientWidth + 2; });
    queueScroll();
  }
  function queueScroll() { if (!ticking) { ticking = true; requestAnimationFrame(onScroll); } }
  function onScroll() {
    ticking = false;
    var idx = -1;
    for (var i = 0; i < targets.length; i++) {
      if (targets[i] && targets[i].getBoundingClientRect().top <= readingTop + 2) idx = i; else if (targets[i]) break;
    }
    var link = idx >= 0 ? links[idx] : null;
    if (link !== lastActive) {
      if (lastActive) { lastActive.classList.remove('active'); lastActive.removeAttribute('aria-current'); }
      if (link) {
        link.classList.add('active'); link.setAttribute('aria-current', 'location');
        var group = link.closest('.toc-group');
        if (group !== lastGroup) {
          if (!allOpen && !userOpen.has(lastGroup)) expandGroup(lastGroup, false);
          expandGroup(group, true); lastGroup = group; scheduleMeasure();
        }
        if (!narrow.matches || panel.classList.contains('open')) visibleLink(link);
      }
      lastActive = link;
    }
    var rect = prose.getBoundingClientRect();
    var total = rect.height - (window.innerHeight - readingTop);
    var p = total > 0 ? Math.min(1, Math.max(0, (readingTop - rect.top) / total)) : rect.top <= readingTop ? 1 : 0;
    if (bar) bar.style.transform = 'scaleX(' + p.toFixed(4) + ')';
    if (pctEl) pctEl.textContent = Math.round(p * 100) + '%';
    if (pctBar) pctBar.style.width = (p * 100).toFixed(1) + '%';
  }
  var savedWidth = Number(stored('reportTocWidth'));
  if (Number.isFinite(savedWidth) && savedWidth >= 200 && savedWidth <= 360) tocWidth = savedWidth;
  reading.style.setProperty('--toc-width', tocWidth + 'px');
  if (grip) grip.setAttribute('aria-valuenow', String(tocWidth));
  collapsed = stored('reportTocCollapsed') === '1'; reading.classList.toggle('toc-hidden', collapsed);
  var wide = stored('reportReadWide') === '1'; reading.classList.toggle('wide', wide);
  syncWideControls();
  document.querySelectorAll('.reading-tools,.toc-tools').forEach(function (e) { e.hidden = false; });
  syncControls(); measureReading(); onScroll();
  window.addEventListener('scroll', queueScroll, { passive: true });
  window.addEventListener('resize', function () { if (!narrow.matches) closeToc(false); syncControls(); scheduleMeasure(); });
  if (window.ResizeObserver) {
    var readingObserver = new ResizeObserver(scheduleMeasure);
    readingObserver.observe(prose); if (topbar) readingObserver.observe(topbar);
  }

  // ---------- 代码复制 ----------
  prose.querySelectorAll('pre.code').forEach(function (pre) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = '复制';
    btn.addEventListener('click', function () { copyText(pre.querySelector('code').innerText, btn, '复制'); });
    pre.appendChild(btn);
  });

  // ---------- Mermaid：进入视口附近才渲染，主题切换时重绘 ----------
  var figures = Array.prototype.slice.call(prose.querySelectorAll('figure.diagram'));
  var mermaidReady = null;
  var seq = 0;

  function cssVar(name) { return getComputedStyle(root).getPropertyValue(name).trim(); }
  function mermaidConfig() {
    var dark = currentTheme() === 'dark';
    return {
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      darkMode: dark,
      fontFamily: cssVar('--font-sans'),
      flowchart: { htmlLabels: true, useMaxWidth: true },
      sequence: { useMaxWidth: true },
      themeVariables: {
        darkMode: dark,
        background: cssVar('--surface'),
        primaryColor: cssVar('--accent-soft'),
        primaryBorderColor: cssVar('--accent'),
        primaryTextColor: cssVar('--ink'),
        secondaryColor: cssVar('--amber-soft'),
        secondaryBorderColor: cssVar('--amber'),
        secondaryTextColor: cssVar('--ink'),
        tertiaryColor: cssVar('--surface-2'),
        tertiaryBorderColor: cssVar('--line-strong'),
        tertiaryTextColor: cssVar('--ink'),
        lineColor: cssVar('--muted'),
        textColor: cssVar('--ink'),
        mainBkg: cssVar('--accent-soft'),
        nodeBorder: cssVar('--accent'),
        clusterBkg: cssVar('--surface-2'),
        clusterBorder: cssVar('--line-strong'),
        titleColor: cssVar('--ink'),
        edgeLabelBackground: cssVar('--surface'),
        noteBkgColor: cssVar('--amber-soft'),
        noteBorderColor: cssVar('--amber'),
        noteTextColor: cssVar('--ink'),
        actorBkg: cssVar('--accent-soft'),
        actorBorder: cssVar('--accent'),
        actorTextColor: cssVar('--ink'),
        signalColor: cssVar('--ink-2'),
        signalTextColor: cssVar('--ink'),
        labelBoxBkgColor: cssVar('--surface-2'),
        labelTextColor: cssVar('--ink'),
        fontSize: '14px'
      }
    };
  }

  function loadMermaid() {
    if (mermaidReady) return mermaidReady;
    mermaidReady = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '/static/vendor/mermaid.min.js?v=' + ASSET_V;
      s.onload = function () { window.mermaid ? resolve(window.mermaid) : reject(new Error('mermaid 未加载')); };
      s.onerror = function () { reject(new Error('图表组件加载失败')); };
      document.head.appendChild(s);
    });
    return mermaidReady;
  }

  function renderFigure(fig) {
    var src = fig.querySelector('pre.mermaid-src');
    if (!src) return Promise.resolve();
    fig.dataset.state = 'rendering';
    return loadMermaid().then(function (mermaid) {
      mermaid.initialize(mermaidConfig());
      var id = 'mmd-' + (++seq);
      return mermaid.render(id, src.textContent).then(function (out) {
        var holder = fig.querySelector('.mermaid-out');
        if (!holder) {
          holder = document.createElement('div');
          holder.className = 'mermaid-out';
          fig.appendChild(holder);
          var zoom = document.createElement('button');
          zoom.type = 'button';
          zoom.className = 'icon-btn diagram-zoom';
          zoom.setAttribute('aria-label', '放大查看图表');
          zoom.title = '放大查看';
          zoom.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
          zoom.addEventListener('click', function () { openLightbox(fig); });
          fig.appendChild(zoom);
        }
        holder.innerHTML = out.svg;
        var svgEl = holder.querySelector('svg');
        if (svgEl) { fitDiagram(fig, svgEl); if (currentTheme() === 'dark') fixContrast(svgEl); }
        var err = fig.querySelector('.diagram-error');
        if (err) err.remove();
        fig.classList.add('rendered');
        fig.dataset.state = 'done';
      });
    }).catch(function (e) {
      var stray = document.getElementById('d' + 'mmd-' + seq);
      if (stray) stray.remove();
      fig.dataset.state = 'error';
      if (!fig.querySelector('.diagram-error')) {
        var p = document.createElement('div');
        p.className = 'diagram-error';
        p.textContent = '图表无法渲染，以下为源码：' + (e && e.message ? e.message.split('\n')[0] : '');
        fig.insertBefore(p, fig.firstChild);
      }
    });
  }

  // 宽图不再整体缩小到栏宽（字会过小），保留至少 80% 原始宽度并允许横向滚动
  function fitDiagram(fig, svg) {
    // 窄屏按栏宽缩放显示全貌，细节通过右上角放大查看
    if (window.innerWidth < 720) return;
    var vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    var w = vb.length === 4 ? vb[2] : 0;
    var avail = fig.clientWidth - 34;
    if (w && avail > 0 && w > avail * 1.15) {
      svg.style.maxWidth = 'none';
      svg.setAttribute('width', String(Math.round(Math.max(avail, w * 0.8))));
      fig.classList.add('wide');
    }
  }

  // 暗色主题下，报告自带浅色填充（style fill:#fdd 等）的节点改用深色文字，保证可读
  var colorCtx = document.createElement('canvas').getContext('2d');
  function luminance(color) {
    if (!color || color === 'none') return 0;
    colorCtx.fillStyle = '#000';
    colorCtx.fillStyle = color;
    var v = colorCtx.fillStyle;
    var r, g, b;
    if (v[0] === '#') { r = parseInt(v.substr(1, 2), 16); g = parseInt(v.substr(3, 2), 16); b = parseInt(v.substr(5, 2), 16); }
    else { var m = v.match(/[\d.]+/g); if (!m) return 0; r = +m[0]; g = +m[1]; b = +m[2]; if (m[3] !== undefined && +m[3] < 0.5) return 0; }
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  function fixContrast(svg) {
    svg.querySelectorAll('g.node, g.cluster, g.note, rect.note').forEach(function (g) {
      var shape = g.matches('rect') ? g : g.querySelector('rect[style*="fill"], polygon[style*="fill"], circle[style*="fill"], path[style*="fill"], ellipse[style*="fill"]');
      if (!shape) return;
      var fill = shape.style.fill || shape.getAttribute('fill');
      if (luminance(fill) < 0.6) return;
      var host = g.matches('rect') ? g.parentNode : g;
      host.querySelectorAll('.nodeLabel, .cluster-label, foreignObject div, foreignObject span, foreignObject p').forEach(function (el) { el.style.setProperty('color', '#1c2530', 'important'); });
      host.querySelectorAll('text, tspan').forEach(function (el) { el.style.setProperty('fill', '#1c2530', 'important'); });
    });
  }

  // 串行渲染，避免并发调用 mermaid.render 相互干扰
  var queue = Promise.resolve();
  function enqueue(fig) { queue = queue.then(function () { return renderFigure(fig); }); }

  if (figures.length) {
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) { io.unobserve(en.target); enqueue(en.target); }
        });
      }, { rootMargin: '800px 0px' });
      figures.forEach(function (f) { io.observe(f); });
    } else {
      figures.forEach(enqueue);
    }
    document.addEventListener('themechange', function () {
      figures.forEach(function (f) { if (f.dataset.state === 'done') enqueue(f); });
    });
  }

  // ---------- 图表放大 ----------
  var lb = document.querySelector('[data-lightbox]');
  var lbBody = document.querySelector('[data-lightbox-body]');
  var scale = 1;
  var baseW = 0;
  var lastFocus = null;
  function setScale(s) {
    var svg = lbBody.querySelector('svg');
    if (!svg) return;
    scale = Math.min(6, Math.max(0.25, s));
    svg.style.width = Math.round(baseW * scale) + 'px';
    svg.style.height = 'auto';
  }
  function fitScale() {
    var avail = lbBody.clientWidth - 48;
    return baseW > 0 ? Math.min(1.6, Math.max(0.25, avail / baseW)) : 1;
  }
  function openLightbox(fig) {
    var svg = fig.querySelector('.mermaid-out svg');
    if (!svg || !lb) return;
    lastFocus = document.activeElement;
    var clone = svg.cloneNode(true);
    clone.removeAttribute('width');
    clone.style.maxWidth = 'none';
    var vb = (clone.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    baseW = vb.length === 4 && vb[2] > 0 ? vb[2] : svg.getBoundingClientRect().width;
    lbBody.innerHTML = '';
    lbBody.appendChild(clone);
    lb.hidden = false;
    document.body.style.overflow = 'hidden';
    setScale(fitScale());
    var closeBtn = lb.querySelector('[data-lightbox-close]');
    if (closeBtn) closeBtn.focus();
  }
  function closeLightbox() {
    if (!lb || lb.hidden) return;
    lb.hidden = true;
    lbBody.innerHTML = '';
    document.body.style.overflow = '';
    if (lastFocus) lastFocus.focus();
  }
  if (lb) {
    lb.querySelector('[data-lightbox-close]').addEventListener('click', closeLightbox);
    lb.querySelectorAll('[data-zoom]').forEach(function (b) {
      b.addEventListener('click', function () {
        var z = b.getAttribute('data-zoom');
        if (z === 'in') setScale(scale * 1.25);
        else if (z === 'out') setScale(scale / 1.25);
        else setScale(fitScale());
      });
    });
  }
})();

// 议题申请：说明字数（按字符计，与服务端一致）
(function () {
  document.querySelectorAll('textarea[data-counter]').forEach(function (ta) {
    var out = document.getElementById(ta.getAttribute('data-counter'));
    if (!out) return;
    var update = function () { out.textContent = Array.from(ta.value).length; };
    ta.addEventListener('input', update);
    update();
  });
})();

// 公开内容页访问次数：默认隐藏占位，加载后异步请求同源只读接口；任何失败静默保持隐藏
(function () {
  var nodes = document.querySelectorAll('[data-page-views]');
  if (!nodes || !nodes.length) return;
  if (typeof fetch !== 'function' || typeof Promise !== 'function') return;
  var endpointRe = /^\/(?:r|briefings)\/[^/?#\\]+\/views$/;
  var TIMEOUT_MS = 6000;
  var isCount = function (v) {
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && Number.isSafeInteger(v);
  };
  Array.prototype.forEach.call(nodes, function (el) {
    var url = el.getAttribute('data-page-views') || '';
    if (!endpointRe.test(url) || /[\u0000-\u0020\u007f]/.test(url)) return;
    var controller = null;
    try {
      if (typeof AbortController === 'function') controller = new AbortController();
    } catch (e) { controller = null; }
    var settled = false;
    var timer = null;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        settled = true;
        try { if (controller) controller.abort(); } catch (e) {}
        reject(new Error('timeout'));
      }, TIMEOUT_MS);
    });
    var opts = { credentials: 'same-origin', cache: 'no-store' };
    if (controller) opts.signal = controller.signal;
    var task = Promise.resolve().then(function () {
      return fetch(url, opts);
    }).then(function (res) {
      if (!res || !res.ok) return null;
      return res.json();
    }).then(function (data) {
      if (settled) return;
      if (!data || typeof data !== 'object' || data.available !== true) return;
      if (!isCount(data.today) || !isCount(data.last30)) return;
      var todayEl = el.querySelector('[data-views-today]');
      var last30El = el.querySelector('[data-views-last30]');
      if (!todayEl || !last30El) return;
      todayEl.textContent = data.today.toLocaleString('zh-CN');
      last30El.textContent = data.last30.toLocaleString('zh-CN');
      el.hidden = false;
    });
    task.catch(function () {});
    Promise.race([task, timeout]).then(function () {}, function () {}).then(function () {
      if (typeof clearTimeout === 'function') clearTimeout(timer);
    });
  });
})();
