# NBC 0.3.5 — 1A 复测（P0–P2 落实验证）

日期：2026-12-28  
构建：`dsh-native-billion-context` **0.3.5**（tag `v0.3.5`；`dist/index.js` SHA-256 `c04ac06ba70f283bf07180e6c32bd6aab49b8ffc8e9cd55b2e8bb75a6aeea73f`）  
对照：0.3.4 单次运行（同设置）。

## 1. 结论

- **功能与正确性：P0–P2 目标全部有实测命中。** 1A 100/100（五类各 20/20）；主流程总 tokens **25,678,591**，加权成本 **15,364,043.8**，169 次请求，峰值 **230,699**，fill-end **47,701**，flow-end **164,732**；fill 66 / probe 139 / 合计 205 次工具调用。
- **P0 修复得到确认。** 5 次 `compress` 中 4 次成功（9 个模型块）并全部清理；**0 次 no-op**（0.3.4 为 3 次）；旧的 `10..184` 重试不再出现；nudge、compress 参数、assistant 文本中的 `mNNNNN` 泄漏均为 **0**。
- **成本口径是混合结果，不能表述为全面改善。** 相对 0.3.4：加权成本 **−3.11%**、总 tokens **+3.27%**、提问阶段 tokens **+36.05%**、flow-end **+358.7%**。本轮是单次运行，且检索行为从 0.3.4 的 `grep_context` 102 次转向 `decompress` 60 次；不能把这组差异单独归因于 P0–P2，也不能据此宣称提问阶段效率提升。
- **目标风险提示：** P2 的 nudge 统一预算把注入次数从 101 降到 54（fill 96→49，probe 5→5），噪声下降明显；但单次 1A 不能证明该缩减对 token 成本是正向的。本轮结果仅覆盖单臂、单次运行。

## 2. 0.3.5 改动与验证点

| 项 | 实现 | 本次 1A 证据 |
| --- | --- | --- |
| P0 m 区间泄漏 | render 前移除 kernel `mNNNNN` 字段，无 live range 时改用 surface seq 提示；nudge 只给活跃 `bN` | 0 条 nudge/compress 参数/assistant 文本含 `mNNNNN`；0 次 no-op；第三次 `10..184` 未出现 |
| P1 sticky anchor | `compress` 可选一行 `anchor`（≤1200 chars，约 300 tok），写入 block ledger；rollup 内联每子块 anchor（≤800 chars）；tier-2/3 缺省继承父 anchor，否则从 FACTS/Open objectives 确定性提取 | 9/9 模型块带 anchor；rollup 中观测到 8 行 anchor（seq 705/874/1063/1231/1400/1612 等） |
| P1 统一 token 计量 | `compress` 结果、`shadowedTokenCount`、autoFold 净收益统一为 host token-meter 固定启发式；结果报 `shadowed − summary` 净额 | 4/4 成功 compress 的 `reportedShadowed === ledger 汇总`（1260、722、5871、37078）；不一致 0 |
| P1 自清理 | 单独一步 `compress` 自动 prune 该步 reasoning + call/result；混合多调用时输出自清理提示；提示词要求 compress 单独调用 | 4/4 成功 compress 均在 result 后出现 `compaction/prune`；4/4 的 compress 步骤 siblingCalls=0；提示词生效 |
| P2 nudge 预算/间隔 | normal + emergency 共享每 turn ≤3 条、normal ≤1 条、相邻注入至少间隔 2 step；nudge source 记录 engine/turn/step/mode/activeBlocks | 54/54 条带完整 source 元数据；观测 max 2 条/turn，最小 step gap=2；总数 101→54 |
| P2 失败回退 bN | 旧 raw 区间已折时，错误消息列出覆盖它的活跃 `bN` 并给出 `startSeq/endSeq: "bN"` 示例 | 本轮无旧区间重试，未触发；单测 `tests/p1-sticky-anchor.test.ts` 覆盖旧 raw 重试与活跃 bN 回退 |
| P2 来源信息 | block ledger 新增 `origin`、`trigger`、`taskRefs`、`anchor`；compress/model、autoFold/pressure、rollup、manual/overflow 分别写入；browser 半显示 | ledger 中观测 `model/explicit`（9）、`engine/pressure`、`engine/rollup`；client 元信息单测通过 |

## 3. 协议与环境

- 语料：10M 字未公开中文小说，760 章（10,186,830 字符）。
- `LARGE_CPT=12`：64 个 fill 轮次（每轮 12 章，约 161k 字符），紧接 10 批 × 10 = 100 道开卷探针；`budgetTokens=128000`；模型上下文窗口 1M。
- 宿主：DSH `0.3.0-rc.4`；评测 runner 与隔离的 DSH home 均为仓库外的本地评测环境（不随仓库发布），通过 `link:` 指向 0.3.5 构建的临时检出；未修改评分或语料。
- 模型：DeepSeek V4.1 Flash。
- 输出与审计：结果、审计与运行日志保存在仓库外的本地临时工作区，不随包发布。
- 说明：基准会话启动后只调整了两处不影响本轮行为的防御性代码：`src/region.ts` 中旧块 `shadowedTokenCount` 为 0 时改用 host 启发式回填（本轮没有 0 计数块），以及 `src/nudge.ts` 在 `step` 缺失时把 lastStep 记为 `-Infinity`（本轮 pre-step 均携带 step）。最终构建 SHA 对应这些调整后的 dist；基准行为与启动时构建一致。

