<div align="center">
  <img src="desktop/frontend/public/assets/nonoka.png" alt="Nonoka Sub X" width="148" />

  <h1>Nonoka Sub X</h1>

  <p><strong>像剪辑软件一样顺手、像 Aegisub 一样精细的 AI 桌面字幕工作台</strong></p>
  <p>多引擎语音转写与精翻 · 画面花字识别与擦除 · ASS 特效实时预览 · 本地 / 云端自由切换</p>

  <p>
    <a href="https://github.com/Ricori/nonoka-sub-x/releases/latest">
      <img src="https://img.shields.io/github/v/release/Ricori/nonoka-sub-x?style=flat-square&logo=github&color=2ea44f&label=Release&sort=semver" alt="Release" />
    </a>
    <a href="https://github.com/Ricori/nonoka-sub-x/releases/latest">
      <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-5865F2?style=flat-square" alt="Platform" />
    </a>
    <a href="https://wails.io/">
      <img src="https://img.shields.io/badge/Wails%20v3-Go%201.26%20%2B%20React%2019-00ADD8?style=flat-square" alt="Wails v3" />
    </a>
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-GPL--3.0-f59e0b?style=flat-square" alt="License" />
    </a>
  </p>

  <p>
    <a href="#download"><strong>⬇️ 下载安装</strong></a> ·
    <a href="https://www.bilibili.com/video/BV1pSkmzYEoj">📺 教程视频</a> ·
    <a href="#features">核心特性</a> ·
    <a href="#showcase">界面预览</a> ·
    <a href="#modes">本地与云端</a> ·
    <a href="#plugins">插件生态</a> ·
    <a href="#dev">开发与文档</a> ·
    <a href="#contributing">参与贡献</a> ·
    <a href="./CHANGELOG.md">更新日志</a>
  </p>

  <br />

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
    <img src="docs/assets/hero-dark.png" alt="Nonoka Sub X 字幕编辑器主界面" width="960" />
  </picture>

  <p><sub>深浅色主题自动切换 · 多说话人彩色分轨 · 实时波形与 Aegisub 同款频谱图 · WebAssembly JASSUB 像素级预览</sub></p>
</div>

<br />

做一段熟肉，往往要在好几个工具之间来回折腾：抓视频、提人声、跑识别、改机翻，遇到满屏花字还得想法子遮盖，最后再去 Aegisub 里一点点对频谱、调样式。

**Nonoka Sub X** 把这些事收进了一个仅约 **30 MB** 的原生桌面应用里——前面让懂语境的 AI 帮你把耗时的粗活干完，后面留出趁手的多轨 ASS 编辑器让你精细打磨。不管是生放送烤肉、外语切片，还是综艺与游戏剧情字幕，都能在一个窗口里从生肉做到成片。

---

<a id="download"></a>
## ⬇️ 下载安装

