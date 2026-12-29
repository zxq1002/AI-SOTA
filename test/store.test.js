import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createStore, parseAuditPositiveInt, AUDIT_DEFAULT_PAGE_SIZE, AUDIT_MAX_PAGE_SIZE } from '../src/services/store.js';

function fixture(t, count = 8) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db);
  db.tx(() => {
    for (let id = 1; id <= count; id++) {
      const created = new Date(Date.UTC(2026, 0, 1) + id * 1000).toISOString();
      db.run(`INSERT INTO reports(id, slug, source_key, title, summary, tags, status, created_at, updated_at, published_at)
        VALUES(:id, :slug, :slug, :title, '摘要', '分页', 'published', :created, :created, :created)`,
      { id, slug: `report-${id}`, title: `报告 ${id}`, created });
      db.run(`INSERT INTO versions(id, report_id, seq, content, html, content_sha256, created_at)
        VALUES(:id, :id, 1, 'needle alpha 正文', '<p>正文</p>', :hash, :created)`,
      { id, hash: `hash-${id}`, created });
      db.run('UPDATE reports SET current_version_id = :id WHERE id = :id', { id });
    }
  });
  const group = (ids, primary = null) => {
    const gid = store.saveGroup({ title: `分组 ${ids[0]}` }, 'test');
    ids.forEach((id, index) => store.setReportGroup(id, gid, index + 1, 'test'));
    if (primary) store.setGroupPrimary(gid, primary, 'test');
    return gid;
  };
  return { db, store, group };
}

test('首页分组与平铺分页包含超过 2000 篇的全部报告', (t) => {
  const { store, group } = fixture(t, 2205);
  const gid = group([1, 2205], 1);
  const flat = store.listFolded({ publicOnly: true, flat: true, pageSize: 200, page: 12 });
  assert.equal(flat.total, 2205);
  assert.equal(flat.reports, 2205);
  assert.equal(flat.pages, 12);
  assert.deepEqual(flat.items.map((item) => item.report.id), [5, 4, 3, 2, 1]);

  const folded = store.listFolded({ publicOnly: true, pageSize: 200, page: 12 });
  assert.equal(folded.total, 2204);
  assert.equal(folded.reports, 2205);
  assert.equal(folded.pages, 12);
  const item = folded.items.find((item) => item.type === 'group');
  assert.equal(item.group.id, gid);
  assert.equal(item.main.id, 1, '旧主报告仍决定分组排序位置');
  assert.deepEqual(item.attached.map((report) => report.id), [2205]);
  assert.equal(item.total, 2);
});

test('分组筛选只展示命中且可见的成员，整组数量不受筛选影响', (t) => {
  const { db, store, group } = fixture(t);
  group([1, 2, 3, 4, 5], 1);
  db.run("UPDATE reports SET tags = '其他', category = 'discussion' WHERE id = 1");
  db.run("UPDATE reports SET visibility = 'private' WHERE id = 4");
  db.run("UPDATE reports SET status = 'unpublished' WHERE id = 5");
  db.run("UPDATE reports SET tags = '分页,%_\\', title = 'needle 100%_\\' WHERE id = 2");

  for (const filter of [{ tag: '分页' }, { category: 'external' }, { q: 'needle alpha' }]) {
    const list = store.listFolded({ publicOnly: true, ...filter });
    const item = list.items.find((item) => item.type === 'group');
    assert.equal(item.main.id, filter.q ? 1 : 2);
    assert.deepEqual(item.attached.map((report) => report.id), filter.q ? [2, 3] : [3]);
    assert.equal(item.total, 3, '私密和下架报告不计入公开组内总数');
    assert.ok(!list.items.some((item) => item.report && [4, 5].includes(item.report.id)));
  }
  for (const filter of [{ tag: '%_\\' }, { q: '100%_\\ alpha' }]) {
    const list = store.listFolded({ publicOnly: true, ...filter });
    assert.equal(list.reports, 1, 'LIKE 特殊字符按字面搜索，多词可分别命中标题和正文');
    assert.equal(list.items[0].main.id, 2);
    assert.deepEqual(list.items[0].attached, []);
    assert.equal(list.items[0].total, 3);
  }
});

