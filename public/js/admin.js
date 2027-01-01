// Deep Review 异步提交时清理二次确认定时器与按钮状态（全局点击委托与异步模块共用）。
function disarmConfirmButton(btn) {
  if (!btn) return;
  if (btn._rsConfirmTimer !== undefined && btn._rsConfirmTimer !== null && typeof clearTimeout === 'function') {
    try { clearTimeout(btn._rsConfirmTimer); } catch (e) { /* 忽略定时器清理异常 */ }
  }
  btn._rsConfirmTimer = null;
  if (btn.dataset) btn.dataset.armed = '';
  if (btn.classList && typeof btn.classList.remove === 'function') btn.classList.remove('armed');
  if (typeof btn._rsConfirmOriginal === 'string') {
    btn.textContent = btn._rsConfirmOriginal;
    btn._rsConfirmOriginal = null;
  }
}

// 后台交互
(function () {
  'use strict';

  // 缩短再审议篇幅只提示，不增加确认或放行门槛。
  document.querySelectorAll('[data-report-length-original]').forEach(function (input) {
    var warning = input.form.querySelector('[data-report-length-warning]');
    if (!warning) return;
    function updateLengthWarning() {
      warning.hidden = input.value === '' || !input.validity.valid || Number(input.value) >= Number(input.getAttribute('data-report-length-original'));
    }
    input.addEventListener('input', updateLengthWarning);
    updateLengthWarning();
  });

  // 手机卡片布局：把表头文字写到每个单元格的 data-label
  document.querySelectorAll('table.tbl').forEach(function (t) {
    var heads = Array.prototype.map.call(t.querySelectorAll('thead th'), function (th) { return th.textContent.trim(); });
    if (!heads.length) return;
    t.querySelectorAll('tbody tr').forEach(function (tr) {
      Array.prototype.forEach.call(tr.children, function (td, i) {
        if (td.tagName === 'TD' && !td.hasAttribute('colspan') && heads[i] !== undefined) td.setAttribute('data-label', heads[i]);
      });
    });
  });

  // 图标选择：选中后同步更新名称与折叠按钮上的预览
  document.addEventListener('change', function (e) {
    var r = e.target;
    if (!r.matches || !r.matches('.icon-opt input[type=radio]')) return;
    var box = r.closest('.icon-pick') || r.closest('.icon-panel');
    if (!box) return;
    box.querySelectorAll('[data-icon-name]').forEach(function (el) { el.textContent = r.getAttribute('data-name'); });
    var preview = box.querySelector('[data-icon-preview]');
    var svg = r.parentNode.querySelector('svg');
    if (preview && svg) { preview.replaceChildren(svg.cloneNode(true)); }
  });

  // 新来源字段仅在创建自定义来源时启用，避免提交无关名称。
  document.querySelectorAll('[data-briefing-source]').forEach(function (select) {
    var box = select.form.querySelector('[data-briefing-custom-source]');
    if (!box) return;
    var input = box.querySelector('input');
    function syncSource() {
      var custom = select.value === '__new__';
      box.hidden = !custom;
      input.disabled = !custom;
      input.required = custom;
    }
    select.addEventListener('change', syncSource);
    syncSource();
  });

  // 新增系列：选“自定义名称…”时才启用名称输入框
  document.querySelectorAll('[data-briefing-name]').forEach(function (select) {
    var box = select.form.querySelector('[data-briefing-custom-name]');
    if (!box) return;
    var input = box.querySelector('input');
    function syncName() {
      var custom = select.value === '__custom__';
      box.hidden = !custom;
      input.disabled = !custom;
      input.required = custom;
    }
    select.addEventListener('change', syncName);
    syncName();
  });

  // 一份 OAuth 授权限定到同一来源，切换时清除其它来源的系列选择。
  document.querySelectorAll('[data-oauth-source]').forEach(function (select) {
    function syncSeries() {
      select.form.querySelectorAll('[data-oauth-feed-source]').forEach(function (label) {
        var enabled = label.getAttribute('data-oauth-feed-source') === select.value;
        var input = label.querySelector('input');
        label.hidden = !enabled;
        input.disabled = !enabled;
        if (!enabled) input.checked = false;
      });
    }
    select.addEventListener('change', syncSeries);
    syncSeries();
  });

  // 二次确认：第一次点击进入确认态，4 秒内再次点击才提交
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-confirm]');
    if (!btn) return;
    if (btn.disabled) return;
    if (btn.dataset.armed === '1') return;
    e.preventDefault();
    var original = btn.textContent;
    btn.dataset.armed = '1';
    btn.classList.add('armed');
    btn.textContent = btn.getAttribute('data-confirm');
    btn._rsConfirmOriginal = original;
    btn._rsConfirmTimer = setTimeout(function () {
      btn._rsConfirmTimer = null;
      disarmConfirmButton(btn);
    }, 4000);
  });

  // 表单提交后禁用按钮，避免重复提交；已由异步拦截处理的提交不在此永久禁用
  document.addEventListener('submit', function (e) {
    if (e.defaultPrevented) return;
    var f = e.target;
    setTimeout(function () {
      if (e.defaultPrevented) return;
      f.querySelectorAll('button[type=submit]').forEach(function (b) { b.disabled = true; });
    }, 0);
  });

  // 上传：拖放与文件列表
  var dz = document.querySelector('[data-dropzone]');
  var input = document.querySelector('[data-file-input]');
  var list = document.querySelector('[data-file-list]');
  function showFiles(files) {
    if (!list) return;
    list.innerHTML = '';
    Array.prototype.forEach.call(files, function (f) {
      var li = document.createElement('li');
      var name = document.createElement('span');
      name.textContent = f.name;
      var size = document.createElement('span');
      size.className = 'muted';
      size.textContent = (f.size / 1024).toFixed(1) + ' KB';
      li.appendChild(name);
      li.appendChild(size);
      list.appendChild(li);
    });
  }
  if (dz && input) {
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files.length) {
        input.files = e.dataTransfer.files;
        showFiles(input.files);
      }
    });
    input.addEventListener('change', function () { showFiles(input.files); });
  }

  // 待确认回调等勾选列表：全选
  document.querySelectorAll('[data-check-all]').forEach(function (all) {
    all.addEventListener('change', function () {
      all.form.querySelectorAll('input[type=checkbox][name="' + all.getAttribute('data-check-all') + '"]').forEach(function (box) { box.checked = all.checked; });
    });
  });

  // 审核：批量处置
  var bulkRule = document.querySelector('[data-bulk-rule]');
  document.querySelectorAll('[data-bulk]').forEach(function (b) {
    b.addEventListener('click', function () {
      var val = b.getAttribute('data-bulk');
      var rule = bulkRule ? bulkRule.value : '*';
      document.querySelectorAll('.hits tbody tr').forEach(function (tr) {
        if (rule !== '*' && tr.getAttribute('data-rule') !== rule) return;
        var r = tr.querySelector('input[type=radio][value="' + val + '"]');
        if (r) r.checked = true;
      });
    });
  });

  // 审核：归入已有报告时，隐藏仅对新报告生效的字段
  // 已有报告可选提交方式：暂存时不显示上架与通知选项；目标报告已上架时，“提交后上架”无意义也不显示
  var reviewForm = document.querySelector('[data-review-form]');
  var target = reviewForm && reviewForm.querySelector('[name=target]');
  function syncTarget() {
    var isNew = target.value === 'new';
    var opt = target.tagName === 'SELECT' ? target.options[target.selectedIndex] : target;
    var published = !isNew && opt && opt.getAttribute('data-published') === '1';
    var stageInput = reviewForm.querySelector('[name=mode][value=stage]');
    var stage = !isNew && stageInput && stageInput.checked;
    document.querySelectorAll('[data-new-only]').forEach(function (el) { el.hidden = !isNew; });
    // 新报告不能暂存：隐藏并禁用提交方式，已选的“暂存”不随表单提交（服务端仍拒绝新报告暂存）
    reviewForm.querySelectorAll('[data-existing-only]').forEach(function (el) { el.hidden = isNew; el.disabled = isNew; });
    reviewForm.querySelectorAll('[data-publish-option]').forEach(function (el) { el.hidden = stage || published; });
    reviewForm.querySelectorAll('[data-live-only]').forEach(function (el) { el.hidden = stage; });
    reviewForm.querySelectorAll('[data-live-note]').forEach(function (el) { el.hidden = stage || !published; });
    reviewForm.querySelectorAll('[data-stage-note]').forEach(function (el) { el.hidden = !stage; });
  }
  if (target) {
    target.addEventListener('change', syncTarget);
    reviewForm.querySelectorAll('[name=mode]').forEach(function (el) { el.addEventListener('change', syncTarget); });
    syncTarget();
  }

  // 确认输入：与 data-match 指向的输入框不一致时阻止提交（服务端同样校验）
  document.querySelectorAll('input[data-match]').forEach(function (confirm) {
    var source = document.getElementById(confirm.getAttribute('data-match'));
    if (!source) return;
    function check() {
      confirm.setCustomValidity(confirm.value && confirm.value !== source.value ? (confirm.getAttribute('data-match-msg') || '两次输入不一致') : '');
    }
    confirm.addEventListener('input', check);
    source.addEventListener('input', check);
  });

  // 人工预研材料：互斥模式切换、本地 .md/.txt 以严格 UTF-8 读入与实时字节计数
  var PRE_RESEARCH_MAX_BYTES = 128 * 1024;
  function preResearchNormalize(text) {
    return String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  }
  function preResearchBytes(text) {
    var normalized = preResearchNormalize(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(normalized).length;
    return unescape(encodeURIComponent(normalized)).length;
  }
  document.querySelectorAll('[data-pre-research-form]').forEach(function (form) {
    var radios = Array.prototype.slice.call(form.querySelectorAll('input[name="preResearchMode"]'));
    var manualBox = form.querySelector('[data-pre-research-manual]');
    var textarea = form.querySelector('[data-pre-research-content]');
    var fileInput = form.querySelector('[data-pre-research-file]');
    var counter = form.querySelector('[data-pre-research-count]');
    var errorNode = form.querySelector('[data-pre-research-error]');
    if (!radios.length || !manualBox || !textarea) return;
    var maxBytes = Number(form.getAttribute('data-max-bytes')) || PRE_RESEARCH_MAX_BYTES;
    function selectedMode() {
      var checked = form.querySelector('input[name="preResearchMode"]:checked');
      return checked ? checked.value : 'none';
    }
    var readSeq = 0;
    var activeReader = null;
    function cancelPendingRead(clearInput) {
      readSeq += 1;
      if (activeReader) {
        var reader = activeReader;
        activeReader = null;
        try {
          if (typeof reader.abort === 'function') reader.abort();
        } catch (e) { /* 忽略中止异常 */ }
      }
      if (clearInput && fileInput) fileInput.value = '';
    }
    function setError(message) {
      if (errorNode) errorNode.textContent = message || '';
    }
    function updateCount() {
      if (!counter) return;
      var bytes = preResearchBytes(textarea.value);
      counter.textContent = '当前约 ' + bytes.toLocaleString('en-US') + ' 字节（上限 128 KiB = 131,072 字节）';
      counter.className = 'hint' + (bytes > maxBytes ? ' over' : '');
    }
    function syncMode() {
      var manual = selectedMode() === 'manual';
      if (!manual) {
        cancelPendingRead(true);
        setError('');
      }
      manualBox.hidden = !manual;
      textarea.disabled = !manual;
      if (fileInput) fileInput.disabled = !manual;
      updateCount();
    }
    radios.forEach(function (radio) {
      radio.addEventListener('change', function () {
        cancelPendingRead(true);
        syncMode();
      });
    });
    textarea.addEventListener('input', function () {
      cancelPendingRead(true);
      updateCount();
    });
    if (fileInput) {
      fileInput.addEventListener('change', function () {
        var file = fileInput.files && fileInput.files[0];
        cancelPendingRead(false);
        setError('');
        if (!file) {
          fileInput.value = '';
          return;
        }
        if (selectedMode() !== 'manual') {
          fileInput.value = '';
          return;
        }
        if (!/\.(md|txt)$/i.test(file.name)) {
          setError('仅支持本地读取 .md 或 .txt 文本文件，已拒绝该文件。');
          fileInput.value = '';
          return;
        }
        var readId = readSeq;
        var reader = new FileReader();
        activeReader = reader;
        reader.onerror = function () {
          if (readId !== readSeq) return;
          activeReader = null;
          setError('读取本地文件失败，请重试或直接粘贴文本。');
          fileInput.value = '';
        };
        reader.onload = function () {
          if (readId !== readSeq) return;
          activeReader = null;
          if (selectedMode() !== 'manual') return;
          try {
            var text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(reader.result));
            textarea.value = text;
            setError('');
            updateCount();
          } catch (e) {
            setError('文件不是有效的 UTF-8 文本（或为二进制文件），已拒绝读入。');
          }
          fileInput.value = '';
        };
        reader.readAsArrayBuffer(file);
      });
    }
    syncMode();
  });
})();

