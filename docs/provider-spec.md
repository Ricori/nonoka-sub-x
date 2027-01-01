# Nonoka Sub X Execution Provider 接口规范 (v1)

本文档是 Nonoka Sub X **执行提供方（Execution Provider）** 的标准接口规范。任何第三方只要完整实现本规范，即可作为独立的转写执行后端接入 Nonoka Sub X 桌面端，复用其媒体库、任务视图、Projector 投影层与 JASSUB 字幕编辑器。

内置的 Local Provider（本地 Python sidecar）与 Cloud Provider（Nonoka 云端）是本规范的两个参考实现，二者与自建 Provider 处于完全同等的地位，前端不对任何 Provider 做特判。

- 相关文档：[系统架构与契约规范](architecture.md)、[转写引擎与纠错引擎](transcription-engines.md)、[FineSub 引擎集成、质量锁与上游对齐](engine.md)；云端后端见云端仓库 `nonoka-sub-cloud` 的 `docs/cloud-api.md` 与 `modal_compute/docs/compute.md`
- 规范版本：`adapter_schema = 1`，`artifact_schema = 1`

---

## 1. 职责边界

Provider 只负责**「把一个媒体源变成一组字幕产物」**，其余能力一律由宿主提供，Provider 不得越界实现。

| 属于 Provider 的职责 | **不**属于 Provider 的职责 |
| :--- | :--- |
| 声明自身能力与运行时就绪状态 | 媒体库管理、缩略图、视频缓存 |
| 接受 TaskRequest、创建并调度任务 | EditDocument 生成（由 Projector 统一完成） |
| 上报状态快照、增量事件与进度 | 字幕编辑、版本历史、乐观锁存储 |
| 取消 / 重试 / 断点续跑 | SRT / ASS / 压制视频导出 |
| 产出符合产物契约的 ArtifactManifest | 前端 UI 渲染与文案 |

**核心原则**：前端只根据 `capabilities()` 返回的 `features` 与 `runtime` 动态渲染，**严禁**按 `provider` 字段硬编码分支。因此 Provider 必须如实声明能力——不支持的能力必须声明为 `false` 并在收到相应请求时显式报错，**禁止静默降级**。

---

## 2. 两种接入形态

### 2.1 形态 A：进程内 Provider
直接在前端实现 `ExecutionProvider` TypeScript 接口。适用于：调用远端 HTTP 服务、封装已有 API 的场景。

