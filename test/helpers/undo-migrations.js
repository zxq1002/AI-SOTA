// 迁移测试用：撤销 v17（报告订阅），便于在最新结构上模拟旧版本数据库后重新迁移
export function undoV17(db) {
  db.exec(`DROP TABLE sub_mail_log; DROP TABLE mail_outbox; DROP TABLE report_subscriptions;
    ALTER TABLE versions DROP COLUMN notify; ALTER TABLE reports DROP COLUMN notified_seq;`);
}
