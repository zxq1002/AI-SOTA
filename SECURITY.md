# 安全策略

## 报告漏洞

请**不要**在公开 Issue 中披露安全漏洞。请使用 GitHub 的私密漏洞报告：
仓库页面 → **Security** → **Report a vulnerability**。

报告时请尽量包含：影响范围、复现步骤、涉及版本（`package.json` 的 `version`）。
维护者会在收到报告后尽快确认并跟进，修复发布前请勿公开细节。

## 支持范围

仅维护 `main` 分支的最新版本。

## 部署者须知

- 不要把密钥、`deploy.env`、`site.local.json`、数据库或报告正文提交到仓库，提交前检查见 [docs/security.md](docs/security.md)。
- 本仓库的 GitHub Actions 中，自托管 Runner 与部署流程仅供维护者使用；自行部署请使用自己的 Runner 与 Secrets。
