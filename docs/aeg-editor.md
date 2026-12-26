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

NNK 保存共享稿时会保留行身份和 Aeg 扩展。NNK 对扩展字段中的 ASS 内容如何显示和编辑，可在原有 ASS 处理流程中继续适配。`ass_import` 仍用于原生导入时保留来源文件。Aeg 保存后的当前数据以共享稿为准。

Aeg 的「显示原文」同时决定 Aeg 视频预览和导出里的原文显隐。NNK 继续按各自轨道的显隐设置输出。

## Windows 构建

Windows x64 的 Aeg 预览和带字幕视频导出使用 VSFilterMod 的 CSRI 接口。源码检出需要额外提供构建所验证的 DLL。将其放到 `desktop/build/resources/subtitle-renderer/windows-amd64/VSFilterMod.dll`，或向 `task windows:build` 传入 `STAGE_VSFILTERMOD` 绝对路径。构建工具校验 DLL 的 SHA-256 为 `103e7c6f4ac0994eaaaabc39ca1cdbc033770f8f51feb5454b844d5b97bdeab8`。发布构建需先配置该资源的来源。