test('分组主报告不可见时按组内顺序回退，跨页不拆散组内成员', (t) => {
  const { db, store, group } = fixture(t);
  group([2, 7, 5], 7);
  db.run("UPDATE reports SET visibility = 'private' WHERE id = 7");
  const first = store.listFolded({ publicOnly: true, pageSize: 2 });
  assert.deepEqual(first.items.map((item) => item.report.id), [8, 6]);
  const last = store.listFolded({ publicOnly: true, pageSize: 2, page: 999 });
  assert.equal(last.page, 3);
  assert.equal(last.items[0].main.id, 2);
  assert.deepEqual(last.items[0].attached.map((report) => report.id), [5]);
  const admin = store.listFolded({ status: 'published' }).items.find((item) => item.type === 'group');
  assert.equal(admin.main.id, 7);
  assert.deepEqual(admin.attached.map((report) => report.id), [2, 5]);
  assert.equal(admin.total, 3);
});

test('页码和每页数量归一为有限整数，空列表返回第一页', (t) => {
  const { store } = fixture(t, 0);
  for (const page of ['1.5', 'Infinity', '1e309', '-2', 'NaN', '0', '999999999999999999999']) {
    const list = store.listFolded({ publicOnly: true, page, pageSize: '2.5' });
    assert.equal(list.page, 1);
    assert.equal(list.pageSize, 2);
    assert.equal(list.pages, 1);
    assert.equal(list.total, 0);
    assert.deepEqual(list.items, []);
    const reports = store.listReports({ page, pageSize: 'Infinity' });
    assert.ok(Number.isSafeInteger(reports.page));
    assert.equal(reports.pageSize, 20);
    assert.deepEqual(reports.rows, []);
  }
});

test('相同日期的报告分页顺序稳定，并保留置顶优先级', (t) => {
  const { db, store } = fixture(t);
  db.run("UPDATE reports SET created_at = '2026-01-01', updated_at = '2026-01-01', published_at = '2026-01-01'");
  db.run('UPDATE reports SET pinned = 1 WHERE id = 1');
  assert.deepEqual(store.listFolded({ publicOnly: true, flat: true, pageSize: 3 }).items.map((item) => item.report.id), [1, 8, 7]);
  assert.deepEqual(store.listFolded({ publicOnly: true, flat: true, pageSize: 3, page: 2 }).items.map((item) => item.report.id), [6, 5, 4]);
});

test('首页查询数量不随当前页分组数量增长，仅加载当前页报告详情', (t) => {
  const { db, store, group } = fixture(t, 100);
  for (let id = 1; id <= 100; id += 2) group([id, id + 1]);
  const calls = [];
  for (const method of ['all', 'get']) {
    const original = db[method];
    db[method] = (...args) => {
      const result = original(...args);
      calls.push({ sql: args[0], rows: Array.isArray(result) ? result.length : 1 });
      return result;
    };
  }
  const list = store.listFolded({ publicOnly: true, pageSize: 20 });
  assert.equal(list.items.length, 20);
  assert.equal(list.reports, 100);
  assert.ok(calls.length <= 4, `20 个分组应至多 4 次查询，实际 ${calls.length} 次`);
  const details = calls.filter((call) => call.sql.includes('version_count'));
  assert.ok(details.reduce((n, call) => n + call.rows, 0) <= 60, '报告详情只读取当前页的主报告及组内成员');
});

test('后台分组候选完整读取超过 2000 篇的报告，仅排除本组成员', (t) => {
  const { db, store, group } = fixture(t, 2205);
  const gid = group([1, 2205]);
  const other = group([2, 3]);
  db.run("UPDATE reports SET visibility = 'private' WHERE id = 2");
  db.run("UPDATE reports SET status = 'unpublished' WHERE id = 3");
  const candidates = store.groupCandidates(gid);
  assert.equal(candidates.length, 2203);
  assert.equal(candidates[0].id, 2204);
  assert.equal(candidates.at(-1).id, 2, '较旧报告仍可选');
  assert.ok(!candidates.some((r) => r.group_id === gid));
  assert.equal(candidates.find((r) => r.id === 2).group_id, other, '其他分组的私密报告仍可由管理员移入');
  assert.ok(candidates.some((r) => r.id === 3), '下架报告仍可加入分组');
  assert.deepEqual(Object.keys(candidates[0]).sort(), ['group_id', 'id', 'title'], '只加载下拉框所需字段');
});

function seedAudit(db, count) {
  for (let i = 1; i <= count; i += 1) {
    db.run(`INSERT INTO audit(at, actor, action, target, detail)
      VALUES(:at, :actor, :action, :target, :detail)`, {
      at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      actor: 'admin', action: 'report.update', target: `report-${i}`, detail: JSON.stringify({ i }),
    });
  }
}