前往 **[GitHub Releases 最新发布页](https://github.com/Ricori/nonoka-sub-x/releases/latest)** 下载对应系统的版本即可：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **Windows** | `Nonoka-Sub-X-<版本>-windows-amd64.exe` | 免安装单文件，自带环境引导与系统托盘，双击就能开工 |
| **macOS** | `Nonoka-Sub-X-<版本>-macOS.zip` | 同时支持 Apple Silicon 与 Intel 芯片 |

> [!TIP]
> **免折腾环境，装完就能开烤**
> - **不用手动配 Python**：Windows 版首次启用本地转写时，会自动部署独立的 Python 3.12 运行环境，不改系统 `PATH`，也不怕和本机已有环境起冲突。
> - **可以用自己的 AI 订阅**：纠错与翻译除了填入自己的 API Key，也能直接调用本机已登录的 **Codex CLI / Antigravity CLI / CodeBuddy CLI**，随时爽蹬。

📺 **教程视频**：上手演示与使用教程请看 **[B 站教程视频（BV1pSkmzYEoj）](https://www.bilibili.com/video/BV1pSkmzYEoj)**。

---

<a id="features"></a>
## ✨ 核心特性

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎙️ 多人转写分轨 & 越用越懂行的知识库</h3>
      <p>自带人声分离与毫秒级对齐，多人联动也能按声纹自动拆成不同颜色的轨道。支持 <b>Whisper 工程</b>、<b>本地 MOSS</b>、<b>MAI-Transcribe 2.5</b> 与 <b>ElevenLabs Scribe</b>；翻译时还会自动积累专有名词<b>知识库</b>并联网核对中文译名，人名与梗词不再轻易翻车。</p>
    </td>
    <td width="50%" valign="top">
      <h3>🖼️ 画面花字识别 & 原字无痕擦除</h3>
      <p>遇到综艺花字或游戏对话框，交给 <b>FlowOCR</b> 自动定位识别并按出现时段分轨，还能导入游戏剧本直接匹配官方译文；需要替换原字时，用内置 <b>LaMa 修补模型</b> 即可在预览窗内擦除原字并一键压制导出。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🎬 所见即所得的 ASS 轨道与特效精修</h3>
      <p>内置 WebAssembly <b>JASSUB</b> 渲染器，预览画面与主流播放器像素级一致。配备 Aegisub 同款频谱图、样式管理器、K 轴与问题检查，位置、旋转、缩放与矢量遮罩都能在画面上直接拖拽；已有的 <b>ASS / SRT 也能无损导进来 </b>接着改，标签与样式原样保留。</p>
    </td>
    <td width="50%" valign="top">
      <h3>🧩 30 MB 轻量机身 & 插件工具箱</h3>
      <p><b>Go 语言构建</b>，秒级启动、内存占用低。自带多平台视频下载器，YouTube、X、TikTok、Bilibili、niconico 等常见站点粘贴链接就能抓生肉；同时支持<b>沙箱插件扩展</b>，按需定制自己的字幕小工具。</p>
    </td>
  </tr>
</table>

### 🔄 从生肉到熟肉的工作流

```mermaid
flowchart LR
    A["🎬 导入生肉 / 粘贴链接下载"] --> B["🎵 剥离伴奏 & 智能断句"]
    B --> C["🎙️ 多引擎转写 & 说话人分轨"]
    C --> D["🧠 知识库 + LLM 纠错精翻"]
    A --> E["🖼️ FlowOCR 捕捉画面花字"]
    E --> F["✨ LaMa 无痕擦除原字"]
    D --> G["🎚️ JASSUB 多轨精修 & 调特效"]
    F --> G
    G --> H["📦 导出 ASS / SRT / 硬件压制熟肉"]
```

---

<a id="showcase"></a>
## 🎨 界面预览

### 媒体库 · 生肉、进度与小工具一处打理
本地视频与云端同步工程同屏管理，转写到哪一步、当前用的什么引擎一目了然；左侧栏还集成了批量处理、视频下载等工具，顺手就能调出来用。

<div align="center">
  <img src="docs/assets/showcase-library.png" alt="Nonoka Sub X 媒体库与双模式工作区" width="920" />
</div>

### 画面识字 × LaMa 抹字 · 专治综艺花字与游戏文本
自动识别画面里的文字并生成译文，既能自动拾取背景色垫一层底板盖住原字，也能用 LaMa 直接把原字擦干净再烧录新字幕，嵌字不用再靠一帧帧手修。

<div align="center">
  <img src="docs/assets/showcase-ocr.png" alt="画面文字识别与 LaMa 原字抹除预览" width="920" />
</div>

### ASS 视觉精修 · 告别盲猜坐标代码
字体、描边、行距、渐变动画与矢量遮罩既能按整轨统改，也能只挑单句甚至某几个字微调；直接在视频画布上拖拽字幕即可自动吸附辅助线，不用再对着 `\pos(x, y)` 反复盲试。

<div align="center">
  <img src="docs/assets/showcase-style.png" alt="ASS 样式管理器与画布拖拽编辑" width="920" />
</div>

---

<a id="modes"></a>
## ⚡ 本地与云端，自由切换

本地与云端运行同一套识别引擎与校验规则，无论在哪一端出轴，断句习惯与时间轴精度都完全一致，按手头设备灵活切换即可：

| 对比维度 | 💻 本地模式（Local） | ☁️ 云端模式（Cloud） |
| :--- | :--- | :--- |
| **适用设备** | 有 NVIDIA 独显的主力机本地推理，或接入第三方在线转写 API | 借用云端 GPU 跑语音识别，轻薄本与 Mac 照样高速出轴 |
| **原片隐私** | 全程本机闭环处理，素材不出电脑（选用第三方在线 API 除外） | 本地仅抽取无损纯音频上传识别，几 GB 的原视频稳稳留在本地 |
| **纠错与翻译** | 支持自配 API Key，或直连本机已登录的 **Codex / Antigravity / CodeBuddy CLI** | 云端交回识别稿后，同样由本机模型或本地 CLI 完成精翻，API 密钥无需上云 |
| **防丢与同步** | 本地自动留存编辑历史快照，改乱了随时回退；任务中断下次接着跑 | 云端断点自动续跑；登录后按媒体指纹跨设备合并字幕，换台电脑打开同源视频就能接着精校 |

---

<a id="plugins"></a>
## 🧩 插件生态

Nonoka Sub X 插件打包为 `.nonoka-plugin`（ZIP）格式，运行在隔离的 `iframe` 沙箱中，可在左侧「工具」分组扩展独立页面。所有宿主能力均须在 `nonoka-plugin.json` 中显式声明权限：

| 核心权限 | 开放能力 |
| :--- | :--- |
| `llm.complete` | 插件提供 Prompt，由宿主调用用户已配置的模型或本地 CLI 返回文本，密钥不暴露给插件 |
| `engine.run` / `engine.artifacts` | 将转写流水线推进至指定阶段（`vocal` / `aligned` / `raw-srt` / `final-srt` 等）并取回中间产物 |
| `media.list` / `media.import` / `media.export-video` | 访问媒体库列表、导入新素材或调用宿主执行字幕压制 |
| `document.read` / `document.write` | 读写字幕工程文档与 ASS 样式表（内置乐观锁版本保护） |
| `tools.yt-dlp` / `ffmpeg.extract-audio` | 安全复用项目托管的 `yt-dlp` 与 `FFmpeg` 工具层 |

**官方与社区示例、完整文档：**
- 📖 **[插件开发完整文档（API v1）](desktop/docs/PLUGINS.md)** — Manifest 规范、权限清单、RPC 消息协议与主题适配指南
- 🌱 **[Hello Tool 最小示例](desktop/examples/plugins/hello-tool)** — 快速复制起步的最小插件模板
- 📥 **[视频下载器示例](desktop/examples/plugins/video-downloader)** — 基于受控 `yt-dlp` 下载视频并自动入库
- 🧪 **[Subtitle Studio 示例](desktop/examples/plugins/subtitle-studio)** — 综合演示 `llm.complete`、`engine.run` 与 `engine.artifacts`
- ✂️ **[选片小助手（Clip Picker）](desktop/examples/plugins/clip-picker)** — 由 [@anson70242](https://github.com/anson70242) 贡献，把直播字幕切段并用 LLM 汇总成辅助剪辑表格

<details>
<summary><b>查看最小插件结构与打包示例</b></summary>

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
# 在插件目录内打包，随后在应用内「工具 → 插件管理」中安装
Compress-Archive -Path .\nonoka-plugin.json,.\ui -DestinationPath .\hello-tool.zip
Rename-Item .\hello-tool.zip hello-tool.nonoka-plugin
```

</details>

---

<a id="dev"></a>
## 🛠️ 开发指南与技术文档

<details>
<summary><b>🚀 从源码构建与常用开发命令（点击展开）</b></summary>

### 环境准备
- **Go `1.26+`**
- **Node.js `20+`** 与 **npm**
- **Python `3.12+`**
- **[Task](https://taskfile.dev/)**（推荐）：`go install github.com/go-task/task/v3/cmd/task@latest`

### 启动桌面端开发
```bash
cd desktop
task dev
```

### 常用桌面端命令（`desktop/` 目录下）
| 命令 | 说明 |
| :--- | :--- |
| `task dev` | 启动开发模式（Wails 运行时 + Vite 热重载，端口 `9245`） |
| `task verify` | 自动生成 bindings、装配 sidecar 资源并执行完整桌面校验 |
| `task build` | 构建当前平台的生产可执行文件至 `bin/` |
| `task package` | 产出分发包（Windows 单文件 `.exe`，macOS `.app`） |
| `task run` | 运行已构建的桌面应用产物 |
| `go test ./...` | 运行 Go 后端单元测试 |
| `npm --prefix frontend run typecheck` | 前端 TypeScript 类型检查 |
| `npm --prefix frontend run test` | 前端单元测试 |

### 算法引擎与质量闸门命令（仓库根目录）
| 命令 | 说明 |
| :--- | :--- |
| `python -m pytest -q tests/test_finesub_quality_lock.py` | 校验 FineSub 上锁算法文件未被改动 |
| `python scripts/quality_gate.py` | 运行 FineSub 质量回归闸门 |
| `python -m pytest -q` | 运行 Python 引擎契约、Projector 与文档存储测试 |

### 项目结构
```text
nonoka-sub-x/
├── desktop/                  # 桌面端应用主工程（Wails v3）
│   ├── main.go               # 桌面入口与资源装配
│   ├── Taskfile.yml          # 开发、校验与打包任务编排
│   ├── internal/             # Go 核心服务、流媒体网关、缓存、插件与自更新
│   ├── frontend/             # React 19 前端（媒体库、JASSUB 编辑器、轨道视图）
│   ├── docs/                 # 桌面端与插件开发文档
│   └── examples/plugins/     # 官方插件示例
├── src/nonoka_x/             # Python 适配层、Artifact Projector 与 DocumentStore
├── engines/                  # 引擎包（FineSub 转写/纠错、知识库、FlowOCR）
├── scripts/                  # 质量闸门、上游对齐报告、构建与运维脚本
└── docs/                     # 系统架构、引擎与接口规范文档
```

</details>

<details>
<summary><b>📂 数据与存储路径说明（点击展开）</b></summary>

应用在系统标准应用数据目录中维护配置、工程与运行环境（可通过环境变量 `NONOKA_DATA_DIR` 重定向）：
- **Windows**：`%APPDATA%\Nonoka X`
- **macOS**：`~/Library/Application Support/Nonoka X`

| 路径 | 用途 |
| :--- | :--- |
| `videos/` | 大容量视频工作副本与预览代理缓存（受自定义 LRU 上限约束） |
| `documents/` | 字幕工程文档（`document.json`）、波形缓存与编辑版本历史（`history/`） |
| `tasks/` | 本地转写任务中间产物与日志 |
| `thumbs/` | 媒体封面缩略图缓存 |
| `runtime/` | 预制运行环境层（`tools`、`python`、`models`、`screen-text`），可在「设置 → 运行环境」整体迁移至其他磁盘 |
| `config.json` / `library.json` | 全局偏好设置、窗口状态与本地媒体库索引 |

</details>

### 📚 进阶架构与规范
- 🏗️ **[系统架构与契约规范](docs/architecture.md)** — 系统分层、引擎沙箱、EditDocument 投影规则与云端同步契约
- 🎙️ **[转写引擎与纠错引擎](docs/transcription-engines.md)** — 两层引擎契约、已注册引擎与新引擎接入指南
- 🖼️ **[文字识别（FlowOCR 整合）说明](docs/screen-text.md)** — 可选文字识别层安装、按句定位与底板、LaMa 抹字压制与游戏剧本匹配
- ✨ **[ASS 特效标签与渲染规范](docs/ass-tags.md)** — 行内样式、位置变换、动画与矢量遮罩支持细节
- 🔌 **[Provider 接口规范](docs/provider-spec.md)** — 自建执行后端的数据模型、状态机、事件流与一致性检查清单
- ⚙️ **[FineSub 引擎集成与质量锁](docs/engine.md)** · **[运行环境分层规范](docs/runtime-layers.md)**

---

<a id="contributing"></a>
## 🤝 参与贡献

无论你熟悉前端、Go、Python，还是只想给自己做个趁手的字幕小工具，都非常欢迎加入！你**不需要配齐整套 GPU / 全栈环境**也能参与：

- 🧩 **写一个 `.nonoka-plugin` 插件**：只需 HTML/JS/CSS + 现成安装包即可开发，参考 [插件开发文档](desktop/docs/PLUGINS.md)。
- 🎙️ **接入新的云端转写引擎**：纯 Python 实现，无需 GPU，参考 [转写引擎接入指南](docs/transcription-engines.md)。
- 🎨 **改进编辑器与界面 / Go 桌面能力**：先挑一个 [`good first issue`](https://github.com/Ricori/nonoka-sub-x/labels/good%20first%20issue) 或 [`help wanted`](https://github.com/Ricori/nonoka-sub-x/labels/help%20wanted)，完整分工与避坑清单见 **[CONTRIBUTING.md](./CONTRIBUTING.md)**。

感谢每一位为 Nonoka Sub X 提交代码、插件与建议的贡献者：

| [<img src="https://avatars.githubusercontent.com/u/30069181?s=128" width="64" alt="Ricori" />](https://github.com/Ricori) | [<img src="https://avatars.githubusercontent.com/u/57053441?s=128" width="64" alt="anson70242" />](https://github.com/anson70242) | [<img src="https://avatars.githubusercontent.com/u/54892688?s=128" width="64" alt="zyh310" />](https://github.com/zyh310) |
| :---: | :---: | :---: |
| [Ricori](https://github.com/Ricori) | [anson70242](https://github.com/anson70242) | [zyh310](https://github.com/zyh310) |

特别感谢 B 站 UP 主 [因果交流電灯-](https://space.bilibili.com/389007) 和 [川城子](https://space.bilibili.com/35225838) 对本项目的推广。

---

<a id="license"></a>
## 📄 开源协议与致谢

本项目采用 **[GPL-3.0](./LICENSE)** 开源许可证。FineSub 算法代码采用 **GPL-3.0-or-later** 许可证（`0.5.0` 起，此前为 MIT），Prompt 模板遵循 **CC BY-SA 4.0** 许可。

<details>
<summary><b>查看内置模型与第三方核心组件许可清单</b></summary>

| 组成部分 | 用途 | 来源 | 许可证 |
| :--- | :--- | :--- | :--- |
| **Nemotron-3-Diarization** | 说话人分离 | [nvidia/Nemotron-3-Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization) | OpenMDW |
| **WeSpeaker ResNet34** | 说话人声纹提取 | [pyannote/wespeaker-voxceleb-resnet34-LM](https://huggingface.co/pyannote/wespeaker-voxceleb-resnet34-LM) | CC BY 4.0 |
| **PLDA 参数** | 说话人聚类 | [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) | CC BY 4.0 |
| **FlowOCR** | 画面文字识别引擎 | `engines/flowocr/`（上游 v1.3.0 / `5f87267`） | GPL-3.0-or-later |
| **PP-OCRv6** | 文本检测与识别模型 | PaddleOCR / PP-OCRv6 | Apache-2.0 |
| **LaMa** | 画面原字修补抹除 | advimman/lama | Apache-2.0 |

</details>

<div align="center">
  <br />
  <img src="desktop/frontend/public/assets/mascot-wave.png" alt="Nonoka" width="88" />
  <p><sub>一起烤肉吧！ · <a href="https://github.com/Ricori/nonoka-sub-x/releases/latest">下载最新版</a> · <a href="./CHANGELOG.md">更新日志</a> · <a href="https://github.com/Ricori/nonoka-sub-x/issues">反馈建议</a></sub></p>
</div>
