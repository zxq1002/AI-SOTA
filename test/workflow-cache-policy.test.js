// 工作流缓存策略：workflow_dispatch 默认分支上下文必须禁用 Actions 缓存，避免不可信 PR 代码投毒。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';

const WORKFLOWS = ['ci.yml', 'tri-agent-dev.yml'];

function readWorkflow(name) {
  return readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
}

test('workflow_dispatch 工作流禁用 Actions 缓存且不得启用 setup-node 缓存', () => {
  for (const name of WORKFLOWS) {
    const wf = loadYaml(readWorkflow(name));
    assert.equal(wf['cache-mode'], 'none', `${name} 需在 workflow 级声明 cache-mode: none`);
    for (const [jobId, job] of Object.entries(wf.jobs || {})) {
      if (job?.['cache-mode'] !== undefined) {
        assert.equal(job['cache-mode'], 'none', `${name}#${jobId} 不得覆盖为可读写缓存`);
      }
      for (const step of job?.steps || []) {
        const uses = typeof step.uses === 'string' ? step.uses : '';
        assert.doesNotMatch(uses, /^actions\/cache(\/|@)/, `${name}#${jobId} 不得使用 ${uses}`);
        if (/^actions\/setup-node@/.test(uses)) {
          assert.equal(step.with?.cache, undefined, `${name}#${jobId} setup-node 不得启用 cache`);
        }
      }
    }
  }
});
