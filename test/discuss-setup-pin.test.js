import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// deploy/discuss-setup.sh 第 4a 段：按讨论组入口是否读取固定配置决定是否以模型用户安装 Octopus 固定副本。
// 只抽出这一段运行，sudo 用替身（记录参数后直接执行），不需要 root。
const setup = readFileSync(new URL('../deploy/discuss-setup.sh', import.meta.url), 'utf8');
const block = setup.slice(setup.indexOf('# ---------- 4a.'), setup.indexOf('# ---------- 4b.'));
const PINNED_ENTRY = 'pin_config="$COUNCIL_ROOT/.claude/octopus-pin.json"\n';
const OLD_ENTRY = 'COUNCIL_PLUGIN_ORCH="${COUNCIL_PLUGIN_ORCH:-}"\n';

function fixture(t, { entry, installer }) {
  const base = mkdtempSync(join(tmpdir(), 'discuss-pin-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'discussion');
  mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
  mkdirSync(join(base, 'bin'));
  if (entry !== undefined) writeFileSync(join(dir, 'scripts/lib/council-env.sh'), entry);
  if (installer !== undefined) writeFileSync(join(dir, 'scripts/octopus-pin.sh'), installer);
  const log = join(base, 'sudo.log');
  writeFileSync(join(base, 'bin/sudo'), `#!/usr/bin/env bash\na="$*"; printf '%s\\n' "\${a//$'\\n'/ }" >> '${log}'\nwhile [ $# -gt 0 ]; do case "$1" in -u) shift 2;; -H|-n) shift;; *) break;; esac; done\nexec "$@"\n`);
  chmodSync(join(base, 'bin/sudo'), 0o755);
  const run = () => spawnSync('bash', ['-c', `set -euo pipefail
ok(){ printf '  ✓ %s\\n' "$*"; }; warn(){ printf '  ! %s\\n' "$*"; }; die(){ printf '  ✗ %s\\n' "$*" >&2; exit 1; }
${block}
echo 继续部署`], { encoding: 'utf8', env: { ...process.env, PATH: `${join(base, 'bin')}:${process.env.PATH}`, DISCUSS_DIR: dir, DISCUSS_USER: 'aidg' } });
  return { dir, run, sudoCalls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

for (const pinned of ['11.14.0-215883532d88', '11.15.3-f6f3c73dea5d']) {
  test(`pinned entry installs ${pinned} as the model user with -H and continues`, (t) => {
    const f = fixture(t, { entry: PINNED_ENTRY, installer: `echo 下载中\necho "已安装固定副本：$HOME/.claude-octopus/pinned/${pinned}"\n` });
    const r = f.run();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`/${pinned}`), r.stdout);
    assert.match(r.stdout, /✓ Octopus 已安装固定副本/);
    assert.match(r.stdout, /继续部署/);
    assert.ok(f.sudoCalls().some((c) => c.startsWith('-u aidg -H env DISCUSS_DIR=')), f.sudoCalls().join('\n'));
    assert.ok(f.sudoCalls().every((c) => c.startsWith('-u aidg ')));
  });
}

test('installer failure aborts deployment', (t) => {
  const r = fixture(t, { entry: PINNED_ENTRY, installer: 'echo 摘要不符 >&2\nexit 1\n' }).run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /固定副本安装或核对失败.*摘要不符/);
  assert.doesNotMatch(r.stdout, /继续部署/);
});

test('pinned entry without the installer aborts deployment', (t) => {
  const r = fixture(t, { entry: PINNED_ENTRY }).run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /缺少 scripts\/octopus-pin\.sh/);
});

test('old discussion group version without pin support skips installation', (t) => {
  const f = fixture(t, { entry: OLD_ENTRY });
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /入口不使用固定插件副本：跳过安装/);
  assert.match(r.stdout, /继续部署/);
});

test('rollback over a newer version ignores the stale installer left by the overlay sync', (t) => {
  // 先部署新版本、再覆盖解压旧版本：入口被旧版本覆盖，新版本的安装脚本残留且已无法配合旧适配器运行
  const f = fixture(t, { entry: OLD_ENTRY, installer: 'echo "固定席位配置/插件适配失败：未知操作" >&2\nexit 1\n' });
  mkdirSync(join(f.dir, '.claude'));
  writeFileSync(join(f.dir, '.claude/octopus-pin.json'), '{"plugin_version":"11.14.0"}\n');
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /跳过安装/);
  assert.ok(!f.sudoCalls().some((c) => c.includes('octopus-pin.sh') || c.includes('bash -c')), f.sudoCalls().join('\n'));
});
