## 改动摘要
<!-- 简述本次 PR 解决了什么问题或新增了什么能力 -->

- 

关联 Issue（如有）：Closes #

## 改动范围
- [ ] 前端界面 / ASS 编辑器（`desktop/frontend/`）
- [ ] Go 桌面壳层 / 服务（`desktop/internal/`）
- [ ] Python 适配层 / 转写引擎（`src/nonoka_x/`）
- [ ] 插件示例或插件能力（`desktop/examples/plugins/` / `desktop/docs/PLUGINS.md`）
- [ ] 文档 / 配置（`README.md` / `docs/` / `.github/`）

## 截图或效果演示（UI / 插件改动建议提供）
<!-- 如有界面变化，附上前后对比截图或简短录屏 -->

## 提交前自检
- [ ] 已阅读 [CONTRIBUTING.md](../CONTRIBUTING.md)，未误改 `engines/*/src/` 下的 FineSub 上锁算法文件
- [ ] 已运行与本次改动相关的测试（请勾选实际跑过的项）：
  - [ ] `npm --prefix desktop/frontend run typecheck && npm --prefix desktop/frontend test`
  - [ ] `cd desktop && go test ./...`
  - [ ] `python -m pytest -q`
  - [ ] 已在桌面端实际安装/运行验证