test('审计分页严格解析十进制正整数、按 id 倒序且越界钳制到末页', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db);
  seedAudit(db, 120);

  for (const value of [1, 2, '2', ' 50 ', '999999']) {
    assert.equal(parseAuditPositiveInt(value, 7), Number(String(value).trim()));
  }
  for (const value of [0, -1, '0', '-5', 'abc', 2.5, '2.5', '0x10', '1e2', '1e309', '02', '+2',
    ['2', '3'], '9'.repeat(100), '999999999999999999999', Number.NaN, Infinity, {}, true, '']) {
    assert.equal(parseAuditPositiveInt(value, 7), 7, `非法页码应回退：${String(value)}`);
  }

  const first = store.listAudit({ pageSize: 50 });
  assert.equal(first.total, 120);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 50);
  assert.equal(first.pages, 3);
  assert.deepEqual(first.rows.map((r) => r.id), Array.from({ length: 50 }, (_, i) => 120 - i));

  const second = store.listAudit({ page: 2, pageSize: 50 });
  assert.deepEqual(second.rows.map((r) => r.id), Array.from({ length: 50 }, (_, i) => 70 - i));
  const third = store.listAudit({ page: 3, pageSize: 50 });
  assert.deepEqual(third.rows.map((r) => r.id), Array.from({ length: 20 }, (_, i) => 20 - i));

  for (const page of [0, -1, '0', '-5', 'abc', 2.5, '2.5', '0x10', '1e2', '1e309', '02', '+2',
    ['2', '3'], '9'.repeat(100), '999999999999999999999', Number.NaN, Infinity]) {
    const list = store.listAudit({ page, pageSize: 50 });
    assert.equal(list.page, 1, `非法页码应回退第 1 页：${String(page)}`);
    assert.deepEqual(list.rows.map((r) => r.id), first.rows.map((r) => r.id));
  }
  for (const page of ['999999', 999999]) {
    const list = store.listAudit({ page, pageSize: 50 });
    assert.equal(list.page, 3);
    assert.deepEqual(list.rows.map((r) => r.id), third.rows.map((r) => r.id));
  }

  for (const pageSize of [-5, '-10', 0, 2.5, '2.5', '0x32', '5e1', '50abc', ['20'], '9'.repeat(100)]) {
    const list = store.listAudit({ pageSize });
    assert.equal(list.pageSize, AUDIT_DEFAULT_PAGE_SIZE, `非法每页条数应回退：${String(pageSize)}`);
    assert.equal(list.rows.length, 50);
  }
  assert.equal(store.listAudit({ pageSize: 10 }).rows.length, 10);
  assert.equal(store.listAudit({ pageSize: 20 }).rows.length, 20);
  const capped = store.listAudit({ pageSize: 999999 });
  assert.equal(capped.pageSize, AUDIT_MAX_PAGE_SIZE);
  assert.equal(capped.rows.length, 120);
  const legacy = store.listAudit(300);
  assert.equal(legacy.pageSize, AUDIT_MAX_PAGE_SIZE);
  assert.equal(legacy.rows.length, 120);
});

test('审计分页空表返回空状态，超过 300 条后仍可翻到最早记录且不重不漏', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db);

  assert.deepEqual(store.listAudit(), { rows: [], total: 0, page: 1, pageSize: 50, pages: 1 });

  seedAudit(db, 320);
  const first = store.listAudit();
  assert.equal(first.total, 320);
  assert.equal(first.pages, 7);
  assert.equal(first.page, 1);
  const last = store.listAudit({ page: 7 });
  assert.equal(last.page, 7);
  assert.deepEqual(last.rows.map((r) => r.id), Array.from({ length: 20 }, (_, i) => 20 - i));

  const seen = new Set();
  for (let page = 1; page <= 7; page += 1) {
    for (const row of store.listAudit({ page }).rows) {
      assert.ok(!seen.has(row.id), `第 ${page} 页出现重复记录 ${row.id}`);
      seen.add(row.id);
    }
  }
  assert.equal(seen.size, 320);
});