// 模型目录有强度信息时约束可选项；目录不完整仍交给执行器校验。
for (const input of document.querySelectorAll('#discussion-models input[list]')) {
  const tr = input.closest('tr');
  if (!tr) continue;
  const select = tr.querySelector('select[name$="_effort"]');
  if (!select) {
    console.warn('讨论组模型行未找到匹配的思考强度下拉框：', input.name);
    continue;
  }
  const runnerSelect = tr.querySelector('select[name$="_runner"]');
  const routeSelect = tr.querySelector('select[name$="_routeId"]');

  const updateCatalogList = () => {
    if (runnerSelect && runnerSelect.value === 'claude' && routeSelect && routeSelect.value && routeSelect.value !== 'native' && routeSelect.value !== 'route-anthropic-native') {
      const routeListId = 'model-catalog-route-' + routeSelect.value;
      if (document.getElementById(routeListId)) {
        input.setAttribute('list', routeListId);
        return;
      }
    }
    if (runnerSelect) {
      input.setAttribute('list', 'model-catalog-' + runnerSelect.value);
    }
  };

  const update = () => {
    const catalog = document.getElementById(input.getAttribute('list'));
    const entry = Array.from(catalog?.options || []).find((option) => option.value === input.value.trim());
    const efforts = (entry?.dataset.efforts || '').split(',').filter(Boolean);
    for (const option of select.options) {
      option.disabled = efforts.length > 0 && Boolean(option.value) && !efforts.includes(option.value);
    }
    const invalid = efforts.length > 0 && Boolean(select.value) && !efforts.includes(select.value);
    select.setCustomValidity(invalid ? '当前模型目录不支持该思考强度，请重新选择。' : '');
  };

  if (runnerSelect) {
    runnerSelect.addEventListener('change', () => {
      updateCatalogList();
      if (routeSelect) {
        routeSelect.disabled = runnerSelect.value !== 'claude';
      }
      update();
    });
  }

  if (routeSelect) {
    routeSelect.addEventListener('change', () => {
      updateCatalogList();
      update();
    });
  }

  input.addEventListener('input', update);
  select.addEventListener('change', update);
  updateCatalogList();
  update();
}

