// deploy/bwrap-apparmor.sh：用假 apparmor_parser 与假的内核 profile 列表验证加载与按基线撤销的三条路径
// （原本不存在、原本已存在、加载或撤销失败）；磁盘与“内核”状态都须回到基线。真实内核行为须在目标服务器上验证。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'deploy', 'bwrap-apparmor.sh');
const tmp = mkdtempSync(join(tmpdir(), 'bwrap-aa-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const OFFICIAL = 'profile bwrap /usr/bin/bwrap {\n}\nprofile unpriv_bwrap {\n}\n';
const CUSTOM = '# 管理员自己的版本\nprofile bwrap /usr/bin/bwrap {\n}\n';

// 假 apparmor_parser：-N 列出文件中的 profile 名称；-r 加载（替换）；-R 卸载。内核状态写在 AA_KERNEL 文件中
const FAKE_PARSER = `#!/usr/bin/env bash
op="$1"; file="$2"
names=$(sed -n 's/^profile \\([^ ]*\\).*/\\1/p' "$file")
case "$op" in
  -N) printf '%s\\n' $names ;;
  -r) [ -z "\${FAKE_FAIL_LOAD:-}" ] || exit 1
      for n in $names; do grep -qx "$n (enforce)" "$AA_KERNEL" 2>/dev/null || echo "$n (enforce)" >> "$AA_KERNEL"; done ;;
  -R) [ -z "\${FAKE_FAIL_UNLOAD:-}" ] || exit 1
      for n in $names; do grep -vx "$n (enforce)" "$AA_KERNEL" > "$AA_KERNEL.tmp"; mv "$AA_KERNEL.tmp" "$AA_KERNEL"; done ;;
esac
`;

let n = 0;
function env(extra = {}) {
  const dir = join(tmp, `case-${++n}`);
  const e = {
    AA_ETC: join(dir, 'etc'), AA_EXTRA: join(dir, 'extra'), AA_KERNEL: join(dir, 'kernel'),
    AA_PARSER: join(dir, 'apparmor_parser'), BWRAP_STATE_DIR: join(dir, 'state'), PROBE_CMD: '',
  };
  for (const d of [e.AA_ETC, e.AA_EXTRA]) mkdirSync(d, { recursive: true });
  writeFileSync(join(e.AA_EXTRA, 'bwrap-userns-restrict'), OFFICIAL);
  writeFileSync(e.AA_KERNEL, '/usr/bin/man (enforce)\n');
  writeFileSync(e.AA_PARSER, FAKE_PARSER);
  chmodSync(e.AA_PARSER, 0o755);
  return { ...e, ...extra };
}
const run = (e, cmd, extra = {}) => spawnSync('bash', [SCRIPT, cmd], { env: { ...process.env, ...e, ...extra }, encoding: 'utf8' });
const kernel = (e) => readFileSync(e.AA_KERNEL, 'utf8').trim().split('\n').sort();
const etc = (e) => join(e.AA_ETC, 'bwrap-userns-restrict');

test('原本不存在：加载官方配置；撤销时先从内核卸载再删除文件', () => {
  const e = env();
  const a = run(e, 'apply');
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.equal(readFileSync(etc(e), 'utf8'), OFFICIAL);
  assert.deepEqual(kernel(e), ['/usr/bin/man (enforce)', 'bwrap (enforce)', 'unpriv_bwrap (enforce)']);
  assert.match(readFileSync(join(e.BWRAP_STATE_DIR, 'baseline'), 'utf8'), /file_existed=0\nloaded=\n/);
  // 重复部署不改写基线
  assert.equal(run(e, 'apply').status, 0);
  assert.match(readFileSync(join(e.BWRAP_STATE_DIR, 'baseline'), 'utf8'), /loaded=\n/);
  const r = run(e, 'rollback');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!existsSync(etc(e)));
  assert.deepEqual(kernel(e), ['/usr/bin/man (enforce)'], '内核中的 profile 已卸载，不靠重启');
  assert.ok(!existsSync(join(e.BWRAP_STATE_DIR, 'baseline')), '撤销完成后清除基线');
});

test('原本已存在：备份原文件，撤销时恢复并重新加载原配置', () => {
  const e = env();
  writeFileSync(etc(e), CUSTOM);
  writeFileSync(e.AA_KERNEL, '/usr/bin/man (enforce)\nbwrap (enforce)\n');
  assert.equal(run(e, 'apply').status, 0);
  assert.equal(readFileSync(etc(e), 'utf8'), OFFICIAL);
  assert.equal(readFileSync(join(e.BWRAP_STATE_DIR, 'bwrap-userns-restrict.orig'), 'utf8'), CUSTOM);
  assert.deepEqual(kernel(e), ['/usr/bin/man (enforce)', 'bwrap (enforce)', 'unpriv_bwrap (enforce)']);
  // 原配置没有 unpriv_bwrap：撤销须把官方配置多出的 profile 一并卸载
  const r = run(e, 'rollback');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(etc(e), 'utf8'), CUSTOM);
  assert.deepEqual(kernel(e), ['/usr/bin/man (enforce)', 'bwrap (enforce)']);
});

test('加载失败：按基线撤销，磁盘与内核回到原状并以非零退出', () => {
  const e = env();
  const a = run(e, 'apply', { FAKE_FAIL_LOAD: '1' });
  assert.notEqual(a.status, 0);
  assert.match(a.stdout, /加载 bwrap-userns-restrict 失败，按基线撤销/);
  assert.ok(!existsSync(etc(e)));
  assert.deepEqual(kernel(e), ['/usr/bin/man (enforce)']);
});

