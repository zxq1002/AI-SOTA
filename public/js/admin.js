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
    if (btn.dataset.armed === '1') return;
    e.preventDefault();
    var original = btn.textContent;
    btn.dataset.armed = '1';
    btn.classList.add('armed');
    btn.textContent = btn.getAttribute('data-confirm');
    setTimeout(function () {
      btn.dataset.armed = '';
      btn.classList.remove('armed');
      btn.textContent = original;
    }, 4000);
  });

  // 表单提交后禁用按钮，避免重复提交
  document.addEventListener('submit', function (e) {
    var f = e.target;
    setTimeout(function () {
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

  // 议题审批：选择 Runner 后查询并展示该 Runner 最近一次额度快照。
  var runnerSelect = document.querySelector('[data-runner-select]');
  var runnerBox = document.querySelector('[data-runner-preflight]');
  if (runnerSelect && runnerBox) {
    var runnerBlocks = Array.prototype.slice.call(runnerBox.querySelectorAll('[data-preflight-runner-block]'));
    var runnerEndpoint = runnerBox.getAttribute('data-endpoint') || '/admin/topics/worker/preflight';
    var levelBadges = ['ok', 'warn', 'danger'];

    var blockFor = function (runner) {
      var block = runnerBlocks.filter(function (item) {
        return item.getAttribute('data-preflight-runner-block') === runner;
      })[0];
      if (!block) {
        block = document.createElement('div');
        block.setAttribute('data-preflight-runner-block', runner);
        runnerBox.appendChild(block);
        runnerBlocks.push(block);
      }
      return block;
    };

    var reqSeq = 0;

    var showOnlyRunnerBlock = function (runner) {
      runnerBlocks.forEach(function (block) {
        block.hidden = block.getAttribute('data-preflight-runner-block') !== runner;
      });
    };

    var renderRunnerPreflight = function (data) {
      var block = blockFor(data.runner || runnerSelect.value);
      showOnlyRunnerBlock(data.runner || runnerSelect.value);
      block.hidden = false;
      block.textContent = '';
      var head = document.createElement('p');
      var badge = document.createElement('span');
      badge.className = 'badge ' + (data.found ? (levelBadges[data.level] || '') : 'off');
      badge.textContent = data.found ? (data.provider + ' ' + data.label) : '未检查';
      head.appendChild(badge);
      var time = document.createElement('span');
      time.className = 'worker-check-time';
      time.textContent = data.found ? (data.checkedAtText || data.checkedAt || data.atText || '') : '';
      head.appendChild(document.createTextNode(' '));
      head.appendChild(time);
      block.appendChild(head);
      if (data.found && data.lines && data.lines.length) {
        var list = document.createElement('ul');
        data.lines.forEach(function (line) {
          var item = document.createElement('li');
          item.textContent = line;
          list.appendChild(item);
        });
        block.appendChild(list);
      } else {
        var hint = document.createElement('p');
        hint.className = 'hint';
        hint.textContent = data.found ? '本次检查没有可显示的明细。' : '暂无该 Runner 的额度检查记录。';
        block.appendChild(hint);
      }
    };

    var showRunner = function (runner, query) {
      var seq = ++reqSeq;
      showOnlyRunnerBlock(runner);
      if (!query || !runner) return;
      fetch(runnerEndpoint + '?runner=' + encodeURIComponent(runner), {
        credentials: 'same-origin', headers: { accept: 'application/json' }
      }).then(function (response) {
        return response.ok ? response.json() : null;
      }).then(function (data) {
        // 快速切换或清空选择时丢弃过期响应，避免晚到的旧 Runner 结果覆盖当前选择。
        if (!data || seq !== reqSeq || runnerSelect.value !== runner || data.runner !== runner) return;
        renderRunnerPreflight(data);
      }).catch(function () { /* 保留服务端渲染的快照 */ });
    };

    runnerSelect.addEventListener('change', function () { showRunner(runnerSelect.value, true); });
    showRunner(runnerSelect.value, false);
  }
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
