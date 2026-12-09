# 云 API 免费额度获取与配置教程

在 Nonoka 的 **设置 → 转写引擎** 中，除了本机引擎与 Nonoka Cloud 外，还内置了三款可直接调用第三方**云 API** 的语音转写引擎。它们都不需要本机独立显卡，也无需下载庞大的本地模型，只要配置对应的免费 API Key 即可使用。

---

## 三款云 API 免费额度一览

| 引擎名称 | 对应配置项 | 获取渠道 | 免费额度 | 刷新周期 | 特点与建议 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Gemini 3.5 Transcribe** | `Gemini 免费池` | [Google AI Studio](https://aistudio.google.com/) | 按日免费调用额度 | 每日刷新（太平洋时间 00:00，即北京时间 15:00/16:00） | 无需绑卡；同时还可用于 LLM 纠错与翻译；支持最多 2 个 Key 轮换 |
| **MOSS Pro** | `MOSS Pro 池` | [MOSS 创作平台](https://create.moss.cn/) / [开放平台](https://platform.moss.cn/app/api-keys) | 每日登录领 50 积分（约 1.2 小时/天） | 每日刷新（北京时间 00:00） | 国内直连无需代理；支持最多 3 个 Key 轮换 |
| **MAI-Transcribe-2.5** | `Vercel AI Gateway（语音转写）` | [Vercel AI Gateway](https://vercel.com/dashboard) | 每月 \$5 免费额度（约 \$0.10/小时，折合约 50 小时/月） | 每月刷新 | 额度充裕、带词级时间戳与说话人区分；可能需要绑卡验证账号 |

> [!TIP]
> **音频上传与缓存说明**：云 API 引擎会将音频上传至对应服务商进行识别。Nonoka 会把每次接口返回的原始结果缓存在本地任务目录中，**重跑同一任务不会重复消耗额度**。

---

## 一、Gemini 免费池（Google AI Studio）

配置 **Gemini 免费池** 后，不仅可以使用 **Gemini 3.5 Transcribe** 进行云端转写，还可以同时用于字幕的 **LLM 纠错、翻译与 Gemma 搜索**。

### 前置条件
- 一个 Google 账号
- 可正常访问 Google AI Studio 的网络环境

### 获取步骤

1. **登录 Google AI Studio**
   打开 [Google AI Studio](https://aistudio.google.com/)，使用你的 Google 账号登录。首次登录时按提示同意服务条款即可。

2. **进入「API 密钥」页面并创建密钥**
   - 在左侧导航栏点击 **API 密钥**（或直接访问 [aistudio.google.com/apikey](https://aistudio.google.com/apikey)）。
   - 点击右上角的 **创建 API 密钥**，按提示选择或新建一个项目即可。
   - 创建完成后，确认列表中该密钥的结算层级为 **免费层级**（**不要点击「设置结算信息」**，保持免费层级即可免绑卡使用）。

   ![Google AI Studio API 密钥页面与创建按钮](assets/cloud-api-guide/gemini-api-keys.png)

3. **复制 API 密钥**
   点击生成的密钥进入 **API 密钥详细信息** 弹窗（或直接在列表中点击复制图标），点击红框中的 **API 密钥** 右侧复制按钮或右下角 **复制密钥**，获取以 `AIzaSy...` 开头的密钥字符串。

   ![API 密钥详细信息弹窗与复制密钥](assets/cloud-api-guide/gemini-key-detail.jpg)

4. **填入 Nonoka 设置（转写 + 纠错翻译两处通用）**
   - **方式 A（在转写引擎中配置）**：打开 Nonoka，进入 **设置 → 转写引擎**，找到 **Gemini 3.5 Transcribe**，点击右侧的 **配置 Key**，将密钥粘贴到 **Gemini 免费池** 输入框中并点击 **保存**。

   ![Nonoka 设置页中「Gemini 3.5 Transcribe · 凭据配置」弹窗](assets/cloud-api-guide/nonoka-gemini-modal.jpg)

   - **方式 B（在纠错与翻译中配置/选用）**：向下滚动到 **纠错与翻译** 区域，将 **全局模型** 设为 `Gemini`（如 `3.8 Flash · gemini/gemini-3.8-flash`），**档位** 选择 `免费池`。这里与上方的 **Gemini 免费池** 共用同一份密钥，只需填写一次即可同时生效；点击右下角 **保存** 后还可点 **测试** 验证连通性。

   ![Nonoka 设置页「纠错与翻译」选择 Gemini 免费池](assets/cloud-api-guide/nonoka-gemini-correction.jpg)

> [!NOTE]
> - **额度稳定性提示**：Google 免费池经常容易出现额度耗尽或高峰期无可用资源的情况，适合轻量体验或临时应急；如果有**长期、稳定的使用需求**，建议绑定结算账号并使用 **付费池**（在「纠错与翻译」中将档位切换为付费池并填入付费 Key）。
> - **多 Key 轮换**：如果你有多个 Google 账号的免费 Key，可以用英文逗号 `,` 隔开一起填入（例如 `AIzaSy...1,AIzaSy...2`），也可以加上备注名（如 `主号:AIzaSy...1,小号:AIzaSy...2`）。`Gemini 3.5 Transcribe` 最多按顺序使用前 **2 个** Key，前一个当天额度用尽后会自动切换到下一个。
> - **数据隐私提示**：Google AI Studio 免费层数据可能被 Google 用于改进模型，请勿用于高度涉密内容。

---

## 二、MOSS Pro（每日登录领 50 积分）

MOSS Pro 国内网络可直接访问，适合中文、日文等多语种场景，支持说话人区分。

### 前置条件
- 一个 MOSS 账号（手机号/邮箱注册即可）

### 获取步骤

1. **登录 MOSS Create 注册并领取积分**
   打开 [https://create.moss.cn/](https://create.moss.cn/)，点击右上角 **登录**（或弹窗中的 **立即登录领取**）注册并登录账号：
   - **新用户注册**：即送 **50 积分**（30 天内有效）。
   - **每日登录**：每天登录可领 **50 积分**（当日内有效，约合每日 1.2 小时语音转写时长）。

   ![MOSS Create 登录领积分](assets/cloud-api-guide/moss-create-login.png)

2. **创建 API Key**
   - 前往 MOSS 开放平台：[https://platform.moss.cn/app/api-keys](https://platform.moss.cn/app/api-keys)，使用刚才的账号登录。
   - 在左侧 **配置 → API 与 MCP → API Key** 页面，点击右侧的 **+ 创建 API Key**（右上角可看到当前可用积分，例如 `50.00`）。
   - 在弹窗中输入 **API key 名称**（例如 `nonoka`），**权限范围**保持默认的「全部 API（可调用当前账户所有可用的 API）」，点击 **确认**。
   - 生成后会得到一串以 `sk-` 开头的密钥，**请立即复制保存**（完整密钥只在创建时展示一次）。

   ![MOSS API 创建 API Key 弹窗](assets/cloud-api-guide/moss-create-api-key.png)

3. **填入 Nonoka 设置**
   - 在 Nonoka 中进入 **设置 → 转写引擎**。
   - 找到 **MOSS Pro**，点击右侧的 **配置 Key**。
   - 将复制的密钥粘贴到 **MOSS Pro 池** 输入框中，点击 **保存**。

> [!TIP]
> - **多 Key 轮换**：`MOSS Pro 池` 同样支持用英文逗号 `,` 填入多个账号的 Key，最多按顺序使用前 **3 个** Key。每天北京时间 00:00 刷新额度。
> - **付费余额提醒**：如果池中最后一个 Key 对应账号里有预充值余额，免费额度用完后可能会继续消耗账户余额；仅想白嫖免费额度的用户保持账户余额为 0 即可，额度用尽会自动停止。

---

## 三、MAI-Transcribe-2.5（Vercel AI Gateway 每月 \$5 免费额度）

**MAI-Transcribe-2.5** 是微软推出的高精度语音转写模型，支持词级时间戳与说话人区分。在 Nonoka 中，只要配置了 **Vercel AI Gateway** 的 Key，就会优先走 Vercel 渠道调用该模型。

按照约 **\$0.10 / 小时** 的费率计算，Vercel 每月赠送的 **\$5 免费额度** 足够转写约 **50 小时** 的音视频，非常适合中重度用户。

### 前置条件
- 一个 Vercel 账号（可用 GitHub / Google / 邮箱注册）
- 部分账号在首次使用 AI Gateway 免费额度时，Vercel 可能会要求绑定信用卡/借记卡进行防滥用验证（不购买付费额度包则不会扣费）

### 获取步骤

1. **登录 Vercel 并开启免费 AI Gateway 额度**
   - 访问 [Vercel Dashboard](https://vercel.com/dashboard) 登录（免费 Hobby 计划即可），在导航中进入 **AI Gateway**（首次进入会看到 **Get Started with AI Gateway** 引导页，也可以在左侧点击 **Quick Start**）。
   - 在第 2 步 **Buy Paid AI Gateway Credit** 卡片中，点击右侧的 **Use Free AI Gateway Credit** 领取每月 **\$5 免费额度**。
   - 按提示完成银行卡/信用卡验证（页面明确说明 `Card verification is required, but your card won't be charged`——仅用于验证，不会扣费）。

   ![Vercel AI Gateway Quick Start 启用免费额度](assets/cloud-api-guide/vercel-ai-gateway-quickstart.jpg)

2. **创建 API Key**
   - 在 **Quick Start** 页第 1 步直接点 **Create a New Key**，或从左侧菜单进入 **AI Gateway → API Keys**，点击右上角的 **Create API Key**。
   - 为密钥命名（例如 `nonoka-stt`），确认生成后**立即复制保存**（密钥只在创建时展示一次）。
   - *（可选）* 也可以在左侧 **Budgets & Spend** 中查看用量或设置预算上限。

   ![Vercel AI Gateway API Keys 创建密钥](assets/cloud-api-guide/vercel-ai-gateway-api-keys.png)

3. **填入 Nonoka 设置**
   - 打开 Nonoka，进入 **设置 → 转写引擎**。
   - 找到 **MAI-Transcribe-2.5**，点击右侧的 **配置 Key**。
   - 在弹窗中，找到第一项 **Vercel AI Gateway（语音转写）**，粘贴刚复制的 `vck_...` 密钥，点击 **保存**。
   - 其余两项（OpenRouter、Azure Speech）留空即可，Nonoka 会自动优先走 Vercel 线路。

   ![Nonoka 设置页「MAI-Transcribe-2.5 · 凭据配置」弹窗](assets/cloud-api-guide/nonoka-mai2-modal.jpg)

> [!WARNING]
> **关于 Vercel 验证与扣费的注意事项**：
> - 如果调用时提示 `403 customer_verification_required`，说明 Vercel 需要你在账号 Billing 页面绑定一张支付卡以完成真人验证，验证后即可使用每月 \$5 免费额度。
> - **请勿主动购买 AI Gateway 付费额度包（Credits）**——一旦购买付费额度，账号会转为付费层级，不再享有每月 \$5 的免费额度；不买付费包时，免费额度用完会直接返回 `402` 停止调用，不会偷偷扣费。

---

## 常见问题（FAQ）

1. **配置完 Key 后，引擎还是点不了？**
   - 确认点击了弹窗右下角的 **保存** 按钮，且引擎右侧状态已变为 **已就绪**。
   - 云 API 引擎仍需要基础媒体工具（`ffmpeg` / `ffprobe`），若提示缺少工具层，请先在设置页下方的 **运行环境** 中完成初始化。

2. **多个 Key 怎么填？**
   - 在 **Gemini 免费池** 和 **MOSS Pro 池** 的输入框中，直接用英文逗号 `,` 分隔多个 Key 即可：
     - 纯 Key 写法：`key1,key2`
     - 带备注写法：`账号A:key1,账号B:key2`
   - 注意：输入框每次保存会**覆盖**原有内容，新增 Key 时请将旧 Key 和新 Key 一起填入。

3. **三个引擎怎么选？**
   - **追求省事、国内直连**：优先用 **MOSS Pro**，每天登录一下就有约 1.2 小时免费额度。
   - **长视频多、需要高准确度与词级时间戳**：优先配置 **MAI-Transcribe-2.5（Vercel 渠道）**，每月 50 小时左右非常宽裕。
   - **想顺便解决 LLM 纠错和翻译**：一定把 **Gemini 免费池** 配上，一鱼两吃。
