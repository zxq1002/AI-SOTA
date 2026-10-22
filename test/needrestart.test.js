// deploy/discuss-setup.sh 写入的 needrestart 配置：用 perl 按 needrestart 的方式加载，确认只排除讨论执行器
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const setup = readFileSync(new URL('../deploy/discuss-setup.sh', import.meta.url), 'utf8');
const hasPerl = spawnSync('perl', ['-v']).status === 0;

test('needrestart 配置只把讨论执行器排除出自动重启', { skip: !hasPerl && '未安装 perl' }, () => {
  const conf = setup.match(/<<'NR'\n([\s\S]*?)\nNR\n/)[1];
  const dir = mkdtempSync(join(tmpdir(), 'needrestart-'));
  try {
    const file = join(dir, 'ai-sota-discuss.conf');
    writeFileSync(file, `${conf}\n`);
    // 与 needrestart 3.6 相同：先有 override_rc 哈希，再把 conf.d 中的文件内容 eval（只检查语法错误，不看返回值），
    // 之后对每个服务逐个正则匹配（/usr/sbin/needrestart 第 1092–1096 行）
    const script = `our %nrconf; $nrconf{override_rc} = { qr(^dbus) => 0 }; my $fn = $ARGV[0];
      eval do { local(@ARGV, $/) = $fn; <> }; die "Error parsing $fn: $@" if $@;
      for my $svc (qw(ai-sota-discuss.service rsyslog.service ai-sota-discuss-other.service)) {
        my $v = 'default'; for my $re (keys %{$nrconf{override_rc}}) { if ($svc =~ /$re/) { $v = $nrconf{override_rc}->{$re}; last } }
        print "$svc=$v\\n" }`;
    const r = spawnSync('perl', ['-e', script, file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), ['ai-sota-discuss.service=0', 'rsyslog.service=default', 'ai-sota-discuss-other.service=default']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