test('listAudit 在单次只读快照内计数取页，写锁不阻塞且异常回滚后可复用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sota-audit-'));
  const file = join(dir, 'site.db');
  const db1 = openDb(file);
  const db2 = openDb(file);
  t.after(() => {
    try { db1.close(); } catch { /* 已关闭 */ }
    try { db2.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });
  const store = createStore(db1);
  seedAudit(db1, 5);

  // 外部写连接持有写事务时，只读分页不触发 SQLITE_BUSY
  db2.exec('BEGIN IMMEDIATE');
  try {
    assert.equal(store.listAudit({ pageSize: 2 }).total, 5);
  } finally {
    db2.exec('COMMIT');
  }

  // COUNT(*) 之后另一连接提交的新记录不进入本次响应的快照
  const originalGet = db1.get;
  let inserted = false;
  db1.get = (sql, params) => {
    const result = originalGet(sql, params);
    if (!inserted && sql.includes('COUNT(*)')) {
      inserted = true;
      db2.run(`INSERT INTO audit(at, actor, action, target, detail)
        VALUES(:at, :actor, :action, :target, :detail)`, {
        at: new Date().toISOString(), actor: 'admin', action: 'report.update', target: 'during-snapshot', detail: '{}',
      });
    }
    return result;
  };
  const snapshot = store.listAudit({ pageSize: 50 });
  db1.get = originalGet;
  assert.equal(inserted, true);
  assert.equal(snapshot.total, 5);
  assert.ok(!snapshot.rows.some((r) => r.target === 'during-snapshot'));
  assert.equal(store.listAudit().total, 6);

  // 查询抛错时回滚，恢复后同一连接仍可继续分页与写入
  db1.get = () => { throw new Error('boom'); };
  assert.throws(() => store.listAudit(), /boom/);
  db1.get = originalGet;
  assert.equal(store.listAudit().total, 6);
  db1.tx(() => db1.run(`INSERT INTO audit(at, actor, action, target, detail)
    VALUES(:at, :actor, :action, :target, :detail)`, {
    at: new Date().toISOString(), actor: 'admin', action: 'report.update', target: 'after-recovery', detail: '{}',
  }));
  assert.equal(store.listAudit().total, 7);

  // 外层事务中调用必须直接失败，不得静默复用
  assert.throws(() => db1.tx(() => store.listAudit()), /transaction/i);
  assert.equal(store.listAudit().total, 7);
});

test('openDb 在数据库版本高于代码支持的迁移版本时拒绝启动', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sota-db-test-'));
  const file = join(dir, 'future.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(file);
  db.setMeta('schema_version', '999');
  db.close();
  assert.throws(() => openDb(file), /数据库版本 \(999\) 高于当前代码支持的版本/);
});

test('报告 MCP 受控读取范围：公开/双读 SQL、当前版本归属、片段二次校验与未知枚举 fail-closed', (t) => {
  const { db, store, group } = fixture(t, 6);
  const gid = group([1, 2, 3, 4, 5, 6]);
  // 1 公开已上架；2 私有已上架；3 草稿；4 未知可见性；5 无当前版本；6 当前版本错挂报告 1
  db.run("UPDATE reports SET visibility = 'private' WHERE id = 2");
  db.run("UPDATE reports SET status = 'draft' WHERE id = 3");
  db.run("UPDATE reports SET visibility = 'secret' WHERE id = 4");
  db.run('UPDATE reports SET current_version_id = NULL WHERE id = 5');
  db.run('UPDATE reports SET current_version_id = 1 WHERE id = 6');
  db.run("UPDATE versions SET content = 'needle alpha secret-token private 正文' WHERE id = 2");
  db.run("UPDATE versions SET content = 'needle alpha public 正文' WHERE id = 1");
  // 列表 SQL：两种 MCP 范围都要求已上架 + 有效当前版本；未知可见性不命中
  const publicList = store.listReports({ mcpReadScope: 'mcp-public', q: 'needle', pageSize: 10, clampPage: false });
  assert.equal(publicList.total, 1);
  assert.deepEqual(publicList.rows.map((row) => row.id), [1]);
  const dualList = store.listReports({ mcpReadScope: 'mcp-public-private', q: 'needle', pageSize: 10, clampPage: false });
  assert.equal(dualList.total, 2);
  assert.deepEqual(dualList.rows.map((row) => row.id).sort(), [1, 2]);
  const over = store.listReports({ mcpReadScope: 'mcp-public-private', q: 'needle', pageSize: 1, page: 9, clampPage: false });
  assert.equal(over.page, 9);
  assert.deepEqual(over.rows, []);
  // 显式公开限制优先于双读范围，且保持既有 publicOnly 语义（不额外收紧旧后台/站点调用）
  const explicitPublic = store.listReports({ publicOnly: true, mcpReadScope: 'mcp-public-private', q: 'needle' });
  const legacyPublic = store.listReports({ publicOnly: true, q: 'needle' });
  assert.equal(explicitPublic.total, legacyPublic.total);
  assert.deepEqual(explicitPublic.rows.map((row) => row.id), legacyPublic.rows.map((row) => row.id));
  assert.ok(!explicitPublic.rows.some((row) => row.id === 2), '显式公开限制不得带入私有报告');
  // 组内成员使用同一受控范围与版本归属
  assert.deepEqual(store.groupMembers(gid, { mcpReadScope: 'mcp-public' }).map((row) => row.id), [1]);
  assert.deepEqual(store.groupMembers(gid, { mcpReadScope: 'mcp-public-private' }).map((row) => row.id).sort(), [1, 2]);
  assert.deepEqual(store.groupMembers(gid, { publicOnly: true }).map((row) => row.id).includes(2), false);
  // 片段二次读取绑定当前版本、状态与可见性；错版本/缺版本返回空
  assert.equal(store.snippet(2, 'secret', { mcpReadScope: 'mcp-public', currentVersionId: 2 }), '');
  assert.ok(store.snippet(2, 'secret', { mcpReadScope: 'mcp-public-private', currentVersionId: 2 }).includes('secret'));
  assert.equal(store.snippet(2, 'secret', { mcpReadScope: 'mcp-public-private', currentVersionId: 1 }), '');
  assert.equal(store.snippet(2, 'secret', { mcpReadScope: 'mcp-public-private' }), '');
  assert.ok(store.snippet(1, 'public', { mcpReadScope: 'mcp-public', currentVersionId: 1 }).includes('public'));
  // 非受控路径保持原行为（不传 mcpReadScope 不改变既有调用）
  assert.ok(store.listReports({}).rows.some((row) => row.id === 2));
  // 未知受控枚举值一律 Fail-Closed，且显式 publicOnly 组合也不能静默忽略
  for (const fn of [
    () => store.listReports({ mcpReadScope: 'public' }),
    () => store.listReports({ publicOnly: true, mcpReadScope: 'bad' }),
    () => store.listFolded({ mcpReadScope: 'bad' }),
    () => store.groupMembers(gid, { mcpReadScope: 'bad' }),
    () => store.snippet(1, 'needle', { mcpReadScope: 'bad', currentVersionId: 1 }),
  ]) {
    assert.throws(fn, /Invalid MCP report read scope/);
  }
});

