// 一键补标签：仪表盘计数与按钮、无匹配提示、补充结果提示必须与词表能力一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';

const form = { 'content-type': 'application/x-www-form-urlencoded' };

async function setup(t) {
  const db = openDb(':memory:');
  const app = buildApp({ db, config: {
    siteTitle: '测试站点', publicUrl: 'https://reports.test', adminUser: 'admin', adminPassword: 'tags-pass',
    sessionSecret: 'test-secret', secureCookies: false, maxUploadMB: 5, localConfigPath: '/nonexistent/auto-tag-config.json',
  } });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const login = await app.inject({ method: 'POST', url: '/admin/login', headers: form, payload: 'username=admin&password=tags-pass' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const get = (url) => app.inject({ url, cookies });
  const csrf = (await get('/admin')).body.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (url, data = {}) => app.inject({
    method: 'POST', url, cookies, headers: form, payload: new URLSearchParams({ _csrf: csrf, ...data }).toString(),
  });
  // 303 后的 flash 存在跳转页的会话里，跟随一次才能核对真实提示
  const flash = async (res) => {
    assert.equal(res.statusCode, 303);
    const next = await app.inject({
      url: res.headers.location, cookies: { ...cookies, ...Object.fromEntries(res.cookies.map((c) => [c.name, c.value])) },
    });
    assert.equal(next.statusCode, 200);
    return next.body;
  };
  const seed = (title, body = '一段与内置词表无关的正文内容。') => {
    const draft = app.store.createDraft({ sourceName: `${title}.md`, raw: `# ${title}\n\n${body}`, actor: 'test',
      overrides: { target: 'new', category: 'external' } });
    return app.store.commitDraft(draft.id, { publish: true }, 'test').report;
  };
  // 模拟历史遗留的无标签报告（新建时已按当前词表自动带标签）
  const clearTags = (id) => db.run("UPDATE reports SET tags = '' WHERE id = :id", { id });
  return { app, db, get, post, flash, seed, clearTags };
}

test('按钮只统计可补标签的报告；未匹配的报告给出手动入口，不再声称“没有可补充”', async (t) => {
  const s = await setup(t);
  const taggable = s.seed('Kubernetes 实践总结', '容器编排经验。');
  const unmatched = s.seed('工作节奏观察', '本文讨论团队节奏与协作方式。');
  s.clearTags(taggable.id);
  s.clearTags(unmatched.id);

  const page = (await s.get('/admin')).body;
  assert.match(page, /为 1 篇无标签报告补充标签/, '按钮只计可命中的 1 篇');
  assert.match(page, new RegExp(`/admin/reports/${unmatched.id}`), '未匹配报告给出手动编辑链接');
  assert.match(page, /未匹配到内置词表/);

  const body = await s.flash(await s.post('/admin/reports/auto-tag'));
  assert.match(body, /已为 1 篇报告补充标签/);
  assert.equal(s.app.store.getReport(taggable.id).tags, 'Kubernetes');
  assert.equal(s.app.store.getReport(unmatched.id).tags, '', '未命中的报告保持无标签');

  // 再点一次：无标签但不可建议，提示扫描到 1 篇未匹配，而不是“没有可以自动补充”
  const again = await s.flash(await s.post('/admin/reports/auto-tag'));
  assert.match(again, /扫描了 1 篇无标签报告，未匹配到建议标签/);
  assert.doesNotMatch(again, /没有可以自动补充标签的报告/);
  const after = (await s.get('/admin')).body;
  assert.doesNotMatch(after, /\/admin\/reports\/auto-tag/, '没有可补标签的报告时不再显示按钮');
  assert.match(after, new RegExp(`/admin/reports/${unmatched.id}`), '手动入口仍在');
});

test('通用 AI 稿件可通过新增的「人工智能」词条补充标签', async (t) => {
  const s = await setup(t);
  const report = s.seed('AI 不会减少工作，只会让工作更密集', 'AI 提高效率的同时也增加了评审工作。');
  s.clearTags(report.id);
  assert.equal(s.app.store.stats().taggable, 1);
  const body = await s.flash(await s.post('/admin/reports/auto-tag'));
  assert.match(body, /已为 1 篇报告补充标签/);
  assert.equal(s.app.store.getReport(report.id).tags, '人工智能');
});

test('没有无标签报告时既无按钮也无提示，提交后明确说明无需补充', async (t) => {
  const s = await setup(t);
  s.seed('GitOps 实践', 'Argo CD 发布流程。');
  const page = (await s.get('/admin')).body;
  assert.doesNotMatch(page, /\/admin\/reports\/auto-tag/);
  assert.doesNotMatch(page, /未匹配到内置词表/);
  const body = await s.flash(await s.post('/admin/reports/auto-tag'));
  assert.match(body, /没有需要补充标签的报告/);
});
