# 交接：LLM 推理强度（`fix/llm-reasoning-effort`）

2026-12-14。给在另一台电脑上接着做的人看，待办做完后可以删掉本文件。

**现状**：代码已提交到 `fix/llm-reasoning-effort`（`8b58eca`），没有开 PR。时间轴放错行已修，质量闸门已在 Windows 上核对。剩两件事：重录质量闸门基线（等批准）、用真实 API 验证。

## 1. 起因

用 `muse-ember-1.1` 跑 FineSub Pass 3（最终校对）时，进度反复停在 94%。每个窗口等 6–7 分钟，返回 HTTP 200，有 63,998 个推理 token 和 2 个可见 token，回复为空。

1. 型号表里没有这个模型，它被当成未知模型：输出上限 64,000，`thinking = "false"`。
2. `"false"` 只表示**不发送推理强度**，并不会关闭思考。Ember 始终思考，不发时按自己的默认档 `max` 运行。
3. 思考计入输出额度，63,998 + 2 正好用光 64,000，没有余量写答案。
4. Pass 3 收到空回复后原样重试，所以一直卡住。

FineSub 对没写 `thinking` 的型号默认按“支持”处理。我们生成的配置总是显式写出这一项，所以它的默认值不起作用。

## 2. 已经改了什么

| 改动 | 位置 |
|---|---|
| 登记 Muse Ember、Sonnet 5.5、Haiku 5.5、Fable 5 系 | `src/nonoka_x/model_specs.py` |
| 未知模型默认也发送推理强度 | 同上，`UNKNOWN_MODEL_SPEC` |
| 端点回 400 / 422 时去掉推理强度重发一次，成功后在本进程内记住 | `engines/finesub-correct/adapter/finesub_correct/reasoning_effort.py` |
| 新增 `context_window`（输入输出共用的总额度）并写进生成的配置 | `model_specs.py`、`settings.py` |
| GPT、Claude、DeepSeek 与 FineSub 0.7.3 对齐 | `model_specs.py` |

上锁的 FineSub 源码（`engines/*/src/`）没有动，质量锁测试通过。

### 型号取值

三个词依次对应引擎的高 / 中 / 低档。纠错在 quality 难度下用中档，在 efficiency 难度下用低档。

| 型号 | 推理强度 | 输出上限 |
|---|---|---|
| Sonnet 5.5 | `high, high, medium` | 128,000 |
| Sonnet 5 | 原样发送 | 65,536 → 128,000 |
| Haiku 5.5 | `xhigh, high, medium` | 128,000 |
| Opus 5 系 | `xhigh, high, low` | 65,536 → 128,000 |
| Fable 5 系 | 原样发送 | 128,000 |
| GPT-6 Luna | `xhigh, high, medium` | 128,000（未变） |
| GPT-6.1 Terra、GPT-6.2 Sol | `high, high, low` | 128,000（未变） |
| DeepSeek V4 系 | `high, low, low` | 384,000 → 256,000 |
| Muse Ember | 原样发送 | 131,072 |

几个不明显的取舍：

- **Ember 的上限是故意少报的**，真实值是 524,288。引擎按“180 秒 + 上限 ÷ 25”计算单次调用的硬超时，照实填的话，一次卡死要等近 6 小时。
- **Sonnet 5.5 不能用 `medium`**：FineSub 实测直连 API 时首答不思考，说话人准确率约六成，`high` 约九成五。
- **GPT 没有照抄上游的 272,000 上下文**：那是 Codex CLI 的限制，API 仍是 1,050,000。
- **上游没有 Fable 和 Ember 的配置**：Fable 按 Anthropic 官方资料填写。Ember 的 1M / 512K 来自 Meta；“默认 `max`、不能关闭”只有第三方网关 EmpirioLabs 的文档写明。

`tests/test_settings.py` 的 `test_models_finesub_also_packages_follow_its_rows` 会把型号表和打包的 FineSub 目录比对，以后同步上游时有出入会报错。