test('撤销失败：内核状态与基线不一致时告警、保留基线，不宣称撤销完成', () => {
  const e = env();
  assert.equal(run(e, 'apply').status, 0);
  const r = run(e, 'rollback', { FAKE_FAIL_UNLOAD: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /与基线不一致/);
  assert.ok(existsSync(join(e.BWRAP_STATE_DIR, 'baseline')));
  assert.doesNotMatch(r.stdout, /已按部署前基线撤销/);
});

test('文件已被删除但内核仍加载：用官方配置从内核卸载', () => {
  const e = env();
  assert.equal(run(e, 'apply').status, 0);
  rmSync(etc(e));
  assert.equal(run(e, 'rollback').status, 0);
  assert.deepEqual(kernel(e), ['/usr/bin/man (enforce)']);
});

test('沙箱探测：撤销后新进程的探测结果须与基线一致', () => {
  const e = env();
  const flag = join(tmp, `probe-${n}`);
  const probe = { PROBE_CMD: `test -f '${flag}'` };
  assert.equal(run(e, 'apply', probe).status, 0); // 基线：探测失败（修复前）
  assert.match(readFileSync(join(e.BWRAP_STATE_DIR, 'baseline'), 'utf8'), /probe=fail/);
  writeFileSync(flag, ''); // 撤销后探测仍然成功：与基线不一致
  const r = run(e, 'rollback', probe);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /沙箱探测为 ok，基线为 fail/);
});

test('没有基线时撤销不做改动；缺少官方配置时不加载', () => {
  const e = env();
  assert.equal(run(e, 'rollback').status, 0);
  rmSync(join(e.AA_EXTRA, 'bwrap-userns-restrict'));
  const a = run(e, 'apply');
  assert.notEqual(a.status, 0);
  assert.match(a.stdout, /缺少官方配置副本.*先运行 fetch/);
  assert.ok(!existsSync(join(e.BWRAP_STATE_DIR, 'baseline')));
});

// fetch：只从 apparmor-profiles 包中取出 bwrap-userns-restrict，不安装该包（安装会顺带强制加载约 20 个无关配置）
function fetchEnv({ system = false, downloadOk = true } = {}) {
  const e = env();
  const dir = dirname(e.AA_KERNEL);
  rmSync(e.AA_EXTRA, { recursive: true, force: true });
  const sys = join(dir, 'usr-share-extra');
  if (system) { mkdirSync(sys, { recursive: true }); writeFileSync(join(sys, 'bwrap-userns-restrict'), OFFICIAL); }
  const debRoot = join(dir, 'deb-root', 'usr/share/apparmor/extra-profiles');
  mkdirSync(debRoot, { recursive: true });
  writeFileSync(join(debRoot, 'bwrap-userns-restrict'), OFFICIAL);
  writeFileSync(join(debRoot, 'ping'), 'profile ping {}\n');
  const log = join(dir, 'apt.log');
  writeFileSync(join(dir, 'apt-get'), `#!/usr/bin/env bash\necho "$*" >> '${log}'\n[ "$1" = download ] || [ "$2" = download ] || exit 0\n${downloadOk ? "touch apparmor-profiles_4.0.1_all.deb" : 'exit 100'}\n`);
  writeFileSync(join(dir, 'dpkg-deb'), `#!/usr/bin/env bash\n[ "$1" = --fsys-tarfile ] || exit 2\ntar -c -C '${join(dir, 'deb-root')}' ./usr\n`);
  for (const f of ['apt-get', 'dpkg-deb']) chmodSync(join(dir, f), 0o755);
  return { e: { ...e, AA_EXTRA: join(e.BWRAP_STATE_DIR, 'dist'), AA_SYSTEM_EXTRA: sys, APT_GET: join(dir, 'apt-get'), DPKG_DEB: join(dir, 'dpkg-deb') }, log };
}

test('fetch：从下载的包中只解出 bwrap-userns-restrict，不安装 apparmor-profiles', () => {
  const { e, log } = fetchEnv();
  const r = run(e, 'fetch');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(e.AA_EXTRA, 'bwrap-userns-restrict'), 'utf8'), OFFICIAL);
  assert.ok(!existsSync(join(e.AA_EXTRA, 'ping')), '包中其他配置不取出');
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, /download/);
  assert.doesNotMatch(calls, /install/, '不安装 apparmor-profiles');
  assert.equal(run(e, 'apply').status, 0, '取得的副本可直接加载');
});

test('fetch：系统已安装 apparmor-profiles 时复制其中的文件，不下载', () => {
  const { e, log } = fetchEnv({ system: true });
  assert.equal(run(e, 'fetch').status, 0);
  assert.equal(readFileSync(join(e.AA_EXTRA, 'bwrap-userns-restrict'), 'utf8'), OFFICIAL);
  assert.ok(!existsSync(log));
});

test('fetch：下载失败时保留已有副本；从未取得过则失败，apply 不加载', () => {
  const { e } = fetchEnv({ downloadOk: false });
  const first = run(e, 'fetch');
  assert.notEqual(first.status, 0);
  assert.notEqual(run(e, 'apply').status, 0);
  mkdirSync(e.AA_EXTRA, { recursive: true });
  writeFileSync(join(e.AA_EXTRA, 'bwrap-userns-restrict'), OFFICIAL);
  const again = run(e, 'fetch');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /沿用已有副本/);
});