## 4. 0.3.5 单次运行结果

| 指标 | 0.3.5（本次） | 0.3.4（对照） | 相对 0.3.4 |
| --- | ---: | ---: | ---: |
| 开卷 | **100/100** | 100/100 | 持平 |
| Fill tokens | 22,217,972 | 22,320,954 | −0.46% |
| Question tokens | 3,460,619 | 2,543,674 | +36.05% |
| 主流程总 tokens | 25,678,591 | 24,864,628 | +3.27% |
| 输入 tokens | 14,155,330 | 14,762,508 | −4.11% |
| 缓存读 tokens | 11,460,608 | 10,008,832 | +14.50% |
| 输出 tokens | 62,653 | 93,288 | −32.84% |
| 加权成本（input + 0.1×cacheRead + output） | **15,364,043.8** | 15,856,679.2 | **−3.11%** |
| API 请求 | 169 | 171 | −1.17% |
| 峰值上下文 | 230,699 | 231,248 | −0.24% |
| Fill-end / Flow-end | 47,701 / 164,732 | 46,757 / 35,913 | +2.02% / +358.7% |
| 工具调用（fill / probe / 合计） | 66 / 139 / 205 | 67 / 151 / 218 | −1.49% / −7.95% / −5.96% |
| 模型摘要含 `FACTS:` | **9/9（100%）** | 17/17 | — |
| 摘要总数（引擎 / 模型） | 83（74 / 9） | 90（73 / 17） | — |

工具分布：bash 64、compress 5、search_context 39、decompress 60、grep_context 37；已移除工具调用 0、工具错误 0。0.3.4 为 grep_context 102、search_context 39、bash 64、compress 8、decompress 5。

**读法：** 本次输出 tokens 显著下降、缓存读上升，所以加权成本下降；但提问阶段把大量检索从 `grep_context` 换成 `decompress`，单次运行的总 tokens 和 flow-end 上升。该差异与 0.3.5 的提示词、active-bN 指引、nudge 预算改动以及模型采样均可能相关，当前数据不能做单因素归因。

## 5. compress / nudge 审计明细

- **Compress 调用（5 次）：** `seq 531`（t23s2，tier 2，1 块，1260 shadowed − 173 summary）、`seq 891`（t38s1，tier 2，3 块，722 − 510）、`seq 1681`（t65s10，tier 1，1 块，5871 − 174）、`seq 1703`（t66s1，tier 1，4 块，37078 − 474）、`seq 1897`（t69s5，失败：单条 2553 chars，未达 5000 chars 下限）。4 次成功共落地 9 个模型块；0 次 `Compressed 0 block(s)`。
- **m 引用泄漏：** nudge 消息 0、compress 参数 0、assistant 文本 0。第三次旧的 `10..184` 重试未再出现。
- **自清理：** 4 次成功 compress 均为单工具调用步骤，均触发 `compaction/prune`（共 4 个 prune 事件）；失败调用未产生块，也没有 prune。
- **Nudge：** 54 条，`plugin:acp-nudge` 的 source 全部包含 engine/turn/step/mode/activeBlocks；52 个 turn 出现 nudge（50 个 1 条、2 个 2 条）；同一 turn 最小 step gap 为 2；fill 49 条、probe 5 条（0.3.4 为 fill 96、probe 5）。
- **Anchor：** 9/9 模型块带 anchor；rollup 中 6 个块各自内联 1–3 行 anchor（合计 8 行），另有 4 个纯引擎 rollup 无 anchor（原行为）。
- **Token 一致性：** 4/4 成功 compress 的回复 `host-meter basis: X shadowed` 与同一 batchId 的 ledger `shadowedTokenCount` 之和完全相等；`reportedSummary` 为正向的帧后摘要 + 媒体 host 计价，净额 `X − summary` 与回复一致。
- **来源字段：** 模型块全部 `origin=model, trigger=explicit`；引擎块观测到 `engine/pressure` 与 `engine/rollup`。

## 6. 限制与未覆盖

- 仅完成单臂、单次运行；另一配置未运行，不能视为与历史 DSH 0.2.3 行同条件的测量。
- 只有单次运行、无重复采样，不能区分 0.3.5 改动与模型行为方差对提问阶段的影响；特别是 `decompress` 60 次 vs 0.3.4 的 5 次。
- P2 的“已折区间失败回退活跃 bN”在本轮 1A 未被触发（0 次旧 raw 重试），只有单测覆盖。
- nudge 预算（每 turn ≤3、gap 2）在本轮达到 2 条/turn 上限并观察到 gap=2；没有出现 3 条或预算耗尽边界，边界由单测覆盖。
- 0.3.4 的 17 个模型块是题目答完后的“记账”居多；本次 9 个模型块中仍有部分在 fill 阶段生成，本轮未重复“严格必须依赖摘要”的消融证明。
