#!/usr/bin/env node
/**
 * 合并前自检脚本 (Pre-merge Verification)
 *
 * 每次合并前必须执行以下三大自检：
 * 1. 本仓讨论组锁定文件与契约样本一致性检查（探测到外部讨论组有新提交时仅做校验提示，不阻断）；
 * 2. 本项目、README 与执行器版本号在涉及改动时需要同步更新，x.y.z 三位版本规则为：
 *    x 代表重大架构变动，y 代表功能性升级，z 代表缺陷修复或文档界面等微小改动；
 *    docs/ 文档未修改时保留原项目版本基线；内容修改时更新为当前项目版本，不要求未变更文档跟随站点版本升级；
 * 3. 代码改动需要检查文档是否需要同步更新，避免文档内容陈旧。
 *
 * 更新面向开发或审核的校验规则时，同步 scripts/ci/tri-agent-control.mjs 中供四份提示词共用的 PROJECT_RULES。
 *
 * 用法：
 *   node scripts/check-pre-merge.mjs           # 允许 SKIP_DOC_CHECK=1 显式放行文档同步检查
 *   node scripts/check-pre-merge.mjs --strict  # 忽略 SKIP_DOC_CHECK=1，文档未同步即失败（pre-push 使用）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

function cleanGitEnv() {
  // 作为 pre-push 或 git -c 钩子运行时，Git 会向子进程注入仓库上下文变量；
  // 这里统一清除，确保读取目标外部仓库而不是外层推送仓库。
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  delete env.GIT_NAMESPACE;
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  return env;
}

function runGit(args, cwd = ROOT) {
  try {
    return execFileSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
  } catch {
    return null;
  }
}

function runGitOk(args, cwd = ROOT) {
  try {
    execFileSync('git', args, { cwd, env: cleanGitEnv(), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function resolveReal(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function getGitCommonDir(dir) {
  const commonDir = runGit(['rev-parse', '--git-common-dir'], dir);
  return commonDir ? resolveReal(resolve(dir, commonDir)) : null;
}

function isOwnGitRepo(dir) {
  if (!existsSync(dir)) return false;
  const rootCommonDir = getGitCommonDir(ROOT);
  if (existsSync(join(dir, '.git'))) {
    const top = runGit(['rev-parse', '--show-toplevel'], dir);
    const commonDir = getGitCommonDir(dir);
    return Boolean(
      top &&
      commonDir &&
      resolveReal(top) === resolveReal(dir) &&
      (!rootCommonDir || commonDir !== rootCommonDir)
    );
  }
  // 仅允许独立的裸仓库（bare/mirror）；无 .git 的导出/部署目录没有 Git 历史，
  // 跳过可避免 git rev-parse 向上回溯误读外层 Git 仓库的主干提交。
  if (existsSync(join(dir, 'HEAD')) && runGit(['rev-parse', '--is-bare-repository'], dir) === 'true') {
    const gitDir = runGit(['rev-parse', '--git-dir'], dir);
    const commonDir = getGitCommonDir(dir);
    return Boolean(
      gitDir &&
      commonDir &&
      resolveReal(resolve(dir, gitDir)) === resolveReal(dir) &&
      (!rootCommonDir || commonDir !== rootCommonDir)
    );
  }
  return false;
}

/**
 * 校验解析三位语义化版本号 x.y.z
 * 规则：
 * - x: 重大架构变动
 * - y: 功能性升级
 * - z: 缺陷修复或文档界面等微小改动
 */
export function parseSemver(v, label = '版本号') {
  const m = String(v).trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!m) {
    throw new Error(`${label}「${v}」不符合 x.y.z 三位版本号规范（x=重大架构变动, y=功能性升级, z=缺陷修复或微调）`);
  }
  return {
    raw: v,
    version: `${m[1]}.${m[2]}.${m[3]}`,
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: parseInt(m[3], 10),
  };
}

/**
 * 校验单次版本升位是否严格符合 x.y.z 规范
 */
