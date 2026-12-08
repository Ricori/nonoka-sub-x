# 参与贡献（Contributing Guide）

欢迎为 **Nonoka Sub X** 贡献代码、插件、转写引擎、文档或改进建议！

Nonoka Sub X 由桌面壳层（Go + Wails v3）、编辑器前端（React 19 + TypeScript）、Python 编排层与独立算法引擎组成，但**你不需要配齐整套 GPU / 全栈环境才能参与**。可以根据自己熟悉的技术栈，选择最轻松的切入路径。

---

## 1. 按技术栈选择切入路径

| 贡献方向 | 你需要准备的环境 | 重点目录与文档 | 本地验证方式 |
| :--- | :--- | :--- | :--- |
| **🧩 开发社区插件（门槛最低）** | 只需 HTML / JS / CSS + 已安装的 [Release 版本](https://github.com/Ricori/nonoka-sub-x/releases/latest)（**无需编译源码**） | [插件开发完整文档（API v1）](desktop/docs/PLUGINS.md)<br>示例目录：`desktop/examples/plugins/` | 打包为 `.nonoka-plugin` 后在应用「工具 → 插件管理」中直接安装测试 |
| **🎙️ 接入新的云端转写引擎** | 仅 **Python 3.12+**（**无需 GPU / PyTorch**） | [转写引擎与纠错引擎（第 8 节）](docs/transcription-engines.md)<br>目录：`src/nonoka_x/transcription/` | `python -m pytest -q tests/test_transcription_contract.py` + 新增回放测试 |
| **🎨 前端界面 & ASS 编辑器** | **Node.js 20+** 与 npm（联调整应用时另需 Go 1.26） | `desktop/frontend/src/`<br>[ASS 特效渲染规范](docs/ass-tags.md) | `npm --prefix desktop/frontend run typecheck`<br>`npm --prefix desktop/frontend test`<br>`npm --prefix desktop/frontend run build` |
| **⚙️ Go 桌面壳层与系统集成** | **Go 1.26+** + [Task](https://taskfile.dev/) | `desktop/internal/`<br>[系统架构与契约规范](docs/architecture.md) | `cd desktop && go test ./...`<br>修改导出方法后运行 `task bindings` |
| **📖 文档、翻译与 Issue 反馈** | 无环境要求 | `README.md`、`docs/`、[Issue 模板](.github/ISSUE_TEMPLATE) | 校对链接与命令准确性 |

> [!TIP]
> **不知道从哪里下手？**
> - 查看带有 [`good first issue`](https://github.com/Ricori/nonoka-sub-x/labels/good%20first%20issue) 或 [`help wanted`](https://github.com/Ricori/nonoka-sub-x/labels/help%20wanted) 标签的 Issue。
> - 如果你有自己常用的剪辑/校对/下载工作流，非常欢迎做成一个 `.nonoka-plugin` 插件——社区第一位外部贡献者就是通过 [`clip-picker` 选片小助手](desktop/examples/plugins/clip-picker) 切入的！

---

## 2. 开发环境速查

完整从源码运行桌面应用：

```bash
# 1. 前置工具：Go 1.26+、Node.js 20+、Python 3.12+、Task (go install github.com/go-task/task/v3/cmd/task@latest)
# 2. 启动桌面开发模式（Wails 热重载 + Vite，端口 9245）
cd desktop
task dev
```

如果只修改 Python 适配层 / 契约测试（无需下载大体积模型与 CUDA）：

```bash
python -m pip install -e . pytest
python -m pytest -q
```

---

## 3. 提交前必须了解的工程红线

为保证本地与云端的字幕质量一致，以及各模块之间的清晰边界，仓库通过 CI 强制执行以下约束：

1. **请勿直接修改 FineSub 上锁算法文件**
   - `engines/finesub-*/src/` 下的算法文件受 `QUALITY_LOCK.json` 哈希保护，CI 会通过 `tests/test_finesub_quality_lock.py` 校验。
   - 业务逻辑、任务编排、数据投影和兼容性适配请写在 `src/nonoka_x/` 或对应引擎包的 `adapter/` 中。详见 [FineSub 引擎集成与质量锁](docs/engine.md)。
2. **保持核心层与 FineSub 的解耦边界**
   - `src/nonoka_x/` 不直接 `import finesub`、不读写 FineSub 私有文件格式，也不依赖 `FINESUB_*` 环境变量（由 `tests/test_finesub_boundary.py` 校验）。
3. **修改 Go 对前端暴露的绑定方法后，记得同步 bindings**
   - 在 `desktop/` 目录下运行 `task bindings`，将自动生成的 TypeScript bindings 一并提交。
4. **插件与密钥隔离原则**
   - 插件不得读取用户明文 API Key；需要调用大模型时请统一使用宿主提供的 `llm.complete` 权限。

---

## 4. 提交流程与规范

1. **大改动先对齐**：如果是新架构、新插件权限（例如扩展 `PLUGINS.md` 协议）或较大 UI 重构，建议先开 Issue 简述方案，避免返工。
2. **Fork 并从 `main` 创建特性分支**：如 `feat/engine-deepgram`、`fix/editor-selection`、`plugin/chapter-export`。
3. **Commit 信息**：推荐使用 Conventional Commits 风格，例如：
   - `feat(editor): ...`
   - `fix(engine): ...`
   - `plugin: ...`
   - `docs: ...`
4. **提交 PR 前按改动范围自测**：
   - 改了 **Python / 引擎**：`python -m pytest -q tests/test_finesub_quality_lock.py tests/test_vendor_contract.py`（以及对应模块测试）
   - 改了 **Go 桌面后端**：`cd desktop && go test ./...`
   - 改了 **前端**：`cd desktop/frontend && npm run typecheck && npm test && npm run build`
   - 完整桌面验收：`cd desktop && task verify`

---

## 5. 开源许可说明

- 本仓库主体遵循 [GNU GPL-3.0](LICENSE)。向主仓库提交的代码将默认按 GPL-3.0 协议开源。
- 独立示例插件（`desktop/examples/plugins/`）可在各自的 `nonoka-plugin.json` 中声明兼容许可（如 MIT 或 GPL-3.0）。

感谢你的每一次 Issue、插件和 Pull Request！
