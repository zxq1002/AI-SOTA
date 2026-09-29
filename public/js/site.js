// 前台交互：主题切换、目录、阅读进度、代码复制、Mermaid 渲染与放大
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

  // ---------- 分类说明提示：悬停/聚焦由 CSS 处理；触屏点按 ⓘ 切换；自动避开屏幕边缘 ----------
  function placeTip(wrap) {
    var tip = wrap.querySelector('.tip');
    if (!tip) return;
    tip.style.setProperty('--dx', '0px');
    var r = tip.getBoundingClientRect();
    var dx = 0;
    if (r.right > window.innerWidth - 12) dx = window.innerWidth - 12 - r.right;
    if (r.left + dx < 12) dx = 12 - r.left;
    tip.style.setProperty('--dx', Math.round(dx) + 'px');
  }
  function closeTips(except) {
    document.querySelectorAll('.tip-wrap.open').forEach(function (w) { if (w !== except) w.classList.remove('open'); });
  }
  document.querySelectorAll('.tip-wrap').forEach(function (w) {
    w.addEventListener('mouseenter', function () { placeTip(w); });
    w.addEventListener('focusin', function () { placeTip(w); });
  });
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('.tip-btn');
    if (btn) {
      var w = btn.closest('.tip-wrap');
      closeTips(w);
      w.classList.remove('closed');
      placeTip(w);
      w.classList.toggle('open');
      if (!w.classList.contains('open')) { w.classList.add('closed'); btn.blur(); }
      return;
    }
    if (!e.target.closest('.tip')) closeTips(null);
  });
  document.addEventListener('mouseover', function (e) {
    var w = e.target.closest && e.target.closest('.tip-wrap.closed');
    if (!w) document.querySelectorAll('.tip-wrap.closed').forEach(function (x) { x.classList.remove('closed'); });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeTips(null); });

  // ---------- 版本切换 ----------
  var verSel = document.querySelector('[data-version-select]');
  if (verSel) verSel.addEventListener('change', function () { location.href = verSel.value; });

  var prose = document.querySelector('[data-prose]');
  if (!prose) return;

  // ---------- 目录抽屉（窄屏） ----------
  var panel = document.getElementById('toc-panel');
  var fab = document.querySelector('[data-toc-open]');
  var scrim = document.querySelector('[data-scrim]');
  var narrow = window.matchMedia('(max-width: 1099.98px)');
  function openToc() {
    panel.classList.add('open');
    scrim.hidden = false;
    if (fab) fab.setAttribute('aria-expanded', 'true');
    var active = panel.querySelector('a.active') || panel.querySelector('a');
    if (active) active.scrollIntoView({ block: 'center' });
  }
  function closeToc() {
    panel.classList.remove('open');
    scrim.hidden = true;
    if (fab) fab.setAttribute('aria-expanded', 'false');
  }
  if (fab) fab.addEventListener('click', openToc);
  if (scrim) scrim.addEventListener('click', closeToc);
  document.querySelectorAll('[data-toc-close]').forEach(function (b) { b.addEventListener('click', closeToc); });
  panel && panel.addEventListener('click', function (e) {
    if (e.target.closest('[data-toc-link]') && narrow.matches) closeToc();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeToc(); closeLightbox(); }
  });

  // ---------- 当前章节高亮 + 阅读进度 ----------
  var links = Array.prototype.slice.call(document.querySelectorAll('[data-toc-link]'));
  var targets = links.map(function (a) {
    return document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)));
  });
  var bar = document.querySelector('[data-progress]');
  var pctEl = document.querySelector('[data-read-pct]');
  var pctBar = document.querySelector('[data-read-bar]');
  var lastActive = null;
  var ticking = false;
  function onScroll() {
    ticking = false;
    var y = 90;
    var idx = -1;
    for (var i = 0; i < targets.length; i++) {
      if (targets[i] && targets[i].getBoundingClientRect().top <= y) idx = i; else if (targets[i]) break;
    }
    var link = idx >= 0 ? links[idx] : null;
    if (link !== lastActive) {
      if (lastActive) lastActive.classList.remove('active');
      if (link) {
        link.classList.add('active');
        if (!narrow.matches) {
          var box = panel.querySelector('.toc-inner');
          var lt = link.offsetTop;
          if (lt < box.scrollTop + 40 || lt > box.scrollTop + box.clientHeight - 60) box.scrollTop = lt - box.clientHeight / 3;
        }
      }
      lastActive = link;
    }
    if (bar) {
      var rect = prose.getBoundingClientRect();
      var total = rect.height - window.innerHeight;
      var p = total > 0 ? Math.min(1, Math.max(0, -rect.top / total)) : 1;
      bar.style.transform = 'scaleX(' + p.toFixed(4) + ')';
      if (pctEl) pctEl.textContent = Math.round(p * 100) + '%';
      if (pctBar) pctBar.style.width = (p * 100).toFixed(1) + '%';
    }
  }
  window.addEventListener('scroll', function () {
    if (!ticking) { ticking = true; requestAnimationFrame(onScroll); }
  }, { passive: true });
  window.addEventListener('resize', onScroll);
  onScroll();

  // ---------- 代码复制 ----------
  prose.querySelectorAll('pre.code').forEach(function (pre) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = '复制';
    btn.addEventListener('click', function () {
      var text = pre.querySelector('code').innerText;
      var done = function () { btn.textContent = '已复制'; setTimeout(function () { btn.textContent = '复制'; }, 1500); };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done, function () { btn.textContent = '复制失败'; });
      } else {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); done(); } catch (e) { btn.textContent = '复制失败'; }
        document.body.removeChild(ta);
      }
    });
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
