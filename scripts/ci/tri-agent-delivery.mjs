// 合并接力与部署后关单共用部署分类和关联 PR 口径。
import { isDeepStrictEqual } from 'node:util';

import { isValidRequireDesignPaths } from './tri-agent-control.mjs';
import {
  classifyManagement,
  ENV_COMMENT_ONLY_PATH,
  findNonNormalFiles,
  isEnvCommentOnlyText,
  parsePipelineBranch,
  REQUIRE_DEPLOY_LABEL,
  stripManagedMarker,
} from './tri-agent-lib.mjs';

const SHA = /^[0-9a-f]{40}$/;
const VERSION_FILES = ['package.json', 'package-lock.json'];
const DEPLOY_PRIORITY = ['no-deploy', 'deploy', 'manual'];
export const DEPLOY_GUARD_MANUAL_PATHS = new Set([
  'scripts/ci/check-deploy-maintenance.mjs', 'scripts/ci/deployment-release.mjs',
]);
const SAFE_DIRECTORIES = ['docs/', 'test/', '.github/', 'scripts/ci/', 'cli/', '.githooks/'];
const SAFE_FILES = new Set([
  'README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', '.gitignore', '.sensitive-words',
  'scripts/check-history.mjs', 'scripts/check-pre-merge.mjs', 'scripts/check-sensitive.mjs',
]);
const DEPLOY_PROBES = [
  '__tri_agent_probe__', '__tri_agent_probe__/probe', 'src/app.js', 'src/db.js', 'src/db/migration.js',
  'public/app.js', 'deploy/deploy.sh', 'discuss/worker.py', 'scripts/vendor.mjs',
  'scripts/check-public-url.mjs', 'scripts/check-claude-hook.py', ...VERSION_FILES, 'Dockerfile',
];

function matchesNoDeploy(path, rule) {
  return rule.endsWith('/**') ? path.startsWith(rule.slice(0, -2)) : path === rule;
}

