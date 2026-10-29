// 报告版本状态：当前版本、暂存版本及暂存版本的不可复用标识（stage_token）。
// 再审议与暂存修改稿在开始时记录状态，应用结果前核对状态未变：期间有新版本上线、暂存版本被取代或丢弃都视为过时。
// versions.id 在删除最大 ID 后会被 SQLite 复用，暂存版本须连同 stage_token 识别。

export function readVersionState(db, reportId) {
  const r = db.get(`SELECT r.current_version_id AS current, x.id AS staged, x.stage_token AS token FROM reports r
    LEFT JOIN versions x ON x.report_id = r.id AND x.staged = 1 WHERE r.id = :id`, { id: Number(reportId) || 0 });
  return r ? { current: r.current ?? null, staged: r.staged ?? null, token: r.token ?? null } : null;
}

/** 状态中的最新版本：有暂存版本时为暂存版本，否则为当前版本 */
export const headOf = (s) => (s ? s.staged || s.current || null : null);

export function sameVersionState(a, b) {
  return !!a && !!b && (a.current ?? null) === (b.current ?? null) && (a.staged ?? null) === (b.staged ?? null)
    && (a.token ?? null) === (b.token ?? null);
}

export function parseVersionState(value) {
  if (!value) return null;
  try {
    const s = typeof value === 'string' ? JSON.parse(value) : value;
    return s && typeof s === 'object' ? { current: s.current ?? null, staged: s.staged ?? null, token: s.token ?? null } : null;
  } catch { return null; }
}

/**
 * 再审议输入是否仍有效。v1.31.0 起创建的任务比较完整状态；之前的任务只记录了输入版本（当时只能是当前版本），
 * 按“输入版本仍是最新版本”判断
 */
export function reviewInputValid(db, topic) {
  if (!topic || !topic.source_report_id) return false;
  const now = readVersionState(db, topic.source_report_id);
  if (!now) return false;
  const saved = parseVersionState(topic.source_state);
  return saved ? sameVersionState(now, saved) && headOf(saved) === topic.source_version_id : headOf(now) === topic.source_version_id;
}