export function assertValidBump(prev, next, context = '') {
  const p = parseSemver(prev, '历史版本');
  const n = parseSemver(next, '目标版本');

  const isMajor = n.major === p.major + 1 && n.minor === 0 && n.patch === 0;
  const isMinor = n.major === p.major && n.minor === p.minor + 1 && n.patch === 0;
  const isPatch = n.major === p.major && n.minor === p.minor && n.patch === p.patch + 1;

  if (!isMajor && !isMinor && !isPatch) {
    throw new Error(
      `版本演进不合规 ${context}：从 ${p.version} 到 ${n.version} 不符合 x.y.z 三位版本规则。\n` +
      `规则说明：\n` +
      `  - 重大架构变动 (x)：主位 +1，次位与末位归零 (${p.major + 1}.0.0)\n` +
      `  - 功能性升级 (y)：主位不变，次位 +1，末位归零 (${p.major}.${p.minor + 1}.0)\n` +
      `  - 缺陷修复/微改 (z)：主位与次位不变，末位 +1 (${p.major}.${p.minor}.${p.patch + 1})`
    );
  }
  return isMajor ? 'major' : isMinor ? 'minor' : 'patch';
}

const DOC_PROJECT_VERSION_RE = /(?:适用项目版本|站点版本|版本)\s*\**\s*[:：]?\s*\**\s*(v?\d+\.\d+\.\d+)[^\n]*?更新日期\s*\**\s*[:：]?\s*\**\s*(\d{4}-\d{2}-\d{2})/;

/**
 * 解析 docs/*.md 头部的项目版本基线。
 * 兼容「> 版本 vX.Y.Z · 更新日期 …」「> 适用项目版本 …」「> **适用代码基线**：站点版本 …」。
 * 「文档版本」「手册版本」是文档自身的修订号，不作为项目版本基线。
 */
export function parseDocProjectVersionHeader(text) {
  for (const line of String(text || '').split('\n').slice(0, 24)) {
    if (!/^\s*>/.test(line)) continue;
    if (/文档版本|手册版本/.test(line) && !/适用项目版本|站点版本/.test(line)) continue;
    const match = line.match(DOC_PROJECT_VERSION_RE);
    if (match) return { version: match[1], date: match[2], line: line.trim() };
  }
  return null;
}

/**
 * 文档内容发生修改时，要求文档头部的项目版本基线等于当前项目版本。
 * 未修改文档不要求跟随站点版本升级；文档自身的「文档版本/手册版本」可独立维护。
 */
export function assertDocProjectVersion(file, currentText, projectVersion) {
  const expected = String(projectVersion || '').replace(/^v/, '');
  const sampleVersion = expected ? `v${expected}` : 'vX.Y.Z';
  const current = parseDocProjectVersionHeader(currentText);
  if (!current) {
    throw new Error(
      `${file} 头部未声明项目版本与更新日期（示例：> 版本 ${sampleVersion} · 更新日期 YYYY-MM-DD）`
    );
  }
  const actual = current.version.replace(/^v/, '');
  if (expected && actual !== expected) {
    throw new Error(
      `${file} 内容已修改，文档头部的项目版本应为 v${expected}（当前为 ${current.version}），请更新项目版本与更新日期`
    );
  }
  return current;
}

const UPGRADE_STEPS =
  `    如需升级锁定版本，可按以下步骤同步：\n` +
  `      1. 更新 discuss/discussion-group.lock 中的 DISCUSSION_COMMIT 与 DISCUSSION_VERIFIED_AT\n` +
  `      2. 运行 python3 discuss/test_discussion_compat.py --regenerate <讨论组目录> 更新契约样本\n` +
  `      3. 更新 docs/discussion-worker.md 与 src/content/group.js 对应展示提交`;

/**
 * 判定外部讨论组主干提交与当前锁定提交的方向关系（同步 / 领先 / 落后 / 分叉）。
 */
