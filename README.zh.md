<p align="center">
  <img src="icon.svg" width="104" height="104" alt="Native Billion Context 标志">
</p>

<h1 align="center">dsh-native-billion-context</h1>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <strong>面向 DeepSeek Harness 的原生上下文折叠</strong> — <em>折叠历史，留住线索。</em>
</p>

<p align="center">
  在 DSH 进程内实现的 <code>ctx.compaction</code> 后端：没有 HTTP 代理、不改写请求，也没有格式专用抽取。折叠后的对话保持持久、可检索、可安全分叉，并保留多模态内容。
</p>

<p align="center">
  <img alt="version 0.3.6" src="https://img.shields.io/badge/version-v0.3.6-0f766e">
  <img alt="license MIT" src="https://img.shields.io/badge/license-MIT-0f766e">
  <img alt="DeepSeek Harness 0.3 tested" src="https://img.shields.io/badge/DSH-0.3.0%20tested-0b4653">
  <img alt="Node 20 or newer" src="https://img.shields.io/badge/Node-%E2%89%A520-123b48">
</p>

<p align="center">
  <code>dsh plugin --profile web add github:sukirk/dsh-native-billion-context</code>
</p>

<p align="center">
  DeepSeek Harness 0.3 · Web / CLI / ACP profile · 100% 进程内
</p>

---

> **上下文折叠一览：** 在 10M 字符 / 100 探针 1A 基准上，最新实测版本（0.3.6）**100/100**，总 tokens **24.84M**、加权成本 **15.77M**、峰值上下文 **231.9k**。相对 0.3.5，总 tokens 降低 **3.28%**，但缓存读减少使加权成本上升 **2.61%**；相对 0.3.4，总 tokens 与加权成本基本持平。在历史 DSH 0.2.3 协议下，0.3.3 与上游 `billion-context` 0.1.219 同为 **100/100**，0.3.3 总 tokens 降低 **55.8%**、峰值上下文降低 **49.3%**、缓存读降低 **74.5%**。原始消息仍留在追加式会话日志中，可通过 `decompress`、`search_context` 与 `grep_context` 找回。