## 3. 待办

### 3.1 修时间轴放错行（已完成）

- **现象**：导入时间轴后，一句 0.1–1.8 秒的话应放进第一行（0–1 秒），结果进了第二行（1–2 秒）。只影响没有逐词时间、且没有经过 LLM 纠错的结果。
- **原因**：选行之前，`close_raw_gaps` 先把句尾拉长到了 2.0 秒。
- **改法**：导入了 `empty` 或 `ja` 时间轴时，`_project_manifest` 传 `close_gaps=False`，按拉长前的时间选行。没有时间轴时照旧补齐短空隙。

### 3.2 重录质量闸门基线（等批准）

按 `docs/engine.md` 第 1 节，重录需要用户明确批准，并单独提交。**目前没有重录。**

在 Windows 上跑过 `python scripts/quality_gate.py --full`：质量锁、运行时锁、28 个调用场景通过，下面三项与基线不同。逐行核对过，差异都来自推理强度的改动：

| 基线 | 实际差异 |
|---|---|
| `environment` | 三个未知模型 `thinking` 由 `false` 变 `true`；GPT-6.1 Terra 变为 `["high", "high", "low"]`，并多出 `context_window = 1050000` |
| `replay`（10 个全变） | 30 个请求的 `thinking_level` 从空变为有值，`thinking_budget` 从 0 变为 13107 / 26214 / 39321 |
| `knowledge`（7 个变 3 个） | 18 个请求同上；另有 `thinking_levels` 从 `null` 变为三档，`routing_identity_digest` 随之改变 |

`thinking_budget` 是引擎按档位算出来的（65,536 的 20% / 40% / 60%），不是另外的改动。提示词、请求数量和输出文件都没有变。

批准后重录：

```bash
python scripts/quality_gate.py --record environment
python scripts/quality_gate.py --record replay
python scripts/quality_gate.py --record knowledge
```

`replay` 里有 5 个真实样本的基线在 `test_data/`，不进仓库，只能在有这些文件的电脑上重录。

### 3.3 用真实 API 验证

目前只用本地模拟端点验证过请求内容和回退，没有调用过真实模型。

- **Muse Ember 1.1**：Pass 3 能否走完，推理 token 是否明显低于输出上限。
- **DeepSeek**：quality 难度的纠错从 `high` 降到 `low`，应该更快更省，需要抽查质量。
- **GPT-6.1 Terra**：它是 Nonoka Cloud 的默认模型，quality 难度的纠错从 `medium` 升到 `high`，留意耗时和中转端费用。
- **Claude 5 系**：输出上限翻倍后，单次调用的硬超时也从约 47 分钟变为约 88 分钟。

## 4. 测试现状

在 Mac 上全量测试有 40 项失败、8 项报错，约 960 项通过。改动前是 39 项失败、8 项报错，**唯一新增的是 3.2 的 `environment` 基线**。

在 Mac 上要比较改动前后的失败清单，不要以全绿为准。已查明的原因：

- 测试用到 Windows 专用的 `_winapi`、`C:\Windows\System32\tar.exe`、`USERPROFILE` 和 `TEMP`。
- 调用基线按 CRLF 换行计算哈希，Mac 写出的是 LF。
- 回放测试会禁掉 socket，而知识库进程在 Mac 上正是用 Unix socket 通信。
- Mac 的临时目录 `/var` 实际指向 `/private/var`，还会多出 `LC_CTYPE` 等环境变量。

还没查清的：

- `test_token_counter_policy.py` 有 1–2 项只在全量运行时失败，单独跑都通过。
- Codex 和 agy 路径查找的 2 项，以及知识库隔离的 `test_the_halves_open_nothing_of_the_base`。

CI 没有跑全量测试，只在 Windows 上跑三个测试文件、在 Linux 上跑质量锁，所以 CI 通过不代表上面这些没问题。
