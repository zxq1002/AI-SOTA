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

## 职责边界与适度设计

> 程序负责确定性的执行边界和必要的安全底线，模型负责研究、判断与语义核对，独立评审负责纠错。凡是需要大量程序代码去模拟模型判断的地方，都应该优先重新审视建设必要性。

这是一条设计判断原则：程序仍须保障明确的业务规则、授权、安全、数据完整性与可恢复性；模型不得自行放行、越权或豁免门禁；独立评审不能替代程序应承担的保证；普通确定性工程任务继续采用确定性实现。决策方法、典型示例与范围变化后的处理方式，见[三工具自动化研发工作流 · 职责边界与适度设计](docs/tri-agent-dev-workflow.md#职责边界与适度设计)。

## 报告问题

- 功能建议：使用 Issue 模板。
- 安全问题：见 [SECURITY.md](SECURITY.md)，不要公开提交。

## 许可

贡献内容按本仓库的 [MIT 许可证](LICENSE) 授权。