它是 [billion-context](https://github.com/ranxianglei/billion-context) 的原生对应实现；压缩内核使用 [acp-kernel](https://github.com/ranxianglei/acp-kernel)。

## 为什么

长时间运行的 agent 会话会不断累积历史，最终每一次请求都要为它付费：输入 token 增长、延迟上升、缓存行为也变得更难预测。折叠上下文可以解决窗口限制，但简单粗暴的摘要会丢失细节、破坏重放，或者活在宿主之外，导致分叉和多模态语义看不到它。

`billion-context` 已经证明，模型驱动的压缩循环可以让长会话保持低成本；但它是非DSH原生插件，它在分叉（包括缓存复用）和多模态方面存在无法解决的缺陷。本插件是DSH原生的实现，并且做了一定的优化：

- **天生原生**：一次折叠就是宿主会话日志里普通的 `compaction/*` 事件序列加一条替换消息。恢复、分叉、重放和 Web UI 自然都能理解它。
- **可恢复，而非销毁**：追加式日志保留原文。可以用宿主的表层序列号搜索、计数、分页或找回它。
- **有界，而非碰运气**：建议性 nudge 之后，还有预算达到 90% 时的确定性检查点，模型即使忽略 nudge，请求体积也不会无限增长。
- **分叉安全、多模态安全**：被折叠的图片和文件块按附件引用随检查点保存；在早边界分叉时，安全的父检查点会被物化进子会话。
- **没有 sidecar**：不需要代理进程、端口、HTTP 改写或格式专用适配器。它就是同一 DSH 进程里的一个 `ctx.compaction` 后端。

## 工作原理

![架构图](docs/ARCHITECTURE.zh.svg)

一次折叠写入宿主标准的压缩信封：

```text
compaction/start
compaction/summary        （摘要 + 块账本；rawOutput 携带账本）
user/message              （surfaceOp: replace startSeq..endSeq；source: compact-checkpoint）
compaction/end
```

原始事件从不删除。模型可见的表层是追加式日志上的一份派生折叠，这带来四个性质：

- **恢复**：从日志重建出同一份可见表层。
- **分叉**：重放压缩事件和替换节点。分叉点早于父会话最后一次检查点时，引擎会从继承的原始前缀中把安全的 `range-only` 父块物化到子会话；`conversation` 作用域的块绝不会跨早边界物化。
- **多模态**：折叠区间里的图片和文件块按附件引用复制进替换检查点，早边界分叉物化时也一样。多个图片/文件按附件 id 去重。纯文本模型路由拿到宿主生成的占位投影；多模态路由可在读取时解析引用。
- **手动压缩**：当本引擎是活动的压缩后端时，`/compact` 选择一个 VCC 风格的保留尾段（最近一个完整轮次、工具调用/结果成对、不折系统头），从原文编译出带序列号指针的视图。细节仍可通过 `decompress` / `search_context` 找回。Web 预设的注意事项见[安装](#安装)。

### 选择与压力控制

压缩由模型驱动：模型用 `compress` 提交一个或多个互不重叠的可见区间、紧凑且自包含的摘要，以及必填的 `facts` 字段。引擎校验区间，把 `facts` 追加为末尾的 `FACTS:` 段，然后把折叠作为宿主事件提交；它不会发起第二次摘要模型调用。摘要保留精确标识符与引用，但不预设内容领域。

- 选择区间时不会切断工具调用/结果对，不会折叠系统头，并会保护当前一份被注入的指令文件——折叠它会让宿主下一步重新注入。
- 压力控制在硬保护之前都是建议性的：预算 45% 开始提示，75% 出现超预算 nudge，95% 出现紧急 nudge。普通与紧急 nudge 共享同一预算：每个用户轮次最多注入三条，普通 nudge 至多一条，且相邻两次注入至少间隔两个 step。
- 达到配置预算的 90% 时，`autoFold` 会自行编译并写入确定性检查点——不调用模型——所以即使模型忽略建议性 nudge，长会话也能留在固定预算内。
- 对提供方确认的上下文溢出，最多允许 `maxOverflowRetries` 次引擎侧重试恢复，之后保留原始错误。

引擎使用宿主 token meter 的口径记录 `shadowedTokenCount`，避免在 CJK 较多的会话里高估扣减。上下文溢出恢复受 `maxOverflowRetries` 限制，是 `autoFold` 之外唯一的自动、无模型折叠路径。

### 折叠的代数：tier 与 bN 边界

折叠不是把旧摘要再摘要成一段更大的文本，而是在块账本里新增一个有向节点。每个块（下文记作 `bN`）记录 `tier`、`parentBlockIds`、`shadowedSeqs`、`trigger`、`batchId` 与可选 `anchor`；当前 `surface` 只是“活跃根块 + 未折原始消息”的投影，日志和账本保留所有旧块与原文。

- **`tier` 是血统高度，不是折叠次数。** `child = min(max(parent tier) + 1, 3)`：没有父块是 tier 1；吃到一个 tier 1 块是 tier 2；父块最高 tier ≥ 2 是 tier 3；tier 3 再折仍是 tier 3（封顶）。因此同一段历史可以经过多次折叠而标签不变。例如 `b10` 吃原始消息是 tier 1，`b20` 吃 `b10 + b11` 是 tier 2，`b30` 再吃 `b20 + b21` 是 tier 3，`b31` 再吃 `b30` 仍是 tier 3。
- **重复折叠必须指向活跃检查点。** 旧 raw seq 区间已经被遮蔽，再用它 `compress` 会返回 `0 blocks`（`AlreadyCompressedRange`），原文仍可通过 `decompress` 找回；普通 seq 区间跨过活跃检查点会被拒绝；已失活的 `bN` 报 not active。正确入口是用当前活跃的 `bN` 作为 `startSeq` / `endSeq`，或跨多个活跃 `bN` 一次折叠，新块 tier 由其中最高父块决定。
- **rollup 是指针索引，不是嵌套摘要。** 当活跃平铺检查点堆积到 10 个且压力达到 85%，或在 90% 压力下找不到可折原始区间但至少有 4 个可折检查点时，`autoFold` 会把最多 8 个最旧检查点卷成一个平铺指针块（`MAX_ROLLUP_BATCH = 8`）。子块的 `summary` 和原文都不写入父块正文，只留一行指针；需要细节时仍走 `decompress` / `search_context`。这样 surface 不会被嵌套摘要层层撑大：平铺检查点达到 10 个就触发 rollup，而 rollup 只增加指针行。
- **sticky anchor 把语义状态提上去。** 模型可给每个块写一行（约 200–300 tokens）`anchor`；若省略，引擎会继承父块 anchor 或从摘要中确定性提取。rollup 吸收子块时把每个子块的 anchor 提到父块（每子块上限 800 字符，约 200 tokens），使 outcome、未决项和精确标识符在摘要正文离开 surface 后仍可见。

### 关键设计取舍

- **模型负责语义，引擎负责结构。** 语义折叠由模型决定断点并写 `summary`、必填 `facts` 和可选 `anchor`；引擎只做范围校验、tier 计算、事件事务与指针化。`autoFold`、rollup 和 `/compact` 共用同一账本与表层替换入口，但不调用第二次模型；结构折叠与语义摘要可以叠加，而不争抢“谁是真相”。
- **日志无损，surface 有界。** 每次折叠都写标准 `compaction/*` 事件；原始事件、旧摘要、FACTS 和媒体引用都在日志里。`surface` 只投影活跃根块和未折尾部；检索索引覆盖所有未退役块（包括 inactive 块）与展开后的原始消息，而当前可见但尚未折叠的 raw 不在索引里，因为它们本来就在上下文中。`search_context` 查摘要和原文，`grep_context` 只扫被遮蔽原文的精确匹配。
- **压力控制有两层，计费口径跟随宿主。** 45% / 75% / 95% 三档 nudge 是建议性的；同一用户轮次最多注入 3 条、普通至多 1 条、相邻至少间隔 2 个 step，host 与 preset 在同一 step 只保留一条。90% 的 `autoFold` 是确定性兜底，不依赖模型配合。`shadowedTokenCount` 使用宿主 token meter 口径，避免在 CJK 会话中虚报节省。
- **临时引用不离开当前视图。** 每次 nudge 的可压缩区间与工具返回的 `Surface` 都以当前活跃块为准，模型不会拿到已经失活的 `mNNNNN` 区间。只剩旧块时，要么用活跃 `bN`，要么得到带改道提示的 0-block 结果，而不是静默成功。0.3.6 的 1A 审计为 6/6 次成功 `compress`、0 次 no-op、0 个 m 引用泄漏。

## 特性

- **宿主原生、持久化**：折叠结果是宿主事件，而不是进程外的请求改写。恢复会话和分叉会重放同一份折叠后的可见内容。
- **`/compact` 可用**：引擎实现了 `compactNow`；当本引擎是当前活动的压缩后端（CLI/TUI/headless，或在某个 Web 预设中挂载本引擎）时，手动 `/compact` 会生成确定性的、带序列号指针的检查点。
- **确定性自动折叠**：当上下文达到配置预算的 90% 时，引擎用编译出的检查点折叠最旧的可折叠区间（不调用模型）。
- **为长历史设计的检索**：段落级搜索、折叠消息导航索引、定向 `decompress({ seq, query })`、精确计数 `grep_context`，以及供宿主文件工具使用的 `toFile` 导出。
- **分叉安全、多模态安全**：被折叠区间里的图片和文件块以附件引用随检查点保存；在父检查点之前的分叉边界，子会话会物化安全的 `range-only` 父块。
- **DSH 原生 Web 界面**：点击“上下文已压缩”会在原消息行下方内联展开 Markdown 摘要，复用宿主的折叠行与 Markdown 组件；同一次 `compress` 调用产生的多个块合并为一行。
- **精简工具面**：仅四个模型可调用工具——`compress`、`decompress`、`search_context`、`grep_context`；`compress({ preview: true })` 增加只读状态/预检模式（上下文分解、nudge 状态、活跃块与可压缩区间；带 `content` 时做校验与节省预估但不写入）。完整状态与缓存报告保留在 `/acp`、`/acp-cache` 命令中，不再暴露零调用的模型工具。

## 安装

### 环境要求

- DeepSeek Harness `0.3.0`（已用 `0.3.0-rc.1` 验证；manifest 也接受 `0.2.3-alpha.4` 及之后的 `0.3.x`）
- Node.js 20+
- 支持 `dsh plugin` bundle 的 DSH profile（主要面向 Web profile）

### 从 GitHub 安装

```bash
dsh plugin --profile web add github:sukirk/dsh-native-billion-context
```

有发布标签时可以固定版本：

```bash
dsh plugin --profile web add github:sukirk/dsh-native-billion-context#v0.3.6
```

把 `web` 换成你实际使用的 profile。包内已经包含构建好的 `dist/`，安装后不需要再构建。重启 profile（或让其插件管理器重新加载），然后刷新 Web 页面。

bundle patch 会禁用宿主级 `compaction-basic` 行并插入 `compaction-billion-context`，不改动宿主的 `command-compact` 行。当该命令运行在本宿主机后端上（非 Web profile，或已挂载本引擎的 Web 预设）时，`/compact` 会调用 `compactNow`。可以用下面的命令检查组合结果：

```bash
dsh --profile web --dump-config | grep -A 2 compaction-billion-context
```

### Web 预设与 `/compact`

DSH Web 内置的 agent 预设（`standard`、`chat`、`ptc`、`minimal`、`cordis`）各自隔离自己的 compaction 组，并在其中挂载 `@deepseek-ai/dsh-compaction-basic`。本插件的 bundle patch 只替换宿主级那一行。因此在干净的 Web profile 中普通安装后：

- 本引擎作为宿主后端生效：它的工具、`/acp` 与 `/acp-cache` 命令、建议性 nudge、确定性 `autoFold`、上下文溢出恢复和内联摘要界面都会作用于 Web 会话；
- 预设自己的 `/compact` 仍调用该预设隔离的 `compaction-basic`，因为 agent 作用域的命令会遮蔽宿主命令，并且预设拥有自己的 `ctx.compaction` 服务。

若要让内置 Web 预设中的预设侧压缩（包括 `/compact`）运行本引擎，需要在 profile 的 `cordis.patch.yml` 中覆盖预设声明：复制 `@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`，把其中的 `- insert:` 块改成按 Loader 行 id 覆盖（`- id: preset-<id>`、`name: '@deepseek-ai/dsh-agent-preset'`，`config` 保持不变），然后在该预设的 `compaction` 组里把 `compaction-basic` 行的 `name` 换成 `dsh-native-billion-context`（补上 `config: {}` 或你的引擎配置）。重启 profile 并新建会话。没有预设级压缩器的 CLI、TUI、headless 和 ACP profile 直接使用本引擎的宿主后端，`/compact` 已经由本引擎处理。

### 从本地检出安装

构建与测试：

```bash
npm install
npm run typecheck
npm test
npm run build
```

然后在 profile 中使用 link 依赖指向该路径：

```json
{
  "dependencies": {
    "dsh-native-billion-context": "link:/absolute/path/to/dsh-native-billion-context"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-native-billion-context"]
    }
  }
}
```

在 profile 目录执行 `pnpm install` 并重启。插件使用的宿主包（`@deepseek-ai/dsh-*`）由运行该 profile 的 DSH 安装提供。

## 配置

直接在 **DSH 插件页**里改：打开左侧「插件」，进入 **Native Billion Context**（`dsh-native-billion-context`），点击组件 `compaction-billion-context` 所在行即可打开引擎配置页。该入口只在插件页提供，设置页不再列出。无需手改 `cordis.patch.yml`。

配置页提供以下 6 项，全部支持实时生效：保存后会直接写入运行中的引擎，不需要重启 profile；每一项也可以单独重置。

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `modelContextLimit` | `128000` | 可持续输入预算（token）。设为 `0` 开启实时路由探测（先读会话的实时投影，再探测模型，最后回退到 128k）。 |
| `nudgeMinContextLimitPct` | `0.45` | advisory nudge 的下界；是否压缩仍由模型决定。 |
| `nudgeMaxContextLimitPct` | `0.75` | 超出该比例时的 advisory nudge 行。 |
| `nudgeEmergencyThresholdPct` | `0.95` | 紧急 nudge 行；普通与紧急合计每用户轮次最多三条，且至少间隔两个 step。 |
| `maxOverflowRetries` | `1` | 一次未解除的上下文溢出允许的恢复重试次数。 |
| `autoFold` | `true` | 达到预算 90% 时，用确定性编译检查点折叠最旧可折叠区间；不调用模型。 |

默认配置是固定 128k 可持续预算并开启 `autoFold`。它刻意小于模型的原始窗口：目标是限制请求体积和总 token。可把 `modelContextLimit` 设为其他正数使用不同的固定预算，或设为 `0` 跟随实时路由窗口。

这里没有正则 KEEP 段，也没有额外的摘要模型调用。模型驱动的折叠由模型自己写摘要；当本引擎是活动压缩后端时，手动 `/compact` 与 `autoFold` 从原文编译出确定性的、带序列号指针的检查点。

## 工具

| 工具 | 用途 |
| --- | --- |
| `compress` | 折叠一个或多个互不重叠的可见区间。`content` 是数组，因此一次调用可以批处理多个块。每个条目都必填 `summary` 与 `facts`；引擎把 `facts` 追加为末尾 `FACTS:` 段，保证持久检索索引始终存在。可选的一行 `anchor`（约 200–300 tokens）用于在后续 rollup 吸收该块时保住 outcome、未决项与精确标识符；省略时继承父块 anchor，或从摘要确定性提取。只读模式 `preview: true` 在无 `content` 时报告上下文分解、nudge 状态、活跃块/检查点 seq 与可压缩区间；带 `content` 时校验区间并预估 host-meter 节省，不写入任何内容。 |
| `decompress` | 读取被压缩块的原始消息。支持分页、`{ seq, query, radius }` 定向窗口、`startId` / `endId`、`toFile` 和 `maxChars`。 |
| `search_context` | 在摘要和被遮蔽原文上做混合检索。超过约 1.8k 字符的消息按段落切成 `seq N#k`；命中结果直接返回命中的段落，排序单元和展示单元一致。 |
| `grep_context` | 按正则或字面量扫描，返回精确命中次数与短片段；一个 `a|b|c` 交替模式可在单次调用中覆盖多个目标。 |

命令：`/compact`（宿主命令；当本引擎是活动压缩后端时由本引擎处理，见 [Web 预设与 `/compact`](#web-预设与-compact)）、`/acp`（状态）、`/acp-cache`（表层/缓存报告）。

检索路径按确定性顺序设计：

1. 已知来源（来自检查点指针、nudge 或检索结果的 seq / block id）时，用 `decompress({ seq, query })` 读取。
2. 需要按内容搜索时用 `search_context`。
3. 需要精确字面量或正则扫描时用 `grep_context`；一个交替模式可覆盖多个目标。
4. 只有更快路径不够时，才用 `decompress`（`toFile`、`maxChars`）分页或导出完整块。

上游 pi 集成里的 `acp_delegate`、`acp_delegate_wait` 和 `acp_delegate_cancel` 有意不实现：它们是 pi 专用的子智能体工具，而 DSH 有自己的子智能体工具。

## Web 聊天界面

包内包含浏览器端模块（`client.js`），在 Web profile 里由 `dsh.client` 启用。它遮蔽宿主默认的自动压缩标记（`conversation.chat.node`，key 为 `compaction`，priority 为 `-1`），并渲染：

- 点击后原地展开 Markdown 摘要，不调用 `ctx.sidebarRight`；
- 复用宿主的 `DisclosureRow` 以及上下文注入行的主体尺寸和排版；
- 对摘要中的固定标签加粗强调（`[Model-written summary ...]`、`TASK AS OF THIS BLOCK:`、`Open objectives:`、`FACTS:`、`Source:`、状态标记，以及编译检查点的 `(seq N role)` 前缀），围栏代码不受影响；
- 读取持久块账本中的块来源与 sticky anchor 标记（`origin`、`trigger`、`taskRefs`、`anchor`）。nudge 消息的持久 source 元数据包含 `engine`、`turn`、`step`、`mode`、`activeBlocks`，宿主上下文注入行可直接展示，不占模型可见 prompt token；
- 摘要读取期间使用上下文注入的加载/错误排版。

同一次 `compress` 调用写入多个块时，浏览器端在最后一个块的位置只显示 **一行**，汇总条目数和 token 数；展开后内联显示所有块的摘要。分组使用块账本中持久化的 `batchId`；旧块没有 `batchId` 时，回退到包围它的 `tool/call compress … tool/result` 窗口。不会生成合成的压缩事件。手动 `/compact` 命令卡仍由宿主渲染（由当前有效的压缩器处理），见 [Web 预设与 `/compact`](#web-预设与-compact)。不加载浏览器插件的 profile（ACP、CLI、headless）会忽略这一半。

浏览器端依赖 DSH 的 `conversation.chat.node` 槽位及其 `MarkdownText` / `DisclosureRow` 组件；服务端不依赖它们。

## 基准评测

**设置。** 每臂一个会话；一部未公开的 760 章中文小说，共 **10,186,830 字符**；64 个填充轮次，每轮 12 章（约 161k 字符）；10 批共 100 个开卷探针（直接事实、自然语言、多跳、算术、章节级计数各 20 个）。0.3.4、0.3.5、0.3.6 行使用 DSH `0.3.0-rc.4`；0.3.0、0.3.1、0.3.3 与上游行使用 DSH `0.2.3-alpha.4`。所有行使用 DeepSeek V4.1 Flash。下表是全部 1A 实验的唯一汇总表。

| 方法 | 开卷 | 探针工具调用 | 填充 tokens | 提问 tokens | 总 tokens | 加权成本 | 填充结束上下文 | 全流程结束上下文 | 峰值上下文 | 未缓存输入 | 缓存读 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| dsh-native-billion-context 0.3.6 | **100/100** | **123** | <u>22.26M</u> | 2.58M | **24.84M** | 15.77M | **45.0k** | 81.7k | 231.9k (22.1%) | 14.70M | <u>10.08M</u> |
| dsh-native-billion-context 0.3.5 | **100/100** | <u>139</u> | **22.22M** | 3.46M | 25.68M | **15.36M** | 47.7k | 164.7k | **230.7k (22.0%)** | **14.16M** | 11.46M |
| dsh-native-billion-context 0.3.4 | **100/100** | 151 | 22.32M | **2.54M** | <u>24.86M</u> | 15.86M | <u>46.8k</u> | **35.9k** | <u>231.2k (22.1%)</u> | 14.76M | **10.01M** |
| dsh-native-billion-context 0.3.3 | **100/100** | 211 | 22.71M | <u>2.57M</u> | 25.28M | <u>15.45M</u> | 47.8k | <u>64.7k</u> | 233.0k (22.2%) | 14.31M | 10.91M |
| dsh-native-billion-context 0.3.1 | **100/100** | 145 | 23.29M | 2.85M | 26.14M | 15.76M | 51.8k | 71.0k | 236.7k (22.6%) | 14.54M | 11.53M |
| dsh-native-billion-context 0.3.0 | **100/100** | 185 | 23.14M | 3.49M | 26.63M | 15.83M* | 51.0k | 85.4k | 235.7k (22.5%) | 14.55M | 12.00M |
| upstream billion-context 0.1.219 | **100/100** | 208 | 43.61M | 13.62M | 57.23M | 18.67M | 181.7k | 192.8k | 459.9k (43.9%) | <u>14.30M</u> | 42.84M |

**表注。** 加粗为该列最优值（开卷各行并列 100/100，均加粗），下划线为次优值；除开卷外均为越低越好。“探针工具调用”沿用原始 0.3.3 表的探针阶段口径；0.3.0 与上游行沿用原表的单一工具调用数字。fill / probe / 合计工具调用分别为：0.3.6 66 / 123 / 189，0.3.5 66 / 139 / 205，0.3.4 67 / 151 / 218，0.3.3 69 / 211 / 280，0.3.1 69 / 145 / 214。所有行均为 74 轮（64 fill + 10 批探针）与 1,048,576 token 窗口。API 请求数依次为 167 / 169 / 171 / 170 / 167 / 179（0.3.6 / 0.3.5 / 0.3.4 / 0.3.3 / 0.3.1 / 0.3.0）。加权成本公式为 `未缓存输入 + 0.1 × 缓存读 + 输出`；带 `*` 的 0.3.0 数字由报告的分项重算。0.3.2 没有独立 1A 运行。

**0.3.6 这轮结果。** 0.3.6 构建（tag `v0.3.6`，`dist/index.js` SHA-256 `aaa3c19c…`）五类均 20/20，合计 **100/100**；总 tokens **24.84M**、加权成本 **15.77M**、167 次请求、峰值 **231.9k**、fill-end 45.0k、flow-end 81.7k；工具调用 fill 66 / probe 123 / 合计 189。**23/23** 份模型摘要含 `FACTS:`；审计确认 **6/6** 次 `compress` 成功、**0** 次 no-op、**0** 个 `mNNNNN` 泄漏、**0** 个工具错误，6/6 结果带有最新 `Surface` / 检查点 seq 尾部。本轮 **0** 次调用 `compress({ preview: true })`；**17/23** 个模型块带可选的显式 anchor。相对 0.3.5，总 tokens 降低 **3.28%**、提问 tokens 降低 **25.49%**，但加权成本上升 **2.61%**（缓存读降低 12.06%、未缓存输入上升 3.84%）；相对 0.3.4，总 tokens 与加权成本基本持平（**−0.11%** 与 **−0.57%**）。

**与上游 `billion-context` 对比。** 最新 0.3.6 对上游 `billion-context` 0.1.219：总 tokens **24.84M** 对 **57.23M**（**−56.6%**），峰值上下文 **231.9k** 对 **459.9k**（**−49.6%**），缓存读 **10.08M** 对 **42.84M**（**−76.5%**），加权成本 **15.77M** 对 **18.67M**（**−15.5%**）。

**指标定义。** “填充结束”是 64 个填充轮次后最后一次 assistant 请求的 `totalTokens`；“全流程结束”是 10 批问题后的值；“峰值”是服务商报告的最大请求 `totalTokens`；“未缓存输入”和“缓存读”来自服务商用量字段（`input`、`cacheRead`、`total`）。峰值百分比相对模型的 1,048,576 token 窗口。配置的引擎预算为 128k；当某个轮次本身超过预算时，峰值可以超出。

**测试覆盖说明。** 本套件中算术类问题的两个数都在题面内，因此该类别衡量算术而非检索；计数类要求对小说精确枚举。详细审计见 [0.3.6](docs/BENCH-0.3.6-1A.md)、[0.3.5](docs/BENCH-0.3.5-1A.md)、[0.3.4](docs/BENCH-0.3.4-1A.md)。

## 与上游对比

[`billion-context`](https://github.com/ranxianglei/billion-context) 是一个成熟的 wire 级代理，支持多个 agent。本插件不是代理，而是 DSH 原生压缩后端。两者共享模型驱动压缩的思路，但取舍不同。

| 维度 | 上游 billion-context | dsh-native-billion-context |
| --- | --- | --- |
| 形态 | 进程外代理，改写发出的请求；也提供 DSH 集成 | DSH 进程内的 `ctx.compaction` 后端 |
| 宿主 | pi、OpenCode、Codex、Claude Code、Kimi、DSH 等 | DSH 原生（进程内 `ctx.compaction` 后端） |
| 会话日志 | 在 DSH 通道中压缩发生在 wire 上，宿主拿不到压缩事件 | 宿主日志中的标准 `compaction/start → summary → replacement → end` 事件 |
| `/compact` | 其 DSH bundle 禁用 `command-compact` 和 `compaction-basic` | 实现了 `compactNow`；在引擎作为活动压缩后端的地方 `/compact` 使用本引擎（Web 预设需显式挂载，见 [Web 预设与 `/compact`](#web-预设与-compact)） |
| 压力控制 | 上游自有的自动代理压缩策略 | advisory nudge 带 + 预算 90% 的确定性 `autoFold` |
| 恢复 / 分叉 | 取决于代理状态与宿主重放 | 折叠表层从宿主日志派生，恢复/分叉时重建 |
| 大工具输出 | 代理侧存储与检索 | 宿主侧块账本；分页 `decompress`、`toFile`、精确 `grep_context` |
| 多模态 | 由代理的请求管线支持 | 检查点中的持久附件引用，包括早边界分叉 |
| DSH Web 聊天 | 没有可供预览的宿主压缩行 | 内联 Markdown 摘要与批量分组，不依赖右侧栏 |
| pi 专用子智能体工具 | `acp_delegate*` | 不适用；DSH 使用自己的子智能体工具 |

### 原生设计中补齐的缺口与修复

- **恢复 `/compact`**：上游 DSH bundle 因为 wire guard 拒绝宿主侧调用而禁用了 `/compact`。本插件实现了 `ctx.compaction` 契约，在本引擎提供 `ctx.compaction` 的地方（CLI/TUI/headless，或已挂载本引擎的 Web 预设），`/compact` 能生成真实、持久的检查点。
- **压缩在会话日志中可见**：每个被折叠的块都有对应的 `compaction/summary`，携带账本、检查点序列号和被遮蔽区间。`/acp` 命令可以审计它，分叉/恢复可以重建表层。
- **早边界分叉安全**：在父会话最后一次检查点之前分叉的子会话，会从继承的原始前缀中得到父会话的安全 `range-only` 块及媒体引用，不会泄漏 `conversation` 作用域的块。
- **直接检索**：折叠消息索引、段落级搜索、定向 `decompress({ seq, query })` 与 `grep_context`，让长历史回忆变成有界查询，而不是倾倒整条消息。序列号是宿主表层序列号，不是代理解析私有引用。
- **不调用模型的压力保护**：`autoFold` 在预算 90% 时编译确定性检查点，防止被忽略的 nudge 让请求无限增长。
- **面向 DSH 0.3 的加载安全**：可选命令注册有防护，图片输出 schema 符合 DSH 0.3 的 tool-schema DSL，宿主包从运行中的 DSH 安装解析。

### 代价与已知限制

- **`autoFold` 会重写可见前缀**：对比上游 `billion-context` 0.1.219，0.3.6 总 tokens 为 24.84M 对 57.23M、缓存读为 10.08M 对 42.84M，原始未缓存输入为 14.70M 对 14.30M（高约 2.8%）。在缓存读价格为输入 10%、输出价格相同的前提下，本插件的加权成本约低 15.5%；若缓存读免费，上游略小的未缓存输入会让它略微更便宜。
- **`autoFold` 不是语义摘要**：它保留序列号指针和原文片段，不是模型写的提炼。闭卷召回可能低于模型摘要。如果“只凭上下文回忆”比硬预算上限更重要，请设 `autoFold: false`。
- **单个超大轮次可能超出预算**：保护策略至少保留最近一个完整轮次。基准中一个 12 章的填充轮次本身就可能超过 128k，所以观测到的峰值是 235.7k。这是任何“保留最近轮次”策略的固有限制，不是旧轮次没有折叠。
- **Web 预设可能隔离自己的压缩行**：DSH Web 内置 agent 预设各自带有 realm 内的 `compaction-basic`；默认 bundle patch 只替换宿主级那一行。因此在干净的 Web profile 中，预设的 `/compact` 仍由该预设的本地压缩器处理，而本引擎的工具、`/acp`、`/acp-cache`、nudge、`autoFold` 与内联摘要界面从宿主后端生效。要让预设的 `/compact` 使用本引擎，需要在该预设里显式挂载——见 [Web 预设与 `/compact`](#web-预设与-compact)。
- **浏览器端依赖宿主 UI 槽位**：它使用 DSH Web 聊天的 `conversation.chat.node`、`MarkdownText` 和 `DisclosureRow`。未来 DSH 聊天 UI 变更可能需要小更新；服务端不依赖这些。

## 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
npm pack --dry-run
```

- `npm test`：**75/75** 通过。
- `npm run typecheck`：通过。
- `npm run build`：通过；`dist/index.js` 内联 `acp-kernel`。
- `npm pack --dry-run`：包含 `dist`、`client.js`、`cordis.patch.yml`、`docs`、`locale`、`icon.svg`、`README.md`、`README.zh.md`、`LICENSE` 与 `NOTICE`。
- 已在 DSH `0.3.0-rc.1` 和 `0.2.3-alpha.4` 宿主包上验证。浏览器端在 DSH `0.3.0-rc.1` Web profile 中加载并运行（内联摘要、Markdown 渲染、批量分组，不依赖右侧栏）。

测试覆盖摘要加框、带序列号指针的检查点、在真实 `Session` 上执行 `/compact`、压缩检查点中的图片保留、早边界分叉物化、拒绝跨早边界物化 `conversation` 作用域块、多图去重、fork seed 创建、段落切分、查询窗口和块账本解析。详见 `tests/`。


## 许可

MIT，见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)（本项目衍生自 billion-context、acp-kernel、billion-context-dsh 与 DeepSeek Harness 宿主协议）。
