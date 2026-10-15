import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';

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

test('openDb 在数据库版本高于代码支持的迁移版本时拒绝启动', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sota-db-test-'));
  const file = join(dir, 'future.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(file);
  db.setMeta('schema_version', '999');
  db.close();
  assert.throws(() => openDb(file), /数据库版本 \(999\) 高于当前代码支持的版本/);
});
