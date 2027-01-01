// 测试镜像指纹、锁文件校验、受控工作流契约与隔离容器入口回归测试
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as parseYaml, CORE_SCHEMA } from 'js-yaml';
import { assertNoNewBytecodeCaches, snapshotBytecodeCaches } from './helpers/bytecode-cache.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FINGERPRINT_SCRIPT = join(ROOT, 'scripts', 'builder-test', 'fingerprint.py');
const DOCKERFILE_PATH = join(ROOT, 'scripts', 'builder-test', 'Dockerfile');
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'test-image.yml');

let bytecodeCaches;
before(() => { bytecodeCaches = snapshotBytecodeCaches(); });
after(() => assertNoNewBytecodeCaches(bytecodeCaches));

function runPy(args, { cwd = ROOT } = {}) {
  return spawnSync('python3', ['-I', '-B', FINGERPRINT_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function copyFingerprintInputs(targetDir) {
  for (const rel of [
    'package.json',
    'package-lock.json',
    'scripts/vendor.mjs',
    'scripts/builder-test/Dockerfile',
    'scripts/builder-test/fingerprint.py',
  ]) {
    const dst = join(targetDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(join(ROOT, rel), dst);
  }
}

function extractEmbeddedContainerRun() {
  const dockerfile = readFileSync(DOCKERFILE_PATH, 'utf8');
  const m = dockerfile.match(/COPY <<'PY' \/usr\/local\/lib\/ai-sota-test\/container-run\.py\n([\s\S]*?)\nPY\n/);
  assert.ok(m, 'Dockerfile 必须内嵌 /usr/local/lib/ai-sota-test/container-run.py');
  return m[1] + '\n';
}

test('指纹计算：仅递增项目版本保持不变，逐项变更依赖与构建输入必变', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-sota-fp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFingerprintInputs(dir);

  const baseRes = runPy(['compute', '--root', dir]);
  assert.equal(baseRes.status, 0, baseRes.stderr);
  const baseHash = baseRes.stdout.trim();
  assert.match(baseHash, /^[0-9a-f]{64}$/);

  // 1. 纯版本递增（package.json、package-lock.json 顶层和 packages[''].version 同步）不改变指纹
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  pkg.version = '9.9.9';
  lock.version = '9.9.9';
  lock.packages[''].version = '9.9.9';
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');

  const bumpedRes = runPy(['compute', '--root', dir]);
  assert.equal(bumpedRes.status, 0, bumpedRes.stderr);
  assert.equal(bumpedRes.stdout.trim(), baseHash, '仅递增项目自身版本应命中同一指纹');

  // 2. 逐项修改构建输入均必须产生新指纹
  const mutateAndExpectChanged = (label, mutate) => {
    const work = mkdtempSync(join(tmpdir(), 'ai-sota-fp-mut-'));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    copyFingerprintInputs(work);
    mutate(work);
    const res = runPy(['compute', '--root', work]);
    assert.equal(res.status, 0, `${label} 应正常计算指纹: ${res.stderr}`);
    assert.notEqual(res.stdout.trim(), baseHash, `${label} 变化时必须改变指纹`);
  };

  mutateAndExpectChanged('dependencies 版本', (w) => {
    const p = JSON.parse(readFileSync(join(w, 'package.json'), 'utf8'));
    p.dependencies.fastify = '^5.99.0';
    writeFileSync(join(w, 'package.json'), JSON.stringify(p, null, 2) + '\n');
  });

  mutateAndExpectChanged('package-lock integrity', (w) => {
    const l = JSON.parse(readFileSync(join(w, 'package-lock.json'), 'utf8'));
    const firstPkgKey = Object.keys(l.packages).find((k) => k && l.packages[k]?.integrity);
    assert.ok(firstPkgKey);
    l.packages[firstPkgKey].integrity = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';
    writeFileSync(join(w, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
  });

  mutateAndExpectChanged('overrides 配置', (w) => {
    const p = JSON.parse(readFileSync(join(w, 'package.json'), 'utf8'));
    p.overrides = { ...(p.overrides || {}), 'lodash-es': '^4.99.0' };
    writeFileSync(join(w, 'package.json'), JSON.stringify(p, null, 2) + '\n');
  });

  mutateAndExpectChanged('package.json scripts', (w) => {
    const p = JSON.parse(readFileSync(join(w, 'package.json'), 'utf8'));
    p.scripts.postinstall = 'node scripts/vendor.mjs && echo probe';
    writeFileSync(join(w, 'package.json'), JSON.stringify(p, null, 2) + '\n');
  });

  mutateAndExpectChanged('scripts/vendor.mjs', (w) => {
    writeFileSync(join(w, 'scripts/vendor.mjs'), readFileSync(join(w, 'scripts/vendor.mjs'), 'utf8') + '\n// bump\n');
  });

  mutateAndExpectChanged('scripts/builder-test/Dockerfile', (w) => {
    writeFileSync(
      join(w, 'scripts/builder-test/Dockerfile'),
      readFileSync(join(w, 'scripts/builder-test/Dockerfile'), 'utf8') + '\n# bump\n',
    );
  });

  mutateAndExpectChanged('scripts/builder-test/fingerprint.py', (w) => {
    writeFileSync(
      join(w, 'scripts/builder-test/fingerprint.py'),
      readFileSync(join(w, 'scripts/builder-test/fingerprint.py'), 'utf8') + '\n# bump\n',
    );
  });

  mutateAndExpectChanged('安全 .npmrc 配置', (w) => {
    writeFileSync(join(w, '.npmrc'), 'fund=false\naudit=false\nregistry=https://registry.npmjs.org/\n');
  });
});

test('指纹拒绝非法 JSON、版本不一致、缺失文件、符号链接及不安全 .npmrc', (t) => {
  const expectRejected = (label, setup) => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-sota-fp-bad-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    copyFingerprintInputs(dir);
    setup(dir);
    const res = runPy(['compute', '--root', dir]);
    assert.notEqual(res.status, 0, `${label} 必须被拒绝`);
  };

  expectRejected('根版本与锁文件不一致', (dir) => {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    pkg.version = '2.0.0';
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  });

  expectRejected('packages[""].version 不一致', (dir) => {
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    lock.packages[''].version = '2.0.0';
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  });

  expectRejected('JSON 重复键', (dir) => {
    writeFileSync(join(dir, 'package.json'), '{"name":"ai-sota","version":"1.0.0","version":"1.0.0"}\n');
  });

  expectRejected('JSON NaN 常量', (dir) => {
    writeFileSync(join(dir, 'package.json'), '{"name":"ai-sota","version":"1.0.0","bad":NaN}\n');
  });

  expectRejected('缺少 scripts/vendor.mjs', (dir) => {
    rmSync(join(dir, 'scripts/vendor.mjs'));
  });

  expectRejected('输入文件符号链接', (dir) => {
    rmSync(join(dir, 'scripts/vendor.mjs'));
    symlinkSync('/etc/passwd', join(dir, 'scripts/vendor.mjs'));
  });

  for (const [label, line] of [
    ['私有认证令牌', '//registry.npmjs.org/:_authToken=dummy-value\n'],
    ['私有源地址', 'registry=https://private.registry.invalid/\n'],
    ['自定义 script-shell', 'script-shell=/bin/sh\n'],
    ['环境变量展开', 'save-exact=${NPM_ENV_VAR}\n'],
    ['CA 证书覆盖', 'ca=/etc/ssl/custom.pem\n'],
    ['关闭 TLS 校验', 'strict-ssl=false\n'],
    ['关闭锁文件', 'package-lock=false\n'],
    ['忽略 dev 依赖', 'omit=dev\n'],
    ['强制安装', 'force=true\n'],
    ['启用生命周期脚本', 'ignore-scripts=false\n'],
    ['非法 fund 取值', 'fund=true\n'],
  ]) {
    expectRejected(`不安全 .npmrc (${label})`, (dir) => {
      writeFileSync(join(dir, '.npmrc'), line);
    });
  }

  for (const [label, mutate] of [
    [
      '非公开 resolved 地址',
      (dir) => {
        const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
        const k = Object.keys(l.packages).find((p) => p && l.packages[p]?.resolved);
        l.packages[k].resolved = 'https://private.registry.invalid/pkg/-/pkg-1.0.0.tgz';
        writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
      },
    ],
    [
      'resolved URL 含认证凭据',
      (dir) => {
        const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
        const k = Object.keys(l.packages).find((p) => p && l.packages[p]?.resolved);
        l.packages[k].resolved = 'https://user:pass@registry.npmjs.org/pkg/-/pkg-1.0.0.tgz';
        writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
      },
    ],
    [
      '锁文件 link:true 本地链接包',
      (dir) => {
        const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
        l.packages['node_modules/local-link'] = { link: true, resolved: 'packages/local' };
        writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
      },
    ],
    [
      '锁文件缺少 integrity',
      (dir) => {
        const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
        const k = Object.keys(l.packages).find((p) => p && l.packages[p]?.integrity);
        delete l.packages[k].integrity;
        writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
      },
    ],
    [
      'package.json git+https 依赖',
      (dir) => {
        const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        p.dependencies['evil-git'] = 'git+https://github.com/example/repo.git#main';
        writeFileSync(join(dir, 'package.json'), JSON.stringify(p, null, 2) + '\n');
      },
    ],
    [
      'package.json file: 本地依赖',
      (dir) => {
        const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        p.dependencies['evil-file'] = 'file:../other-repo';
        writeFileSync(join(dir, 'package.json'), JSON.stringify(p, null, 2) + '\n');
      },
    ],
    [
      'package.json 非公开 publishConfig.registry',
      (dir) => {
        const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        p.publishConfig = { registry: 'https://private.registry.invalid/' };
        writeFileSync(join(dir, 'package.json'), JSON.stringify(p, null, 2) + '\n');
      },
    ],
  ]) {
    expectRejected(`非公开依赖来源 (${label})`, mutate);
  }

  // 传递依赖来源校验：父包 resolved 合法、子依赖声明非法且缺少对应锁条目时必须在安装前拒绝
  const expectRejectedWithReason = (label, setup, expectedSubstrings) => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-sota-fp-transitive-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    copyFingerprintInputs(dir);
    setup(dir);
    const res = runPy(['compute', '--root', dir]);
    assert.equal(res.status, 1, `${label} 必须以退出码 1 拒绝`);
    assert.match(res.stderr, /FINGERPRINT_ERROR:/);
    for (const sub of expectedSubstrings) {
      assert.ok(res.stderr.includes(sub), `${label} 错误输出应包含 ${sub}，实际为: ${res.stderr}`);
    }
  };

  expectRejectedWithReason(
    'lock.packages[k].dependencies 外部 tarball 且无子包锁条目',
    (dir) => {
      const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      const k = Object.keys(l.packages).find((p) => p && l.packages[p]?.resolved && l.packages[p]?.integrity);
      assert.ok(k);
      assert.equal(l.packages['node_modules/unpinned-evil-tarball'], undefined);
      l.packages[k].dependencies = {
        ...(l.packages[k].dependencies || {}),
        'unpinned-evil-tarball': 'https://evil.example/sub-1.0.0.tgz',
      };
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
    },
    ['使用了受禁的非公开 npm 依赖说明符', '.dependencies.unpinned-evil-tarball'],
  );

  expectRejectedWithReason(
    'lock.packages[k].optionalDependencies Git 来源且无子包锁条目',
    (dir) => {
      const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      const k = Object.keys(l.packages).find((p) => p && l.packages[p]?.resolved && l.packages[p]?.integrity);
      assert.ok(k);
      assert.equal(l.packages['node_modules/unpinned-evil-git'], undefined);
      l.packages[k].optionalDependencies = {
        ...(l.packages[k].optionalDependencies || {}),
        'unpinned-evil-git': 'git+https://github.com/example/sub.git#main',
      };
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
    },
    ['使用了受禁的非公开 npm 依赖说明符', '.optionalDependencies.unpinned-evil-git'],
  );

  expectRejectedWithReason(
    'lock.packages[""].dependencies 非法 file: 来源',
    (dir) => {
      const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      l.packages[''].dependencies = {
        ...(l.packages[''].dependencies || {}),
        'unpinned-root-evil': 'file:../other-repo',
      };
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
    },
    ['使用了受禁的非公开 npm 依赖说明符', "packages[''].dependencies.unpinned-root-evil"],
  );

  expectRejectedWithReason(
    'lockfileVersion 2 兼容格式 dependencies.*.requires 外部 tarball 且无子包锁条目',
    (dir) => {
      const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      l.lockfileVersion = 2;
      l.dependencies = {
        'safe-parent': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/safe-parent/-/safe-parent-1.0.0.tgz',
          integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
          requires: {
            'unpinned-legacy-evil': 'https://evil.example/legacy-sub.tgz',
          },
        },
      };
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
    },
    ['使用了受禁的非公开 npm 依赖说明符', 'package-lock.json.dependencies.safe-parent.requires.unpinned-legacy-evil'],
  );

  expectRejectedWithReason(
    'lockfileVersion 2 嵌套 dependencies.*.requires Git 来源且无子包锁条目',
    (dir) => {
      const l = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      l.lockfileVersion = 2;
      l.dependencies = {
        'safe-parent': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/safe-parent/-/safe-parent-1.0.0.tgz',
          integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
          dependencies: {
            'safe-child': {
              version: '1.0.0',
              resolved: 'https://registry.npmjs.org/safe-child/-/safe-child-1.0.0.tgz',
              integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
              requires: {
                'unpinned-nested-git': 'git+https://github.com/example/nested.git#main',
              },
            },
          },
        },
      };
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(l, null, 2) + '\n');
    },
    ['使用了受禁的非公开 npm 依赖说明符', 'package-lock.json.dependencies.safe-parent.dependencies.safe-child.requires.unpinned-nested-git'],
  );

  // 保护原有合法行为：lockfileVersion 2 合法 dependencies + semver requires 正常通过
  const validLegacyDir = mkdtempSync(join(tmpdir(), 'ai-sota-fp-legacy-ok-'));
  t.after(() => rmSync(validLegacyDir, { recursive: true, force: true }));
  copyFingerprintInputs(validLegacyDir);
  const validLegacyLock = JSON.parse(readFileSync(join(validLegacyDir, 'package-lock.json'), 'utf8'));
  validLegacyLock.lockfileVersion = 2;
  validLegacyLock.dependencies = {
    'safe-parent': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/safe-parent/-/safe-parent-1.0.0.tgz',
      integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
      requires: {
        'safe-child': '^1.0.0',
      },
    },
  };
  writeFileSync(join(validLegacyDir, 'package-lock.json'), JSON.stringify(validLegacyLock, null, 2) + '\n');
  const validLegacyRes = runPy(['compute', '--root', validLegacyDir]);
  assert.equal(validLegacyRes.status, 0, validLegacyRes.stderr);
  assert.match(validLegacyRes.stdout.trim(), /^[0-9a-f]{64}$/);

  // 嵌套 overrides 边界：合法多层覆盖可计算指纹，嵌套外部来源被拒绝，普通 dependencies 对象值被拒绝
  const nestedOverridesDir = mkdtempSync(join(tmpdir(), 'ai-sota-fp-nested-ovr-'));
  t.after(() => rmSync(nestedOverridesDir, { recursive: true, force: true }));
  copyFingerprintInputs(nestedOverridesDir);
  const nestedPkg = JSON.parse(readFileSync(join(nestedOverridesDir, 'package.json'), 'utf8'));
  nestedPkg.overrides = { ...(nestedPkg.overrides || {}), parent: { child: '^1.2.3' } };
  writeFileSync(join(nestedOverridesDir, 'package.json'), JSON.stringify(nestedPkg, null, 2) + '\n');
  const nestedRes = runPy(['compute', '--root', nestedOverridesDir]);
  assert.equal(nestedRes.status, 0, nestedRes.stderr);
  assert.match(nestedRes.stdout.trim(), /^[0-9a-f]{64}$/);

  expectRejectedWithReason(
    '嵌套 overrides 包含外部 tarball 来源',
    (dir) => {
      const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      p.overrides = { ...(p.overrides || {}), parent: { child: 'https://evil.example/child.tgz' } };
      writeFileSync(join(dir, 'package.json'), JSON.stringify(p, null, 2) + '\n');
    },
    ['使用了受禁的非公开 npm 依赖说明符', 'package.json.overrides.parent.child'],
  );

  expectRejectedWithReason(
    '普通 dependencies 不允许嵌套对象值',
    (dir) => {
      const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      p.dependencies.badobj = { nested: '^1.0.0' };
      writeFileSync(join(dir, 'package.json'), JSON.stringify(p, null, 2) + '\n');
    },
    ['依赖声明类型非法', 'package.json.dependencies.badobj'],
  );
});

