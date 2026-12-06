// 科技资讯翻译解读：原文 URL 规范化、来源提取、站内共用发布校验、Runner 白名单与 v28 迁移
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import {
  normalizeSourceUrl, isPublicHttpsUrl, extractReportSourceUrl,
} from '../src/lib/source-url.js';
import { validateInterpretationOutput, getInterpretationFormatSpec } from '../src/services/report-publish.js';
import { resolveInterpretationRunners } from '../src/services/discussion-models.js';

test('原文 URL 规范化：只放行公开 HTTPS，移除 fragment 与追踪参数并稳定排序', () => {
  assert.equal(normalizeSourceUrl('https://Example.com/a/?utm_source=x&b=2&a=1#frag'), 'https://example.com/a?a=1&b=2');
  assert.equal(normalizeSourceUrl('http://example.com/a'), '');
  assert.equal(normalizeSourceUrl('https://127.0.0.1/a'), '');
  assert.equal(normalizeSourceUrl('https://localhost/a'), '');
  assert.equal(normalizeSourceUrl('https://example.internal/a'), '');
  assert.equal(normalizeSourceUrl('https://user:pass@example.com/a'), '');
  assert.equal(normalizeSourceUrl('https://example.com:8443/a'), '');
  assert.equal(isPublicHttpsUrl('https://example.com/a'), true);
  assert.equal(isPublicHttpsUrl('ftp://example.com/a'), false);
});

test('从报告文首唯一识别原文出处；多候选或私密地址保持空', () => {
  assert.equal(extractReportSourceUrl('# 标题\n\n> 原文：https://example.com/a?utm_source=x\n\n正文'), 'https://example.com/a');
  assert.equal(extractReportSourceUrl('> https://a.example.com/x\n> https://b.example.com/y'), '');
  assert.equal(extractReportSourceUrl('# 标题\n\n正文没有原文链接'), '');
  assert.equal(extractReportSourceUrl('> https://10.0.0.1/x'), '');
});

test('站内权威校验：英文要求严格配对，中文拒绝双语围栏与无实质中文正文', () => {
  const spec = getInterpretationFormatSpec();
  assert.equal(spec.category, 'interpretation');
  assert.ok(spec.spec_markdown.length > 0);
  const en = '# 导读\n\n```en\nEnglish body\n```\n\n```zh\n中文正文\n```\n';
  assert.equal(validateInterpretationOutput(en, 'en').ok, true);
  const broken = '# 导读\n\n```en\nEnglish body\n```\n\n中文正文\n';
  assert.equal(validateInterpretationOutput(broken, 'en').ok, false);
  const zh = '# 中文解读\n\n' + '这是中文正文。'.repeat(30);
  assert.equal(validateInterpretationOutput(zh, 'zh').ok, true);
  assert.equal(validateInterpretationOutput(en, 'zh').ok, false);
  assert.equal(validateInterpretationOutput('English only text '.repeat(30), 'zh').ok, false);
  assert.equal(validateInterpretationOutput(zh, 'xx').ok, false);
});

test('v28 迁移新增翻译解读来源列与局部索引', () => {
  const db = openDb(':memory:');
  const cols = (table) => db.raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.ok(cols('topics').includes('source_url_norm'));
  assert.ok(cols('topics').includes('source_item_key'));
  assert.ok(cols('topics').includes('runner_type'));
  assert.ok(cols('topics').includes('runner_snapshot'));
  assert.ok(cols('reports').includes('source_url_norm'));
  db.close();
});

test('审批 Runner 白名单：四家来自生效配置或已认证盘点，未安装 CLI 被禁用', () => {
  const discussionModels = {
    info: () => ({
      active: { protocol: 1, id: 'default', rows: [
        { id: 'primary-chair', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' },
        { id: 'skeptic', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
        { id: 'advisor', provider: 'agy', model: 'gemini-3.8-flash-high', effort: 'high' },
      ] },
      inventory: { providers: {
        claude: { status: 'ok', stale: false, models: [{ id: 'claude-sonnet-5-5', efforts: ['high'] }] },
        codex: { status: 'ok', stale: false, models: [{ id: 'gpt-6.1-sol', efforts: ['high'] }] },
        agy: { status: 'ok', stale: false, models: [{ id: 'gemini-3.8-flash-high', efforts: ['high'] }] },
        opencode: { status: 'ok', stale: false, models: [{ id: 'opencode-go/glm-5.3', efforts: ['high'] }] },
      } },
    }),
  };
  const worker = { agents: { claude: '2.1', codex: '0.16', agy: '1.3', opencode: '1.2' } };
  const list = resolveInterpretationRunners({ discussionModels, worker });
  assert.deepEqual(list.map((x) => x.runnerType).sort(), ['agy', 'claude', 'codex', 'opencode']);
  const opencode = list.find((x) => x.runnerType === 'opencode');
  assert.equal(opencode.enabled, true);
  assert.equal(opencode.binding.modelFamily, 'glm');
  assert.equal(opencode.binding.originVendor, 'zhipu');
  assert.equal(opencode.binding.modelId, 'opencode-go/glm-5.3');
  const noCli = resolveInterpretationRunners({ discussionModels, worker: { agents: { ...worker.agents, codex: '未安装' } } });
  assert.equal(noCli.find((x) => x.runnerType === 'codex').enabled, false);
});