function isRepoPath(path) {
  return typeof path === 'string' && !/[\\\x00]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

export function deployRules(config) {
  const { no_deploy_paths: noDeploy, version_only_paths: versionOnly } = config?.automation?.code_merge_to_deploy || {};
  const manual = config?.require_design_paths;
  if (!isValidRequireDesignPaths(manual) || !Array.isArray(noDeploy) || !Array.isArray(versionOnly)
      || !versionOnly.every((path) => VERSION_FILES.includes(path)) || noDeploy.some((rule) => {
        if (typeof rule !== 'string' || rule !== rule.trim()) return true;
        const directory = rule.endsWith('/**');
        const path = directory ? rule.slice(0, -3) : rule;
        const allowed = SAFE_DIRECTORIES.some((prefix) => (directory ? path + '/' : path).startsWith(prefix))
          || (!directory && SAFE_FILES.has(path));
        return !isRepoPath(path) || /[*?{}\[\]()!]/.test(path) || !allowed
          || DEPLOY_GUARD_MANUAL_PATHS.has(path) || DEPLOY_PROBES.some((probe) => matchesNoDeploy(probe, rule));
      })) {
    throw new Error('自动部署路径规则缺失或无效');
  }
  return { noDeploy, manual, versionOnly };
}

export function classifyPath(path, { noDeploy, manual }) {
  if (DEPLOY_GUARD_MANUAL_PATHS.has(path)) return 'manual';
  if (noDeploy.some((rule) => matchesNoDeploy(path, rule))) return 'no-deploy';
  if (manual.some((rule) => rule.endsWith('/') ? path === rule.slice(0, -1) || path.startsWith(rule) : path === rule)) return 'manual';
  return 'deploy';
}

const higherPriority = (a, b) => DEPLOY_PRIORITY.indexOf(a) >= DEPLOY_PRIORITY.indexOf(b) ? a : b;
const jsonObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function withoutVersion(data, path) {
  if (!jsonObject(data) || typeof data.version !== 'string') return null;
  const { version, ...rest } = data;
  if (path !== 'package-lock.json' || !Object.hasOwn(data, 'packages')) return rest;
  if (!jsonObject(data.packages)) return null;
  if (!Object.hasOwn(data.packages, '')) return rest;
  if (!jsonObject(data.packages['']) || typeof data.packages[''].version !== 'string') return null;
  const { version: rootVersion, ...root } = data.packages[''];
  return { ...rest, packages: { ...data.packages, '': root } };
}

function validOwnVersion(data, path) {
  return /^\d+\.\d+\.\d+$/.test(data?.version || '')
    && (path !== 'package-lock.json' || data.packages?.['']?.version === data.version);
}

function versionAdvances(before, after) {
  const left = before.split('.').map(BigInt);
  const right = after.split('.').map(BigInt);
  const changed = right.findIndex((part, i) => part !== left[i]);
  return changed >= 0 && right[changed] > left[changed];
}

export async function isVersionOnlyChange(api, path, baseSha, headSha, { increase = false } = {}) {
  if (!VERSION_FILES.includes(path) || !SHA.test(baseSha || '') || !SHA.test(headSha || '') || baseSha === headSha) return false;
  try {
    const read = (sha) => api.request('GET', `/repos/${api.repo}/contents/${path}?ref=${sha}`, {
      accept: 'application/vnd.github.raw+json',
    });
    const [base, head] = await Promise.all([read(baseSha), read(headSha)]);
    const before = withoutVersion(base, path);
    const after = withoutVersion(head, path);
    if (before === null || after === null || !isDeepStrictEqual(before, after)) return false;
    if (!increase) return true;
    return validOwnVersion(base, path) && validOwnVersion(head, path) && versionAdvances(base.version, head.version);
  } catch {
    return false;
  }
}

export async function isEnvCommentOnlyChange(api, path, baseSha, headSha) {
  if (path !== ENV_COMMENT_ONLY_PATH || !SHA.test(baseSha || '') || !SHA.test(headSha || '') || baseSha === headSha) {
    return false;
  }
  try {
    const [baseNonNormal, headNonNormal] = await Promise.all([
      findNonNormalFiles(api, [path], baseSha),
      findNonNormalFiles(api, [path], headSha),
    ]);
    if (baseNonNormal.length || headNonNormal.length) return false;
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const read = (sha) => api.request('GET', `/repos/${api.repo}/contents/${encoded}?ref=${sha}`, {
      accept: 'application/vnd.github.raw+json',
      rawText: true,
    });
    const [base, head] = await Promise.all([read(baseSha), read(headSha)]);
    return isEnvCommentOnlyText(base, head);
  } catch {
    return false;
  }
}

async function resolveMergeBase(api, baseSha, headSha) {
  if (typeof baseSha !== 'string' || typeof headSha !== 'string'
      || !SHA.test(baseSha) || !SHA.test(headSha) || baseSha === headSha) return null;
  try {
    const comparison = await api.request('GET', `/repos/${api.repo}/compare/${baseSha}...${headSha}?per_page=1`);
    const sha = comparison?.merge_base_commit?.sha;
    return typeof sha === 'string' && SHA.test(sha) && sha !== headSha ? sha : null;
  } catch {
    return null;
  }
}

export function classifyFile(file, rules) {
  const current = classifyPath(file.filename, rules);
  return file.previous_filename ? higherPriority(current, classifyPath(file.previous_filename, rules)) : current;
}

function completePullFiles(pr, files, { reportMissingRename = false } = {}) {
  return Array.isArray(files) && Number.isSafeInteger(pr.changed_files) && pr.changed_files > 0
    && files.length === pr.changed_files && new Set(files.map((file) => file?.filename)).size === files.length
    && files.every((file) => isRepoPath(file?.filename)
      && ((file.previous_filename == null && (file.status !== 'renamed' || reportMissingRename)) || isRepoPath(file.previous_filename)));
}

const matchesLiteral = (path, rule) => rule.endsWith('/') ? path === rule.slice(0, -1) || path.startsWith(rule) : path === rule;

export async function codeAutoMergeScope(api, pr, files, config, mainSha) {
  const { allowed_paths: allow, manual_paths: deny } = config.automation?.code_auto_merge || {};
  const required = config.require_design_paths;
  if (![allow, deny, required].every((list) => isValidRequireDesignPaths(list))) {
    throw new Error('自动合并路径配置缺失或无效');
  }
  if (!completePullFiles(pr, files, { reportMissingRename: true })) throw new Error('无法取得完整代码 PR 文件清单');
  const mode = new Set(['added', 'modified', 'removed', 'renamed']);
  const versions = [];
  const envCommentFiles = [];
  const blockers = [];
  // 文件名来自 PR，不能让换行或反引号改变评论与 Actions 日志的结构。
  const block = (reason, path) => blockers.push(`${reason} · \`${path.replace(/[\x00-\x1f\x7f`\u2028\u2029]/g, encodeURIComponent)}\``);
  for (const { filename, previous_filename: previous, status } of files) {
    if (!mode.has(status) || (Boolean(previous) !== (status === 'renamed'))) block('改动类型或改名信息异常', filename);
    for (const path of [filename, previous].filter(Boolean)) {
      if (path === ENV_COMMENT_ONLY_PATH
          && !DEPLOY_GUARD_MANUAL_PATHS.has(path)
          && !deny.includes(path)
          && !required.includes(path)) {
        if (status !== 'modified' || previous) block('部署配置模板仅允许就地修改注释', path);
        else envCommentFiles.push(path);
      } else if (DEPLOY_GUARD_MANUAL_PATHS.has(path) || [...required, ...deny].some((rule) => matchesLiteral(path, rule))) {
        block('代码 PR 命中人工合并红线', path);
      } else if (VERSION_FILES.includes(path)) {
        if (status !== 'modified' || previous) block('包清单只允许就地递增版本', path);
        else versions.push(path);
      } else if (!allow.some((rule) => matchesLiteral(path, rule))) {
        block('代码 PR 改动未命中自动合并白名单', path);
      }
    }
  }
  if (versions.length || envCommentFiles.length) {
    // PR 的 base.sha 可能是旧快照。版本与部署模板特判须包含实际 main，再按其内容检查。
    const current = SHA.test(mainSha || '') && await resolveMergeBase(api, mainSha, pr.head?.sha) === mainSha;
    for (const path of versions) {
      if (!current) block('包含版本变更的 PR 未包含当前 main，请更新分支后重新核验', path);
      else if (!await isVersionOnlyChange(api, path, mainSha, pr.head.sha, { increase: true })) {
        block('包清单存在版本回退、非版本改动或证据缺失', path);
      }
    }
    for (const path of envCommentFiles) {
      if (!current) block('包含部署配置模板变更的 PR 未包含当前 main，请更新分支后重新核验', path);
      else if (!await isEnvCommentOnlyChange(api, path, mainSha, pr.head.sha)) {
        block('部署配置模板存在非注释改动、文件模式异常或证据缺失', path);
      }
    }
  }
  const paths = files.filter((file) => file.status !== 'removed').map((file) => file.filename);
  if (paths.length) {
    for (const path of await api.nonNormalFiles(paths, pr.head.sha)) block('非普通文件或文件类型无法核实', path);
  }
  return [...new Set(blockers)];
}

