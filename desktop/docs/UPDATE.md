# 桌面端发布

运行 `desktop/scripts/release-update.ps1`，脚本会先对比上次正式版（`v<版本号>` 标签）以来的改动：

- 只改了前端或 Python：默认发**热更新**，也可以按 `f` 改发整包。
- 改到了 Go、生成的绑定、构建配置或依赖：只能发**整包**。
- 有脚本认不出的文件：列出来让你选，默认整包。

## 发布新版本（整包）

1. 在仓库根目录 `CHANGELOG.md` 顶部写好新版本的小节：

   ```markdown
   ## 0.7.0
   - 修复：xxx
   ```

2. 提交其他改动（`CHANGELOG.md` 可以不提交，脚本会带上），然后在 `desktop/` 下运行：

   ```powershell
   .\scripts\release-update.ps1
   ```

脚本会问两个问题，直接回车就用默认值：

| 问题 | 默认 | 可选 |
| --- | --- | --- |
| 应用内更新发哪些平台 | 全平台 | 仅 Windows、仅 macOS |
| 是否强制更新 | 不强制 | `y` 强制所有旧版本；填版本号则强制低于它的版本 |

之后全自动：跑测试 → 同步版本号 → 提交并推送 `main` → 等 GitHub Actions 编译并发布 Release → 把同一份安装包传到 R2 → 检查线上清单。

- GitHub Release 总是包含两个平台，平台选项只影响应用内更新。
- 中途失败，修好后重新运行即可，做完的步骤不会重复发布。
- 版本已经在 GitHub 发布过时，只重发应用内更新。可以用来补发平台或改强制更新。
- 赶时间可以加 `-SkipTests` 跳过测试。

## 热更新

热更新只换前端和 Python（sidecar 与引擎包），Go 程序不变。用户在后台下载，**下次启动生效**，不弹窗。

- 不用写 CHANGELOG，也不改版本号。补丁号自动递增，关于页显示为 `0.9.2 热修复 1`。
- 脚本流程：测试 → 在 HEAD 上打 `hotfix/<版本>-<补丁号>` 标签并推送 → GitHub Actions（`hotfix.yml`）打包 → 上传到 R2 → 检查线上的 [hot.json](https://cloudfile.nonoka.online/desktop-updates/hot.json)。
- 补丁是完整快照：每次都带最新的全部前端和 Python，不是增量。
- 补丁里没有平台相关的文件，所以只在 Windows 上打包一次，Windows 和 macOS 用同一份内容。
- 补丁只给同一个正式版用。发了新的整包后，旧补丁自动作废。
- 中途失败，修好后重新运行即可，会沿用同一个补丁号。

### 能热更新的改动

| 可以 | 必须发整包 |
| --- | --- |
| `desktop/frontend/src`、`public`、页面和 Vite 配置、前端依赖 | `desktop/internal`、`main.go`、`go.mod`、`build/`、`Taskfile.yml` |
| `src/nonoka_x`、`scripts/run_local_sidecar.py` | `desktop/frontend/bindings`（由 Go 生成）、系统插件 |
| `engines/*/adapter`、`engines/*/src` | `pyproject.toml`、`bootstrap-requirements*.txt`、`layers.json`、`runtime-manifest*.json` |

规则在 `scripts/release-scope.mjs`。测试、文档、发布脚本的改动不影响判断。

### 客户端怎么处理

- 下载支持断点续传，网络断了会在 1、5、15 分钟后接着下；sha256 校验连续 3 次不对就不再下这个补丁。
- 新补丁的头两次启动是试用：主窗口加载完成且本地服务正常启动才算成功；两次都失败就自动退回内置版本，以后不再下载这个补丁。
- 文件被杀毒软件隔离时，这次启动先用内置版本，之后重新下载（最多 3 次）。
- 开发构建不加载补丁。联调时把 `NONOKA_HOT_MANIFEST` 设为测试清单的地址；`NONOKA_DISABLE_UPDATE=1` 同时关闭整包和热更新。

### 补丁有问题怎么办

修好后再发一个热更新，补丁号会加一并覆盖旧的。出问题的补丁在用户那边也会因为启动检查失败自动退回。

## 首次准备

登录 GitHub CLI（`gh auth login`），并新建 `desktop/.env.release`（已被 Git 忽略），令牌需要桶的对象读写权限：

```dotenv
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=nonoka-x-cloud
```

## 客户端怎么更新

- 启动时检查一次 [latest.json](https://cloudfile.nonoka.online/desktop-updates/latest.json)，之后每 4 小时一次，有新版就在后台下载。
- 普通更新：用户点“更新”按钮，或退出应用时自动安装。
- 强制更新：更新界面接管主窗口，编辑器开着时先提示保存。
- 开发构建不检查更新。联调时把 `NONOKA_UPDATE_MANIFEST` 设为测试清单的地址；`NONOKA_DISABLE_UPDATE=1` 可完全关闭更新。

## 发错了怎么办

客户端只会升级，不会降级，把 `latest.json` 改回旧版本没用。修好后提升版本号，重新发布。
