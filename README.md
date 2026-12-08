<div align="center">
  <img src="desktop/frontend/public/assets/nonoka.png" alt="Nonoka Sub X" width="148" />

  <h1>Nonoka Sub X</h1>

  <p><strong>把 AI 转写翻译和 ASS 字幕编辑放在一起的桌面软件</strong></p>
  <p>语音转写与翻译 · 画面识字与抹字 · ASS 实时预览编辑 · 本地 / 云端都能跑</p>

  <p>
    <a href="https://github.com/Ricori/nonoka-sub-x/releases/latest">
      <img src="https://img.shields.io/github/v/release/Ricori/nonoka-sub-x?style=flat-square&logo=github&color=2ea44f&label=Release&sort=semver" alt="Release" />
    </a>
    <a href="https://github.com/Ricori/nonoka-sub-x/releases/latest">
      <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-5865F2?style=flat-square" alt="Platform" />
    </a>
    <a href="https://wails.io/">
      <img src="https://img.shields.io/badge/Wails%20v3-Go%201.25%20%2B%20React%2019-00ADD8?style=flat-square" alt="Wails v3" />
    </a>
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-GPL--3.0-f59e0b?style=flat-square" alt="License" />
    </a>
  </p>

  <p>
    <a href="#download"><strong>⬇️ 下载安装</strong></a> ·
    <a href="#features">主要功能</a> ·
    <a href="#showcase">界面预览</a> ·
    <a href="#modes">本地与云端</a> ·
    <a href="#plugins">插件扩展</a> ·
    <a href="#dev">开发与文档</a> ·
    <a href="./CHANGELOG.md">更新日志</a>
  </p>

  <br />

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
    <img src="docs/assets/hero-dark.png" alt="Nonoka Sub X 字幕编辑器主界面" width="960" />
  </picture>

  <p><sub>跟随系统深色 / 浅色外观 · 按说话人自动分轨 · 波形与 Aegisub 同款频谱图 · ASS 效果实时预览</sub></p>
</div>

<br />

**Nonoka Sub X** 是一款做外语视频翻译、烤肉切片和精细字幕的桌面软件。从下载视频、语音转写翻译，到识别并擦掉画面上的原字、调整 ASS 样式和特效，都可以在同一个软件里做完。程序体积只有 **20 MB** 左右，既有 Aegisub 那种精细打轴和调特效的能力，平时用起来也更顺手。

---

<a id="download"></a>
## ⬇️ 下载安装

