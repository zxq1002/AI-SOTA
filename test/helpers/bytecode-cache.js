// 验证加载仓库 Python 脚本的测试不会向 scripts/ 写入字节码缓存。
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_ROOT = fileURLToPath(new URL('../../scripts', import.meta.url));

export function listBytecodeCaches(root = SCRIPTS_ROOT) {
  const entries = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__') entries.push(`${rel}/`);
        else walk(join(dir, entry.name), rel);
      } else if (entry.name.endsWith('.pyc')) {
        entries.push(rel);
      }
    }
  };
  walk(root, '');
  return entries.sort();
}

export function snapshotBytecodeCaches() {
  return listBytecodeCaches();
}

export function assertNoNewBytecodeCaches(before) {
  assert.deepEqual(listBytecodeCaches(), before, 'Python 模块加载测试不得向 scripts/ 写入字节码缓存');
}
