# Aeg 编辑模式

在工作台「设置 → 字幕编辑器」选择默认编辑器。Aeg 提供 ASS 字幕表、音频定时、样式编辑、视频定位、卡拉 OK 和 Automation。保存并关闭后，可以切换默认编辑器，再打开同一个媒体继续编辑。

## 共享文档

媒体使用同一份 `document.json`，沿用 `schema: 1`。NNK 的现有稿件可以直接用 Aeg 打开。Aeg 保存时通过以下字段保留完整的 ASS 编辑信息。

| 字段 | 含义 |
| --- | --- |
| `subtitles` 和 `tracks[].segs` | 默认轨和自定义轨的字幕。行 `id` 用于跨保存关联同一条字幕，`t0`／`t1` 以秒为单位。配对的原文和译文共用起止时间。 |
| `ja`／`zh` | 分别保存原文和译文。存在 `aeg_document.body_format: "ass"` 时，两侧均保存 ASS 正文，包含行内标签、硬换行和备注。 |
| `styles` 和 `style.ja`／`style.zh` | 样式表和逐侧样式名。省略行的样式时沿用所在轨的样式，空字符串表示 ASS 的样式列明确为空。 |
| `aeg_document.events` | 按字幕表顺序记录 ASS 事件。对白以 `segment_id` 和 `side` 引用共享行，其余 ASS 事件属性随同保存。独立注释和模板也在此保存。 |
| `aeg_document.nodes` | 保存脚本结构和节点顺序，用于重新输出 ASS。 |

NNK 打开共享稿时，按行 ID 和原文、译文侧读取对应事件，把 ASS 正文拆成文字和格式供编辑。已有的重叠时间会保留。拆分或新增的行在保存时获得独立 ID，删除或合并行时会同步移除失效的事件和节点。独立注释和模板随稿保留。

NNK 预览和导出 ASS 时使用当前稿的事件顺序、模板和样式。即使仍有 `ass_import` 指向导入时的旧文件，当前稿也优先。Comment 在 ASS 中保留为注释，SRT 跳过注释并把硬换行转换为实际换行。

Aeg 的「显示原文」同时决定 Aeg 视频预览和导出里的原文显隐。NNK 继续按各自轨道的显隐设置输出。

## Windows x64 资源与故障处理

Windows x64 的单文件 EXE 内置约 2 MB 的 Aeg 资源包，包含 LuaJIT、内置 Lua 脚本、VSFilterMod r5.2.6 和许可声明。首次进入 Aeg 时从 EXE 解压，无需联网。其他平台和热补丁不携带此包。

默认缓存目录为 `%APPDATA%\Nonoka X\aeg-resources\<SHA-256>`，指定 `NONOKA_DATA_DIR` 时改用该数据目录。自定义脚本请放在数据目录下的 `automation/autoload` 和 `automation/include`，不要改动版本缓存。

每次进入 Aeg 都要核对资源文件，运行 LuaJIT 兼容性检查，并用示例 ASS 实际打开渲染器。每次检查内置包的 SHA-256，发现解压文件缺失、损坏或多出文件时，从 EXE 自动重建资源目录。资源准备失败时禁止进入 Aeg，可重试或选择 Nonoka 工作台。用户自定义脚本的单独报错不影响编辑器启动。

普通构建直接使用仓库中的压缩包。维护者更新资源时，在 Windows x64 的 `desktop` 目录运行以下命令，将生成的 `internal/app/aeg-windows-amd64.zip` 和 `internal/app/aeg-windows-amd64.sha256` 一起提交并重新构建 EXE。

```powershell
task common:build:automation-runtime GOOS=windows GOARCH=amd64
python scripts/build-aeg-resources.py
python scripts/build-aeg-resources.py --check
```

[VSFilterMod 许可与对应源码](../desktop/build/resources/subtitle-renderer/windows-amd64/LICENSES/README.md)

## TODO · macOS 恢复 Aeg 支持

macOS 暂时禁用 Aeg。已有 Aeg 默认偏好按 NNK 打开普通稿件，禁止通过备份入口绕过限制。macOS 打包无需构建 LuaJIT。

- [ ] 为 Apple Silicon 和 Intel 分别提供固定版本的 LuaJIT、内置脚本和兼容的字幕渲染器，验证 Lua 5.2 兼容选项、FFI、签名、公证与运行权限。
- [ ] 接入自托管分发，验证首次下载、完整性校验、断网启动、损坏修复和升级回退。
- [ ] 在两种架构的实机上验证预览、压制、Automation、备份恢复和 NNK 互转，再同步解除设置、偏好保存及编辑器入口限制。