export function describeUpstreamSync(dir, mainCommit, pinnedCommit) {
  const mainShort = mainCommit.slice(0, 7);
  const pinnedShort = pinnedCommit.slice(0, 7);

  if (mainCommit === pinnedCommit) {
    return `与外部讨论组仓库 (${dir}) 主干提交保持完全同步 (${pinnedShort})`;
  }
  if (runGitOk(['merge-base', '--is-ancestor', pinnedCommit, mainCommit], dir)) {
    return (
      `[提示] 外部讨论组仓库 (${dir}) 主干分支 ${mainShort} 领先于当前锁定提交 ${pinnedShort}` +
      `（允许暂不跟随讨论组最新版本，仅提示不阻断）。\n` +
      UPGRADE_STEPS
    );
  }
  if (runGitOk(['merge-base', '--is-ancestor', mainCommit, pinnedCommit], dir)) {
    return (
      `[提示] 外部讨论组仓库 (${dir}) 主干分支 ${mainShort} 落后于当前锁定提交 ${pinnedShort}` +
      `（当前锁定版本更新，无需降级；如需在本地同步，可先在外部仓库拉取最新主干，仅提示不阻断）。`
    );
  }
  return (
    `[提示] 外部讨论组仓库 (${dir}) 主干分支 ${mainShort} 与当前锁定提交 ${pinnedShort}` +
    ` 已分叉或缺少锁定提交历史（请人工核对后再决定是否同步，仅提示不阻断）。\n` +
    UPGRADE_STEPS
  );
}

/**
 * 检查点 1：本仓讨论组锁定版本与契约样本一致性检查；
 * 探测到外部讨论组主干存在不同提交时仅作校验提示，不做阻断。
 */
export function checkDiscussionLockSync({ candidateDirs } = {}) {
  const results = [];
  const lockFile = 'discuss/discussion-group.lock';
  if (!existsSync(join(ROOT, lockFile))) {
    throw new Error(`缺少讨论组锁定文件：${lockFile}`);
  }
  const content = read(lockFile);
  const repoMatch = content.match(/^DISCUSSION_REPO=(.+)$/m);
  const commitMatch = content.match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m);
  const verifiedMatch = content.match(/^DISCUSSION_VERIFIED_AT=(\d{4}-\d{2}-\d{2})$/m);

  if (!repoMatch) throw new Error(`${lockFile} 必须声明 DISCUSSION_REPO`);
  if (!commitMatch) throw new Error(`${lockFile} 必须声明 40 位十六进制的 DISCUSSION_COMMIT`);
  if (!verifiedMatch) throw new Error(`${lockFile} 必须声明合法日期的 DISCUSSION_VERIFIED_AT (YYYY-MM-DD)`);

  const pinnedCommit = commitMatch[1];
  results.push(`锁定提交格式正确：${pinnedCommit.slice(0, 7)}（${verifiedMatch[1]}）`);

  // 1.2 契约样本一致性核对
  const fixturesDir = join(ROOT, 'discuss/fixtures/discussion-group');
  if (existsSync(fixturesDir)) {
    const jsonFiles = readdirSync(fixturesDir).filter((f) => f.endsWith('.json'));
    let verifiedCount = 0;
    for (const f of jsonFiles) {
      try {
        const data = JSON.parse(read(`discuss/fixtures/discussion-group/${f}`));
        if (data && typeof data === 'object' && data.commit) {
          if (data.commit !== pinnedCommit) {
            throw new Error(`契约样本 ${f} 记录的 commit (${data.commit.slice(0, 7)}) 与 lock 文件声明 (${pinnedCommit.slice(0, 7)}) 不一致！升级讨论组版本后须重新生成样本`);
          }
          verifiedCount++;
        }
      } catch (err) {
        if (err.message.includes('契约样本')) throw err;
      }
    }
    results.push(`已核对 ${verifiedCount} 个契约样本的提交哈希与锁定文件一致`);
  }

  // 1.3 跨仓联动检查：探测讨论组本地或上游更新（仅提示，不阻断）
  const dirsToCheck = Array.isArray(candidateDirs)
    ? candidateDirs.filter(Boolean)
    : [
        process.env.DISCUSSION_GROUP_DIR,
        join(ROOT, '../AI-Discussion-Group'),
        join(ROOT, '../AI-Discussion-Group2'),
        '/data/AI-Discussion-Group',
      ].filter(Boolean);

  let detectedUpstream = null;
  for (const dir of dirsToCheck) {
    if (isOwnGitRepo(dir)) {
      const mainCommit =
        runGit(['rev-parse', '--verify', 'refs/heads/main'], dir) ||
        runGit(['rev-parse', '--verify', 'refs/heads/master'], dir);
      if (mainCommit) {
        detectedUpstream = { dir, mainCommit };
        break;
      }
    }
  }

  if (detectedUpstream) {
    const { dir, mainCommit } = detectedUpstream;
    results.push(describeUpstreamSync(dir, mainCommit, pinnedCommit));
  } else {
    results.push(`未探测到本地外部讨论组主干目录，已完成静态锁与契约样本校验`);
  }

  return results;
}

