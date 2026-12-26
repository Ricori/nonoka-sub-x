# WinGet 发布说明

WinGet 清单以 `portable` 安装类型发布 Windows 单文件构建，包标识为 `Ricori.NonokaSubX`。

## 清单生成

清单由 `desktop/scripts/winget-manifest.mjs` 生成，输出符合 `microsoft/winget-pkgs` 目录结构的三份 YAML：

```text
manifests/r/Ricori/NonokaSubX/<版本>/
├── Ricori.NonokaSubX.yaml
├── Ricori.NonokaSubX.installer.yaml
└── Ricori.NonokaSubX.locale.zh-CN.yaml
```

本地生成示例：

```powershell
node desktop/scripts/winget-manifest.mjs `
  --version 0.9.5 `
  --installer "Nonoka-Sub-X-0.9.5-windows-amd64.exe" `
  --output dist/winget
```

## 自动发布

- `.github/workflows/release.yml` 在正式 Release 创建后异步触发 `.github/workflows/winget.yml`（预发布版本会自动跳过，WinGet 发布失败也不会阻断主发版链路）。
- `winget.yml` 下载对应 Release 的 `Nonoka-Sub-X-<版本>-windows-amd64.exe`，读取对应 Release 的发布日期并计算 SHA256 生成清单，再通过 `wingetcreate` 向 `microsoft/winget-pkgs` 提交 PR。
- 若 `microsoft/winget-pkgs` 已存在该版本，会自动跳过提交，因此重跑工作流是安全的。
- 生成的清单也会作为 `winget-manifests` artifact 上传，方便手动检查。
- 通过 WinGet 安装的版本会自动跳过应用内整包自更新（仍保留热更新），整包升级统一由 `winget upgrade` 完成，避免改写本地可执行文件导致 WinGet 哈希校验失败。

### 仓库密钥

提交 PR 需要在仓库 Secrets 中配置 `WINGET_TOKEN`：一个 GitHub Classic PAT，至少包含 `public_repo` 和 `workflow` 权限。未配置该密钥时，工作流仍会生成并上传清单，只跳过提交步骤。

### 手动补发旧版本

在 GitHub Actions 中手动运行 `Publish to WinGet`，填入版本号（如 `0.9.5`）即可补交已发布版本的清单；勾选 `submit` 为 `false` 则只生成清单不提交。