export async function classifyPull(api, pr, files, rules) {
  if (!completePullFiles(pr, files)) throw new Error('无法取得完整 PR 文件清单，自动部署已停止');
  let classification = 'no-deploy';
  const versionFiles = [];
  const envCommentFiles = [];
  for (const file of files) {
    const next = classifyFile(file, rules);
    if (next === 'deploy' && !file.previous_filename && (file.status === undefined || file.status === 'modified')
        && rules.versionOnly.includes(file.filename)) {
      versionFiles.push(file.filename);
    } else if (next === 'manual' && !file.previous_filename && file.status === 'modified'
        && file.filename === ENV_COMMENT_ONLY_PATH
        && !DEPLOY_GUARD_MANUAL_PATHS.has(file.filename)
        && !rules.manual.includes(file.filename)) {
      envCommentFiles.push(file.filename);
    } else {
      classification = higherPriority(classification, next);
    }
  }
  if (classification === 'manual') return classification;
  const needEnvCheck = envCommentFiles.length > 0;
  const needVersionCheck = classification === 'no-deploy' && versionFiles.length > 0;
  if (!needEnvCheck && !needVersionCheck) return classification;
  // PR 文件清单是三点差异。主干分叉后不能用主干当前文件代替共同祖先的文件。
  const mergeBase = await resolveMergeBase(api, pr.base?.sha, pr.head?.sha);
  if (needEnvCheck) {
    if (!mergeBase) return 'manual';
    for (const path of envCommentFiles) {
      if (!await isEnvCommentOnlyChange(api, path, mergeBase, pr.head.sha)) return 'manual';
    }
  }
  if (needVersionCheck) {
    if (!mergeBase) return 'deploy';
    for (const path of versionFiles) {
      if (!await isVersionOnlyChange(api, path, mergeBase, pr.head.sha)) return 'deploy';
    }
  }
  return classification;
}

function bodyIssueNumbers(body) {
  return Array.from(String(body || '').matchAll(/\bRelates to:?\s+#([1-9]\d*)/gi), ([, number]) => Number(number))
    .filter(Number.isSafeInteger);
}

export function referencesIssue(body, issueNumber) {
  return bodyIssueNumbers(body).includes(issueNumber);
}

export function relatedIssueNumbers(pr, repo, { requireSameHeadRepo = false } = {}) {
  if (pr?.base?.ref !== 'main' || (repo && pr.base?.repo?.full_name !== repo)
      || (requireSameHeadRepo && pr.head?.repo?.full_name !== repo)) return [];
  const management = classifyManagement(pr);
  const numbers = [!management.error && management.marker?.issue_number, management.branch_rule?.issue_number,
    ...bodyIssueNumbers(stripManagedMarker(pr.body))];
  return [...new Set(numbers.filter((number) => Number.isSafeInteger(number) && number > 0))];
}

export function isRelatedIssuePr(pr, issueNumber, repo, options) {
  return relatedIssueNumbers(pr, repo, options).includes(issueNumber);
}

export function isDesignDeliveryPr(pr) {
  return classifyManagement(pr).marker?.phase === 'design' || parsePipelineBranch(pr.head?.ref)?.phase === 'design';
}

export function requireDeployLabel(issue) {
  if (!Array.isArray(issue?.labels) || issue.labels.some((item) => typeof item?.name !== 'string')) {
    throw new Error('Issue 标签列表无效，自动部署及关单已停止');
  }
  return issue.labels.some(({ name }) => name === REQUIRE_DEPLOY_LABEL);
}

// 只在看到最后一页后才确认候选已完整收集。重复页或异常响应均停止关单。
export async function* listDeliveryPages(readPage) {
  const seen = new Set();
  for (let page = 1; ; page++) {
    const rows = await readPage(page);
    if (!Array.isArray(rows) || rows.length > 100) throw new Error('关联 PR 分页响应不完整');
    for (const row of rows) {
      const id = row?.id ?? row?.number;
      if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) throw new Error('关联 PR 分页响应含无效或重复条目');
      seen.add(id);
    }
    yield rows;
    if (rows.length < 100) return;
  }
}
