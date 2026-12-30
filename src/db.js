// SQLite 存储层：使用 Node 内置 node:sqlite，无原生编译依赖，便于 ARM 部署
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { extractReportSourceUrl } from './lib/source-url.js';

// 迁移按顺序追加，已执行的版本号记录在 meta.schema_version
export const MIGRATIONS = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);

  CREATE TABLE reports (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    source_key TEXT NOT NULL,              -- 由文件名去掉版本号得到，用于把新上传匹配到已有报告
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'external',   -- discussion 讨论组共识 | external 其他报告
    tags TEXT NOT NULL DEFAULT '',               -- 逗号分隔
    status TEXT NOT NULL DEFAULT 'draft',        -- draft 未上架过 | published 已上架 | unpublished 已下架
    visibility TEXT NOT NULL DEFAULT 'public',   -- public 公开 | private 需口令
    password_hash TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    current_version_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_at TEXT
  );
  CREATE INDEX idx_reports_source_key ON reports(source_key);

  CREATE TABLE versions (
    id INTEGER PRIMARY KEY,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,                  -- 站内修订序号，从 1 递增
    label TEXT,                            -- 文档自述版本号，如 v1.4
    doc_date TEXT,                         -- 文档自述更新日期
    content TEXT NOT NULL,                 -- 脱敏后的 Markdown（原文不落库）
    html TEXT NOT NULL,
    toc TEXT NOT NULL DEFAULT '[]',
    render_rev INTEGER NOT NULL DEFAULT 0,
    words INTEGER NOT NULL DEFAULT 0,
    source_name TEXT,
    source_sha256 TEXT,                    -- 上传原文的摘要，用于判断本地文件是否已发布
    content_sha256 TEXT NOT NULL,
    redactions INTEGER NOT NULL DEFAULT 0,
    scan_summary TEXT NOT NULL DEFAULT '{}',
    note TEXT,
    public_visible INTEGER NOT NULL DEFAULT 0,   -- 归档版本是否对读者可见，默认不可见
    created_at TEXT NOT NULL,
    created_by TEXT,
    UNIQUE (report_id, seq)
  );

  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    source_name TEXT,
    raw TEXT NOT NULL,                     -- 待审原文，提交或过期后删除
    meta TEXT NOT NULL,
    target_report_id INTEGER,
    origin TEXT NOT NULL DEFAULT 'web',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_by TEXT
  );

  CREATE TABLE rules (
    id INTEGER PRIMARY KEY,
    builtin_key TEXT UNIQUE,               -- 内置规则标识；自定义规则为空
    kind TEXT NOT NULL,                    -- builtin | keyword | regex
    name TEXT NOT NULL,
    pattern TEXT,
    ignore_case INTEGER NOT NULL DEFAULT 1,
    action TEXT NOT NULL DEFAULT 'mask',   -- mask 自动脱敏 | block 须人工确认 | warn 仅提示
    replacement TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE whitelist (
    id INTEGER PRIMARY KEY,
    value TEXT NOT NULL UNIQUE,
    note TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE tokens (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT
  );
  CREATE INDEX idx_audit_at ON audit(at);
  `,
  // v2：报告类型可维护；报告关联分组
  `
  CREATE TABLE categories (
    key TEXT PRIMARY KEY,                  -- 链接中使用的标识（?cat=key），创建后不可修改
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',  -- 分类说明，前台悬浮提示
    style TEXT NOT NULL DEFAULT 'default', -- consensus：讨论组样式（三色标记、讨论组说明）| default
    sort INTEGER NOT NULL DEFAULT 0,
    system INTEGER NOT NULL DEFAULT 0,     -- 系统分类不可删除（发布命令依赖）
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO categories(key, name, description, style, sort, system, created_at, updated_at) VALUES
    ('discussion', '讨论组共识', 'Claude、Codex、Antigravity 三家模型各持一票，独立作答、交叉质询，经多轮复审、三票取二通过，且强模型提出的阻塞项全部闭环后定稿的报告。', 'consensus', 10, 1, datetime('now'), datetime('now')),
    ('external', '技术研究', '围绕具体技术问题的调研、方案与故障分析报告，未经讨论组表决。', 'default', 20, 1, datetime('now'), datetime('now')),
    ('interpretation', '报告解读', '对已发布报告的导读与解读，帮助读者快速把握结论与要点。', 'default', 30, 0, datetime('now'), datetime('now'));

  CREATE TABLE report_groups (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE reports ADD COLUMN group_id INTEGER REFERENCES report_groups(id) ON DELETE SET NULL;
  ALTER TABLE reports ADD COLUMN group_order INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_reports_group ON reports(group_id);
  `,
  // v3：分组主报告（首页分组呈现时代表整组；为空则取组内顺序第一篇）
  `
  ALTER TABLE report_groups ADD COLUMN primary_report_id INTEGER REFERENCES reports(id) ON DELETE SET NULL;
  `,
  // v4：服务端会话（可吊销、空闲超时）
  `
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,              -- 会话 ID 的 SHA-256，Cookie 中只有签名后的原始 ID
    user TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX idx_sessions_expires ON sessions(expires_at);
  `,
  // v5：报告类型图标（取值见 views/cat-icons.js）
  `
  ALTER TABLE categories ADD COLUMN icon TEXT NOT NULL DEFAULT 'document';
  UPDATE categories SET icon = 'consensus' WHERE key = 'discussion';
  UPDATE categories SET icon = 'research' WHERE key = 'external';
  UPDATE categories SET icon = 'interpret' WHERE key = 'interpretation';
  `,
  // v6：讨论议题（申请 → 邮箱校验 → 审批 → 排队讨论 → 完成 → 上架）
  `
  CREATE TABLE topics (
    id INTEGER PRIMARY KEY,
    public_id TEXT NOT NULL UNIQUE,        -- 固定链接标识（随机），对外只暴露它
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    email TEXT NOT NULL,
    -- unverified 待邮箱校验 | pending 待审批 | rejected 已拒绝 | queued 待讨论 | discussing 讨论中
    -- completed 已完成 | failed 讨论中断 | cancelled 已取消
    status TEXT NOT NULL DEFAULT 'unverified',
    access_hash TEXT NOT NULL,             -- 访问码哈希（访问码只在提交页面与邮件中出现）
    verify_code_hash TEXT,                 -- 邮箱验证码与验证链接令牌的摘要，校验后清空
    verify_token_hash TEXT UNIQUE,
    verify_expires_at TEXT,
    verify_attempts INTEGER NOT NULL DEFAULT 0,
    verify_sends INTEGER NOT NULL DEFAULT 0,
    verify_sent_at TEXT,
    reject_reason TEXT,
    submit_ip TEXT,
    progress TEXT NOT NULL DEFAULT '{}',   -- 执行器上报的最新进度快照
    workdir TEXT,                          -- 讨论组项目中的讨论目录
    result_title TEXT,
    result_summary TEXT,
    result_md TEXT,                        -- 讨论终稿原文；上架时进入待审稿，按脱敏规则审核
    report_id INTEGER REFERENCES reports(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    verified_at TEXT,
    reviewed_at TEXT,
    queued_at TEXT,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX idx_topics_status ON topics(status, queued_at);
  CREATE INDEX idx_topics_email ON topics(email);

  CREATE TABLE topic_events (
    id INTEGER PRIMARY KEY,
    topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,                    -- status 状态变化 | stage 阶段进度 | wait 等待额度 | mail 邮件 | error 错误
    stage TEXT,
    message TEXT NOT NULL,
    internal INTEGER NOT NULL DEFAULT 0    -- 仅后台可见（如邮件发送失败、执行器错误详情）
  );
  CREATE INDEX idx_topic_events ON topic_events(topic_id, id);
  `,
  // v7：保留申请时的对外站点地址，仅作历史记录，不作为通知链接来源（链接只用当前有效的 PUBLIC_URL）
  `ALTER TABLE topics ADD COLUMN public_base_url TEXT NOT NULL DEFAULT '';`,
  // v8：发送尝试时间独立于成功发送次数，SMTP 失败仍受重发间隔约束
  `ALTER TABLE topics ADD COLUMN verify_send_attempted_at TEXT;`,
  // v9：后台报告再审议；输入快照独立于历史版本，报告删除后仍保留任务类型
  `
  ALTER TABLE topics ADD COLUMN kind TEXT NOT NULL DEFAULT 'discussion';
  ALTER TABLE topics ADD COLUMN source_report_id INTEGER REFERENCES reports(id) ON DELETE SET NULL;
  ALTER TABLE topics ADD COLUMN source_version_id INTEGER;
  ALTER TABLE topics ADD COLUMN source_snapshot TEXT;
  CREATE INDEX idx_topics_source_report ON topics(source_report_id, id);
  CREATE UNIQUE INDEX idx_topics_active_review ON topics(source_report_id)
    WHERE kind = 'report_review' AND (status IN ('queued', 'discussing') OR (status = 'completed' AND report_id IS NULL));
  `,
  // v10：简报业务独立存储、跨重启 OAuth 与扫描配置修订。
  `
  INSERT INTO meta(key,value) VALUES('scan_config_revision','1');
  INSERT INTO meta(key,value) VALUES('briefing_auto_publish_paused','false');
  INSERT INTO meta(key,value) VALUES('briefing_auto_publish_revision','1');
  INSERT INTO meta(key,value) VALUES('briefing_channels','{"chatgpt":"ChatGPT","claude":"Claude","codex":"Codex","gemini":"Gemini Spark","muse":"Muse"}');
  CREATE TRIGGER rules_scan_insert AFTER INSERT ON rules BEGIN UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='scan_config_revision'; END;
  CREATE TRIGGER rules_scan_update AFTER UPDATE ON rules BEGIN UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='scan_config_revision'; END;
  CREATE TRIGGER rules_scan_delete AFTER DELETE ON rules BEGIN UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='scan_config_revision'; END;
  CREATE TRIGGER whitelist_scan_insert AFTER INSERT ON whitelist BEGIN UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='scan_config_revision'; END;
  CREATE TRIGGER whitelist_scan_update AFTER UPDATE ON whitelist BEGIN UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='scan_config_revision'; END;
  CREATE TRIGGER whitelist_scan_delete AFTER DELETE ON whitelist BEGIN UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='scan_config_revision'; END;
  CREATE TABLE briefing_feeds (
    id TEXT PRIMARY KEY, channel_key TEXT NOT NULL, name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    publish_policy TEXT NOT NULL DEFAULT 'manual_review' CHECK(publish_policy IN ('manual_review','auto_first')),
    policy_revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE briefing_tokens (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL,
    channel_key TEXT NOT NULL, feed_ids TEXT NOT NULL, scopes TEXT NOT NULL, transports TEXT NOT NULL,
    expires_at TEXT, disabled_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL, last_used_at TEXT,
    received_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE briefings (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, feed_id TEXT NOT NULL REFERENCES briefing_feeds(id),
    brief_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','unpublished','deleted','retired')),
    intake_closed INTEGER NOT NULL DEFAULT 0 CHECK(intake_closed IN (0,1)), current_version_id TEXT,
    pending_raw TEXT, pending_meta TEXT, pending_fingerprint TEXT, pending_state TEXT,
    pending_scan TEXT, pending_revision INTEGER NOT NULL DEFAULT 0, metadata_revision INTEGER NOT NULL DEFAULT 0,
    last_version_seq INTEGER NOT NULL DEFAULT 0, fingerprints TEXT NOT NULL DEFAULT '{}',
    expires_at TEXT, receive_counts TEXT NOT NULL DEFAULT '{}',
    publication_method TEXT CHECK(publication_method IN ('auto','manual')), published_at TEXT,
    reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, received_at TEXT,
    UNIQUE(feed_id,brief_date)
  );
  CREATE INDEX idx_briefings_feed_date ON briefings(feed_id,brief_date);
  CREATE INDEX idx_briefings_date_status ON briefings(brief_date DESC,status);
  CREATE TABLE briefing_versions (
    id TEXT PRIMARY KEY, briefing_id TEXT NOT NULL REFERENCES briefings(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, content TEXT NOT NULL, html TEXT NOT NULL, toc TEXT NOT NULL DEFAULT '[]',
    title TEXT NOT NULL, summary TEXT NOT NULL, tags TEXT NOT NULL, sources TEXT NOT NULL,
    generated_at TEXT NOT NULL, model TEXT, run_id TEXT, content_sha256 TEXT NOT NULL,
    scan_summary TEXT NOT NULL, scan_config_revision INTEGER NOT NULL,
    adoption_method TEXT NOT NULL CHECK(adoption_method IN ('auto','manual')),
    reviewed_at TEXT, reviewed_by TEXT, reviewed_metadata_revision INTEGER,
    words INTEGER NOT NULL DEFAULT 0, received_at TEXT, created_at TEXT NOT NULL, created_by TEXT,
    UNIQUE(briefing_id,seq)
  );
  CREATE INDEX idx_briefing_versions_generated ON briefing_versions(generated_at DESC);
  CREATE TABLE briefing_oauth_clients (client_id TEXT PRIMARY KEY,client_name TEXT NOT NULL,redirect_uris TEXT NOT NULL,created_at INTEGER NOT NULL,first_authorized_at INTEGER,disabled_at INTEGER);
  CREATE TRIGGER briefing_oauth_first_authorized_immutable BEFORE UPDATE OF first_authorized_at ON briefing_oauth_clients WHEN OLD.first_authorized_at IS NOT NULL AND NEW.first_authorized_at IS NOT OLD.first_authorized_at BEGIN SELECT RAISE(ABORT,'first_authorized_at is immutable'); END;
  CREATE TABLE briefing_oauth_grants (grant_id TEXT PRIMARY KEY,client_id TEXT NOT NULL REFERENCES briefing_oauth_clients(client_id) ON DELETE CASCADE,channel_key TEXT NOT NULL,feed_ids TEXT NOT NULL,scope TEXT NOT NULL,offline_access INTEGER NOT NULL DEFAULT 0,resource TEXT NOT NULL,authorized_at INTEGER NOT NULL,last_refresh_at INTEGER,idle_expires_at INTEGER NOT NULL,absolute_expires_at INTEGER NOT NULL,revoked_at INTEGER,revoke_reason TEXT,reminders TEXT NOT NULL DEFAULT '{}');
  CREATE INDEX idx_briefing_oauth_grants_client ON briefing_oauth_grants(client_id);
  CREATE TABLE briefing_oauth_tokens (token_hash TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES briefing_oauth_grants(grant_id) ON DELETE CASCADE,kind TEXT NOT NULL CHECK(kind IN ('access','refresh')),created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER,revoked_at INTEGER,parent_hash TEXT,child_hash TEXT);
  CREATE INDEX idx_briefing_oauth_tokens_grant ON briefing_oauth_tokens(grant_id);
  CREATE TABLE briefing_oauth_codes (code_hash TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES briefing_oauth_grants(grant_id) ON DELETE CASCADE,client_id TEXT NOT NULL,redirect_uri TEXT NOT NULL,code_challenge TEXT NOT NULL,resource TEXT NOT NULL,scope TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER,revoked_at INTEGER);
  CREATE INDEX idx_briefing_oauth_codes_grant ON briefing_oauth_codes(grant_id);
  `,
  // v11：来源改为可维护数据；既有系列保留双协议入口，由原凭据继续限制。
  `
  CREATE TABLE briefing_channels (
    channel_key TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
    builtin INTEGER NOT NULL DEFAULT 0 CHECK(builtin IN (0,1)),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO briefing_channels(channel_key,name,name_key,builtin,created_at,updated_at)
    SELECT key,value,lower(trim(value)),1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM json_each((SELECT value FROM meta WHERE key='briefing_channels'));
  ALTER TABLE briefing_feeds ADD COLUMN transports TEXT NOT NULL DEFAULT '["mcp","http"]'
    CHECK(transports IN ('["mcp"]','["http"]','["mcp","http"]'));
  DELETE FROM meta WHERE key='briefing_channels';
  `,
  // v12：旧客户端仍为公共客户端；旧访问令牌沿用原授权范围。
  `
  ALTER TABLE briefing_oauth_clients ADD COLUMN token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none'
    CHECK(token_endpoint_auth_method IN ('none','client_secret_basic'));
  ALTER TABLE briefing_oauth_clients ADD COLUMN client_secret_hash TEXT
    CHECK((token_endpoint_auth_method='none' AND client_secret_hash IS NULL) OR
      (token_endpoint_auth_method='client_secret_basic' AND client_secret_hash IS NOT NULL AND length(client_secret_hash)=64));
  ALTER TABLE briefing_oauth_tokens ADD COLUMN scope TEXT CHECK(scope IS NULL OR length(scope)>0);
  `,
  // v13：预置来源 Gemini Spark 改名为 Gemini；删除预置来源 Codex，已被系列、令牌或授权使用时转为自定义来源保留归属。
  `
  UPDATE briefing_channels SET name='Gemini',name_key='gemini',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE channel_key='gemini' AND builtin=1
      AND NOT EXISTS (SELECT 1 FROM briefing_channels WHERE name_key='gemini' AND channel_key<>'gemini');
  DELETE FROM briefing_channels WHERE channel_key='codex' AND builtin=1
    AND NOT EXISTS (SELECT 1 FROM briefing_feeds WHERE channel_key='codex')
    AND NOT EXISTS (SELECT 1 FROM briefing_tokens WHERE channel_key='codex')
    AND NOT EXISTS (SELECT 1 FROM briefing_oauth_grants WHERE channel_key='codex');
  UPDATE briefing_channels SET builtin=0,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel_key='codex';
  `,
  // v14：报告前台隐藏版本与更新历史——单篇设置（auto 按规则识别 / keep 整篇保留）与本篇补充隐藏的章节标题；
  // 各版本记录前台已隐藏的章节，供后台提示与核对。已有版本在启动重渲染时补齐
  `
  ALTER TABLE reports ADD COLUMN history_mode TEXT NOT NULL DEFAULT 'auto' CHECK(history_mode IN ('auto','keep'));
  ALTER TABLE reports ADD COLUMN history_hide TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE versions ADD COLUMN hidden_sections TEXT NOT NULL DEFAULT '[]';
  `,
  // v15：未通过的议题可由提交人修改后重新提交（管理员拒绝时决定是否允许）；历次被拒的版本存入 topic_revisions
  `
  ALTER TABLE topics ADD COLUMN resubmit_allowed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE topics ADD COLUMN resubmits INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE topic_revisions (
    id INTEGER PRIMARY KEY,
    topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    round INTEGER NOT NULL,                -- 第几次提交（1 为首次提交）
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    reject_reason TEXT,
    rejected_at TEXT,
    UNIQUE(topic_id, round)
  );
  `,
  // v16：简报条目识别格式改为按来源在后台设置（standard_v1 标准格式 / none 不识别），取值由应用校验。
  // 所有来源（含 ChatGPT 与自定义来源）用标准格式，与提示词模板一致的稿件无需改代码即可按条目展示；
  // ChatGPT 此前的二级标题写法由展示时的旧写法兼容读取覆盖，已上架简报照常按条目展示。
  `
  ALTER TABLE briefing_channels ADD COLUMN item_format TEXT NOT NULL DEFAULT 'standard_v1';
  `,
  // v17：报告更新订阅。订阅按（报告, 邮箱）唯一；待发通知每个订阅最多一条，指向要通知的版本；
  // reports.notified_seq 记录已处理到的版本序号，存量版本视为已处理，上线后不补发历史更新
  `
  ALTER TABLE reports ADD COLUMN notified_seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE versions ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;   -- 1 通知订阅者 | 0 不通知
  UPDATE reports SET notified_seq = COALESCE((SELECT MAX(seq) FROM versions WHERE report_id = reports.id), 0);

  CREATE TABLE report_subscriptions (
    id INTEGER PRIMARY KEY,
    public_id TEXT NOT NULL UNIQUE,        -- 随机标识：验证码页地址与退订令牌的组成部分
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending 待校验 | active 已生效
    since_seq INTEGER NOT NULL DEFAULT 0,  -- 激活时报告的最大版本序号，只通知之后的版本
    verify_code_hash TEXT,
    verify_expires_at TEXT,
    verify_attempts INTEGER NOT NULL DEFAULT 0,
    verify_sends INTEGER NOT NULL DEFAULT 0,
    verify_sent_at TEXT,
    submit_ip TEXT,
    created_at TEXT NOT NULL,
    activated_at TEXT,
    UNIQUE (report_id, email)
  );
  CREATE INDEX idx_subs_status ON report_subscriptions(status, created_at);

  CREATE TABLE mail_outbox (
    id INTEGER PRIMARY KEY,
    subscription_id INTEGER NOT NULL REFERENCES report_subscriptions(id) ON DELETE CASCADE,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending 待发 | sent 已发送 | failed 多次失败后放弃
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE UNIQUE INDEX idx_outbox_pending ON mail_outbox(subscription_id) WHERE status = 'pending';
  CREATE INDEX idx_outbox_due ON mail_outbox(status, next_at);
  CREATE INDEX idx_outbox_version ON mail_outbox(version_id);

  -- 订阅邮件发送记录：只用于每日预算与每邮箱频率统计，邮箱以 HMAC 存储
  CREATE TABLE sub_mail_log (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,                    -- verify 验证邮件 | update 更新通知
    email_key TEXT NOT NULL,
    sent_at TEXT NOT NULL
  );
  CREATE INDEX idx_sub_mail_log_at ON sub_mail_log(sent_at);
  CREATE INDEX idx_sub_mail_log_email ON sub_mail_log(email_key, sent_at);
  `,
  // v18：报告短链接 /s/<短码>。短码随机生成（lib/short-code.js），存量报告由应用启动时补齐；
  // 唯一索引允许多个 NULL，补齐前的空值互不冲突
  `
  ALTER TABLE reports ADD COLUMN short_code TEXT;
  CREATE UNIQUE INDEX idx_reports_short_code ON reports(short_code);
  `,
  // v19：暂存版本。已保存但不替换当前版本，上线前可修改或再次审议；每篇报告最多一个。
  // staged_meta 保存随该版本提交的标题、摘要、分类与标签，上线时才应用到报告；
  // stage_token 为暂存版本的随机标识（versions.id 可能被复用）；topics.source_state 记录再审议开始时的版本状态
  `
  ALTER TABLE versions ADD COLUMN staged INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE versions ADD COLUMN staged_meta TEXT;
  ALTER TABLE versions ADD COLUMN stage_token TEXT;
  CREATE UNIQUE INDEX idx_versions_staged ON versions(report_id) WHERE staged = 1;
  ALTER TABLE topics ADD COLUMN source_state TEXT;
  `,
  // v20：每个议题首次开始时冻结模型配置；删除议题时一并清理，防止编号复用串题。
  `
  CREATE TABLE topic_model_configs (
    topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
    public_id TEXT NOT NULL,
    snapshot TEXT NOT NULL
  );
  `,
  // v21：讨论组执行设置 v2 与维护闸门。初始化维护模式为 normal。
  `
  INSERT OR IGNORE INTO meta (key, value) VALUES ('discussion_maintenance_mode', 'normal');
  `,
  // v22：报告正文上限；旧议题保持 NULL，不追溯套用新限制。
  `ALTER TABLE topics ADD COLUMN report_body_max_words INTEGER
    CHECK(report_body_max_words IS NULL OR (typeof(report_body_max_words) = 'integer' AND report_body_max_words BETWEEN 1000 AND 20000));`,
  // v23：审议议题关联产出的具体版本 ID，实现精确版本溯源
  `ALTER TABLE topics ADD COLUMN report_version_id INTEGER REFERENCES versions(id) ON DELETE SET NULL;`,
  // v24：读者议题可在后台单独隐藏；默认显示，旧议题不受影响。
  `ALTER TABLE topics ADD COLUMN public_visible INTEGER NOT NULL DEFAULT 1 CHECK(public_visible IN (0, 1));`,
  // v25：报告类型（差异化审稿口径）。可空列 + 三值约束保留旧行；旧任务的 NULL 沿用默认尺度（research）。
  `ALTER TABLE topics ADD COLUMN report_type TEXT
    CHECK(report_type IS NULL OR report_type IN ('strategy','research','implementation'));`,
  // v26：报告发布 MCP 的 OAuth 授权存储（/mcp/reports 资源）。
  // 与简报 OAuth 共享 briefing_oauth_clients（客户端注册与回调信任），但授权码、令牌与授权记录
  // 物理隔离：briefing_oauth_tokens/codes 的硬外键指向 briefing_oauth_grants，report 的 grant_id 无法
  // 写入旧表，故新增三张独立表，外键指向 report_oauth_grants。回滚 = DROP 三张新表（须连同迁移前备份回退）。
  `
  CREATE TABLE report_oauth_grants (grant_id TEXT PRIMARY KEY,client_id TEXT NOT NULL REFERENCES briefing_oauth_clients(client_id) ON DELETE CASCADE,scope TEXT NOT NULL,offline_access INTEGER NOT NULL DEFAULT 0,resource TEXT NOT NULL,authorized_at INTEGER NOT NULL,last_refresh_at INTEGER,idle_expires_at INTEGER NOT NULL,absolute_expires_at INTEGER NOT NULL,revoked_at INTEGER,revoke_reason TEXT,reminders TEXT NOT NULL DEFAULT '{}');
  CREATE INDEX idx_report_oauth_grants_client ON report_oauth_grants(client_id);
  CREATE TABLE report_oauth_tokens (token_hash TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES report_oauth_grants(grant_id) ON DELETE CASCADE,kind TEXT NOT NULL CHECK(kind IN ('access','refresh')),created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER,revoked_at INTEGER,parent_hash TEXT,child_hash TEXT,scope TEXT);
  CREATE INDEX idx_report_oauth_tokens_grant ON report_oauth_tokens(grant_id);
  CREATE TABLE report_oauth_codes (code_hash TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES report_oauth_grants(grant_id) ON DELETE CASCADE,client_id TEXT NOT NULL,redirect_uri TEXT NOT NULL,code_challenge TEXT NOT NULL,resource TEXT NOT NULL,scope TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER,revoked_at INTEGER);
  CREATE INDEX idx_report_oauth_codes_grant ON report_oauth_codes(grant_id);
  `,
  // v27：报告发布 MCP 的待审草稿终态。drafts 行在审核结束后物理删除，凭 draft_id 轮询的
  // Agent 会在批准/丢弃瞬间得到 404；本表留存轻量终态映射（published|unpublished|discarded +
  // report 归属；at 为 ISO 文本，与 drafts/reports 的时间列一致）。
  // 回滚 = DROP 本表（须连同迁移前备份回退）。
  `
  CREATE TABLE report_mcp_draft_outcomes (draft_id TEXT PRIMARY KEY,state TEXT NOT NULL CHECK(state IN ('published','unpublished','discarded')),report_id INTEGER,slug TEXT,at TEXT NOT NULL,client TEXT);
  CREATE INDEX idx_report_mcp_draft_outcomes_report ON report_mcp_draft_outcomes(report_id);
  `,
  // v28：科技资讯翻译解读任务（复用 topics 队列，单 Runner 快照冻结，原文 URL 规范化去重）。
  // 全部为可空列与局部索引，零表重建，不影响存量 topics/reports 行。
  `
  ALTER TABLE topics ADD COLUMN source_url_norm TEXT;
  ALTER TABLE topics ADD COLUMN source_item_key TEXT;
  ALTER TABLE topics ADD COLUMN runner_type TEXT;
  ALTER TABLE topics ADD COLUMN runner_snapshot TEXT;

  CREATE INDEX idx_topics_source_url_norm ON topics(source_url_norm, id);
  CREATE INDEX idx_topics_source_item_key ON topics(source_item_key, id);
  CREATE UNIQUE INDEX idx_topics_active_interpretation_url ON topics(source_url_norm)
    WHERE kind = 'interpretation' AND source_url_norm IS NOT NULL
      AND status IN ('pending', 'queued', 'discussing');
  CREATE UNIQUE INDEX idx_topics_active_interpretation_item ON topics(source_item_key)
    WHERE kind = 'interpretation' AND source_item_key IS NOT NULL
      AND status IN ('pending', 'queued', 'discussing');

  ALTER TABLE reports ADD COLUMN source_url_norm TEXT;
  CREATE INDEX idx_reports_source_url_norm ON reports(source_url_norm)
    WHERE source_url_norm IS NOT NULL;
  `,
  // v29：报告内联 data 图片的版本渲染资格。默认 0（Fail-Closed）：仅升级后经后台上传
  // 校验的新版本显式置 1；存量历史版本、CLI/MCP/Worker 等来源保持 0，重渲染不会放行旧图片。
  // 回滚 = ALTER TABLE versions DROP COLUMN allow_data_images（SQLite ≥3.35），须连同迁移前备份回退。
  `
  ALTER TABLE versions ADD COLUMN allow_data_images INTEGER NOT NULL DEFAULT 0
    CHECK(allow_data_images IN (0, 1));
  `,
  // v30：记录议题关联待审稿被管理员手工丢弃的时间，并对存量历史翻译解读议题做保守回填。
  // 回滚 = ALTER TABLE topics DROP COLUMN draft_discarded_at（SQLite ≥3.35），须连同 v29 迁移前备份回退。
  // drafts.meta 仅有 TEXT NOT NULL 约束，json_valid 守卫损坏元数据，避免 json_extract 抛错阻断整个迁移。
  `
  ALTER TABLE topics ADD COLUMN draft_discarded_at TEXT;

  UPDATE topics
  SET draft_discarded_at = COALESCE(finished_at, updated_at)
  WHERE kind = 'interpretation'
    AND status = 'completed'
    AND report_id IS NULL
    AND result_md IS NOT NULL
    AND draft_discarded_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM drafts d
      WHERE CASE WHEN json_valid(d.meta) THEN CAST(json_extract(d.meta, '$.topicId') AS INTEGER) END = topics.id
        AND CASE WHEN json_valid(d.meta) THEN json_extract(d.meta, '$.topicPublicId') END = topics.public_id
    )
    AND EXISTS (
      SELECT 1 FROM topic_events e
      WHERE e.topic_id = topics.id
        AND e.message LIKE '翻译解读成稿已进入待审核%'
    );
  `,
  // v31：报告人工热点标记（默认 0，不回填存量报告，不影响排序）。
  // 回滚须恢复升级前 v30 快照；SQLite ≥ 3.35 维护窗口亦可评估 DROP COLUMN hot。
  `
  ALTER TABLE reports ADD COLUMN hot INTEGER NOT NULL DEFAULT 0
    CHECK(hot IN (0, 1));
  `,
  // v32：常规讨论议题审批时可选附带人工预研材料。
  // topics 仅保存轻量模式，正文/字节数/摘要存独立私有表（不参与列表与状态轮询查询）。
  // 回滚须恢复升级前 v31 快照；SQLite ≥ 3.35 维护窗口亦可先删表再 DROP COLUMN。
  `
  ALTER TABLE topics ADD COLUMN pre_research_mode TEXT NOT NULL DEFAULT 'none'
    CHECK(pre_research_mode IN ('none', 'manual'));

  CREATE TABLE topic_pre_research (
    topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK(bytes > 0 AND bytes <= 131072),
    sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
    updated_at TEXT NOT NULL
  );
  `,
  // v33：后台按需外审，凭据与访问令牌均不入库。
  `
  CREATE TABLE deep_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL UNIQUE,
    document_name TEXT NOT NULL,
    document_deleted_at TEXT,
    operation_name TEXT,
    review_name TEXT,
    run_config TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('estimated','submitting','pending','running','succeeded','failed')),
    estimate TEXT,
    raw_text TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX idx_deep_reviews_version ON deep_reviews(report_id, version_id, id);
  `,
];

const SOURCE_BACKFILL_META = 'interpretation_source_backfill';

/**
 * v28 迁移后一次性回填存量解读报告的原文来源键（幂等、可中断）。
 * 只扫描 category = 'interpretation' 且 source_url_norm 为空、存在当前版本的报告；
 * 取 reports.current_version_id 指向的当前版本正文，绝不读取 staged 暂存版本。
 * 仅当文首可唯一识别一个公开 HTTPS URL 时写入，多候选或无法识别保持 NULL 并记录数量。
 * 整轮扫描成功后才写入完成标记；异常时保留标记缺失，下次启动继续。
 */
export function backfillInterpretationSourceNorm(db) {
  if (db.getMeta(SOURCE_BACKFILL_META) === 'done') return { done: true, updated: 0, skipped: 0 };
  let updated = 0, skipped = 0;
  try {
    const rows = db.all(`SELECT r.id, r.current_version_id FROM reports r
      WHERE r.category = 'interpretation' AND r.source_url_norm IS NULL AND r.current_version_id IS NOT NULL`);
    for (const row of rows) {
      const version = db.get('SELECT content FROM versions WHERE id = :id', { id: row.current_version_id });
      if (!version) { skipped++; continue; }
      const url = extractReportSourceUrl(version.content);
      if (!url) { skipped++; continue; }
      const res = db.run('UPDATE reports SET source_url_norm = :url WHERE id = :id AND source_url_norm IS NULL', { url, id: row.id });
      updated += Number(res.changes) || 0;
    }
    db.setMeta(SOURCE_BACKFILL_META, 'done');
    return { done: true, updated, skipped };
  } catch (error) {
    return { done: false, updated, skipped, error: error.message };
  }
}

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  migrate(db);
  const wrapped = wrap(db);
  // v28 存量解读报告来源回填：幂等、只扫描可唯一识别原文出处的当前版本
  try { backfillInterpretationSourceNorm(wrapped); } catch { /* 回填失败不阻断启动，下次继续 */ }
  return wrapped;
}

function migrate(db) {
  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  let current = 0;
  if (hasMeta) {
    const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    current = row ? Number(row.value) : 0;
  }
  if (current > MIGRATIONS.length) {
    throw new Error(`数据库版本 (${current}) 高于当前代码支持的版本 (${MIGRATIONS.length})，拒绝启动；请升级应用或恢复数据库备份`);
  }
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(String(i + 1));
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

// 轻量封装：语句缓存 + 事务
function wrap(db) {
  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) { s = db.prepare(sql); cache.set(sql, s); }
    return s;
  };
  let depth = 0;
  return {
    raw: db,
    get: (sql, params = {}) => stmt(sql).get(params),
    all: (sql, params = {}) => stmt(sql).all(params),
    run: (sql, params = {}) => stmt(sql).run(params),
    exec: (sql) => db.exec(sql),
    tx(fn) {
      if (depth > 0) return fn();
      db.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      } finally {
        depth--;
      }
    },
    getMeta(key) {
      const r = stmt('SELECT value FROM meta WHERE key = :key').get({ key });
      return r ? r.value : null;
    },
    setMeta(key, value) {
      stmt('INSERT INTO meta(key, value) VALUES(:key, :value) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run({ key, value: String(value) });
    },
    close: () => db.close(),
  };
}

export const now = () => new Date().toISOString();