// 后台手工额度刷新：下拉选择后定向查询、「讨论执行器」面板按阶段异步刷新。
// 全部文案与明细经 textContent 写入，不拼接 HTML 字符串，符合 CSP 与不可信数据边界。
(function () {
  'use strict';

  var LEVEL_NAME = { 0: '✅ 可用', 1: '⚠️ 有风险', 2: '⛔ 不可用' };
  var RUNNER_NAMES = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode' };
  var PROVIDER_ORDER = ['Claude', 'Codex', 'Antigravity', 'OpenCode'];
  var TERMINAL = { completed: true, failed: true, expired: true, superseded: true, unknown: true };
  // 最近一次从服务端读取的全局额度快照：切换 Runner 或请求失败时按当前选项重新渲染缓存，避免残留上一项的「绑定已核验」。
  var lastPreflight = null;

  function node(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function clear(el) {
    if (el) el.replaceChildren();
  }

  function timeText(value) {
    if (!value) return '';
    var ms = Date.parse(value);
    if (!isFinite(ms)) return String(value);
    try {
      return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    } catch (e) {
      return String(value);
    }
  }

  function fetchJson(url, options) {
    var opts = options || {};
    opts.credentials = 'same-origin';
    opts.headers = opts.headers || {};
    return fetch(url, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        return {
          status: res.status, ok: res.ok, data: data,
          redirected: res.redirected === true,
          contentType: res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '',
        };
      });
    });
  }

  function postRefresh(url, payload, csrf, signal) {
    return fetchJson(url, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'x-csrf-token': csrf || '',
      },
      body: JSON.stringify(payload),
      signal: signal,
    });
  }

  function statusNodeFor(container) {
    if (!container) return null;
    return container.querySelector('[data-preflight-status]');
  }

  function setStatus(container, message, isError) {
    var status = statusNodeFor(container);
    if (!status) return;
    status.textContent = message || '';
    status.className = 'worker-preflight-status' + (isError ? ' danger' : '');
  }

  function recoveryButton(container, statusUrl, isCurrent, message) {
    var status = statusNodeFor(container);
    if (!status) return;
    clear(status);
    status.appendChild(node('span', '', message || '暂未收到终态（可能执行较慢或已超时）。'));
    var btn = node('button', 'btn sm', '点击重新查询最新状态');
    btn.type = 'button';
    btn.addEventListener('click', function () {
      btn.disabled = true;
      fetchJson(statusUrl).then(function (res) {
        if (!isCurrent()) return;
        if (res.status === 401 || res.redirected) {
          status.textContent = '登录已过期，请刷新页面重新登录。';
        } else if (res.ok && res.data) {
          renderPreflight(res.data.preflight);
          status.textContent = '已查询最新额度快照。';
        } else {
          status.textContent = '查询失败，请稍后重试。';
        }
        btn.disabled = false;
      }).catch(function () { if (isCurrent()) { status.textContent = '查询失败，请稍后重试。'; btn.disabled = false; } });
    });
    status.appendChild(btn);
  }

  function providerEntry(preflight, runner) {
    var name = RUNNER_NAMES[runner];
    var entry = preflight && preflight.providers && preflight.providers[name];
    if (!entry || entry.checkedAt || entry.checkedAtText) return entry || null;
    return Object.assign({}, entry, { checkedAt: preflight.at, checkedAtText: preflight.atText });
  }

  function renderPreflight(preflight) {
    if (!preflight || !preflight.providers) return;
    lastPreflight = preflight;
    var blocks = document.querySelectorAll('[data-preflight-block]');
    Array.prototype.forEach.call(blocks, function (block) {
      var providers = preflight.providers || {};
      var names = PROVIDER_ORDER.concat(Object.keys(providers).filter(function (name) {
        return PROVIDER_ORDER.indexOf(name) === -1;
      }));
      clear(block);
      var dt = node('dt', '', '最近一次额度检查 ');
      dt.appendChild(node('span', 'worker-check-time', preflight.atText || timeText(preflight.at)));
      block.appendChild(dt);
      block.appendChild(node('dd', 'worker-check-result', preflight.conclusion || ('退出码 ' + (preflight.code === undefined ? '—' : preflight.code))));
      var list = node('dd', 'pf-list');
      names.forEach(function (name) {
        var entry = providers[name];
        var details = node('details');
        var summary = node('summary');
        if (!entry) {
          summary.appendChild(node('span', 'badge off', '未检查'));
          summary.appendChild(document.createTextNode(' ' + name));
          details.appendChild(summary);
          var empty = node('ul');
          empty.appendChild(node('li', '', '暂无该 Runner 的额度检查记录'));
          details.appendChild(empty);
        } else {
          summary.appendChild(node('span', 'badge ' + (['ok', 'warn', 'danger'][entry.level] || ''), name + ' ' + (entry.label || '')));
          summary.appendChild(document.createTextNode(' '));
          summary.appendChild(node('span', 'worker-check-time', entry.checkedAtText || timeText(entry.checkedAt) || preflight.atText || timeText(preflight.at)));
          if (entry.scopeKind === 'discussion') summary.appendChild(node('span', 'hint', ' 共享快照'));
          else if (entry.bindingKey) summary.appendChild(node('span', 'hint', ' 绑定 ' + (entry.bindingSummary || '已核验')));
          details.appendChild(summary);
          var ul = node('ul');
          (entry.lines || []).forEach(function (line) { ul.appendChild(node('li', '', line)); });
          details.appendChild(ul);
        }
        list.appendChild(details);
      });
      block.appendChild(list);
    });
  }

  function renderRunnerResult(container, option, entry, opts) {
    if (!container) return;
    clear(container);
    if (!entry) {
      container.appendChild(node('p', 'hint', '该执行器尚无缓存额度记录。'));
      return;
    }
    var card = node('div', 'runner-quota-card');
    var head = node('p');
    head.appendChild(node('span', 'badge ' + (['ok', 'warn', 'danger'][entry.level] || ''), entry.label || LEVEL_NAME[entry.level] || '已检查'));
    head.appendChild(document.createTextNode(' '));
    head.appendChild(node('span', 'worker-check-time', entry.checkedAtText || timeText(entry.checkedAt)));
    card.appendChild(head);
    var key = option ? option.getAttribute('data-binding-key') : '';
    var exact = key && entry.bindingKey === key;
    card.appendChild(node('p', 'hint', exact
      ? ('绑定已核验：' + (entry.bindingSummary || key))
      : '通用快照：该记录未与当前选项绑定匹配，不能代表精确额度。'));
    if (opts && opts.superseded) card.appendChild(node('p', 'hint', '本次刷新已完成，但全局快照已有更新检查。'));
    if (entry.lines && entry.lines.length) {
      var ul = node('ul');
      entry.lines.forEach(function (line) { ul.appendChild(node('li', '', line)); });
      card.appendChild(ul);
    }
    container.appendChild(card);
  }

  function updateOptionLabel(select, option, entry, exact) {
    if (!select || !option || !entry) return;
    var base = option.getAttribute('data-runner-label') || option.textContent;
    var original = base.replace(/ · (未检查|通用快照|✅ 可用|⚠️ 有风险|⛔ 不可用)$/, '');
    var label = exact ? (entry.label || LEVEL_NAME[entry.level] || '已检查') : '通用快照';
    option.textContent = original + ' · ' + label;
    option.setAttribute('data-runner-label', original);
  }

  function deadlineFor(request, overallStart) {
    var now = Date.now();
    var overall = overallStart + 210000;
    if (request && request.status === 'running') {
      var lease = Date.parse(request.leaseUntil);
      var cap = isFinite(lease) ? lease + 15000 : now + 15000;
      return Math.min(overall, cap);
    }
    var expires = Date.parse(request && request.expiresAt);
    var pendingCap = isFinite(expires) ? expires + 10000 : now + 60000;
    return Math.min(overall, overallStart + 70000, pendingCap);
  }

  function pollRequest(options) {
    var statusUrl = options.statusUrl;
    // 总截止从发起 POST 前开始计算，覆盖挂起的受理请求与轮询，避免只在 POST 返回后才启动 210 秒窗口。
    var overallStart = options.overallStart || Date.now();
    var deadline = Math.min(overallStart + 210000, overallStart + 70000);
    var timer = null;
    var deadlineTimer = null;
    var controller = null;
    var cancelled = false;

    function stop() {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
    }

    function armDeadline() {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      var wait = Math.max(0, deadline - Date.now());
      deadlineTimer = setTimeout(function () {
        if (cancelled) return;
        stop();
        options.onTimeout();
      }, wait);
    }

    function tick() {
      if (cancelled) return;
      if (Date.now() > deadline) { stop(); options.onTimeout(); return; }
      controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      fetchJson(statusUrl + '?requestId=' + encodeURIComponent(options.id),
        { signal: controller ? controller.signal : undefined }).then(function (res) {
        if (cancelled) return;
        controller = null;
        if (res.status === 401 || res.redirected) { stop(); options.onAuthExpired(); return; }
        if (!res.ok || !res.data) { stop(); options.onError('查询刷新状态失败'); return; }
        var data = res.data;
        var request = data.request;
        if (!request || request.status === 'unknown') { stop(); options.onTimeout(); return; }
        if (request.status === 'completed') { stop(); options.onCompleted(request, data); return; }
        if (TERMINAL[request.status]) { stop(); options.onTerminal(request); return; }
        deadline = Math.min(overallStart + 210000, deadlineFor(request, overallStart));
        armDeadline();
        timer = setTimeout(tick, 2000);
      }).catch(function () {
        if (!cancelled) { stop(); options.onError('网络错误，未能查询刷新状态'); }
      });
    }

    armDeadline();
    tick();
    return { cancel: stop, id: options.id };
  }

  // ----- 审批/重排页 Runner 下拉 -----
  Array.prototype.forEach.call(document.querySelectorAll('[data-runner-quota-select]'), function (select) {
    var field = select.closest('.field');
    var result = field ? field.querySelector('[data-runner-quota-result]') : null;
    var form = select.form;
    var seq = 0;
    var activePoll = null;
    var activePostController = null;
    var activePostTimer = null;
    var statusUrl = select.getAttribute('data-status-url') || '/admin/worker/preflight';
    var refreshUrl = select.getAttribute('data-refresh-url') || '/admin/worker/preflight/refresh';
    var maintenance = select.getAttribute('data-maintenance-mode') || 'normal';
    var initialPreflight = null;
    try { initialPreflight = JSON.parse(select.getAttribute('data-quota-snapshot') || 'null'); }
    catch (e) { /* 无有效 SSR 快照时照常查询 */ }

    // 错误/终态提示只追加在结果卡片之后，不抹掉已有缓存额度。
    function message(text, isError) {
      if (!result) return;
      Array.prototype.forEach.call(result.querySelectorAll('[data-runner-message]'), function (n) { n.remove(); });
      var p = node('p', isError ? 'hint danger' : 'hint', text);
      p.setAttribute('data-runner-message', '1');
      result.appendChild(p);
    }

    function readOnlyRecovery(option, key, mySeq) {
      if (!result) return;
      // 保留已有缓存卡片，只追加恢复提示与按钮，避免超时后丢失当前 Runner 的快照。
      Array.prototype.forEach.call(result.querySelectorAll('[data-runner-recovery]'), function (n) { n.remove(); });
      var card = node('div', 'runner-quota-card');
      card.setAttribute('data-runner-recovery', '1');
      card.appendChild(node('p', 'hint', '暂未收到终态（可能执行较慢或已超时）。'));
      var btn = node('button', 'btn sm', '重新查询最新状态');
      btn.type = 'button';
      btn.addEventListener('click', function () {
        btn.disabled = true;
        fetchJson(statusUrl).then(function (res) {
          // 恢复响应必须对应当前选择；切换 Runner 后迟到的响应不得覆盖当前选项。
          if (mySeq !== seq) return;
          if (res.status === 401 || res.redirected) { message('登录已过期，请刷新页面重新登录。', true); return; }
          if (!res.ok || !res.data) { message('查询失败，请稍后重试。', true); btn.disabled = false; return; }
          var current = select.options[select.selectedIndex];
          if (!current || current.value !== option.value) return;
          var entry = providerEntry(res.data.preflight, current.value);
          renderRunnerResult(result, current, entry, null);
          renderPreflight(res.data.preflight);
          void key;
        }).catch(function () { if (mySeq === seq) { message('查询失败，请稍后重试。', true); btn.disabled = false; } });
      });
      card.appendChild(btn);
      result.appendChild(card);
    }

    function apply(request, data, option, key) {
      var entry = request.result && request.result.providers ? providerEntry(request.result, option.value) : null;
      var globalEntry = providerEntry(data.preflight, option.value);
      var exact = Boolean(entry && key && entry.bindingKey === key);
      renderRunnerResult(result, option, entry || globalEntry, { superseded: request.supersededInLatest === true });
      // 仅在本次结果未被替代，或全局最新快照确实属于当前绑定时才更新下拉标签。
      if (entry && request.supersededInLatest !== true) {
        updateOptionLabel(select, option, entry, exact);
      } else if (globalEntry && key && globalEntry.bindingKey === key) {
        updateOptionLabel(select, option, globalEntry, true);
      }
      renderPreflight(data.preflight);
    }

    // 按当前选项渲染最近一次全局缓存，切换后不残留上一 Runner 的「绑定已核验」结果。
    function renderCurrentCache(option, preflight) {
      if (!option || !result) return;
      var source = preflight || lastPreflight || initialPreflight;
      var entry = source ? providerEntry(source, option.value) : null;
      renderRunnerResult(result, option, entry, null);
    }

    select.addEventListener('change', function () {
      seq += 1;
      var mySeq = seq;
      if (activePoll) { activePoll.cancel(); activePoll = null; }
      if (activePostController) { try { activePostController.abort(); } catch (e) { /* ignore */ } activePostController = null; }
      if (activePostTimer) { clearTimeout(activePostTimer); activePostTimer = null; }
      Array.prototype.forEach.call(result ? result.querySelectorAll('[data-runner-recovery]') : [], function (n) { n.remove(); });
      if (!select.value) { renderRunnerResult(result, null, null, null); clear(result); return; }
      var option = select.options[select.selectedIndex];
      if (!option || option.disabled) return;
      var key = option.getAttribute('data-binding-key') || '';
      renderCurrentCache(option);
      // 维护/验收模式优先走只读查询，即使执行器离线或版本较旧也展示缓存快照。
      if (maintenance !== 'normal') {
        fetchJson(statusUrl).then(function (res) {
          if (mySeq !== seq) return;
          if (res.status === 401 || res.redirected) { message('登录已过期，请刷新页面重新登录。', true); return; }
          if (!res.ok || !res.data) { message('只读查询失败，请稍后重试。', true); return; }
          renderCurrentCache(option, res.data.preflight);
          renderPreflight(res.data.preflight);
        }).catch(function () { if (mySeq === seq) message('只读查询失败，请稍后重试。', true); });
        return;
      }
      if (select.getAttribute('data-worker-online') !== '1') { message('执行器离线，无法查询该 Runner 的实时额度。', true); return; }
      if (select.getAttribute('data-worker-capable') !== '1') { message('执行器版本较旧，升级后才能手工刷新额度。', true); return; }
      var csrf = form ? (form.querySelector('[name="_csrf"]') || {}).value : '';
      // 总截止覆盖受理 POST 与后续轮询：挂起的 POST 也会在 210 秒后中止并保留缓存。
      var startedAt = Date.now();
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var aborted = false;
      activePostController = controller;
      var postTimer = setTimeout(function () {
        aborted = true;
        if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
        if (mySeq !== seq) return;
        message('刷新请求超时，未收到受理结果。', true);
        readOnlyRecovery(option, key, mySeq);
      }, 210000);
      activePostTimer = postTimer;
      postRefresh(refreshUrl, { mode: 'runner', runner: option.value, bindingKey: key }, csrf,
        controller ? controller.signal : undefined).then(function (res) {
        clearTimeout(postTimer);
        if (activePostController === controller) activePostController = null;
        if (activePostTimer === postTimer) activePostTimer = null;
        if (mySeq !== seq || aborted) return;
        if (res.status === 401 || res.redirected) { message('登录已过期，请刷新页面重新登录。', true); return; }
        if (!res.ok || !res.data || !res.data.request) {
          if (res.data && res.data.preflight) { renderPreflight(res.data.preflight); renderCurrentCache(option, res.data.preflight); }
          else { renderCurrentCache(option); }
          message((res.data && res.data.error) || '额度刷新未能受理。', true);
          return;
        }
        if (res.data.preflight) {
          renderPreflight(res.data.preflight);
          renderCurrentCache(option, res.data.preflight);
        }
        message('已受理，正在检查额度…');
        activePoll = pollRequest({
          statusUrl: statusUrl,
          id: res.data.request.id,
          overallStart: startedAt,
          onCompleted: function (request, data) { if (mySeq === seq) apply(request, data, option, key); },
          onTerminal: function (request) {
            if (mySeq !== seq) return;
            var tip = request.status === 'expired' ? '请求已超时，请重新选择或刷新页面。'
              : request.status === 'superseded' ? '该请求已被更新的刷新替代。'
                : request.status === 'failed' ? (request.error || '额度检查失败。') : '未获得有效额度结果。';
            message(tip, true);
          },
          onTimeout: function () {
            if (mySeq !== seq) return;
            readOnlyRecovery(option, key, mySeq);
          },
          onError: function (text) { if (mySeq === seq) { message(text, true); readOnlyRecovery(option, key, mySeq); } },
          onAuthExpired: function () { if (mySeq === seq) message('登录已过期，请刷新页面重新登录。', true); },
        });
      }, function () {
        clearTimeout(postTimer);
        if (activePostController === controller) activePostController = null;
        if (activePostTimer === postTimer) activePostTimer = null;
        if (mySeq !== seq) return;
        if (aborted) return;
        message('网络错误，额度刷新未能受理。', true);
        readOnlyRecovery(option, key, mySeq);
      });
    });
  });

  // ----- 「讨论执行器」面板按阶段刷新 -----
  Array.prototype.forEach.call(document.querySelectorAll('[data-worker-preflight-form]'), function (form) {
    var box = form.closest('.worker-preflight-actions') || form.parentNode;
    var button = form.querySelector('button[type=submit]');
    var select = form.querySelector('select[name=stage]');
    var statusUrl = form.getAttribute('data-status-url') || '/admin/worker/preflight';
    var refreshUrl = form.getAttribute('data-refresh-url') || '/admin/worker/preflight/refresh';
    var maintenance = form.getAttribute('data-maintenance-mode') || 'normal';
    var activePoll = null;
    var seq = 0;
    if (form.getAttribute('data-worker-disabled') === '1' && button) button.disabled = true;

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (button && button.disabled) return;
      if (maintenance !== 'normal') { setStatus(box, '维护或封闭验收中，仅展示缓存额度快照。', true); return; }
      seq += 1;
      var mySeq = seq;
      var isCurrent = function () { return mySeq === seq; };
      if (activePoll) { activePoll.cancel(); activePoll = null; }
      var csrf = (form.querySelector('[name="_csrf"]') || {}).value || '';
      var stage = (select || {}).value || 'council';
      if (button) button.disabled = true;
      setStatus(box, '正在提交刷新请求…', false);
      // 总截止从提交前起算并覆盖受理 POST：挂起的请求也会自动解锁并给出恢复入口。
      var startedAt = Date.now();
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var aborted = false;
      var postTimer = setTimeout(function () {
        aborted = true;
        if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
        if (mySeq !== seq) return;
        if (button) button.disabled = false;
        recoveryButton(box, statusUrl, isCurrent);
      }, 210000);
      postRefresh(refreshUrl, { mode: 'discussion', stage: stage }, csrf,
        controller ? controller.signal : undefined).then(function (res) {
        clearTimeout(postTimer);
        if (mySeq !== seq || aborted) return;
        if (res.status === 401 || res.redirected) { if (button) button.disabled = false; setStatus(box, '登录已过期，请刷新页面重新登录。', true); return; }
        if (!res.ok || !res.data || !res.data.request) {
          if (button) button.disabled = false;
          setStatus(box, (res.data && res.data.error) || '刷新请求未能受理。', true);
          if (res.data && res.data.preflight) renderPreflight(res.data.preflight);
          return;
        }
        setStatus(box, '已受理，正在检查额度…', false);
        activePoll = pollRequest({
          statusUrl: statusUrl,
          id: res.data.request.id,
          overallStart: startedAt,
          onCompleted: function (request, data) {
            if (mySeq !== seq) return;
            if (button) button.disabled = false;
            renderPreflight(data.preflight);
            setStatus(box, request.supersededInLatest
              ? '本次刷新已完成，当前配置或额度快照已有变化，下方展示现有快照。'
              : '额度刷新完成。', false);
          },
          onTerminal: function (request) {
            if (mySeq !== seq) return;
            if (button) button.disabled = false;
            var tip = request.status === 'expired' ? '刷新请求已超时，请重试。'
              : request.status === 'superseded' ? '该刷新请求已被更新的请求替代。'
                : request.status === 'failed' ? (request.error === 'config_changed' ? '讨论配置已变化，请按当前配置重新刷新。' : (request.error || '额度检查失败。'))
                  : '未获得有效额度结果。';
            setStatus(box, tip, true);
          },
          onTimeout: function () { if (mySeq === seq) { if (button) button.disabled = false; recoveryButton(box, statusUrl, isCurrent); } },
          onError: function (text) { if (mySeq === seq) { if (button) button.disabled = false; recoveryButton(box, statusUrl, isCurrent, text); } },
          onAuthExpired: function () { if (mySeq === seq) { if (button) button.disabled = false; setStatus(box, '登录已过期，请刷新页面重新登录。', true); } },
        });
      }, function () {
        clearTimeout(postTimer);
        if (mySeq !== seq) return;
        if (aborted) return;
        if (button) button.disabled = false;
        recoveryButton(box, statusUrl, isCurrent, '网络错误，刷新请求未能受理。');
      });
    });
  });
})();