test('锁文件格式校验与三方一致性比较（含防假绿场景）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-sota-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const hashC = 'c'.repeat(64);
  const validLock = `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${hashA}\nDEPS_HASH=${hashA}\n`;
  const lockFile = join(dir, 'test-image.lock');
  writeFileSync(lockFile, validLock);

  const matchRes = runPy(['check-lock', '--lock-file', lockFile, '--frozen-hash', hashA, '--main-hash', hashA]);
  assert.equal(matchRes.status, 0, matchRes.stderr);
  assert.equal(JSON.parse(matchRes.stdout).status, 'MATCH');

  const unmergedRes = runPy(['check-lock', '--lock-file', lockFile, '--frozen-hash', hashB, '--main-hash', hashA]);
  assert.equal(unmergedRes.status, 2);
  assert.deepEqual(
    { status: JSON.parse(unmergedRes.stdout).status, reason: JSON.parse(unmergedRes.stdout).reason },
    { status: 'DEPENDENCY_MISMATCH', reason: 'unmerged_dependency_change' },
  );

  const behindRes = runPy(['check-lock', '--lock-file', lockFile, '--frozen-hash', hashB, '--main-hash', hashB]);
  assert.equal(behindRes.status, 2);
  assert.deepEqual(
    { status: JSON.parse(behindRes.stdout).status, reason: JSON.parse(behindRes.stdout).reason },
    { status: 'DEPENDENCY_MISMATCH', reason: 'lock_behind_main' },
  );

  // 关键防假绿：旧分支（frozen == lock）遇上已更新的 main（main != lock）不得报告通过
  const staleRes = runPy(['check-lock', '--lock-file', lockFile, '--frozen-hash', hashA, '--main-hash', hashC]);
  assert.equal(staleRes.status, 2);
  assert.deepEqual(
    { status: JSON.parse(staleRes.stdout).status, reason: JSON.parse(staleRes.stdout).reason },
    { status: 'DEPENDENCY_MISMATCH', reason: 'stale_branch_against_main' },
  );

  const badLocks = [
    ['tag 引用', `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test:latest\nDEPS_HASH=${hashA}\n`],
    ['错误仓库名', `IMAGE_DIGEST=ghcr.io/other/ai-sota-test@sha256:${hashA}\nDEPS_HASH=${hashA}\n`],
    ['大写十六进制', `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${'A'.repeat(64)}\nDEPS_HASH=${hashA}\n`],
    ['多余键', `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${hashA}\nDEPS_HASH=${hashA}\nEXTRA=1\n`],
    ['重复键', `DEPS_HASH=${hashA}\nDEPS_HASH=${hashA}\n`],
    ['shell 命令注入', `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${hashA}\nDEPS_HASH=$(id)\n`],
    ['引号或 export', `export IMAGE_DIGEST="ghcr.io/zxq1002/ai-sota-test@sha256:${hashA}"\nDEPS_HASH=${hashA}\n`],
  ];
  for (const [label, content] of badLocks) {
    const badPath = join(dir, 'bad.lock');
    writeFileSync(badPath, content);
    const badRes = runPy(['check-lock', '--lock-file', badPath, '--frozen-hash', hashA, '--main-hash', hashA]);
    assert.equal(badRes.status, 3, `非法锁 (${label}) 必须返回 LOCK_UNAVAILABLE`);
    assert.equal(JSON.parse(badRes.stdout).status, 'LOCK_UNAVAILABLE');
  }

  const missingRes = runPy(['check-lock', '--lock-file', join(dir, 'missing.lock'), '--frozen-hash', hashA, '--main-hash', hashA]);
  assert.equal(missingRes.status, 3);
  assert.equal(JSON.parse(missingRes.stdout).status, 'LOCK_UNAVAILABLE');
});