### 2.2 形态 B：Sidecar Provider
实现第 [9](#9-sidecar-provider-http-路由规范) 节定义的 HTTP 路由，由宿主（Go 后端）监管进程生命周期并转发调用，前端侧再包一层薄适配器。适用于：需要本地重型运行时（Python / GPU / 模型）的场景。

两种形态对外暴露的**数据契约完全一致**，本规范第 3–8 节对两者同时生效。

### 2.3 内置 Cloud Provider：两段式 relay

内置的 Cloud Provider 是形态 A，但它的一个任务跨两段执行：云端只把媒体识别到 stable，交出与本机转写引擎同形的结果（`transcript.json` 加转写包的不透明附件），桌面端取回后交给本地 Provider，用本机配置的模型完成纠错与翻译。前端看到的仍是一个任务——`provider: "cloud"`、一个 `rly_` 开头的 id、一条连续的事件流；两段的拼接全在 Go 侧（`desktop/internal/cloud/relay.go`）。

| 阶段 | 做什么 | 失败后「重试」做什么 |
| :--- | :--- | :--- |
| 云端（`cloud`） | 上传音频、提交 `target=stable` 的作业，轮询状态并复制事件 | 作业还在就 `/retry` / `/resume`；作业已被清扫（404）就重新上传并提交，同一素材由票据免扣次 |
| 取回（`fetch`） | 先下载附件（清单里 `<引擎>.<名字>` 形式的项，存为 `cloud-relays/<id>/native/<键>`），最后下载 `transcript.json`；每个都按云端公布的 sha256 校验，落盘后才 `DELETE` 云端作业。| 重新下载；校验不过不会删除云端作业 |
| 本地（`local`） | 以 `source.kind=cloud_transcript` 启动本地任务（见 4.2.1），复制其事件。| 本地任务已存在就 retry / resume（用引擎自己的断点）；本地拒绝启动（如未配置模型）就重新启动 |

- **事件**：relay 把两段的事件重新编号成一条连续的游标序列，存在本机 `cloud-relays/<id>/events.jsonl`；云端作业删除后日志仍可读。云端自己的 `completed` 与本地任务的 `started`、以及本地对 vocal / aligned / stable 的「已有结果，跳过」不进入日志，交接处由 relay 写两条 `handoff`。
- **快照**：`stage` 在云端段跟随作业；取回与等待本地启动期间为 `handoff`；本地段只在 `raw-srt` / `translated-srt` / `final-srt` 时跟随本地任务，进度条不会倒退。`requested_capabilities.target` 始终是用户要的最终目标。
- **产物与同步**：本地段完成时已把文档投影好，`artifacts()` 返回本地任务的清单（`task_id` 换成 relay id）；云端库条目由完成后的流式同步（`/v1/library/sync/init` 等）创建，与本地任务一致。
- **重启**：relay 记录与事件文件即状态；应用重启后每个未结束的 relay 从所在阶段继续。

---

## 3. ExecutionProvider 接口定义

```ts
interface ExecutionProvider {
  /** 声明能力、引擎身份与运行时就绪状态。前端在每次 start 前调用。 */
  capabilities(): Promise<Capabilities>;

  /** 返回该 Provider 名下的历史任务列表，用于任务中心与断点恢复。 */
  listTasks(): Promise<TaskListItem[]>;

  /** 创建并调度任务。必须校验请求，失败即抛错，不得创建半成品任务。 */
  start(request: TaskRequest): Promise<TaskSnapshot>;

  /** 查询任务当前快照。必须幂等、可高频轮询。 */
  status(taskId: string): Promise<TaskSnapshot>;

  /** 拉取 cursor 大于 afterCursor 的增量事件。 */
  events(taskId: string, afterCursor: number): Promise<TaskEventPage>;

  /** 取消任务，保留已完成阶段的断点。 */
  cancel(taskId: string): Promise<TaskSnapshot>;

  /** 重试 failed / cancelled 的任务。 */
  retry(taskId: string, options?: { acceptFlawed?: boolean }): Promise<TaskSnapshot>;

  /** 续跑 interrupted 的任务。 */
  resume(taskId: string): Promise<TaskSnapshot>;

  /** 返回已完成任务的产物清单。 */
  artifacts(taskId: string): Promise<ArtifactManifest>;
}
```

**通用约束**

1. 所有方法均为异步，失败以抛出异常（Sidecar 形态为非 2xx + 错误体）表达，**禁止**返回 `null` 或空对象表示失败。
2. 所有返回体必须携带 `schema: 1`，宿主会在适配层强校验，字段不符直接判定为不兼容 Provider。
3. 所有返回体中的 `provider` 字段必须等于该 Provider 自身的 ID。
4. `status` / `events` / `artifacts` 必须对**已终结**的任务持续可读（至少直到宿主主动清理），否则断点恢复与产物投影会失败。

---

## 4. 数据模型

### 4.1 Capabilities

```jsonc
{
  "provider": "my-provider",       // 必填，Provider 唯一 ID
  "adapter_schema": 1,             // 必填，固定为 1
  "artifact_schema": 1,            // 必填，固定为 1
  "engine": {                      // 本地 Provider：已装引擎包所带的 FineSub 版本；一个包都没装时各项为空串
    "name": "finesub",             // 可选，引擎名
    "version": "0.9.0",            // 必填，引擎版本
    "commit": "c9aa3b2fabbe2be6901adcac7eabac9d660d0468", // 必填，引擎 commit
    "bundle_id": "finesub-0.9.0+c9aa3b2fabbe"             // 可选，引擎包标识
  },
  "features": {                    // 必填，六个布尔位缺一不可
    "raw_srt": true,               // 支持 target=raw-srt
    "translation": true,           // 支持 target=final-srt（纠错 + 翻译）
    "video_multimodal": true,      // 支持 correction.media=video
    "knowledge": true,             // 支持 knowledge=read/update
    "resume": true,                // 支持 resume()
    "diarization": true            // 支持 diarization（说话人分离，FineSub 0.6.0）
  },
  "devices": [                     // 必填，可为空数组
    { "id": "cuda:0", "name": "NVIDIA GeForce RTX 4070", "memory_mb": 12288 }
  ],
  "runtime": {                     // 强烈建议提供：前端据此拦截不可用的启动
    "ready": true,
    "issues": [],                  // [{ code, message }]，ready=false 时不得为空
    "stages": [                    // 分阶段就绪，用于精确到目标的拦截
      { "id": "media",            "label": "媒体探测",           "ready": true, "issues": [] },
      { "id": "raw-srt",          "label": "生成原始字幕",       "ready": true, "issues": [] },
      { "id": "harness",          "label": "云端识别后本地续跑", "ready": true, "issues": [] },
      { "id": "final-srt",        "label": "纠错与翻译",         "ready": true, "issues": [] },
      { "id": "knowledge",        "label": "知识库更新",         "ready": true, "issues": [] },
      { "id": "video-multimodal", "label": "视频多模态纠错",     "ready": true, "issues": [] }
    ],
    "localAgent": "..."            // 可选，本地代理 / 运行时描述
  },
  "settings": { "llm_key_configured": true }  // 可选
}
```

> **`runtime.ready` 的语义**：宿主在 `start()` 之前会读取 `capabilities()`，`runtime.ready === false` 时直接以 `issues[0].message` 报错并阻止提交。Provider 若不提供 `runtime`，前端将视为未就绪。

> **分档互不继承**：`raw-srt` 是识别档，由所选转写引擎回答（FineSub：平台、Python 环境层、模型层与工具层；云 API 引擎：工具层与它的密钥）；`harness` 是从转写结果往后所需的一切，由纠错引擎回答（FineSub 纠错包：它在 `PACKAGE.json` 里声明的启动器模块与工具层的 FFmpeg，不含 torch）；`final-srt` 是 `harness` 加上已配置的模型。纠错包没装时，`harness` 及其后各档都报 `missing_engine`；知识库包没装时，`final-srt`、`knowledge`、`video-multimodal` 三档另报 `missing_knowledge_package`（纠错要从知识库读取风格目录，知识库关着也一样；`harness` 不受影响）。本地 Provider 从媒体跑 LLM 目标时要同时过 `raw-srt` 与 `final-srt`，从 `cloud_transcript` 续跑时只看 `harness`（`raw-srt` 目标）或 `final-srt`；云 API 引擎从媒体跑时先过 `raw-srt`，再过续跑的这几档。没装纠错包的 `raw-srt` 任务由核心渲染原始字幕：续跑一档都不看，云 API 引擎只看 `raw-srt`。

#### 4.1.1 转写引擎与纠错引擎（`transcription_engines`、`correction_engines`）

> 类型定义在 `nonoka_x.transcription`、`nonoka_x.correction`。尚未接入多引擎的 Provider 可以不提供，宿主此时视为只有默认的 `finesub` 一项。

```jsonc
"transcription_engines": [
  {
    "id": "mai2",                  // 引擎 ID：小写字母、数字与 -
    "label": "MAI-Transcribe-2.5",
    "kind": "cloud-api",           // local-gpu | cloud-api | cloud-service
    "provider": "local",           // 由 kind 推出：cloud-service → cloud，其余 → local
    "ready": false,
    "issues": [{ "code": "missing_key", "message": "…" }],
    "features": {
      "speakers": true,            // 能区分说话人
      "word_timestamps": true,     // 给出词级时间
      "separate": false,           // 支持 separate（人声分离）
      "diarization_levels": ["off", "acoustics", "judge-text", "judge-audio"],
      "languages": []              // 支持的语言码；空数组表示不限
    },
    "billing": "按音频时长计费，约 $0.10/小时",  // 一句计费说明；不计费时为空字符串
    "keys": ["VERCEL_STT_KEY", "OPENROUTER_STT_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_ENDPOINT"],  // 引擎读的 Key 名；宿主的引擎面板按它列输入框
    "layers": { "required": ["tools"], "optional": ["python", "models-joint"] }  // 引擎要的运行环境层（按安装顺序）与可选的层：可选的没装也就绪，只是少了修补
  }
],
"correction_engines": [{ "id": "finesub", "ready": true, "issues": [], "layers": { "required": [], "optional": [] } }]
```

| 字段 | 说明 |
| :--- | :--- |
| `kind` | `local-gpu`：在本机用托管运行时跑；`cloud-api`：在本机跑、调用第三方 API（音频会离开本机）；`cloud-service`：不在本机跑，任务交给云端 Provider（Nonoka Cloud 的 FineSub，ID 为 `finesub-cloud`） |
| `provider` | 选中该引擎时任务请求的 `provider`；与 `kind` 矛盾的条目无效 |
| `ready` / `issues` | 与 `runtime` 同义：`ready=false` 时 `issues` 不得为空，`ready=true` 时必须为空 |
| `layers` | 由引擎声明的组件与模型推出（`nonoka_x.runtime_cleanup.environment_layers`）：`asr-runtime` → `python`，`media` 与各工具 → `tools`，模型 → 装着它的模型层（`models`、`models-moss` 或 `models-joint`）；不认识的组件算作所有层都要。`optional` 是可选的层，没装不影响就绪。宿主据此列出缺哪几层、要下多少、各引擎占多少，并只安装所选引擎缺的层。旧 Provider 没有这个字段 |

`runtime.stages` 里 `raw-srt` 的就绪改为按所选转写引擎判断：云 API 引擎只要 FFmpeg 和它自己的密钥，不要求 ASR 运行时与模型。

### 4.2 TaskRequest

```jsonc
{
  "schema": 1,
  "provider": "my-provider",
  "source": { "kind": "local_file", "path": "/abs/video.mp4", "title": "video",
              "fingerprint": "...", "video_id": "abc123", "duration": 3600 },
  "target": "final-srt",
  "language": "ja",
  "device": "cuda:0",
  "gpu_tier": "auto",
  "separate": true,
  "vocal_profile": "quality",
  "correction": {
    "enabled": true,
    "media": "audio",
    "retrieval": "local",
    "difficulty": "quality",
    "fast": "auto",
    "extra_info": "",
    "extra_style": "",
    "filler_tier": "standard",
    "side_tracks": [
      { "kind": "media", "path": "/abs/anime.ja.srt", "label": "主播同步观看的动画第 1 集日语字幕", "language": "ja",
        "audio": "present", "reliability": "官方字幕，人名可靠", "offset": 125 },
      { "kind": "chat", "path": "/abs/stream.live_chat.json", "label": "观众弹幕", "language": "ja", "offset": -600 }
    ]
  },
  "knowledge": "update",
  "knowledge_subjects": [
    { "id": "知识库里已有主体的 id", "kind": "streamer", "subject": "主播的官方或源语言名称", "aliases": "", "description": "" },
    { "kind": "work", "subject": "新建主体的官方或源语言名称", "aliases": "常用译名、旧名", "description": "作品背景等消歧说明" }
  ],
  "llm_model": { "correction": "local-agy-media-gemini-3_7-flash" },
  "diarization": { "level": "acoustics" },
  "cleanup_intermediate": false
}
```

| 字段 | 类型 / 枚举 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `schema` | `1` | ✅ | 不为 1 时必须以 `unsupported_schema` 拒绝 |
| `provider` | Provider ID | ✅ | 与自身不符时以 `unsupported_provider` 拒绝 |
| `source` | `Source` | ✅ | 见 4.2.1 |
| `target` | `raw-srt` \| `final-srt` | ✅ | 其他值以 `unsupported_target` 拒绝 |
| `language` | 语言码 | — | 默认 `ja` |
| `device` | `cpu` \| `cuda` \| `cuda:<n>` | — | 默认 `cuda`；应校验并在不支持时报错 |
| `gpu_tier` | `auto` \| `cpu` \| `entry` \| `standard` \| `standard_large_vram` \| `high` | — | 默认 `auto`（由引擎探测本机显卡）。`auto` 最高只选到 `standard_large_vram`，`high` 需要显卡自报 24GB 以上 |
| `separate` | `boolean` | — | 默认 `true`。仅在输入本身已是纯人声（已分离的人声轨、录音棚干声）时可设为 `false`：产物位置与格式不变（`<stem>-vocal.ogg`，16 kHz 单声道），只是由源音直接转出。本地与云端 Provider 都支持；非布尔值必须以 `invalid_request` 拒绝。⚠ 该分离而没分离不会报任何错，只是识别质量整体下降 |
| `vocal_profile` | `cost` \| `quality` | — | 人声分离档位；不支持的档位必须显式报错 |
| `correction.enabled` | `boolean` | — | `false` 时等价于跳过 LLM 环节 |
| `correction.media` | `text` \| `audio` \| `video` | — | `video` 需 `features.video_multimodal=true` |
| `correction.retrieval` | `none` \| `local` \| `native` | — | 知识检索来源 |
| `correction.difficulty` | `efficiency` \| `intermediate` \| `quality` | — | LLM 质量档 |
| `correction.fast` | `auto` \| `off` | — | 快速通道开关，默认 `auto`：字幕放得进单个窗口时走快速通道，放不下时走正常多窗口流程。 |
| `correction.extra_info` / `extra_style` | `string` | — | 用户补充的背景信息与风格要求 |
| `correction.filler_tier` | `keep` \| `standard` \| `lean` | — | 整行的语气词、附和留多少。缺省由纠错引擎定：知识库里选用的风格写了档位就按它，没写就是 `standard`。任务开工时锁定，续跑沿用；`efficiency` 档与中文只纠错的任务不受影响 |
| `correction.side_tracks` | `[SideTrack]` | — | 作品字幕与弹幕，最多 8 条，只给模型参考，见 4.2.3。只能用在 `difficulty=quality`、目标不是 `raw-srt`、源语言不是中文的任务里，否则以 `invalid_request` 拒绝 |
| `correction.chat_condense` | `auto` \| `decisions` \| `llm` \| `literal` | — | 弹幕怎么挑到只剩有用的，默认 `auto`：依次试专用打分模型、普通模型、按字面匹配 |
| `correction.accept_flawed` | `boolean` | — | 某一小段重试用尽仍不行时，照收那一段继续，而不是停下整个任务。默认 `false`。转写那一半用 `transcription.options.accept_flawed` |
| `knowledge` | `none` \| `read` \| `update` | — | 需 `features.knowledge=true`。`read` 只读取知识库，`update` 还会写回 |
| `knowledge_subjects` | `[{id?, kind, subject, aliases, description}]` | 带了就至少一项（`knowledge=update`） | 用户手动选择的知识主体，最多 8 个，读取与写回共用。每项的 `kind` 为 `streamer`、`work` 或 `topic`，`subject` 是必填的官方/源语言名称，`aliases` 与 `description` 用于消歧。带 `id` 的是知识库里已有的主体；不带 `id` 的是新建主体，仅 `knowledge=update` 允许，Local Provider 会在任务开始前幂等建好词条。所选主体的词条常驻每个纠错窗口（引擎补丁 `0006`），`update` 时也固定为知识更新的写回目标。`read` 可不选，此时由模型按内容挑选条目；`none` 时忽略。不带这个字段的请求照常接受，由引擎自己选主体 |
| `llm_model` | `string` \| `{任务组: string}` | — | 本次运行的模型覆盖，等价于引擎的 `--llm-model`。字符串钉住所有任务组，对象只钉它点名的那些。值是模型组或路由 target；名字由引擎的路由加载器校验。⚠ 钉住即**替换整条链**——钉住的模型做不了的调用会直接失败，后面不再挂任何兜底 |
| `diarization` | `{level, max_speakers?}` | — | 说话人分离，需 `features.diarization=true`；缺省或 `level=off` 即不分离。`level` 为 `acoustics`（按声音区分）、`judge-text` / `judge-audio`（再由 LLM 在纠错阶段按窗口复核，实验）。裁判只在 `final-srt` 下运行，其余目标降为 `acoustics`；云端的纠错只读文本，`judge-audio` 降为 `judge-text`。有日文轴时拒绝（不跑识别）。`max_speakers` 为 1–32，上游建议不设。结果写在 `correction.json` 各行的 `speaker` 里（7.3），只决定每行放进哪条说话人轨，不改变字幕文本与时间；`-diar.json`（说话人时间线）留作复用，删掉才会重算 |
| `transcription` | `{engine, options?}` | — | 转写引擎选择。`engine` 是 `Capabilities.transcription_engines` 里的 ID，缺省（或整个字段缺省）视为 `finesub`；`options` 是交给该引擎的选项对象，缺省为 `{}`，取值见 4.2.4。旧请求和已落盘的任务不用迁移。引擎记在请求里，重试与续跑沿用原引擎。不在注册表里的引擎以 `unsupported_engine` 拒绝。`kind` 不是 `local-gpu` 的引擎只接受 `raw-srt` / `translated-srt` / `final-srt`（`unsupported_target`），不能与 `cloud_transcript` 或 `axis` 同用（`invalid_request`）；引擎用不上的字段被丢掉——不用 GPU 的引擎丢 `device`、`gpu_tier`，不做人声分离的引擎丢 `separate`、`vocal_profile`——并在任务日志里写一条 `log` 事件（`payload.fields = {engine, dropped}`）；`diarization.level` 或 `language` 超出引擎声明的以 `invalid_request` 拒绝。`engine=finesub` 时规范化结果与不带此字段时完全相同，块原样保留。桌面端：本机 FineSub 发 `{"engine":"finesub","options":{}}`；云端任务的请求记 `finesub-cloud`，但桌面不把它转发给云端，云端识别后的本机续跑请求（`cloud_transcript`）也不带此字段 |
| `correction.engine` | 纠错引擎 ID | — | 缺省为 `finesub`；界面不提供选择 |
| `cleanup_intermediate` | `boolean` | — | 完成后是否清理中间产物 |
| `axis` | `Axis` | — | 用户导入的已有产物；见 4.2.2。只在 `kind="ja"` 时出现，其余轴型不进任务请求 |

#### 4.2.2 Axis（导入已有产物）

用户可以带着自己打好的轴开工。四种产物走三条路，只有一种会进 `TaskRequest`：

| 轴型 | 含义 | 走法 |
| :--- | :--- | :--- |
| `empty` | 只有时间，没有文字 | 识别照常跑；宿主在投影阶段把结果重排到这条轴上，Provider 不必知道它的存在 |
| `ja` | 有原文、缺译文 | 以 `axis` 进入 `TaskRequest`：Provider 跳过整条识别链，只跑 LLM 翻译。宿主自带的本地 Provider 支持（交给纠错引擎的轴入口，不调任何转写引擎）；云端 Provider 自 WP-CL 起只做识别，不接受日文轴，桌面在上传前就提示改用本机运行。不支持时必须以 `invalid_axis` 显式拒绝，**禁止**忽略该字段后照常识别 |
| `zh` / `bi` | 译文齐了 | 不启动任何任务，宿主直接落成 EditDocument |

```ts
interface Axis {
  kind: "empty" | "ja" | "zh" | "bi";
  filename: string;
  rows: Array<{
    t0: number;    // 秒，t1 > t0 ≥ 0
    t1: number;
    ja: string;    // 原文，空串表示这一行没有
    zh: string;    // 译文
    spk: string;   // 说话人（取自 ASS 的 Style 名）；"" 表示这份轴没标
  }>;
}
```

收到 `kind` 不是 `ja` 的 `axis`、或 `kind="ja"` 却搭配 `target="raw-srt"` 时，一律以 `invalid_axis` 拒绝——两者都意味着宿主与 Provider 对这条轴的理解不一致，静默跑完的代价是白花一次识别。

#### 4.2.3 SideTrack（参考轨）

```ts
interface SideTrack {
  kind: "media" | "chat";  // 主播陪看的作品的字幕 / 观众的弹幕
  path: string;            // 绝对路径且真实存在。media：.srt .vtt .ass .ssa；chat：yt-dlp 的 .live_chat.json、B 站弹幕 .xml，或每条写成「@观众: 内容」的字幕
  label: string;           // 给模型看的一句说明，≤ 300 字符
  language: string;
  offset?: number;         // 秒，默认 0：文件的 0 秒在录像的第几秒，可以为负
  audio?: "present" | "partial" | "absent"; // media 必填：录像里听得到作品的声音 / 消过声、可能有残留 / 完全听不到
  reliability?: string;    // media 必填：来源与可信程度，给模型看，≤ 600 字符
}
```

`audio` 不是 `absent` 的作品字幕要求 `diarization.level` 是 `judge-text` 或 `judge-audio`：没有裁判就分不清哪些是作品台词，以 `invalid_request` 拒绝。Local Provider 在任务开始时把这些文件另存进任务目录（`tasks/<id>/side-tracks/`），之后续跑不再看原文件。

#### 4.2.4 转写引擎的选项（`transcription.options`）

只有 Nonoka 自带的引擎（`mai2`、`scribe`、`gemini-transcribe`、`qwen-asr`、`moss-pro`、`moss-local`、`moss-diarization-aligner`）读它们，`finesub` 不读。没写的取引擎的缺省；取值不对时任务在转写开始前失败，说明哪一项不对。

| 选项 | 取值 | 缺省 | 说明 |
| :--- | :--- | :--- | :--- |
| `split_length_scale` | 数字 | `1` | 字幕行长度的倍数：小于 1 更短，大于 1 更长 |
| `repair` | `on` \| `off` | `on` | 补问漏转的空档；MAI 经 Vercel 转写时还包括补回被打成星号的词（把那一小段音频发给 Fish Audio） |
| `song_rescue` | `auto` \| `off` | `auto` | 补回漏掉的歌，要 `models-joint` 层 |
| `aligner` | `auto` \| `on` \| `off` | `auto` | 用强制对齐模型定逐字时间，要 `models-joint` 层。`auto` 只用于模型训练过的语言 |
| `fallback` | `mai2` \| `scribe` \| `gemini-transcribe` | 不用 | `moss-pro`、`qwen-asr` 把一段写成别的语言、重试也不行时，只把这一段交给另一家 |
| `overlap_cue` | `true` \| `false` | `true` | 把被别人插话切开的同一句话合成一条字幕（最多 28 字） |
| `accept_flawed` | `true` \| `false` | `false` | 写成别的语言的那一段照收、继续，而不是停下任务 |
| `paid` | `true` \| `false` | `gemini-transcribe` 关，`moss-pro` 开 | 免费额度用完后用付费 Key（或账户余额）继续 |
| `rows` | `mai2` \| `scribe` \| `gemini-transcribe` | 必填 | `moss-diarization-aligner` 的台词由哪个引擎转写 |

`paid` 与 `rows` 是用户在设置页存下的引擎选项（`PUT /v1/settings/engine-options`），新任务由 Local Provider 自动补上，请求里写了的以请求为准。`moss-diarization-aligner` 还会带上 `rows` 那个引擎存下的选项（Gemini 的 `paid`）。

#### 4.2.1 Source 变体

Provider 必须**只**接受自己声明支持的 `source.kind`，收到其他 kind 时以 `invalid_source` 拒绝。

```ts
// 本地文件：路径必须是绝对路径且真实存在，Provider 必须自行校验
interface LocalSource {
  kind: "local_file";
  path: string;          // 绝对路径
  title: string;
  fingerprint?: string;  // 媒体指纹，用于库内合并
  video_id?: string;     // 文档 ID；仅允许 [A-Za-z0-9_-]，长度 ≤ 80
  duration?: number;     // 秒
}

// 云端识别结果：与本机转写引擎交出的结果同形（transcript.json + 不透明附件），本地 Provider 从它续跑，不再分离、不再识别
interface CloudTranscriptSource {
  kind: "cloud_transcript";
  path: string;            // 媒体本身，绝对路径且真实存在：纠错要从中切音视频片段，编辑器要画波形
  transcript_json: string; // 云端 transcript.json 的本地副本，绝对路径；须能被核心按 5.2 读入
  native?: Record<string, string>; // 附件：键 `<引擎>.<名字>`（如 finesub.stable_json），值为绝对路径；核心只核对文件存在，不解析
  native_package?: string; // 附件属于哪个引擎包（如 finesub-transcribe）；有附件时必填
  title: string;
  fingerprint?: string;
  video_id?: string;
  duration?: number;
}

// 已上传音频：远端 Provider 使用，不传递任何本地绝对路径
interface UploadedAudioSource {
  kind: "uploaded_audio";
  object_id: string;     // 上传对象标识
  title: string;
  fingerprint?: string;
  duration?: number;
}
```

`cloud_transcript` 只接受 `raw-srt` / `translated-srt` / `final-srt` 三个目标，其余以 `unsupported_target` 拒绝；不能与 `axis` 同用（`invalid_axis`）。云端那一程的 `vocal_profile` 在这里没有意义，被丢弃。worker 把 `transcript.json` 复制成任务的 `transcript.json`，把每个附件按键名复制进 `tasks/<id>/native/<native_package>/`，作为那个包的私有附件交给纠错（WP-CL，计划 4.7 第 36 条）；核心不认附件名。`diarization` 照请求保留：FineSub 纠错包拿到不带说话人时间轴（`finesub.diar_json`）的 FineSub stable 时，自己把说话人分离关掉、原样渲染 stable 上的标签；桌面端也只在云端交付了时间轴时才发 `diarization`。没装纠错包时，`raw-srt` 目标由核心从 `transcript.json` 渲染，不要求任何 FineSub 包。旧的 `cloud_stable` 不再接受；按旧请求落盘的本地任务重试时由 worker 明确报错，不会当作媒体重新识别。

自定义 Provider 可新增 `kind`，但必须在自身文档中声明，并保证宿主构造请求时可提供所需字段。

### 4.3 TaskSnapshot 与状态机

```jsonc
{
  "schema": 1,
  "task_id": "0f3c9a...",          // Provider 内唯一，建议使用 hex / URL-safe 字符集
  "provider": "my-provider",
  "state": "running",
  "stage": "aligned",              // 见第 8 节阶段词汇表；未进入任何阶段时为空串
  "progress": {                    // 无进度信息时为 null
    "completed": 42,
    "total": 100,                  // 未知总量时为 null
    "unit": "segments",
    "message": "正在识别"
  },
  "engine": { "version": "0.5.1", "commit": "b9b2f10c..." },
  "transcription_engine": "finesub",  // 可选，任务所用的转写引擎 ID（取自请求的 transcription.engine）
  "transcription_rows": "mai2",       // 可选，只有 moss-diarization-aligner 的任务有：台词由哪个引擎转写（取自选项 rows）
  "requested_capabilities": { "target": "final-srt", "video_multimodal": false },
  "effective_capabilities": { "target": "final-srt", "video_multimodal": false },
  "error": null,                   // 或 { "code": "...", "message": "...", "can_accept_flawed"?: true }
  "last_cursor": 128,              // 当前已产生的最大事件 cursor
  "created_at": "2026-08-28T00:00:00Z",  // RFC 3339 UTC，以 Z 结尾
  "stage_started_at": "2026-08-28T00:00:30Z",  // 可选，进入当前阶段的时间；重试 / 续跑时清除
  "notice": "显存不足：…",          // 可选，需要用户处理的提示，宿主显示在任务卡片上；重试 / 续跑时清除
  "updated_at": "2026-08-28T00:01:00Z"
}
```

`stage_started_at` 供宿主按时间估算阶段内进度；没有此字段时宿主从首次看到该阶段起算。

`transcription_engine` 供宿主在任务列表里显示所用引擎。没有此字段的快照（旧任务、尚未接入引擎选择的 Provider）按 Provider 推断：本地视为 `finesub`，云端视为 `finesub-cloud`。

**状态枚举与合法转换**

```text
                                      ┌──► completed  (终态)
                                      │
  start() ──► queued ──► running ─────┼──► failed      ──retry()──┐
                 ▲                    │                            │
                 │                    ├──► cancelled   ──retry()──┤
                 │                    │                            │
                 │                    └──► interrupted ─resume()──┤
                 └────────────────────────────────────────────────┘
  cancel() 可作用于 queued / running，对终态任务幂等返回当前快照
```

| 状态 | 含义 | 终态 | 允许的操作 |
| :--- | :--- | :---: | :--- |
| `queued` | 已受理，等待调度 | 否 | `cancel` |
| `running` | 正在执行 | 否 | `cancel` |
| `completed` | 成功完成，产物可读 | 是 | — |
| `failed` | 执行失败，`error` 必须非空 | 是 | `retry` |
| `cancelled` | 用户取消 | 是 | `retry` |
| `interrupted` | 非用户意图的中断（进程退出、容器抢占） | 否\* | `resume` |

\* `interrupted` 不是终态：它表示「可续跑」。Provider 在进程 / 容器重启后必须能识别遗留的 `running` 任务并将其标记为 `interrupted`。

**硬性要求**

- `cancel()` 对已处于终态的任务必须**幂等返回当前快照**，不得报错。
- `retry()` 仅接受 `failed` / `cancelled`，`resume()` 仅接受 `interrupted`；状态不符必须返回 `invalid_state`（HTTP 409）。
- `error.can_accept_flawed=true` 表示任务停在一小段怎么重试都不行的地方（转写写成了别的语言，或某个纠错窗口一直通不过检查）：`retry(id, { acceptFlawed: true })` 照收那一段、继续往下跑；不带它重试会对那一段再问一次。没有这一项的 Provider 忽略该选项。
- `retry` / `resume` 均应复用已有断点，**不得从零重跑**（若引擎本身无检查点，须在自身文档中声明）。
- 任务进入 `completed` 时，`artifacts()` 必须已经可用；宿主观察到 `completed` 后会立即拉取产物。

### 4.4 TaskEvent 与 TaskEventPage

```jsonc
// events(taskId, afterCursor) 的返回
{
  "schema": 1,
  "task_id": "0f3c9a...",
  "events": [
    {
      "cursor": 17,
      "task_id": "0f3c9a...",
      "type": "progress",
      "timestamp": "2026-08-28T00:00:30Z",
      "payload": { "stage": "aligned", "completed": 42, "total": 100,
                   "unit": "segments", "message": "正在识别" }
    }
  ],
  "next_cursor": 17,
  "state": "running"
}
```

**事件类型与 payload 约定**

| `type` | payload 关键字段 | 语义 |
| :--- | :--- | :--- |
| `started` | — | 任务开始执行 |
| `stage` | `stage`, `message`, `reused?` | 进入新阶段；`reused=true` 表示命中断点被跳过 |
| `progress` | `stage`, `completed`, `total`, `unit`, `message` | 阶段内进度；`total` 未知时为 `null` |
| `warning` | `code`, `message`, `impact?`, `action?` | 非致命告警 |
| `log` | `message`, `fields?` | 诊断日志 |
| `completed` | `artifacts`（ArtifactManifest） | 成功结束 |
| `failed` | `message`, `stage?` | 失败结束 |
| `cancelled` | — | 已取消 |

**cursor 规则（必须严格遵守）**

1. `cursor` 在单个任务内**从 1 开始严格单调递增**，不得重复、不得回退、不得跨任务复用。
2. `events(taskId, after)` 返回所有 `cursor > after` 的事件，按 cursor 升序排列。
3. `next_cursor` = 本页最后一个事件的 cursor；本页为空时**原样返回入参 `after`**。
4. 单页建议上限 500 条；截断时前端会以 `next_cursor` 继续拉取。
5. 事件必须持久化：宿主在断线、重启、切换页面后都会以 `after=0` 或末次 cursor 重新补读完整日志。
6. `stage` / `progress` 事件必须同步更新 `TaskSnapshot.stage` 与 `progress`——前端进度条读快照，日志面板读事件流，两者不一致会直接体现为 UI 抖动。

### 4.5 ArtifactManifest

```jsonc
{
  "schema": 1,
  "task_id": "0f3c9a...",
  "engine_commit": "b9b2f10c80abd58ddff739b60461624f51c0789c",
  "artifacts": {
    "transcript_json": { "uri": "file:///.../transcript.json",      "sha256": "...", "bytes": 12345 },
    "correction_json": { "uri": "file:///.../correction.json",      "sha256": "...", "bytes": 34567 },
    "raw_srt":         { "uri": "file:///.../video-raw.srt",        "sha256": "...", "bytes": 8192  },
    "final_srt":       { "uri": "file:///.../video.srt",            "sha256": "...", "bytes": 10240 },
    "stable_json":     { "uri": "file:///.../native/.../video-stable.json", "sha256": "...", "bytes": 12345 }
  }
}
```

- `transcript_json`、`correction_json` 是 Nonoka 自己的格式（第 7 节），Projector 与云端媒体库只读它们和两份字幕；其余键（`stable_json`、`annotated_csv`、`vocal_audio`……）是引擎的私有附件，宿主不解析，只列出、给插件读。
- 所有键都可选，但能投影的清单至少要有 `correction_json` 或 `transcript_json`（7.1）。
- 顶层可有 `projection_error`（字符串）：纠错的产物对不齐、写不出 `correction.json` 时由 worker 写入，投影以它失败（7.1、7.4）。
- `uri` 为 `file://` 时必须是本机绝对路径且**位于宿主任务目录之内**（宿主会做白名单校验，越界一律拒绝投影）。
- `sha256` 与 `bytes` 用于完整性校验与云端同步限额统计，必须真实。
- `engine_commit` 用于产物与引擎版本的可追溯绑定。

### 4.6 TaskListItem

```jsonc
// listTasks() 的 Sidecar 返回体：{ "schema": 1, "tasks": [ ... ] }
{
  "snapshot": { /* TaskSnapshot */ },
  "media_id": "abc123",     // 对应 source.video_id，可为空串
  "title": "video"          // 展示名，可回退为路径或 task_id
}
```

---

## 5. 错误模型

**Sidecar 形态**统一返回：

```json
{ "error": { "code": "invalid_source", "message": "Local source path must be absolute" } }
```

**进程内形态**抛出携带同样 `code` / `message` 的异常。

### 5.1 标准错误码

| `code` | HTTP | 触发时机 |
| :--- | :---: | :--- |
| `invalid_json` | 400 | 请求体不是 JSON 对象 |
| `invalid_request` | 400 | 字段类型或取值非法 |
| `unsupported_schema` | 400 | `schema != 1` |
| `unsupported_provider` | 400 | `provider` 与自身不符 |
| `unsupported_target` | 400 | `target` 不在枚举内 |
| `invalid_source` | 400 | `source.kind` / 路径 / `video_id` 非法 |
| `source_not_found` | 400 | 源文件不存在 |
| `invalid_axis` | 400 | 导入的轴不合法，或它的轴型不该启动任务（见 4.2.2） |
| `invalid_session` | 401 | Sidecar 会话令牌校验失败 |
| `not_found` | 404 | 路由不存在 |
| `task_not_found` | 404 | 未知 `task_id` |
| `invalid_state` | 409 | `retry` / `resume` 的状态前置不满足 |
| `artifacts_not_ready` | 409 | 任务尚未产出产物清单 |
| `unsupported_engine` | 400 | `transcription.engine` 不在本 Provider 的 `transcription_engines` 里 |
| `missing_engine` | 503 | 所要的引擎包没装：所选转写引擎的包（同时出现在该引擎的 `issues` 与 `raw-srt` 档里），或纠错包（`harness` 及其后各档） |
| `missing_key` | 503 | 所选转写引擎缺少它要的密钥（如 MAI-Transcribe-2.5 没配 Vercel、OpenRouter STT 或 Azure Speech）；同时出现在该引擎 `transcription_engines[].issues` 与 `runtime.stages` 的 `raw-srt` 档里 |
| `missing_option` | 503 | 所选转写引擎有一个必填的选项还没设（`moss-diarization-aligner` 的 `rows`）；同时出现在该引擎的 `issues` 里 |
| `gpu_driver_outdated` | 503 | NVIDIA 驱动低于 580，而所选引擎必须用显卡。显卡可选的引擎只在 `runtime.warnings` 里报这一条，退回 CPU 跑 |
| `missing_diarization_model` | 503 | 请求要说话人分离，而所选本机引擎要用的说话人模型（模型层里的 `nemotron3`、`speaker-embedding`）没装；不跑到一半才丢掉说话人。云端续跑、日文轴与云 API 引擎不受影响 |
| `missing_knowledge_package` | 503 | 知识库包不在，而任务读写知识库、从知识库取 ASR 上下文，或要做纠错与翻译（纠错从知识库读取风格目录，`knowledge` 为 `none` 也一样）；只到原始字幕的任务不受影响 |
| *运行时就绪 issue code* | 503 | `start()` 时目标阶段未就绪，直接返回该 issue |
| `internal_error` | 500 | 未归类的内部异常 |

### 5.2 任务失败原因码（写入 `TaskSnapshot.error.code`）

面向用户的可操作分类，Provider 应尽量归类而非一律 `engine_failed`：

`missing_llm_key`（未配置可用的模型提供商）、`missing_gpu`（CUDA / 驱动不可用）、`missing_model`（模型权重缺失）、`insufficient_disk`（磁盘空间不足）、`missing_dependency`（依赖缺失）、`engine_failed`（兜底）。

---

## 6. 能力协商与拒绝原则

| 场景 | 正确做法 | 禁止行为 |
| :--- | :--- | :--- |
| 不支持视频多模态 | `features.video_multimodal=false`，收到 `correction.media=video` 时返回 400 | 静默改用 `media=text` 执行 |
| 不支持某个 `vocal_profile` | 收到不支持的档位返回 `invalid_request` | 静默按默认档位执行 |
| 不支持知识库 | `features.knowledge=false`，收到 `knowledge=read/update` 时报错 | 忽略该字段 |
| 运行时未就绪 | `runtime.ready=false` + 明确 `issues`，`start()` 返回 503 | 先建任务再失败 |

`requested_capabilities` 与 `effective_capabilities` 必须如实记录「用户请求了什么」与「实际执行了什么」；若二者不一致，Provider 有义务在 `warning` 事件中说明原因。

---

## 7. 产物契约（Projector 输入要求）

宿主的 **Artifact Projector** 把一次任务的结果投影成 EditDocument。自 WP-L 起它**只读 Nonoka 的格式**：`correction.json`（纠错引擎的结果），没有时读 `transcript.json`（转写引擎的结果）。引擎自己的产物（FineSub 的 stable、annotated 表等）是引擎的私有附件，Projector 不解析，也不同步到云端媒体库。

### 7.1 组合规则

| 清单里有 | 投影模式 | 结果 |
| :--- | :--- | :--- |
| `correction_json` | 它的 `mode`（`stable` / `final`） | 逐行照抄 `correction.json` 的 `lines`（见 7.3） |
| 只有 `transcript_json` | `stable` | 每行一句，`ja` 为行文字，`zh` 为空；有 `speaker` 时带上；零时长的行补到 0.04 秒（不越过下一行的起点） |
| 两者都没有 | — | **投影失败** |
| 清单顶层有 `projection_error` | — | **投影失败**，消息即它的值：纠错跑完了，但它的产物对不齐，写不出 `correction.json`（见 7.4）。这时不回落到 `transcript.json`，否则会悄悄丢掉纠错做的一切 |

目标只到 `stable`（或更早）的任务不跑纠错。投影时宿主问已安装的纠错引擎能否描述这次转写（sidecar 的常驻纠错进程，操作 `describe`，参数是任务的产物清单）：finesub correction 对 FineSub 自己的 stable 写出 `stable` 模式的 `correction.json`（它的说话人行只有纠错包读得了），写进任务目录并补进任务的 `artifacts.json`；别的转写结果它不回答，投影用 `transcript.json`。没装纠错包时直接用 `transcript.json`。

导入的轴（4.2.2）、说话人分轨、只纠错时隐藏源语言轨，都在投影之后由宿主对文档做，与产物格式无关。

### 7.2 `transcript.json`

转写层交给纠错层的唯一必备产物（`schema`、`engine`、`language`、`duration`、`lines` 必填；行有 `id`、`start`、`end`、`text`，可选 `speaker`、`words`，详见 [transcription-engines.md](transcription-engines.md) 2.4）。FineSub 转写引擎从 stable 投出：一段一行、**不带说话人**（它的说话人经纠错包进 `correction.json`）。

### 7.3 `correction.json`

纠错引擎写在任务目录根（`tasks\<id>\correction.json`，与 `transcript.json` 并排），清单名 `correction_json`。每个目标都写，包括 `raw-srt`（这时是 `stable` 模式）。

```jsonc
{
  "schema": 1,
  "engine": "finesub",          // 写它的纠错引擎
  "mode": "final",              // "stable"：没到 LLM，行就是转写的行；"final"：纠错翻译之后
  "correct_only": true,         // 可选；只在任务记录说「只纠错不翻译」时写，且只在 final 模式下生效
  "lines": [
    {
      "start": 0.77, "end": 5.075,          // 秒，0 ≤ start ≤ end（引擎已把零时长修到 0.04 秒）
      "source": "纠错后的原文",              // stable 模式下是识别文字
      "translation": "译文",                 // 可选；stable 模式没有
      "speaker": "s1",                       // 可选；这一行归哪个说话人（主说话人一个）
      "low_confidence": true,                // 可选；只在为真时写
      "words": [ { "word": "…", "start": 0.77, "end": 0.93, "confidence": 0.56 } ]
                                             // 可选；引擎自己的词对象，原样进文档（WP-L 第 2 问）：
                                             // 必有 start、end 与 word 或 text，其余字段原样保留
    }
  ]
}
```

未知字段保留、忽略。宿主读入时校验以上规则，不合规即投影失败并指出第一处问题（`nonoka_x.correction.document`）。

**投影对照**（EditDocument 的每句）：`t0` ← `start`，`t1` ← `end`，`ja` ← `source`，`zh` ← `translation`（没有为空串），`words` ← `words`（有且非空时），`low_conf` ← `low_confidence`，`spk` ← `speaker`；文档的 `projection` 为 `{"schema": 1, "mode": <mode>}`，`final` 模式且 `correct_only` 为真时加 `"correct_only": true`。

### 7.4 finesub correction 怎么写出 `correction.json`

由纠错包的适配器（`engines/finesub-correct/adapter/finesub_correct/document.py`）从 FineSub 的产物算出，规则就是 WP-L 之前宿主 Projector 的规则，原样搬过去（由 `tests/test_projector.py` 测）：

| `correction.json` 的项 | 从哪来（WP-L 之前 Projector 读的） |
| :--- | :--- |
| `mode` | `-annotated.csv` 与 final SRT 都在 → `final`；否则 `stable`。只给其一时报错 |
| `correct_only` | `llm-artifacts\correction-mode.json` 的 `correct_only is true`（缺失或读不了算翻译）；只在 `final` 模式 |
| stable 模式的每行 | stable 的**产品层**（`-stable.json` + `-diar-rows.json` 的声学切分 + 说话人裁判的改动，FineSub 的 `read_product`），一行一句 |
| final 模式的每行 | `-annotated.csv` 的一行（`sub` / `insert`），按表头解析，没有表头就报错 |
| `start` / `end` | stable 模式：产品层行的起止，零时长补到 0.04 秒且不越过下一行；final 模式：这一行对应的 final SRT cue 的起止（cue 也做同样的修补）。cue 与行的对应：条数相同就逐条；只差「译文为空的行」时这些行没有 cue；对不上就报错。没有 cue 的行取源行（`position` 里的 id）的首起点与末终点；`insert` 行没有源行时接在上一行之后，时长取 `duration`（至少 0.04 秒） |
| `source` | stable 模式：行文字（去首尾空白）；final 模式：annotated 的 `corrected` 列（`\n` 解码为换行，连续换行合并） |
| `translation` | final 模式：对应 cue 的文字，cue 为空或没有 cue 时取 annotated 的 `translation` 列 |
| `speaker` | final 模式：annotated 的 `spk` 列的主说话人（`+` 前第一个、`<` 左边，去掉 `?` `*` 与括号），没有时取源行中第一个有说话人的；stable 模式：产品层行的 `speaker` 对象（人写的 `labels[].name` 优先，其次 `tracks[0]` / `track`，再次 `mark.tier="filled"` 的 `mark.track`，记为 `s<编号>`） |
| `low_confidence` | stable 模式：行的 `low_conf` / `low_confidence` / `confidence_label=="low"`；final 模式：annotated 的 `conf` 为 `low`，或任一源行低置信 |
| `words` | 源行（`position` 里的 id，按顺序）的 `words` 拼起来，原样；stable 模式为该行自己的 `words` |

产物对不齐时（上表里的「报错」），纠错包不写 `correction.json`，在结果的 `metadata.correction_error` 里给出原因；worker 把它写进清单顶层的 `projection_error`，宿主投影时以它失败（7.1）。这与 WP-L 之前「投影时失败」的时机和消息相同；不要求文档的任务（`projection: none`）不受影响。

### 7.5 云端媒体库同步

桌面同步与取回、Worker 的白名单只认这四个名字（不同步任何引擎自己的格式，私有附件不上云）：

| 名字 | R2 对象 | 说明 |
| :--- | :--- | :--- |
| `transcript_json` | `library/<owner>/<id>/transcript_json.transcript.json` | |
| `correction_json` | `…/correction_json.correction.json` | |
| `raw_srt` | `…/raw_srt.raw.srt` | |
| `final_srt` | `…/final_srt.srt` | |

一次同步必须带 `transcript_json` 或 `correction_json`。两者都不带、或带了未知名字的同步请求，服务端回 `400`，什么都不存。桌面上只有引擎旧产物、没有这两个文件的旧任务同步时报「这个任务是旧版本生成的，无法同步」。取回时桌面把下载到的文本交给 sidecar 的 `POST /v1/documents/project`（`artifacts` 只收这四个名字，至少要有一个文档格式）。

---

## 8. 阶段词汇表

`TaskSnapshot.stage` 与 `stage` 事件应尽量使用下列标准阶段 ID——前端据此显示中文阶段名并计算进度条区间。未识别的阶段不会报错，但会退化为通用文案与默认进度带。

| `stage` | 显示名 | 典型含义 |
| :--- | :--- | :--- |
| `queued` | 等待调度 | 排队中 |
| `starting` | 准备运行环境 | 拉起进程 / 容器 |
| `gpu-queued` | 等待语音处理 | 等待 GPU 资源 |
| `pipeline` | 准备处理 | 流水线初始化 |
| `vocal` | 处理音频 | 人声分离 |
| `aligned` | 语音识别 | ASR / 对齐 |
| `postprocess-queued` | 等待字幕处理 | 等待 CPU 后处理资源 |
| `stable` | 整理识别结果 | 稳定化，产出 `transcript_json`（FineSub 另有私有附件 `stable_json`） |
| `diarize` | 说话人分离 | FineSub：产出说话人时间线并写进 `stable_json` |
| `handoff` | 取回识别结果 | 两段式任务的交接：取回云端的 `transcript.json` 与附件、等待本地续跑启动 |
| `raw-srt` | 生成字幕 | 产出 `raw_srt` |
| `llm-queued` | 等待纠错与翻译 | 等待 LLM 资源 |
| `translated-srt` | 纠错与翻译 | 产出 `annotated_csv` |
| `final-srt` | 整理最终字幕 | 产出 `final_srt` |
| `completed` / `failed` / `cancelled` / `interrupted` | 对应状态文案 | 终结阶段 |

---

## 9. Sidecar Provider HTTP 路由规范

形态 B 必须实现下列路由。宿主启动 Sidecar 进程后，从其 **stdout 首行**读取握手信息：

```json
{"schema":1,"host":"127.0.0.1","port":51234,"token":"<url-safe-random>"}
```

- **必须**只绑定 `127.0.0.1`，端口由系统分配（bind 到 `0`）。
- **必须**每次启动生成一个新的高熵会话令牌（≥ 256 bit），所有请求校验 `Authorization: Bearer <token>`，校验失败返回 401 `invalid_session`。令牌比较必须使用常量时间比较。
- 收到 `SIGTERM` 时应优雅停机：将仍在运行的任务置为 `interrupted` 并追加一条 `warning` 事件，而不是留下 `running` 僵尸快照。

| 方法 | 路径 | 对应接口 | 成功状态码 |
| :--- | :--- | :--- | :---: |
| `GET` | `/v1/capabilities` | `capabilities()` | 200 |
| `GET` | `/v1/tasks?limit={n}` | `listTasks()` | 200 |
| `POST` | `/v1/tasks` | `start(request)` | 202 |
| `GET` | `/v1/tasks/{id}` | `status(id)` | 200 |
| `GET` | `/v1/tasks/{id}/events?after={cursor}` | `events(id, cursor)` | 200 |
| `GET` | `/v1/tasks/{id}/artifacts` | `artifacts(id)` | 200 |
| `POST` | `/v1/tasks/{id}/cancel` | `cancel(id)` | 200 |
| `POST` | `/v1/tasks/{id}/retry` | `retry(id)`；请求体 `{"accept_flawed": true}` 即带着停下的那一段继续 | 200 |
| `POST` | `/v1/tasks/{id}/resume` | `resume(id)` | 200 |

**可选路由**（提供本地运行时管理或用户 Key 配置能力的 Provider 需要实现，否则前端相应面板不可用）：

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` / `POST` / `DELETE` | `/v1/runtime/provision[?layer=models]` | 查询 / 安装 / 卸载运行时；`DELETE` 带 `layer=<层>` 时只删那一层，可以是 `models`、`models-moss`、`models-joint`、`screen-text`、`readings`；默认基础层（`tools`、`python`）不能单独删 |
| `POST` | `/v1/runtime/provision/cancel` | 取消安装 |
| `GET` / `DELETE` | `/v1/runtime/provision/unused?engine=<id>[&layers=python,models]` | 「清理未使用的」：查询 / 执行。`engine` 是宿主当前的转写引擎。列出两种：没人用的层版本（既不是当前的、也不是这个版本要的，`reason: "old-version"`），执行时默认就删；当前引擎、纠错包与媒体探测（工具层）都用不到的层（整层，`reason: "unneeded"`），只有在 `layers` 里点名（用户勾选）时才删，点名了不在列的层回 409。查询回报 `{engine, engine_available, needed, busy, items: [{layer, name, path, bytes, reason, blocked}], bytes, layer_bytes, blocked_bytes}`（`bytes` 是默认清理腾出的空间，`layer_bytes` 是可整层删的层合计）；未结束的任务可能用到的层不删（`blocked` 写明原因，旧版本在有任何未结束任务时都不删）。执行时按当时的状态重新算，回报 `{removed, kept, freed}` 及同样的头部；安装在跑时拒绝。不带 `engine` 或引擎不在本 Provider 上时只列旧版本 |
| `GET` / `DELETE` | `/v1/runtime/cache` | 统计 / 清空缓存：未装完的层压缩包与转写引擎的编译缓存 |
| `POST` | `/v1/tasks/cleanup` | 清理已结束任务的文件。请求体 `{"keep": [<task_id>]}` 列出要保留的任务；未结束的任务不动，字幕文档引用的任务只删中间文件，保留云同步要用的产物。回报 `{removed, freed, failed}`（`freed` 为字节数） |
| `GET` | `/v1/settings` | 读取配置快照（**不得**回传密钥明文）；`engineKeys` 另列转写引擎自己的 Key（与 `keys` 同形，只有掩码），不交给 FineSub；`engineOptions` 是存下的引擎选项（`{<引擎>: {<选项>: <值>}}`） |
| `PUT` | `/v1/settings/keys` | 写入用户自持 API Key |
| `PUT` | `/v1/settings/engine-options` | 存一个转写引擎的选项。请求体 `{"engine": "gemini-transcribe", "options": {"paid": true}}`，值为 `null` 即恢复缺省；引擎没有的选项或取值以 `invalid_request` 拒绝 |
| `GET` / `POST` | `/v1/settings/codex-login` | 查询 / 启动、取消纠错用的 Codex 单独登录（`POST` 请求体 `{"action": "login"}`、`"logout"` 或 `"cancel"`）。GPT-6.3 Astra 听音频、看视频要用它，不影响用户自己的 `~/.codex` |

### 9.1 隔离 Worker 的 NDJSON 约定（可选实现范式）

参考实现把真实计算放进独立子进程，父进程只做状态机与持久化。子进程协议：**stdin 一行 TaskRequest JSON，stdout 每行一条事件**。

```jsonc
{"type":"stage","payload":{"stage":"vocal","message":"正在处理"}}
{"type":"progress","payload":{"stage":"aligned","completed":42,"total":100,"unit":"segments","message":"正在识别"}}
{"type":"completed","payload":{"artifacts":{ /* ArtifactManifest */ }}}
```

父进程负责：为事件分配 `cursor`、追加写入 `events.jsonl`、更新 `snapshot.json`、把无法解析的行降级为 `log` 事件（native 库常在 Windows ANSI 代码页输出非 UTF-8 字节，**不得**因解码失败让任务崩溃）。

---

## 10. 安全与资源要求

1. **本地绑定**：Sidecar 只监听 loopback + 随机端口 + 随机会话令牌，禁止监听 `0.0.0.0`。
2. **密钥保护**：用户自持的 LLM API Key 只落在本地独立存储，**严禁**写入事件流、日志、快照或回传前端持久化。`/v1/settings` 只返回「是否已配置」的布尔位。
3. **路径白名单**：`file://` 产物必须落在任务目录内；宿主会拒绝目录穿越与非本机 URI。
4. **远端 Provider 的数据最小化**：如需上传，应只上传完成任务所必需的数据，并在自身文档中明确说明上传内容、留存时长与删除方式。
5. **输入校验**：`task_id`、`video_id` 等参与路径拼接的标识必须限定字符集（如 hex 或 `[A-Za-z0-9_-]`，长度 ≤ 80）后再落盘。
6. **原子写入**：快照与产物清单应先写临时文件再原子重命名，避免宿主读到半截 JSON。
7. **进程监管**：Provider 退出时必须终止自己派生的全部子进程 / 子调用，取消任务时应级联终止对应的计算容器。

---

## 11. 接入步骤

### 11.1 形态 A（进程内）

1. 在 [`desktop/frontend/src/providers/types.ts`](../desktop/frontend/src/providers/types.ts) 的 `ProviderID` 联合类型中加入新的 Provider ID。
   > v1 的 `ProviderID` 是封闭联合（当前为 `"local" | "cloud"`），新增 Provider 需要改动此处，这是有意为之的编译期约束。
2. 新建 `desktop/frontend/src/providers/myProvider.ts`，实现 `ExecutionProvider`，并在每个返回体上做 `schema` / `provider` 强校验（参照 [`localProvider.ts`](../desktop/frontend/src/providers/localProvider.ts)）。
3. 在 [`desktop/frontend/src/app/App.tsx`](../desktop/frontend/src/app/App.tsx) 中实例化，并为其创建一个 `PipelineController`。
4. 若需要共享注册表，用 `ProviderRegistry.register(id, provider)` 注册后再 `get(id)` 取用。
5. 在 [`defaultRequest.ts`](../desktop/frontend/src/home/defaultRequest.ts) 中补一个该 Provider 的默认 `TaskRequest` 构造函数。

### 11.2 形态 B（Sidecar）

1. 实现第 9 节的 HTTP 路由与 stdout 握手协议（参照 [`src/nonoka_x/sidecar.py`](../src/nonoka_x/sidecar.py) 与 [`src/nonoka_x/local_provider.py`](../src/nonoka_x/local_provider.py)）。
2. 在 Go 后端新增一个 service，负责进程生命周期、令牌注入与 JSON 转发（参照 [`desktop/internal/provider/service.go`](../desktop/internal/provider/service.go)）。
3. 通过 Wails bindings 暴露方法，再在前端包一层形态 A 的薄适配器。

---

## 12. 一致性检查清单

实现完成后，逐条自检：

**契约层**
- [ ] 所有返回体带 `schema: 1`，`provider` 字段与自身 ID 一致
- [ ] `capabilities()` 六个 `features` 位齐全，`runtime.ready=false` 时 `issues` 非空
- [ ] 声明为 `false` 的能力，在收到对应请求时显式报错而非静默降级
- [ ] `TaskRequest` 全字段校验：`schema` / `provider` / `source.kind` / `target` / `device` / 各枚举值

**状态机**
- [ ] 六种 `state` 全部可达且语义正确；`failed` 必带 `error`
- [ ] `cancel()` 对终态任务幂等返回快照，不报错
- [ ] `retry()` 只接受 `failed` / `cancelled`，`resume()` 只接受 `interrupted`，否则 409 `invalid_state`
- [ ] 进程重启后遗留的 `running` 任务被识别为 `interrupted`
- [ ] `retry` / `resume` 复用断点，不从零重跑

**事件流**
- [ ] `cursor` 单任务内从 1 起严格递增，无重复无回退
- [ ] `events(id, after)` 只返回 `cursor > after`，升序，空页时 `next_cursor === after`
- [ ] 事件持久化，支持从 `after=0` 完整补读
- [ ] `stage` / `progress` 事件与 `TaskSnapshot.stage` / `progress` 保持同步
- [ ] 非 UTF-8 / 非 JSON 的子进程输出被降级为 `log`，不导致任务失败

**产物**
- [ ] `completed` 时 `artifacts()` 立即可用，否则返回 409 `artifacts_not_ready`
- [ ] 清单至少有 `correction_json` 或 `transcript_json`，两者都按第 7 节的规则合法
- [ ] 跑过纠错的任务都有 `correction_json`，或在清单顶层给出 `projection_error`
- [ ] `sha256` / `bytes` 真实

**安全**
- [ ] Sidecar 只绑 `127.0.0.1`，令牌随机且常量时间比较
- [ ] API Key 不出现在任何事件、日志、快照中
- [ ] 产物路径落在任务目录内，标识符字符集受限
- [ ] 退出时子进程全部回收，取消时级联终止

---

## 13. 版本演进规则

- `adapter_schema` 与 `artifact_schema` 独立演进：前者约束任务协议，后者约束产物格式。
- **v1 内只允许新增可选字段**。任何字段的删除、重命名或枚举收窄都必须提升对应 schema 版本。
- 新增 `features` 位时默认视为 `false`，老 Provider 无需改动即可继续工作。
- 宿主在适配层对 `schema` 做强校验：版本不匹配时直接拒绝该 Provider，而不是尝试兼容执行。

---

## 14. 文字识别附加任务（Local Provider 扩展）

Local Provider 额外提供两个仅限本机执行的文字识别任务目标（不上云、不走语音转写投影，详见 [screen-text.md](screen-text.md)）：

| `target` | `TaskSnapshot.kind` | 用途 | 产物 |
| :--- | :--- | :--- | :--- |
| `screen-text` | `"screen-text"` | 调用 `flowocr` 识别视频文字，经纠错包 `llm.complete` 翻译（附 ±15s 默认轨语音上下文）；非试跑任务结束时通过 `DocumentStore.replace_generated_tracks` 追加为 `ocr*` 轨道（不触碰默认轨、用户轨与 `artifacts.json`） | `ocr_json`（`ocr.json`）、`screen_text_json`（`screen_text.json`） |
| `screen-text-inpaint` | `"screen-text-inpaint"` | 按源时间轴底板 ASS 调用 FlowOCR LaMa 抹除画面原字，生成恒定帧率、保留色彩信息的无音轨中间成片，供 Go 端执行最终压制 | `cleaned_mp4`（`cleaned.mp4`） |

### 14.1 并发与插件限制

- `screen-text` 与 `screen-text-inpaint` 共用单槽互斥锁，已有任一任务在跑时返回 `409 screen_text_busy`。可与语音转写任务并行。
- 桌面端插件宿主（`engine.run`）禁止发起 `screen-text` 与 `screen-text-inpaint` 目标。

### 14.2 产物格式（`ocr.json` / `screen_text.json`，schema 1）

```jsonc
{
  "schema": 1,
  "engine": { "id": "flowocr", "version": "1.3.0", "commit": "5f87267" },
  "video": { "w": 1920, "h": 1080, "fps": 60.0, "duration": 120.0 },
  "range": { "start": 0.0, "end": 120.0 },
  "regions": [
    { "id": "r00", "label": "misc", "name": "文字识别", "box": [0.1, 0.1, 0.4, 0.2], "skip": false }
  ],
  "cues": [
    {
      "id": "c0001", "region": "r00", "t0": 1.0, "t1": 3.0,
      "lines": [{ "text": "タイトル", "box": [0.1, 0.1, 0.4, 0.18], "conf": 0.96 }],
      "box": [0.1, 0.1, 0.4, 0.18], "an": 8, "fs": 0.05, "fill": "#1A1A1A",
      "matched": null, "zh": "标题"
    }
  ]
}
```

- 竖排的列在 `lines[]` 里多一个 `"vertical": true`；`fs` 是字号占画面高的比例，横排取行高，竖排取列宽。
- 坐标一律归一化到 `0..1`，与 `PlayRes` 无关；`screen_text.json` 在 `ocr.json` 基础上补入每个 cue 的 `zh` 译文与本次运行的 `options`。

### 14.3 Sidecar 附加 HTTP 路由

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /v1/screen-text/check?device=auto` | 检查平台、`screen-text` 层、驱动（≥ R580）、显存、NVDEC 与模型/派生图标记，返回 `{ready, issues, warnings, busy, check}` |
| `GET /v1/screen-text/result?task=<id>` | 读取已完成的 `screen-text` 任务将追加的轨道数组（供 1 分钟试跑临时预览） |
| `GET /v1/screen-text/gametext` | 列出已导入 `<数据目录>/engines/flowocr/gametext/` 的 `gtd-bundle/1` 游戏剧本包 |
| `POST /v1/screen-text/gametext` | 校验并复制本机 `.zip` 游戏剧本包进 `gametext/` 目录，同游戏旧包自动替换 |