// Google Deep Review 面板渐进增强：拦截面板内全部动作表单，同源异步提交并只更新 #deep-review。
// 结果与错误均经服务端面板或 textContent 写入，不拼接 HTML、不触发整页导航或持久化。
(function () {
  'use strict';

  if (typeof fetch !== 'function' || typeof URLSearchParams !== 'function'
    || typeof setTimeout !== 'function' || typeof document.getElementById !== 'function') return;
  var panel = document.getElementById('deep-review');
  if (!panel || typeof panel.addEventListener !== 'function') return;

  var TIMEOUT_MS = 125000;
  var reqSeq = 0;
  var activeSeq = 0;
  var lastSubmitClick = null;

  function removeNode(node) {
    if (!node) return;
    if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
      node.parentNode.removeChild(node);
      return;
    }
    if (typeof node.remove === 'function') node.remove();
  }

  function childList(node) {
    if (!node) return [];
    if (node.childNodes && typeof node.childNodes.length === 'number') {
      var nodes = [];
      for (var i = 0; i < node.childNodes.length; i++) nodes.push(node.childNodes[i]);
      return nodes;
    }
    if (node.children && typeof node.children.length === 'number') return Array.prototype.slice.call(node.children);
    return [];
  }

  function findNode(root, selector) {
    if (!root) return null;
    if (typeof root.querySelector === 'function') {
      try {
        var found = root.querySelector(selector);
        if (found) return found;
      } catch (e) { /* 忽略选择器异常 */ }
    }
    if (typeof root.querySelectorAll === 'function') {
      try {
        var list = root.querySelectorAll(selector);
        return list && list.length ? list[0] : null;
      } catch (e) { /* 忽略选择器异常 */ }
    }
    return null;
  }

  function nodeContains(root, node) {
    var cur = node;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function hasFocusInside(root) {
    var active = typeof document.activeElement !== 'undefined' ? document.activeElement : null;
    if (!active) return false;
    if (typeof root.contains === 'function') {
      try {
        if (root.contains(active)) return true;
      } catch (e) { /* 回退父链检查 */ }
    }
    return nodeContains(root, active);
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== 'function') return false;
    try { node.focus({ preventScroll: true }); } catch (e) {
      try { node.focus(); } catch (e2) { return false; }
    }
    return true;
  }

  function resolveTarget(form, submitter) {
    var raw = null;
    if (submitter && typeof submitter.getAttribute === 'function') {
      var hasFormAction = typeof submitter.hasAttribute === 'function'
        ? submitter.hasAttribute('formaction')
        : submitter.getAttribute('formaction') !== null;
      if (hasFormAction) raw = submitter.getAttribute('formaction');
    }
    if (raw === null || raw === undefined) {
      raw = form && typeof form.getAttribute === 'function' ? form.getAttribute('action') : null;
    }
    var text = String(raw || '').trim();
    if (!text) return null;
    var path = null;
    if (text.charAt(0) === '/') {
      if (text.charAt(1) === '/') return null;
      path = text.split('#')[0].split('?')[0];
    } else {
      try {
        if (typeof URL !== 'function' || typeof location === 'undefined' || !location.href) return null;
        var base = new URL(location.href);
        var resolved = new URL(text, base.href);
        if (resolved.origin !== base.origin) return null;
        path = resolved.pathname;
      } catch (e) { return null; }
    }
    var match = path.match(/^\/admin\/reports\/(\d+)\/deep-review\/([a-z]+)$/);
    if (!match) return null;
    return { path: path, action: match[2] };
  }

  function rowIdOfForm(form) {
    if (!form || typeof form.querySelectorAll !== 'function') return null;
    var inputs = form.querySelectorAll('input');
    for (var i = 0; i < inputs.length; i++) {
      var input = inputs[i];
      var name = input.name != null ? input.name : (input.getAttribute ? input.getAttribute('name') : null);
      if (name !== 'id') continue;
      var value = input.value != null ? input.value : (input.getAttribute ? input.getAttribute('value') : '');
      if (value !== null && value !== undefined && value !== '') return String(value);
    }
    return null;
  }

  function collectSubmitButtons(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    var nodes = root.querySelectorAll('button, input');
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var tag = String(el.tagName || '').toUpperCase();
      if (tag === 'BUTTON') {
        var type = el.getAttribute ? el.getAttribute('type') : el.type;
        if (!type || String(type).toLowerCase() === 'submit') out.push(el);
      } else if (tag === 'INPUT') {
        var inputType = el.getAttribute ? el.getAttribute('type') : el.type;
        if (String(inputType || '').toLowerCase() === 'submit') out.push(el);
      }
    }
    return out;
  }

  function disarmArmed(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    var buttons = root.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      if (btn && btn.dataset && btn.dataset.armed === '1' && typeof disarmConfirmButton === 'function') {
        disarmConfirmButton(btn);
      }
    }
  }

  function collectOpenRawIds(root) {
    var ids = [];
    if (!root || typeof root.querySelectorAll !== 'function') return ids;
    var nodes = root.querySelectorAll('[data-deep-review-raw]');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var open = typeof node.hasAttribute === 'function' ? node.hasAttribute('open') : node.open === true;
      if (!open) continue;
      var id = node.getAttribute ? node.getAttribute('data-deep-review-raw') : null;
      if (id !== null && id !== undefined) ids.push(String(id));
    }
    return ids;
  }

  function collectSelections(root) {
    var out = {};
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    var selects = root.querySelectorAll('select');
    for (var i = 0; i < selects.length; i++) {
      var select = selects[i];
      var name = select.name != null ? select.name : (select.getAttribute ? select.getAttribute('name') : null);
      if (name === 'version' || name === 'topology') out[name] = select.value;
    }
    return out;
  }

  function serializeForm(form, submitter) {
    var params = new URLSearchParams();
    var fields = form && typeof form.querySelectorAll === 'function' ? form.querySelectorAll('input, select, textarea') : [];
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      if (!el || el.disabled) continue;
      var name = el.name != null ? el.name : (el.getAttribute ? el.getAttribute('name') : null);
      if (!name) continue;
      var tag = String(el.tagName || '').toUpperCase();
      var type = String((el.getAttribute ? el.getAttribute('type') : el.type) || '').toLowerCase();
      if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio') && !el.checked) continue;
      if (tag === 'BUTTON' || type === 'submit' || type === 'button') continue;
      var value = el.value;
      if (value === undefined || value === null) value = el.getAttribute ? (el.getAttribute('value') || '') : '';
      params.append(String(name), String(value));
    }
    if (submitter && submitter.name && !submitter.disabled) {
      params.append(String(submitter.name), String(submitter.value || ''));
    }
    return params;
  }

  function findButtonInPanel(root, action, rowId) {
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    var forms = root.querySelectorAll('form');
    var suffix = '/deep-review/' + action;
    for (var i = 0; i < forms.length; i++) {
      var form = forms[i];
      if (!form) continue;
      if (rowId !== null && rowId !== undefined) {
        var matched = false;
        var inputs = typeof form.querySelectorAll === 'function' ? form.querySelectorAll('input') : [];
        for (var a = 0; a < inputs.length; a++) {
          var input = inputs[a];
          var name = input.name != null ? input.name : (input.getAttribute ? input.getAttribute('name') : null);
          if (name !== 'id') continue;
          var val = input.value != null ? input.value : (input.getAttribute ? input.getAttribute('value') : '');
          if (String(val) === String(rowId)) { matched = true; break; }
        }
        if (!matched) continue;
      }
      var formAction = form.getAttribute ? (form.getAttribute('action') || '') : '';
      var controls = typeof form.querySelectorAll === 'function' ? form.querySelectorAll('button, input') : [];
      for (var j = 0; j < controls.length; j++) {
        var el = controls[j];
        var tag = String(el.tagName || '').toUpperCase();
        if (tag === 'BUTTON') {
          var bt = el.getAttribute ? el.getAttribute('type') : el.type;
          if (bt && String(bt).toLowerCase() !== 'submit') continue;
        } else if (tag === 'INPUT') {
          var it = el.getAttribute ? el.getAttribute('type') : el.type;
          if (String(it || '').toLowerCase() !== 'submit') continue;
        } else {
          continue;
        }
        var fa = el.getAttribute ? el.getAttribute('formaction') : null;
        var effective = fa || formAction;
        if (effective && effective.length >= suffix.length && effective.slice(-suffix.length) === suffix) return el;
      }
    }
    return null;
  }

  function feedbackContainer(root, action) {
    if (action === 'quota') {
      var quota = findNode(root, '.deep-review-quota');
      if (quota) return quota;
    }
    return findNode(root, '[data-deep-review-feedback]') || root;
  }

  function clearResults(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    var nodes = root.querySelectorAll('[data-deep-review-result]');
    for (var i = 0; i < nodes.length; i++) removeNode(nodes[i]);
  }

  function applyClientFeedback(root, action, message, type) {
    if (!root) return;
    clearResults(root);
    var isError = type === 'error';
    var node = document.createElement('div');
    node.className = 'flash ' + (isError ? 'error' : 'ok') + (action === 'quota' ? ' deep-review-quota-result' : ' deep-review-result');
    if (typeof node.setAttribute === 'function') {
      node.setAttribute('data-deep-review-result', '');
      node.setAttribute('tabindex', '-1');
      node.setAttribute('role', isError ? 'alert' : 'status');
    }
    node.textContent = String(message === null || message === undefined ? '' : message);
    var box = feedbackContainer(root, action);
    if (box && typeof box.appendChild === 'function') box.appendChild(node);
  }

  function restoreOpenRaw(root, ids) {
    if (!root || !ids || !ids.length || typeof root.querySelectorAll !== 'function') return;
    var wanted = {};
    for (var i = 0; i < ids.length; i++) wanted[ids[i]] = true;
    var nodes = root.querySelectorAll('[data-deep-review-raw]');
    for (var j = 0; j < nodes.length; j++) {
      var node = nodes[j];
      var id = node.getAttribute ? node.getAttribute('data-deep-review-raw') : null;
      if (id === null || id === undefined || !wanted[String(id)]) continue;
      if (typeof node.setAttribute === 'function') node.setAttribute('open', '');
      try { node.open = true; } catch (e) { /* 忽略只读属性异常 */ }
    }
  }

  function restoreSelections(root, selections) {
    if (!root || !selections || typeof root.querySelectorAll !== 'function') return;
    var selects = root.querySelectorAll('select');
    for (var i = 0; i < selects.length; i++) {
      var select = selects[i];
      var name = select.name != null ? select.name : (select.getAttribute ? select.getAttribute('name') : null);
      if ((name !== 'version' && name !== 'topology') || !Object.prototype.hasOwnProperty.call(selections, name)) continue;
      var wanted = String(selections[name]);
      var options = select.options || (typeof select.querySelectorAll === 'function' ? select.querySelectorAll('option') : []);
      for (var j = 0; j < options.length; j++) {
        var option = options[j];
        var value = option.value !== null && option.value !== undefined && option.value !== ''
          ? String(option.value) : String(option.textContent || '').trim();
        if (value === wanted) { select.value = wanted; break; }
      }
    }
  }

  function findNamedInput(root, name) {
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    var inputs = root.querySelectorAll('input');
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      var fieldName = el && el.name !== undefined && el.name !== null && el.name !== ''
        ? el.name
        : (el && el.getAttribute ? el.getAttribute('name') : null);
      if (fieldName === name) return el;
    }
    return null;
  }

  function inputValue(el) {
    if (!el) return '';
    if (el.value !== undefined && el.value !== null) return String(el.value);
    return el.getAttribute ? String(el.getAttribute('value') || '') : '';
  }

  // 仅接受包含完整可用结构的服务端面板片段，避免异常或截断响应清空现有表单与记录。
  function isValidPanelFragment(section) {
    if (!section) return false;
    if (section.id && String(section.id) !== 'deep-review') return false;
    var tag = String(section.tagName || '').toUpperCase();
    if (tag && tag !== 'SECTION') return false;
    if (!findNode(section, '[data-deep-review-feedback]')) return false;
    var forms = typeof section.querySelectorAll === 'function' ? section.querySelectorAll('form') : [];
    var estimateForm = null;
    for (var i = 0; i < forms.length; i++) {
      var form = forms[i];
      var action = form && form.getAttribute ? String(form.getAttribute('action') || '') : '';
      if (/\/deep-review\/estimate$/.test(action)) { estimateForm = form; break; }
    }
    if (!estimateForm) return false;
    var csrfInput = findNamedInput(estimateForm, '_csrf');
    var requestIdInput = findNamedInput(estimateForm, 'requestId');
    if (!csrfInput || !requestIdInput) return false;
    return inputValue(csrfInput) !== '' && inputValue(requestIdInput) !== '';
  }

  function parsePanelFragment(html) {
    var source = String(html);
    if (typeof DOMParser === 'function') {
      try {
        var parsed = new DOMParser().parseFromString(source, 'text/html');
        var section = parsed && typeof parsed.querySelector === 'function' ? parsed.querySelector('section#deep-review') : null;
        if (isValidPanelFragment(section)) return section;
      } catch (e) { /* 回退 template 解析 */ }
    }
    if (typeof document.createElement === 'function') {
      try {
        var template = document.createElement('template');
        if (template) {
          template.innerHTML = source;
          var root = template.content || template;
          var found = root && typeof root.querySelector === 'function' ? root.querySelector('section#deep-review') : null;
          if (isValidPanelFragment(found)) return found;
        }
      } catch (e) { /* 忽略解析异常 */ }
    }
    return null;
  }

  // 局部替换失败时回滚到旧子节点，保证原记录、表单与按钮仍可继续使用。
  function replacePanelChildren(root, children, snapshot) {
    var oldChildren = childList(root);
    try {
      if (typeof root.replaceChildren === 'function') {
        root.replaceChildren.apply(root, children);
      } else {
        for (var i = 0; i < oldChildren.length; i++) removeNode(oldChildren[i]);
        for (var j = 0; j < children.length; j++) {
          if (typeof root.appendChild === 'function') root.appendChild(children[j]);
        }
      }
      restoreOpenRaw(root, snapshot.openRawIds);
      restoreSelections(root, snapshot.selections);
    } catch (e) {
      try {
        if (typeof root.replaceChildren === 'function') {
          root.replaceChildren.apply(root, oldChildren);
        } else {
          var current = childList(root);
          for (var k = 0; k < current.length; k++) removeNode(current[k]);
          for (var m = 0; m < oldChildren.length; m++) {
            if (typeof root.appendChild === 'function') root.appendChild(oldChildren[m]);
          }
        }
      } catch (e2) { /* 回滚异常不影响向上报告失败 */ }
      throw e;
    }
  }

  function nonJsonMessage(status) {
    if (status === 429) return '请求过于频繁，请稍后再试。';
    return status ? '请求失败（HTTP ' + status + '），请刷新页面后重试。' : '请求失败，请刷新页面后重试。';
  }

  function startRequest(form, submitter, target, rowId, snapshot, params, csrf) {
    reqSeq += 1;
    var mySeq = reqSeq;
    activeSeq = mySeq;
    if (typeof panel.setAttribute === 'function') panel.setAttribute('aria-busy', 'true');

    var locked = collectSubmitButtons(panel).map(function (el) { return { el: el, wasDisabled: !!el.disabled }; });
    for (var i = 0; i < locked.length; i++) locked[i].el.disabled = true;

    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = null;

    function isCurrent() { return activeSeq === mySeq; }
    function clearTimer() {
      if (timer !== null && typeof clearTimeout === 'function') {
        try { clearTimeout(timer); } catch (e) { /* 忽略定时器清理异常 */ }
      }
      timer = null;
    }
    function releaseBusy() {
      if (typeof panel.removeAttribute === 'function') panel.removeAttribute('aria-busy');
      else if (typeof panel.setAttribute === 'function') panel.setAttribute('aria-busy', 'false');
    }
    function releaseButtons() {
      for (var j = 0; j < locked.length; j++) locked[j].el.disabled = locked[j].wasDisabled;
    }
    function focusAfter() {
      if (!snapshot.hadFocusInside) return;
      var trigger = findButtonInPanel(panel, target.action, rowId);
      if (trigger && focusNode(trigger)) return;
      var result = findNode(panel, '[data-deep-review-result]');
      if (result && focusNode(result)) return;
      var heading = findNode(panel, 'h2');
      if (heading) focusNode(heading);
    }
    function abortController() {
      if (controller && typeof controller.abort === 'function') {
        try { controller.abort(); } catch (e) { /* 忽略中止异常 */ }
      }
    }
    function finalize() {
      if (!isCurrent()) return;
      clearTimer();
      activeSeq = 0;
      releaseBusy();
      releaseButtons();
      focusAfter();
    }

    timer = setTimeout(function () {
      if (!isCurrent()) return;
      timer = null;
      activeSeq = 0;
      abortController();
      releaseBusy();
      releaseButtons();
      applyClientFeedback(panel, target.action, '请求超时，请稍后检查最新状态或重试。', 'error');
      focusAfter();
    }, TIMEOUT_MS);

    var options = {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-CSRF-Token': csrf || '',
      },
      body: params.toString(),
    };
    if (controller && controller.signal) options.signal = controller.signal;

    function handleAuthExpired() {
      applyClientFeedback(panel, target.action, '登录已过期，请重新登录。', 'error');
    }

    function handleResponse(res, text) {
      var status = res && typeof res.status === 'number' ? res.status : 0;
      if (status === 403) {
        var bodyText = String(text || '');
        var forbidden = bodyText.indexOf('来源校验失败') >= 0 ? '来源校验失败，请刷新页面后重试。'
          : bodyText.indexOf('表单已过期') >= 0 ? '表单已过期，请刷新页面后重试。'
            : '请求被拒绝，请刷新页面后重试。';
        applyClientFeedback(panel, target.action, forbidden, 'error');
        return;
      }
      var contentType = '';
      try {
        contentType = res && res.headers && typeof res.headers.get === 'function'
          ? (res.headers.get('content-type') || '') : '';
      } catch (e) { contentType = ''; }
      if (!/application\/json/i.test(contentType)) {
        applyClientFeedback(panel, target.action, nonJsonMessage(status), 'error');
        return;
      }
      var data = null;
      try { data = JSON.parse(String(text || '')); } catch (e) { data = null; }
      if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.message !== 'string') {
        applyClientFeedback(panel, target.action, nonJsonMessage(status), 'error');
        return;
      }
      var feedbackType = data.ok === true || data.type === 'ok' ? 'ok' : 'error';
      if (typeof data.html === 'string' && data.html.trim()) {
        var fresh = parsePanelFragment(data.html);
        if (!fresh) {
          applyClientFeedback(panel, target.action, '响应内容异常，请刷新页面后重试。', 'error');
          return;
        }
        replacePanelChildren(panel, childList(fresh), snapshot);
        return;
      }
      if (typeof data.html === 'string' || data.html === null || data.html === undefined) {
        if (typeof data.html === 'string' && data.html.trim()) return;
        applyClientFeedback(panel, target.action, data.message, feedbackType);
        return;
      }
      applyClientFeedback(panel, target.action, '响应内容异常，请刷新页面后重试。', 'error');
    }

    var pending;
    try {
      pending = fetch(target.path, options);
    } catch (e) {
      if (isCurrent()) applyClientFeedback(panel, target.action, '网络异常，请求未能完成，请检查连接后重试。', 'error');
      finalize();
      return;
    }
    Promise.resolve(pending).then(function (res) {
      if (!isCurrent()) return;
      if (res && (res.status === 401 || res.redirected === true)) {
        handleAuthExpired();
        return;
      }
      var reading;
      try {
        reading = res && typeof res.text === 'function' ? res.text() : '';
      } catch (e) { throw e; }
      return Promise.resolve(reading).then(function (text) {
        if (!isCurrent()) return;
        try {
          handleResponse(res, text);
        } catch (e) {
          if (isCurrent()) applyClientFeedback(panel, target.action, '更新面板失败，请刷新页面后重试。', 'error');
        }
      });
    }).catch(function () {
      if (!isCurrent()) return;
      applyClientFeedback(panel, target.action, '网络异常，请求未能完成，请检查连接后重试。', 'error');
    }).then(function () {
      finalize();
    });
  }

  panel.addEventListener('click', function (e) {
    var target = e.target;
    var btn = target && typeof target.closest === 'function'
      ? target.closest('button, input[type="submit"]') : null;
    if (!btn || btn.disabled) return;
    var form = btn.form || (typeof btn.closest === 'function' ? btn.closest('form') : null);
    lastSubmitClick = { btn: btn, form: form || null };
    if (typeof setTimeout === 'function') {
      setTimeout(function () {
        if (lastSubmitClick && lastSubmitClick.btn === btn) lastSubmitClick = null;
      }, 0);
    }
  });

  panel.addEventListener('submit', function (e) {
    if (activeSeq !== 0) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      return;
    }
    if (e.defaultPrevented) return;
    var form = e.target;
    if (!form) return;
    var submitter = e.submitter || null;
    if (!submitter && lastSubmitClick) {
      if (!lastSubmitClick.form || lastSubmitClick.form === form) submitter = lastSubmitClick.btn;
    }
    lastSubmitClick = null;
    var target = resolveTarget(form, submitter);
    if (!target) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    disarmArmed(panel);
    var rowId = rowIdOfForm(form);
    var snapshot = {
      openRawIds: collectOpenRawIds(panel),
      selections: collectSelections(panel),
      hadFocusInside: hasFocusInside(panel),
    };
    var params = serializeForm(form, submitter);
    var csrf = params.get('_csrf') || '';
    startRequest(form, submitter, target, rowId, snapshot, params, csrf);
  });
})();