test('受控自测依赖锁预检：启动 Builder 前识别 lock_behind_main 与未合入依赖漂移', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-sota-lock-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  copyFingerprintInputs(repo);

  const baseHash = runPy(['compute', '--root', repo]).stdout.trim();
  const lockPath = join(repo, '.github/test-image.lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${'a'.repeat(64)}\nDEPS_HASH=${baseHash}\n`);

  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => {
    const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: gitEnv });
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout;
  };
  git('init', '-q', '--template=', '-b', 'main');
  git('config', 'user.name', 'Lock Preflight Test');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'baseline');

  const scriptPath = join(ROOT, 'scripts', 'ci', 'check-builder-test-lock.py');
  const runCheck = () => spawnSync('python3', [
    '-I', '-B', scriptPath,
    '--workdir', repo,
    '--main-ref', 'HEAD',
    '--fingerprint-script', FINGERPRINT_SCRIPT,
  ], { encoding: 'utf8' });

  const okRes = runCheck();
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.deepEqual(
    { status: JSON.parse(okRes.stdout).status, deps_hash: JSON.parse(okRes.stdout).deps_hash },
    { status: 'MATCH', deps_hash: baseHash },
  );

  // 当前工作快照依赖漂移（主干与锁一致，但分支含未合入依赖变更）必须启动前失败
  const pkgPath = join(repo, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.scripts.lock_probe = 'echo probe';
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const driftRes = runCheck();
  assert.equal(driftRes.status, 2);
  assert.equal(JSON.parse(driftRes.stdout).reason, 'unmerged_dependency_change');
  assert.match(driftRes.stderr, /unmerged_dependency_change/);
  assert.match(driftRes.stderr, /Builder 未启动/);
  assert.match(driftRes.stderr, /frozen_deps_hash=/);
  git('checkout', '--', 'package.json');

  // 主干锁落后于主干依赖指纹（lock_behind_main）必须启动前失败
  writeFileSync(lockPath, `IMAGE_DIGEST=ghcr.io/zxq1002/ai-sota-test@sha256:${'b'.repeat(64)}\nDEPS_HASH=${'b'.repeat(64)}\n`);
  git('add', '.github/test-image.lock');
  git('commit', '-q', '--no-verify', '-m', 'stale lock');
  const behindRes = runCheck();
  assert.equal(behindRes.status, 2);
  assert.equal(JSON.parse(behindRes.stdout).reason, 'lock_behind_main');
  assert.match(behindRes.stderr, /lock_behind_main/);
  assert.match(behindRes.stderr, /lock_deps_hash=bbbb/);
  assert.match(behindRes.stderr, /Builder 未启动/);
});