test('listReports 支持 SQL 时间窗口、time_basis 排序与不钳位分页，getGroupsByIds 批量返回公开分组信息', (t) => {
  const { db, store, group } = fixture(t, 4);
  const gid = group([1, 2]);
  // report-1: 新版本旧发布；report-2: 旧版本新发布；report-3 旧；report-4 新
  db.run("UPDATE versions SET created_at = '2026-12-22T00:00:00.000Z' WHERE report_id = 1");
  db.run("UPDATE reports SET published_at = '2026-09-01T00:00:00.000Z' WHERE id = 1");
  db.run("UPDATE versions SET created_at = '2026-10-01T00:00:00.000Z' WHERE report_id = 2");
  db.run("UPDATE reports SET published_at = '2026-12-21T00:00:00.000Z' WHERE id = 2");
  db.run("UPDATE versions SET created_at = '2026-10-02T00:00:00.000Z' WHERE report_id = 3");
  db.run("UPDATE reports SET published_at = '2026-10-02T00:00:00.000Z' WHERE id = 3");
  db.run("UPDATE versions SET created_at = '2026-12-20T00:00:00.000Z' WHERE report_id = 4");
  db.run("UPDATE reports SET published_at = '2026-12-20T00:00:00.000Z' WHERE id = 4");
  const since = '2026-12-01T00:00:00.000Z';
  const updated = store.listReports({ publicOnly: true, since, timeBasis: 'updated', pageSize: 10, page: 1 });
  assert.equal(updated.total, 2);
  assert.deepEqual(updated.rows.map((r) => r.id), [1, 4]);
  const published = store.listReports({ publicOnly: true, since, timeBasis: 'published', pageSize: 1, page: 1, clampPage: false });
  assert.equal(published.total, 2);
  assert.deepEqual(published.rows.map((r) => r.id), [2]);
  assert.equal(published.page, 1);
  const beyond = store.listReports({ publicOnly: true, since, timeBasis: 'published', pageSize: 1, page: 9, clampPage: false });
  assert.equal(beyond.page, 9);
  assert.deepEqual(beyond.rows, []);
  // 默认仍钳位末页
  const clamped = store.listReports({ publicOnly: true, since, timeBasis: 'published', pageSize: 1, page: 9 });
  assert.equal(clamped.page, 2);
  assert.deepEqual(clamped.rows.map((r) => r.id), [4]);
  const groups = store.getGroupsByIds([gid, gid, 0, null, 'bad']);
  assert.equal(groups.size, 1);
  assert.deepEqual(groups.get(gid), { slug: store.getGroup(gid).slug, title: store.getGroup(gid).title });
  assert.equal(Object.keys(groups.get(gid)).sort().join(','), 'slug,title');
  assert.equal(store.getGroupsByIds([]).size, 0);
});