/**
 * 检查点 2：本项目、README 与执行器版本号在涉及改动时同步更新，严格遵循 x.y.z 三位版本规则；
 * docs/ 文档未变更时保留原项目版本；内容变更时项目版本基线必须等于当前项目版本。
 */
export function checkSemverAndExecutors() {
  const results = [];

  // 2.1 package.json 与 package-lock.json 一致性
  const pkg = JSON.parse(read('package.json'));
  const currentSemver = parseSemver(pkg.version, 'package.json version');
  const v = `v${currentSemver.version}`;

  if (existsSync(join(ROOT, 'package-lock.json'))) {
    const pkgLock = JSON.parse(read('package-lock.json'));
    if (pkgLock.version !== currentSemver.version) {
      throw new Error(`package-lock.json 版本 (${pkgLock.version}) 与 package.json (${currentSemver.version}) 不一致`);
    }
  }
  results.push(`项目根版本符合 x.y.z 规范：${v}`);

  // 2.2 CHANGELOG 历史演进全量合规校验（单调递增性与升位幅度）
  const changelog = read('CHANGELOG.md');
  const historyEntries = [...changelog.matchAll(/^\| (v\d+\.\d+\.\d+) \| (\d{4}-\d{2}-\d{2}) \|/gm)];
  if (!historyEntries.length) {
    throw new Error('CHANGELOG.md 未找到任何符合「| vX.Y.Z | YYYY-MM-DD |」格式的条目');
  }

  const latestEntry = historyEntries[0];
  if (latestEntry[1] !== v) {
    throw new Error(`CHANGELOG.md 最新条目版本 (${latestEntry[1]}) 与 package.json (${v}) 不一致`);
  }
  const latestDate = latestEntry[2];

  // 校验 CHANGELOG 页首
  if (!changelog.includes(`当前版本 ${v} · 更新日期 ${latestDate} ·`)) {
    throw new Error(`CHANGELOG.md 页首未声明「当前版本 ${v} · 更新日期 ${latestDate} ·」`);
  }

  // 逐项向前比对历史演进阶梯
  for (let i = 0; i < historyEntries.length - 1; i++) {
    const newer = historyEntries[i][1];
    const older = historyEntries[i + 1][1];
    assertValidBump(older, newer, `CHANGELOG 第 ${i + 1} 项与第 ${i + 2} 项之间`);
  }
  results.push(`CHANGELOG 全部 ${historyEntries.length} 个历史版本演进 100% 满足 x.y.z 升位规则`);

  // 2.3 README.md 与站点版本一致；docs/*.md 使用项目版本基线
  const readme = read('README.md');
  if (!new RegExp(`^\\| 版本 \\| ${v} \\|$`, 'm').test(readme)) {
    throw new Error(`README.md 首页表格未声明版本 ${v}`);
  }
  if (!new RegExp(`^\\| 更新日期 \\| ${latestDate} \\|$`, 'm').test(readme)) {
    throw new Error(`README.md 首页表格未声明更新日期 ${latestDate}`);
  }
  if (!readme.includes(`当前为 ${v}（${latestDate}）`)) {
    throw new Error(`README.md 版本说明未更新为「当前为 ${v}（${latestDate}）」`);
  }

  const docsDir = join(ROOT, 'docs');
  if (existsSync(docsDir)) {
    const docFiles = readdirSync(docsDir).filter((f) => f.endsWith('.md'));
    for (const f of docFiles) {
      const header = parseDocProjectVersionHeader(read(`docs/${f}`));
      if (!header) {
        throw new Error(`docs/${f} 头部未声明项目版本与更新日期（示例：> 版本 ${v} · 更新日期 YYYY-MM-DD）`);
      }
    }
    results.push(`已核验 docs/ 下全部 ${docFiles.length} 篇文档的项目版本头格式`);
  }

  // 2.4 执行器（discuss/worker.py）版本校验与 CHANGELOG 联动
  const workerContent = read('discuss/worker.py');
  const workerMatch = workerContent.match(/^VERSION\s*=\s*["']([^"']+)["']/m);
  if (!workerMatch) {
    throw new Error('discuss/worker.py 中未找到 VERSION = "x.y.z" 定义');
  }
  const workerSemver = parseSemver(workerMatch[1], 'discuss/worker.py VERSION');
  results.push(`执行器版本符合 x.y.z 规范：${workerSemver.version}`);

  // 若 CHANGELOG 最新条目中声明了执行器版本，必须严格与 worker.py 保持一致
  const latestRow = changelog.match(/^\|\s*v\d+\.\d+\.\d+\s*\|\s*\d{4}-\d{2}-\d{2}\s*\|.*$/m)?.[0] || '';
  const changelogWorkerMatch = latestRow.match(/执行器\s*(?:v)?(\d+\.\d+\.\d+)/);
  if (changelogWorkerMatch) {
    const clgWorkerVer = changelogWorkerMatch[1];
    if (clgWorkerVer !== workerSemver.version) {
      throw new Error(
        `CHANGELOG 最新条目声明执行器版本为 ${clgWorkerVer}，但 discuss/worker.py 中的 VERSION 为 ${workerSemver.version}！两者必须保持同步更新。`
      );
    }
    results.push(`CHANGELOG 最新条目声明的执行器版本与 discuss/worker.py 完全一致 (${workerSemver.version})`);
  }

  return results;
}

