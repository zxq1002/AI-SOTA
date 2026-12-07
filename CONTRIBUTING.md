# 贡献指南

欢迎提交 Issue 与 Pull Request。所有合并均需 maintainer 审核。

## 提交前

1. 开发与测试：见 [docs/development.md](docs/development.md)（`npm test`）。
2. 启用本地钩子：`npm install` 会通过 `prepare` 配置 `.githooks`，提交前自动运行敏感信息检查。
3. 合并前自检：`npm run check:pre-merge`。
4. **不要**提交报告正文（`reports/`、`*.html`、`*.pdf`、除项目文档外的 `*.md`）、数据库、密钥或真实环境配置。

## Pull Request

- 来自 Fork 的 PR 只运行无密钥的测试，部分需要私有依赖的检查会跳过，由 maintainer 在合并前复核。
- 涉及 `.github/`、`scripts/ci/`、`deploy/`、`discuss/`、`src/db/` 的改动需先有设计方案。
- 提交信息使用英文，建议 `type(scope): subject` 格式。
- 保持改动聚焦，并补充对应测试与 `CHANGELOG.md` 条目。

## 报告问题

- 功能建议：使用 Issue 模板。
- 安全问题：见 [SECURITY.md](SECURITY.md)，不要公开提交。

## 许可

贡献内容按本仓库的 [MIT 许可证](LICENSE) 授权。
