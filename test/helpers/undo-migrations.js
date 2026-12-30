// 迁移测试用：撤销 v33（报告外审记录表）。
export function undoV33(db) {
  db.exec('DROP TABLE deep_reviews;');
}

// 迁移测试用：撤销 v32（议题人工预研模式列与私有材料表）及之后的迁移。
export function undoV32(db) {
  undoV33(db);
  db.exec('DROP TABLE topic_pre_research; ALTER TABLE topics DROP COLUMN pre_research_mode;');
}

// 迁移测试用：撤销 v31（报告人工热点标记列）及之后的迁移。
export function undoV31(db) {
  undoV32(db);
  db.exec('ALTER TABLE reports DROP COLUMN hot;');
}

// 迁移测试用：撤销 v30（议题待审稿废弃标记列）及之后的迁移。
export function undoV30(db) {
  undoV31(db);
  db.exec('ALTER TABLE topics DROP COLUMN draft_discarded_at;');
}

// 迁移测试用：撤销 v29（报告内联图片版本资格列）及之后的迁移。
export function undoV29(db) {
  undoV30(db);
  db.exec('ALTER TABLE versions DROP COLUMN allow_data_images;');
}

// 迁移测试用：撤销 v28（科技资讯翻译解读来源列与局部索引）。
export function undoV28(db) {
  undoV29(db);
  db.exec(`DROP INDEX IF EXISTS idx_reports_source_url_norm;
    DROP INDEX IF EXISTS idx_topics_active_interpretation_item;
    DROP INDEX IF EXISTS idx_topics_active_interpretation_url;
    DROP INDEX IF EXISTS idx_topics_source_item_key;
    DROP INDEX IF EXISTS idx_topics_source_url_norm;
    ALTER TABLE topics DROP COLUMN runner_snapshot;
    ALTER TABLE topics DROP COLUMN runner_type;
    ALTER TABLE topics DROP COLUMN source_item_key;
    ALTER TABLE topics DROP COLUMN source_url_norm;
    ALTER TABLE reports DROP COLUMN source_url_norm;`);
}

// 迁移测试用：撤销 v27（报告 MCP 待审草稿终态表）及之后的迁移。
export function undoV27(db) {
  undoV28(db);
  db.exec('DROP TABLE report_mcp_draft_outcomes;');
}

// 迁移测试用：撤销 v26（报告发布 MCP 的 OAuth 存储）。
export function undoV26(db) {
  undoV27(db);
  db.exec('DROP TABLE report_oauth_codes; DROP TABLE report_oauth_tokens; DROP TABLE report_oauth_grants;');
}

// 迁移测试用：撤销 v25（报告类型）。
export function undoV25(db) {
  undoV26(db);
  db.exec('ALTER TABLE topics DROP COLUMN report_type;');
}

// 迁移测试用：撤销 v24（前台议题显示开关）。
export function undoV24(db) {
  undoV25(db);
  db.exec('ALTER TABLE topics DROP COLUMN public_visible;');
}

// 迁移测试用：撤销 v23（审议议题关联版本 ID）及之后。
export function undoV23(db) {
  undoV24(db);
  db.exec('ALTER TABLE topics DROP COLUMN report_version_id;');
}

// 迁移测试用：撤销 v22（报告正文上限）。
export function undoV22(db) {
  undoV23(db);
  db.exec('ALTER TABLE topics DROP COLUMN report_body_max_words;');
}

// 迁移测试用：撤销 v21 及之后（维护闸门）。
export function undoV21(db) {
  undoV22(db);
  db.exec("DELETE FROM meta WHERE key = 'discussion_maintenance_mode';");
}

// 迁移测试用：撤销 v20（议题模型快照）。
export function undoV20(db) {
  undoV21(db);
  db.exec('DROP TABLE topic_model_configs;');
}

// 迁移测试用：撤销 v19 及之后；有唯一索引的列须先删索引才能删列。
export function undoV19(db) {
  undoV20(db);
  db.exec(`DROP INDEX idx_versions_staged; ALTER TABLE versions DROP COLUMN staged; ALTER TABLE versions DROP COLUMN staged_meta;
    ALTER TABLE versions DROP COLUMN stage_token; ALTER TABLE topics DROP COLUMN source_state;`);
}

// 迁移测试用：撤销 v18（报告短链接）及之后的迁移
export function undoV18(db) {
  undoV19(db);
  db.exec('DROP INDEX idx_reports_short_code; ALTER TABLE reports DROP COLUMN short_code;');
}

// 迁移测试用：撤销 v17（报告订阅）及之后的迁移，便于在最新结构上模拟旧版本数据库后重新迁移
export function undoV17(db) {
  undoV18(db);
  db.exec(`DROP TABLE sub_mail_log; DROP TABLE mail_outbox; DROP TABLE report_subscriptions;
    ALTER TABLE versions DROP COLUMN notify; ALTER TABLE reports DROP COLUMN notified_seq;`);
}
