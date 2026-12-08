# 桌面端发布

## 发布新版本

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