/**
 * 判断核心代码改动未同步文档时是否必须失败。
 * strictDiff=true（--strict，pre-push 使用）忽略 SKIP_DOC_CHECK=1 逃生口；
 * 非严格模式允许显式设置 SKIP_DOC_CHECK=1 放行。
 */
export function docSyncBlocked({ strictDiff = false, skipDoc = false } = {}) {
  return Boolean(strictDiff || !skipDoc);
}

/**
 * 检查点 3：代码改动需要检查文档是否需要同步更新，避免文档内容陈旧
 */
export function checkDocsFreshnessAndPlaceholders({ strictDiff = false } = {}) {
  const results = [];

  // 3.1 检查文档中是否存在未完成的占位符或陈旧标记
  const checkFiles = [
    'README.md',
    'CHANGELOG.md',
    ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`),
  ];

  const placeholderPatterns = [
    { pattern: /TODO\s*[:：]\s*(?:待更新|待补充|待完善|待定)/i, name: '未填写的 TODO 占位符' },
    { pattern: /\b(?:TBD|XXXX)\b/, name: '未确定的临时占位标记 (TBD/XXXX)' },
  ];

  for (const f of checkFiles) {
    const text = read(f);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const { pattern, name } of placeholderPatterns) {
        if (pattern.test(line)) {
          throw new Error(`文档 ${f} 第 ${i + 1} 行存在陈旧或未完成占位内容：\n  ${line.trim()}\n  [类型: ${name}]，合并前必须闭环更新。`);
        }
      }
    }
  }
  results.push(`已扫描 ${checkFiles.length} 篇核心文档，未发现遗留的未闭合占位符`);

  // 3.2 代码改动与文档同步联动检查
  // 检查基准：当前 HEAD 相比于 origin/main 或 main，或本地暂存区/工作区是否有代码修改
  const diffBase = runGit(['rev-parse', '--verify', 'origin/main']) ? 'origin/main' : 'main';
  const changedFilesOutput = runGit(['diff', '--name-only', `${diffBase}...HEAD`]) || '';
  const workingChangesOutput = runGit(['status', '--porcelain']) || '';

  const parsePorcelainLine = (l) => {
    if (!l || l.length < 4) return null;
    const pathPart = l.slice(3).trim();
    if (pathPart.includes(' -> ')) {
      return pathPart.split(' -> ')[1].trim();
    }
    return pathPart;
  };

  const allChangedFiles = new Set(
    [
      ...changedFilesOutput.split('\n'),
      ...workingChangesOutput.split('\n').map(parsePorcelainLine),
    ]
      .filter(Boolean)
      .map((f) => f.trim())
  );

  const isCoreCode = (f) =>
    f.startsWith('src/') || f.startsWith('discuss/') || f.startsWith('deploy/') || f.startsWith('scripts/');
  const isDocFile = (f) => f === 'CHANGELOG.md' || f === 'README.md' || f.startsWith('docs/');

  const codeChanges = [...allChangedFiles].filter(isCoreCode);
  const docChanges = [...allChangedFiles].filter(isDocFile);

  // 3.2.1 docs/*.md 内容修改时，项目版本基线必须等于当前项目版本；未修改文档保留原基线
  const changedDocFiles = [...allChangedFiles].filter(
    (f) => /^docs\/[^/]+\.md$/.test(f) && existsSync(join(ROOT, f))
  );
  if (changedDocFiles.length) {
    const projectVersion = JSON.parse(read('package.json')).version;
    for (const f of changedDocFiles) {
      assertDocProjectVersion(f, read(f), projectVersion);
    }
    results.push(`已核验 ${changedDocFiles.length} 篇变更文档的项目版本基线为 v${projectVersion}`);
  }

  if (codeChanges.length > 0) {
    if (docChanges.length === 0) {
      const skipDoc = process.env.SKIP_DOC_CHECK === '1';
      if (docSyncBlocked({ strictDiff, skipDoc })) {
        const msg =
          `检测到核心代码发生改动（共 ${codeChanges.length} 个文件），但文档未同步更新！\n` +
          `修改的代码文件包括：\n  - ${codeChanges.slice(0, 5).join('\n  - ')}${codeChanges.length > 5 ? '\n  - ...' : ''}\n` +
          `规则要求：代码改动需要检查文档是否需要同步更新，避免文档内容陈旧（须同步更新 CHANGELOG.md、README.md 或 docs/*.md）。\n` +
          (strictDiff
            ? '严格模式（--strict）不接受 SKIP_DOC_CHECK=1 放行；请同步更新文档，或由维护者明确裁决后调整验收范围。'
            : '若此改动确实无需更新任何文档，请显式设置 SKIP_DOC_CHECK=1。');
        throw new Error(msg);
      } else {
        results.push(`[提示] 核心代码有改动但已通过 SKIP_DOC_CHECK=1 放行文档检查`);
      }
    } else {
      results.push(`代码改动与文档保持同步：${codeChanges.length} 个代码文件与 ${docChanges.length} 个文档文件协同更新`);
    }
  } else {
    results.push(`当前无未合并的核心代码改动，代码与文档同步状态良好`);
  }

  return results;
}

/**
 * 格式化合并前自检汇总输出，并统计非阻断 [提示] 条数。
 */
export function buildCheckSummary({ lockResults = [], versionResults = [], docResults = [] }) {
  const summary = [];
  summary.push('==================== 合并前自检 (Pre-merge Checks) ====================');

  const isNotice = (r) => r.startsWith('[提示]');
  const formatResultLine = (r) => (isNotice(r) ? `  ⚠ ${r}` : `  ✔ ${r}`);

  // 1. 讨论组更新与锁定检查
  summary.push('\n[检查项 1/3] 讨论组锁定一致性检查（外部更新仅提示）');
  lockResults.forEach((r) => summary.push(formatResultLine(r)));

  // 2. 版本规范与执行器检查
  summary.push('\n[检查项 2/3] x.y.z 项目版本规范、docs 项目版本头与执行器版本检查');
  versionResults.forEach((r) => summary.push(formatResultLine(r)));

  // 3. 文档防陈旧与代码改动联动检查
  summary.push('\n[检查项 3/3] 文档时效性、防占位符遗留与代码文档协同检查');
  docResults.forEach((r) => summary.push(formatResultLine(r)));

  const noticeCount = [...lockResults, ...versionResults, ...docResults].filter(isNotice).length;
  const footer =
    noticeCount > 0
      ? `\n==================== 全部自检项目均已通过（含 ${noticeCount} 条提示） ====================`
      : '\n==================== 全部自检项目均已通过 ====================';
  summary.push(footer);
  return summary.join('\n');
}

/**
 * 完整执行合并前自检
 */
export function runAllChecks(options = {}) {
  return buildCheckSummary({
    lockResults: checkDiscussionLockSync(options),
    versionResults: checkSemverAndExecutors(options),
    docResults: checkDocsFreshnessAndPlaceholders(options),
  });
}

// CLI 直接运行支持
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const isStrict = process.argv.includes('--strict');
    const output = runAllChecks({ strictDiff: isStrict });
    console.log(output);
    process.exit(0);
  } catch (err) {
    console.error('\n❌ 合并前自检未通过：');
    console.error(err.message || err);
    process.exit(1);
  }
}