去 **[GitHub Releases 页面](https://github.com/Ricori/nonoka-sub-x/releases/latest)** 下载对应系统的版本就行：

| 系统 | 文件名 | 说明 |
| :--- | :--- | :--- |
| **Windows** | `Nonoka-Sub-X-<版本>-windows-amd64.exe` | 单文件免安装，自带系统托盘，下载下来双击就能用 |
| **macOS** | `Nonoka-Sub-X-<版本>-macOS.zip` | 支持 Apple Silicon 和 Intel 芯片 |

> [!TIP]
> **不用自己折腾环境**
> - Windows 版第一次用本地转写时，软件会自动下载并配好独立的 Python 3.12 环境，不用自己装 Python，也不会改动系统的 `PATH`。
> - 纠错和翻译除了填自己的 API Key，也可以直接调用电脑上已经登录好的 **Codex CLI / Antigravity CLI / CodeBuddy CLI**，不用另外配密钥。

> [!WARNING]
> 如果你还在用 `0.8.0` 之前的老版本，不能直接升到最新版。请先升级到 `0.9.0` 并启动一次，等数据迁移完之后再更新到最新版。

---

<a id="features"></a>
## ✨ 主要功能

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎙️ 语音转写与翻译校对</h3>
      <p>自带人声分离、时间轴对齐和说话人自动分轨，支持 <b>Whisper 工程</b>、<b>本地 MOSS</b>、<b>MAI-Transcribe 2.5</b>、<b>ElevenLabs Scribe</b> 等多种转写方式。翻译时会自动积累专有名词<b>知识库</b>，还能联网核对中文译名，越用越准。</p>
    </td>
    <td width="50%" valign="top">
      <h3>🖼️ 画面识字与抹掉原字</h3>
      <p>用 <b>FlowOCR（PP-OCRv6）</b> 识别画面里的花字、标题或游戏对话框，自动按出现时间排进独立轨道，还能导入游戏剧本匹配官方译文；想把原字擦掉时，可以直接用 <b>LaMa</b> 模型抹字并压制导出（目前仅支持 Windows）。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🎬 顺手的 ASS 字幕与特效编辑</h3>
      <p>内置 <b>JASSUB</b> 渲染器，预览画面和主流播放器看到的效果一致。支持 Aegisub 同款频谱图、样式管理器、K 轴和问题检查，能在画面上直接拖位置、旋转、缩放和画遮罩；也可以导入现成的 <b>ASS / SRT</b> 接着改，没动过的内容导出时原样保留。</p>
    </td>
    <td width="50%" valign="top">
      <h3>🧩 轻量好开，还能装插件</h3>
      <p>用 <b>Wails v3 + Go + React 19</b> 写成，启动快、占内存少。自带视频下载工具，支持 YouTube、X、TikTok、Bilibili、niconico 等常见网站；有额外需求还可以自己写插件，在沙箱里调用软件现成的转写引擎和大模型。</p>
    </td>
  </tr>
</table>

### 🔄 处理流程

```mermaid
flowchart LR
    A["🎬 导入或下载视频"] --> B["🎵 提取人声 & 断句"]
    B --> C["🎙️ 语音转写 & 说话人分轨"]
    C --> D["🧠 结合知识库纠错翻译"]
    A --> E["🖼️ 识别画面文字"]
    E --> F["✨ 抹掉画面原字"]
    D --> G["🎚️ 多轨打轴 & 调样式特效"]
    F --> G
    G --> H["📦 导出字幕或压制视频"]
```

---

<a id="showcase"></a>
## 🎨 界面预览

### 媒体库与常用工具
本地视频和云端同步的项目都在这里统一管理，能直接看到任务进度和当前引擎状态；左边栏还集成了视频下载等插件小工具。

<div align="center">
  <img src="docs/assets/showcase-library.png" alt="Nonoka Sub X 媒体库与双模式工作区" width="920" />
</div>

### 识别画面花字与抹除原字
自动找出画面上的花字或对话框并翻译，可以给译文垫一层背景底板盖住原字，或者直接用 LaMa 把原字擦干净再压制，做综艺和游戏切片会省事很多。

<div align="center">
  <img src="docs/assets/showcase-ocr.png" alt="画面文字识别与 LaMa 原字抹除预览" width="920" />
</div>

### 调整样式与画面拖拽排版
可以按整条轨道改样式，也能只改单句甚至某几个字；字体、描边、行距、渐变动画和遮罩都能调，直接在视频画面上拖字幕就能摆位置，还有辅助线帮忙对齐。

<div align="center">
  <img src="docs/assets/showcase-style.png" alt="ASS 样式管理器与画布拖拽编辑" width="920" />
</div>

---

<a id="modes"></a>
## ⚡ 本地和云端两种跑法

本地和云端跑的是同一套识别和校对逻辑，不管选哪边，断句、时间轴和成片质量都一样，按手头的设备选就行：

| | 💻 本地模式 | ☁️ 云端模式 |
| :--- | :--- | :--- |
| **电脑配置** | 用自己的 NVIDIA 显卡在本地跑，或者接第三方转写 API | 把吃显卡的语音识别交给云端跑，轻薄本和 Mac 也能很快出轴 |
| **隐私方面** | 全程在自己电脑上处理，素材不出本机（选在线 API 引擎除外） | 本地只提取无损纯音频传上去识别，原视频留在自己电脑里 |
| **纠错与翻译** | 用自己填的 API Key，或直接调电脑上已登录的 **Codex / Antigravity / CodeBuddy CLI** | 识别结果取回本机后，同样用你本地配好的模型做纠错翻译，不用把密钥交上云 |
| **防丢与同步** | 本地自动保存历史版本，改错了能退回；任务中途关掉下次也能接着跑 | 云端任务断了能续跑；登录后还能跨电脑同步字幕，换台机器打开同一份视频就能接着改 |

---

<a id="plugins"></a>
## 🧩 插件扩展

如果想给软件加点顺手的小工具，可以写成 `.nonoka-plugin` 插件（其实就是改了后缀的 ZIP 包）。装好以后，主界面左边的「工具」栏里就会多出一个入口。

插件运行在独立的 `iframe` 沙箱里，不能直接读写电脑上的文件；需要用到主程序的什么能力，得先在 `nonoka-plugin.json` 里写明权限：

| 常用权限 | 能做什么 |
| :--- | :--- |
| `llm.complete` | 插件只管给 Prompt，主程序调用你配好的模型或本地 CLI 把结果返回来，插件拿不到你的密钥 |
| `engine.run` / `engine.artifacts` | 让转写流程只跑到指定的某一步（比如 `vocal`、`aligned`、`raw-srt`、`final-srt` 等），再把中间结果拿回来 |
| `media.list` / `media.import` / `media.export-video` | 读取媒体库列表、把新视频加进库里，或者让主程序帮忙压制带字幕的视频 |
| `document.read` / `document.write` | 读取和修改字幕内容与 ASS 样式表（自带版本检查，避免同时写入把改动冲掉） |
| `tools.yt-dlp` / `ffmpeg.extract-audio` | 调用软件自带的 `yt-dlp` 下载视频，或用 `FFmpeg` 提取音频 |

**文档和现成例子：**
- 📖 **[插件开发文档（API v1）](desktop/docs/PLUGINS.md)** — 完整的配置字段、权限清单、消息格式和深浅色主题适配说明
- 🌱 **[Hello Tool 最小示例](desktop/examples/plugins/hello-tool)** — 最简单的模板，复制一份改改就能用
- 📥 **[视频下载器示例](desktop/examples/plugins/video-downloader)** — 调用内置 `yt-dlp` 下载视频并自动导入媒体库
- 🧪 **[Subtitle Studio 示例](desktop/examples/plugins/subtitle-studio)** — 演示怎么组合调用大模型、转写任务和中间结果

<details>
<summary><b>查看最小插件的目录结构与打包方法</b></summary>

```text
hello-tool/
├── nonoka-plugin.json
└── ui/
    └── index.html
```

```json
{
  "id": "com.example.hello-tool",
  "name": "Hello Tool",
  "version": "1.0.0",
  "apiVersion": 1,
  "permissions": ["media.list"],
  "contributes": {
    "tools": [
      { "id": "hello", "title": "示例工具", "page": "ui/index.html", "order": 100 }
    ]
  }
}
```

```powershell
# 在插件目录里打包并改好后缀，之后去软件「工具 → 插件管理」里安装就行
Compress-Archive -Path .\nonoka-plugin.json,.\ui -DestinationPath .\hello-tool.zip
Rename-Item .\hello-tool.zip hello-tool.nonoka-plugin
```

</details>

---

<a id="dev"></a>
## 🛠️ 开发与技术文档

<details>
<summary><b>🚀 从源码编译与常用开发命令（点击展开）</b></summary>

### 环境准备
- **Go `1.25+`**
- **Node.js `18+`** 与 **npm**
- **Python `3.12`**
- **[Task](https://taskfile.dev/)**（推荐）：`go install github.com/go-task/task/v3/cmd/task@latest`

### 启动桌面端开发模式
```bash
cd desktop
task dev
```

### 常用桌面端命令（在 `desktop/` 目录下执行）
| 命令 | 说明 |
| :--- | :--- |
| `task dev` | 启动开发模式（同时拉起 Wails 后端和 Vite 前端热更新，端口 `9245`） |
| `task verify` | 重新生成前后端绑定、准备好内置资源，并跑一遍完整的桌面端检查 |
| `task build` | 编译当前系统的可执行文件，输出到 `bin/` |
| `task package` | 打包成安装包（Windows 单文件 `.exe`，macOS `.app`） |
| `task run` | 直接运行刚编译好的桌面程序 |
| `go test ./...` | 跑 Go 后端单元测试 |
| `npm --prefix frontend run typecheck` | 前端 TypeScript 类型检查 |
| `npm --prefix frontend run test` | 跑前端单元测试 |

### 引擎与质量检查命令（在仓库根目录执行）
| 命令 | 说明 |
| :--- | :--- |
| `python -m pytest -q tests/test_finesub_quality_lock.py` | 检查 FineSub 上锁的核心算法文件有没有被改动 |
| `python scripts/quality_gate.py` | 跑 FineSub 质量回归检查 |
| `python -m pytest -q` | 跑 Python 侧的引擎接口、字幕转换和文档存储测试 |

### 目录结构
```text
nonoka-sub-x/
├── desktop/                  # 桌面端主工程（Wails v3）
│   ├── main.go               # 程序入口与资源挂载
│   ├── Taskfile.yml          # 开发、检查和打包脚本
│   ├── internal/             # Go 后端服务（本地流媒体、缓存、插件、自动更新等）
│   ├── frontend/             # React 19 前端（媒体库、JASSUB 编辑器、多轨时间轴）
│   ├── docs/                 # 桌面端和插件开发文档
│   └── examples/plugins/     # 官方插件示例
├── src/nonoka_x/             # Python 适配层、产物转换与字幕文档存储
├── engines/                  # 引擎包（FineSub 转写与纠错、知识库、FlowOCR）
├── scripts/                  # 质量检查、上游同步和构建脚本
└── docs/                     # 架构与接口规范文档
```

</details>

<details>
<summary><b>📂 软件数据都存在哪儿（点击展开）</b></summary>

软件默认把设置、字幕项目和运行环境放在系统的应用数据目录里（想换地方可以设置环境变量 `NONOKA_DATA_DIR`）：
- **Windows**：`%APPDATA%\Nonoka X`
- **macOS**：`~/Library/Application Support/Nonoka X`

| 目录 / 文件 | 放的是什么 |
| :--- | :--- |
| `videos/` | 导入的视频副本和预览转码缓存（超过设置的容量上限会自动清理旧缓存，在做的项目不受影响） |
| `documents/` | 字幕工程文件（`document.json`）、波形缓存和历史修改记录（`history/`） |
| `tasks/` | 本地跑转写任务时的中间文件和日志 |
| `thumbs/` | 视频封面缩略图 |
| `runtime/` | 下载好的运行环境（工具、Python、本地模型、文字识别层等），嫌占 C 盘可以在「设置 → 运行环境」里整体搬到别的盘 |
| `config.json` / `library.json` | 软件设置、窗口状态和本地媒体库列表 |

</details>

### 📚 架构与实现文档
- 🏗️ **[系统架构与数据约定](docs/architecture.md)** — 前后端分层、引擎沙箱隔离、字幕文档格式，以及云端同步规则
- 🎙️ **[转写引擎与纠错引擎](docs/transcription-engines.md)** — 转写和纠错两层怎么配合、目前已有哪些引擎、怎么接入新引擎
- 🖼️ **[文字识别（FlowOCR）说明](docs/screen-text.md)** — 文字识别层怎么装、按句定位和铺底板、LaMa 抹字压制，以及怎么导入游戏剧本
- ✨ **[ASS 特效标签支持说明](docs/ass-tags.md)** — 目前支持哪些行内标签、位置变换、渐变动画和矢量遮罩
- 🔌 **[Provider 后端接口规范](docs/provider-spec.md)** — 如果想自己搭一套执行后端，需要对齐的数据格式、状态流转和检查清单
- ⚙️ **[FineSub 引擎与质量锁](docs/engine.md)** · **[运行环境分层设计](docs/runtime-layers.md)**

---

<a id="license"></a>
## 📄 开源协议

本项目使用 **[GPL-3.0](./LICENSE)** 协议开源。其中 FineSub 算法代码使用 **GPL-3.0-or-later** 协议（从 `0.5.0` 开始，更早版本为 MIT），Prompt 模板使用 **CC BY-SA 4.0** 协议。

<details>
<summary><b>查看用到的模型与第三方组件协议</b></summary>

| 组件 | 用途 | 来源 | 协议 |
| :--- | :--- | :--- | :--- |
| **Nemotron-3-Diarization** | 说话人分离 | [nvidia/Nemotron-3-Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization) | OpenMDW |
| **WeSpeaker ResNet34** | 说话人声纹提取 | [pyannote/wespeaker-voxceleb-resnet34-LM](https://huggingface.co/pyannote/wespeaker-voxceleb-resnet34-LM) | CC BY 4.0 |
| **PLDA 参数** | 说话人聚类 | [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) | CC BY 4.0 |
| **FlowOCR** | 画面文字识别引擎 | `engines/flowocr/`（上游 v1.0.0 / `fc813fc`） | GPL-3.0-or-later |
| **PP-OCRv6** | 文本检测与识别模型 | PaddleOCR / PP-OCRv6 | Apache-2.0 |
| **LaMa** | 画面原字修补抹除 | advimman/lama | Apache-2.0 |

</details>

<div align="center">
  <br />
  <img src="desktop/frontend/public/assets/mascot-wave.png" alt="Nonoka" width="88" />
  <p><sub>一起烤肉吧！ · <a href="https://github.com/Ricori/nonoka-sub-x/releases/latest">下载最新版</a> · <a href="./CHANGELOG.md">更新日志</a> · <a href="https://github.com/Ricori/nonoka-sub-x/issues">反馈建议</a></sub></p>
</div>