test('workflow 触发路径与 fingerprint 输入集合严格相等且遵循受控构建约束', () => {
  const manifestRes = runPy(['manifest']);
  assert.equal(manifestRes.status, 0, manifestRes.stderr);
  const manifest = JSON.parse(manifestRes.stdout);

  const dockerfileRaw = readFileSync(DOCKERFILE_PATH, 'utf8');
  assert.ok(!/^\s*ARG\b/im.test(dockerfileRaw), '测试 Dockerfile 禁止 ARG 构建参数');
  const fromLines = dockerfileRaw.match(/^FROM\s+.+$/gm) || [];
  assert.equal(fromLines.length, 2);
  for (const line of fromLines) {
    assert.match(line, /^FROM --platform=linux\/amd64 node@sha256:[0-9a-f]{64}(\s+AS\s+\w+)?$/);
  }
  assert.match(dockerfileRaw, /npm ci --ignore-scripts[^\n]*--registry=https:\/\/registry\.npmjs\.org\//);
  assert.match(dockerfileRaw, /tzdata/);
  assert.match(dockerfileRaw, /--max-old-space-size=384/);
  assert.match(dockerfileRaw, /--test-concurrency=1/);
  assert.match(dockerfileRaw, /scripts\/vendor\.mjs/);
  assert.match(dockerfileRaw, /mermaid\.min\.js/);
  assert.match(dockerfileRaw, /^USER node$/m);

  assert.ok(existsSync(WORKFLOW_PATH), '需先合入维护者前置工作流 .github/workflows/test-image.yml');
  const workflowRaw = readFileSync(WORKFLOW_PATH, 'utf8');
  const wf = parseYaml(workflowRaw, { schema: CORE_SCHEMA });

  assert.deepEqual(wf.on.push.branches, ['main']);
  assert.equal(wf.on.workflow_dispatch, undefined, '不得保留绕过 push 差量检查的 workflow_dispatch');
  const wfPaths = [...wf.on.push.paths].sort();
  const fpPaths = [...manifest.all].sort();
  assert.deepEqual(wfPaths, fpPaths, 'workflow 触发路径集合必须与 fingerprint 输入集合完全一致');
  assert.ok(!wfPaths.includes('.github/test-image.lock'), '单改锁文件不得触发再次构建');

  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.jobs['build-and-publish'].permissions, { contents: 'read', packages: 'write' });
  assert.deepEqual(wf.jobs['open-lock-pr'].permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write' });
  assert.equal(wf.concurrency.cancel_in_progress ?? wf.concurrency['cancel-in-progress'], false);

  for (const match of workflowRaw.matchAll(/uses:\s*([^\s#]+)/g)) {
    assert.match(match[1], /@[0-9a-f]{40}$/, `Action ${match[1]} 必须固定到 40 位提交 SHA`);
  }
  assert.ok(!workflowRaw.includes('--build-arg'), '不得使用隐式 --build-arg');
  assert.match(workflowRaw, /ref:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(workflowRaw, /--user 0/);
  assert.match(workflowRaw, /timeout --kill-after=10/);
  assert.match(workflowRaw, /构建输入尚未齐备/);
  assert.match(workflowRaw, /git ls-remote/);
  assert.match(workflowRaw, /test-all/);
});

test('容器内执行入口：路径白名单、全量测试枚举、ESM 语法检查与无 Git 夹具语义', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-sota-crun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const scriptPath = join(dir, 'container_run.py');
  writeFileSync(scriptPath, extractEmbeddedContainerRun(), 'utf8');
  const compile = spawnSync('python3', ['-I', '-B', '-m', 'py_compile', scriptPath], { encoding: 'utf8' });
  assert.equal(compile.status, 0, compile.stderr);

  // 1. 路径校验正反例 + test-all 文件枚举与 package.json 一致
  const pkgScriptsTest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts.test;
  assert.equal(pkgScriptsTest, 'node --test test/*.test.js');
  const expectedTestFiles = readdirSync(join(ROOT, 'test'))
    .filter((f) => !f.startsWith('.') && f.endsWith('.test.js'))
    .sort()
    .map((f) => `test/${f}`);

  const validateProbe = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.INTERNAL_TIMEOUTS == {"js-check":30, "py-check":30, "test-file":180, "test-all":1500}
for op, p in [
    ("js-check", "scripts/vendor.mjs"),
    ("py-check", "scripts/builder-test/fingerprint.py"),
    ("test-file", "test/version.test.js"),
    ("test-file", "discuss/test_preflight_scope.py"),
    ("test-file", "discuss/test_discussion_compat.py"),
]:
    assert mod.validate_rel_path(op, p) == p
assert mod.validate_rel_path("test-all", None) is None
for op, bad in [
    ("js-check", "/etc/passwd"),
    ("js-check", "../secret.js"),
    ("js-check", "src/../app.js"),
    ("js-check", "-e.js"),
    ("js-check", "a;id.js"),
    ("js-check", "a*.js"),
    ("js-check", "src\\\\app.js"),
    ("js-check", "src/a\\x01.js"),
    ("js-check", "src/app.py"),
    ("py-check", "src/app.js"),
    ("test-file", "test/sub/a.test.js"),
    ("test-file", "test/.hidden.test.js"),
    ("test-file", "src/a.test.js"),
    ("test-file", "discuss/worker.py"),
    ("test-file", "discuss/test_.py"),
    ("test-file", "discuss/.test_hidden.py"),
    ("test-file", "discuss/sub/test_a.py"),
    ("test-file", "discuss/test_a.b.py"),
    ("test-file", "discuss/test_-x.py"),
    ("test-file", "scripts/test_a.py"),
    ("test-all", "test/version.test.js"),
]:
    try:
        mod.validate_rel_path(op, bad)
    except mod.ContainerRunError:
        pass
    else:
        raise AssertionError(f"应当拒绝非法输入: {(op, bad)}")
files = mod._enumerate_test_files(Path(sys.argv[2]))
print(json.dumps(files))
`;
  const valRes = spawnSync('python3', ['-I', '-B', '-c', validateProbe, scriptPath, ROOT], { encoding: 'utf8' });
  assert.equal(valRes.status, 0, valRes.stderr);
  assert.deepEqual(JSON.parse(valRes.stdout), expectedTestFiles);

  // 2. js-check / py-check 行为与只读快照不变量
  const snap = join(dir, 'snap');
  const work = join(dir, 'work');
  const tmpWork = join(dir, 'tmp');
  mkdirSync(join(snap, 'src'), { recursive: true });
  writeFileSync(join(snap, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', type: 'module' }) + '\n');
  writeFileSync(join(snap, 'src/ok.js'), 'import { join } from "node:path";\nexport const p = join("a", "b");\n');
  writeFileSync(join(snap, 'src/bad.js'), 'export const broken = (\n');
  writeFileSync(join(snap, 'src/ok.py'), 'x = 1 + 2\n');
  writeFileSync(join(snap, 'src/bad.py'), 'def broken(:\n');
  symlinkSync('/etc/passwd', join(snap, 'src/link.js'));

  const runOpProbe = `
import importlib.util, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
op = sys.argv[2]
rel = None if sys.argv[3] == "-" else sys.argv[3]
node_bin = sys.argv[7]
rc = mod.run_operation(
    op,
    rel,
    snapshot_dir=Path(sys.argv[4]),
    work_dir=Path(sys.argv[5]),
    tmp_dir=Path(sys.argv[6]),
    attach_dependencies=False,
    node_bin=node_bin,
    path_env=f"{os.path.dirname(node_bin)}:/usr/local/bin:/usr/bin:/bin",
)
sys.exit(rc)
`;
  const execOp = (op, rel = '-') =>
    spawnSync('python3', ['-I', '-B', '-c', runOpProbe, scriptPath, op, rel, snap, work, tmpWork, process.execPath], { encoding: 'utf8' });

  assert.equal(execOp('js-check', 'src/ok.js').status, 0, 'ESM js-check 携带 package.json 时应通过');
  assert.notEqual(execOp('js-check', 'src/bad.js').status, 0, '语法错误的 JS 必须返回非零');
  assert.equal(execOp('py-check', 'src/ok.py').status, 0);
  assert.notEqual(execOp('py-check', 'src/bad.py').status, 0);
  assert.notEqual(execOp('js-check', 'src/link.js').status, 0, '快照符号链接必须被拒绝');

  // 3. 无 Git 快照下运行 test/check-sensitive.test.js 与 check-pre-merge 负向差量断言
  const cleanSnap = join(dir, 'clean-snap');
  const cleanWork = join(dir, 'clean-work');
  for (const rel of [
    'package.json',
    'package-lock.json',
    'README.md',
    'CHANGELOG.md',
    '.gitignore',
    'scripts/check-sensitive.mjs',
    'scripts/check-pre-merge.mjs',
    'src/lib/rules-builtin.js',
    'discuss/discussion-group.lock',
    'discuss/worker.py',
    'test/check-sensitive.test.js',
  ]) {
    const dst = join(cleanSnap, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(join(ROOT, rel), dst);
  }
  mkdirSync(join(cleanSnap, 'docs'), { recursive: true });
  for (const docFile of readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md'))) {
    cpSync(join(ROOT, 'docs', docFile), join(cleanSnap, 'docs', docFile));
  }
  chmodSync(join(cleanSnap, 'scripts/check-pre-merge.mjs'), 0o755);

  const sensRes = spawnSync(
    'python3',
    ['-I', '-c', runOpProbe, scriptPath, 'test-file', 'test/check-sensitive.test.js', cleanSnap, cleanWork, tmpWork, process.execPath],
    { encoding: 'utf8' },
  );
  assert.equal(sensRes.status, 0, `无 Git 快照夹具中 check-sensitive.test.js 必须通过:\n${sensRes.stdout}\n${sensRes.stderr}`);
  assert.match(sensRes.stdout, /(?:^|[^0-9a-zA-Z])skipped 0$/m, 'check-sensitive.test.js 不得产生跳过用例');

  // 验证夹具 Git 隔离属性：无远端、hooksPath=/dev/null、存在 origin/main、主干未变
  const cleanGitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  delete cleanGitEnv.GIT_DIR;
  delete cleanGitEnv.GIT_WORK_TREE;
  const remoteOut = execFileSync('git', ['-C', cleanWork, 'remote'], { env: cleanGitEnv, encoding: 'utf8' }).trim();
  assert.equal(remoteOut, '', '夹具 Git 仓库不得配置任何远端');
  const hooksOut = execFileSync('git', ['-C', cleanWork, 'config', '--get', 'core.hooksPath'], { env: cleanGitEnv, encoding: 'utf8' }).trim();
  assert.equal(hooksOut, '/dev/null');
  const originMainSha = execFileSync('git', ['-C', cleanWork, 'rev-parse', '--verify', 'refs/remotes/origin/main'], { env: cleanGitEnv, encoding: 'utf8' }).trim();
  assert.match(originMainSha, /^[0-9a-f]{40}$/);

  // 负向断言：往工作区注入未跟踪核心代码改动，check-pre-merge --strict 必须失败（证明未弱化 diff 检查）
  // macOS 上 tmpdir() 可能经过 /var -> /private/var 符号链接，需解析 realpath 以匹配 check-pre-merge.mjs 的入口判断
  const cleanWorkReal = realpathSync(cleanWork);
  writeFileSync(join(cleanWorkReal, 'src', '__fixture_probe__.js'), 'export const probe = 1;\n');
  const preMergeFail = spawnSync(process.execPath, [join(cleanWorkReal, 'scripts/check-pre-merge.mjs'), '--strict'], {
    cwd: cleanWorkReal,
    env: { ...cleanGitEnv, DISCUSSION_GROUP_DIR: join(cleanWorkReal, 'missing-discuss') },
    encoding: 'utf8',
  });
  assert.equal(preMergeFail.status, 1, '夹具新增未同步文档的核心代码时，check-pre-merge --strict 必须拦截');
  assert.match(`${preMergeFail.stdout}${preMergeFail.stderr}`, /检测到核心代码发生改动/);

  // 4. test-all 复用 validate_rel_path('test-file', ...)：命中不安全文件名必须直接失败
  for (const badTestName of ['-probe.test.js', 'a;probe.test.js', 'a*.test.js', '.hidden.test.js', 'a\x01.test.js']) {
    const badAllSnap = mkdtempSync(join(tmpdir(), 'ai-sota-badall-'));
    t.after(() => rmSync(badAllSnap, { recursive: true, force: true }));
    mkdirSync(join(badAllSnap, 'test'), { recursive: true });
    writeFileSync(join(badAllSnap, 'test', 'ok.test.js'), 'import test from "node:test"; test("ok", () => {});\n');
    writeFileSync(join(badAllSnap, 'test', badTestName), 'import test from "node:test"; test("bad", () => {});\n');
    const enumProbe = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
try:
    mod._enumerate_test_files(Path(sys.argv[2]))
except mod.ContainerRunError:
    sys.exit(0)
sys.exit(1)
`;
    const badAllRes = spawnSync('python3', ['-I', '-B', '-c', enumProbe, scriptPath, badAllSnap], { encoding: 'utf8' });
    assert.equal(badAllRes.status, 0, `test-all 必须拒绝不安全测试文件名: ${JSON.stringify(badTestName)}`);
  }

  // 5. os.walk onerror：不可读子目录必须抛出 ContainerRunError，不可静默忽略
  const unreadableSnap = join(dir, 'unreadable-snap');
  const unreadableSub = join(unreadableSnap, 'secret-dir');
  mkdirSync(unreadableSub, { recursive: true });
  writeFileSync(join(unreadableSub, 'a.js'), 'export const a = 1;\n');
  chmodSync(unreadableSub, 0o000);
  try {
    const walkProbe = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
try:
    mod._copy_snapshot_tree(Path(sys.argv[2]), Path(sys.argv[3]))
except mod.ContainerRunError:
    sys.exit(0)
sys.exit(1)
`;
    const walkRes = spawnSync('python3', ['-I', '-B', '-c', walkProbe, scriptPath, unreadableSnap, join(dir, 'unreadable-work')], { encoding: 'utf8' });
    assert.equal(walkRes.status, 0, '不可读子目录必须导致快照复制报错中止');
  } finally {
    chmodSync(unreadableSub, 0o755);
  }

  // 6. 内部硬超时按进程组终止（返回 124）
  const timeoutSnap = join(dir, 'timeout-snap');
  mkdirSync(join(timeoutSnap, 'test'), { recursive: true });
  writeFileSync(join(timeoutSnap, 'package.json'), JSON.stringify({ name: 'timeout-probe', version: '1.0.0', type: 'module' }) + '\n');
  writeFileSync(join(timeoutSnap, 'test', 'slow.test.js'), 'import { setTimeout as delay } from "node:timers/promises"; await delay(30000);\n');
  const timeoutProbe = `
import importlib.util, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
node_bin = sys.argv[5]
rc = mod.run_operation(
    "test-file",
    "test/slow.test.js",
    snapshot_dir=Path(sys.argv[2]),
    work_dir=Path(sys.argv[3]),
    tmp_dir=Path(sys.argv[4]),
    attach_dependencies=False,
    node_bin=node_bin,
    path_env=f"{os.path.dirname(node_bin)}:/usr/local/bin:/usr/bin:/bin",
    timeout_sec=0.5,
)
sys.exit(0 if rc == 124 else 1)
`;
  const timeoutRes = spawnSync(
    'python3',
    ['-I', '-c', timeoutProbe, scriptPath, timeoutSnap, join(dir, 'timeout-work'), tmpWork, process.execPath],
    { encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(timeoutRes.status, 0, `内部超时必须终止子进程组并返回 124: ${timeoutRes.stderr}`);

  // 7. discuss/test_*.py 离线 unittest 执行、跨仓跳过提示与符号链接拒绝
  const pySnap = join(dir, 'py-snap');
  const pyWork = join(dir, 'py-work');
  cpSync(join(ROOT, 'discuss'), join(pySnap, 'discuss'), {
    recursive: true,
    filter: (src) => !src.includes('__pycache__'),
  });
  const pyPreflightRes = spawnSync(
    'python3',
    ['-B', '-c', runOpProbe, scriptPath, 'test-file', 'discuss/test_preflight_scope.py', pySnap, pyWork, tmpWork, process.execPath],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(pyPreflightRes.status, 0, `discuss/test_preflight_scope.py 应通过:\n${pyPreflightRes.stdout}\n${pyPreflightRes.stderr}`);
  assert.match(pyPreflightRes.stderr, /\bOK\b/);

  const pyCompatRes = spawnSync(
    'python3',
    ['-B', '-c', runOpProbe, scriptPath, 'test-file', 'discuss/test_discussion_compat.py', pySnap, pyWork, tmpWork, process.execPath],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(pyCompatRes.status, 0, `discuss/test_discussion_compat.py 离线 fixture 应通过:\n${pyCompatRes.stdout}\n${pyCompatRes.stderr}`);
  assert.match(pyCompatRes.stderr, /真实跨仓兼容校验（DISCUSSION_GROUP_DIR）已跳过/);
  assert.match(pyCompatRes.stderr, /OK \(skipped=/);

  symlinkSync('/etc/passwd', join(pySnap, 'discuss', 'test_link.py'));
  const pyLinkRes = spawnSync(
    'python3',
    ['-B', '-c', runOpProbe, scriptPath, 'test-file', 'discuss/test_link.py', pySnap, pyWork, tmpWork, process.execPath],
    { encoding: 'utf8' },
  );
  assert.notEqual(pyLinkRes.status, 0, 'discuss/ 符号链接测试文件必须被拒绝');

  // 8. test-all 失败时读取 memory.events 的 oom_kill 并输出明确 OOM 诊断
  const cgroupDir = join(dir, 'cgroup');
  mkdirSync(cgroupDir, { recursive: true });
  writeFileSync(join(cgroupDir, 'memory.events'), 'low 0\nhigh 0\nmax 17\noom 2\noom_kill 1\noom_group_kill 0\n');
  const oomProbe = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
events = mod._read_memory_events(Path(sys.argv[2]))
assert events.get("oom_kill") == 1 and events.get("max") == 17, events
mod._log_oom_diagnosis(sys.argv[3], int(sys.argv[4]), Path(sys.argv[2]))
`;
  const runOomProbe = (op, rc) =>
    spawnSync('python3', ['-I', '-B', '-c', oomProbe, scriptPath, cgroupDir, op, String(rc)], { encoding: 'utf8' });
  const oomRes = runOomProbe('test-all', 1);
  assert.equal(oomRes.status, 0, oomRes.stderr);
  assert.match(oomRes.stderr, /\[builder-test\] cgroup memory\.events .*oom_kill=1/);
  assert.match(oomRes.stderr, /CONTAINER_RUN_ERROR: test-all 疑似内存耗尽被 OOM 终止/);
  assert.equal(runOomProbe('test-all', 0).stderr, '', 'test-all 成功时不输出 OOM 诊断');
  assert.equal(runOomProbe('test-file', 1).stderr, '', '仅 test-all 失败时输出 OOM 诊断');

  const noOomCgroup = join(dir, 'cgroup-no-oom');
  mkdirSync(noOomCgroup, { recursive: true });
  writeFileSync(join(noOomCgroup, 'memory.events'), 'max 0\noom_kill 0\noom_group_kill 0\n');
  const sigkillProbe = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("crun", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod._log_oom_diagnosis("test-all", 137, Path(sys.argv[2]))
`;
  const sigkillRes = spawnSync('python3', ['-I', '-B', '-c', sigkillProbe, scriptPath, noOomCgroup], { encoding: 'utf8' });
  assert.equal(sigkillRes.status, 0, sigkillRes.stderr);
  assert.match(sigkillRes.stderr, /退出码 137（SIGKILL），但 memory\.events 未记录 OOM 终止事件/);
});
