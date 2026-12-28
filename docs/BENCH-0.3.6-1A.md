# NBC 0.3.6 — 1A 评测与跨版本对比

日期：2026-12-28  
构建：`dsh-native-billion-context` **0.3.6**（tag `v0.3.6`；`dist/index.js` SHA-256 `aaa3c19c13f2a18760212cc27e5d2c05e8b6b5fcb581fc77334d87d783070ebb`）  
对照：0.3.5（tag `v0.3.5`）、0.3.4。

## 1. 结论

- **1A 100/100（五类各 20/20）**。主流程总 tokens **24,836,622**，加权成本 **15,765,543.6**，167 次请求，峰值 **231,904**，fill-end **44,964**，flow-end **81,739**；fill 66 / probe 123 / 合计 189 次工具调用；**23/23** 份模型摘要含 `FACTS:`。
- **相对 0.3.5：token 效率提升，但加权成本上升。** 总 tokens **−3.28%**、提问 tokens **−25.49%**、flow-end **−50.38%**、fill-end **−5.74%**、请求 **−1.18%**、总工具调用 **−7.80%**；但加权成本 **+2.61%**，原因是缓存读 **−12.06%**、未缓存输入 **+3.84%**、输出 **−5.30%**。fill tokens 基本持平（**+0.18%**），峰值基本持平（**+0.52%**）。不能把这组数字表述为“所有成本项都更低”。
- **相对 0.3.4：总 tokens 与加权成本基本恢复到同一水平，提问阶段仍更高。** 总 tokens **−0.11%**、加权成本 **−0.57%**、输出 **−36.40%**、总工具调用 **−13.30%**、提问 tokens **+1.36%**、flow-end **+127.60%**、峰值 **+0.28%**。
- **审计：** 6/6 次 `compress` 全部成功、**0 次 no-op**、**0 个 `mNNNNN` 泄漏**、**0 个工具错误**；6/6 次成功调用均在结果后 prune，6/6 的结果带有最新 `Surface` / 检查点 seq / 可压缩区间，6/6 的 host-meter `shadowed − summary` 与 ledger 完全一致。nudge 52 条（fill 49 / probe 3），source 元数据 52/52 完整，同一 turn 最多 2 条、同 turn 最小 step 间隔 2。此次 1A 没有调用只读 `compress({ preview: true })`；review-fix 与 preview 行为由 **75/75** 单测和 typecheck 验证。
- **需要保留的观察：** 23/23 模型摘要都含 `FACTS:`，但只有 **17/23** 个模型块带显式 `anchor`（6 个省略；`anchor` 是可选字段，不是引擎强制执行项）。本次为单臂、单次运行；另一配置未运行，不能视为与历史 DSH 0.2.3 行同条件的测量。

## 2. 0.3.6 改动与验证

| 项 | 0.3.6 实现 | 验证 |
| --- | --- | --- |
| 失效活跃块可见性 | nudge 指南、活跃 `bN` 回退和 `bN` 边界解析都要求块检查点仍在 surface 上；`/acp` 人用状态列表保持原行为 | 单测 `tests/p2-review-fixes.test.ts` 覆盖；1A 未触发 old-raw 重试 |
| 混合 tier 的块边界范围 | `bN..bM` 覆盖高于最低 tier 的活跃检查点时在提交前拒绝，避免留下失去载体的活跃块 | 单测覆盖；本轮 6 次 compress 未出现混合-tier 拒绝或半提交 |
| 多父 / rollup anchor 预算 | 多父 anchor 与 rollup 汇总走同一 `joinBlockAnchors`，共享 1200 字符预算，短父剩余额度再分配 | 单测覆盖两父长 anchor；1A 观测到 rollup 摘要内联 8 行 anchor（seq 616）及 1 行 anchor（seq 784/953/1121/1290/1458）；另有 2 个早期 rollup 无 anchor |
| autoFold 净收益计价与 compress 净额 | autoFold gate 与 `compress` 都用 `hostPriceSummary` 给带 framing 的检查点计价，净增长时不再钳成 0 | 6/6 次成功 compress 的 reported shadowed 与 ledger 完全一致；单测覆盖 framing 价格 |
| rollup 省略 footer | 填充正文前预留 footer 空间，并列出被省略 anchor 的子块 | 单测覆盖；本轮无极端 footer 边界触发 |
| 只读 preview | `compress({ preview: true })` 无内容返回上下文分解、nudge 状态、活跃块与可压缩区间；带内容做同一套校验并估算 host-meter 节省，不写块/事件/状态 | 单测 `tests/preview.test.ts` 覆盖 status、dry-run、拒绝范围与 wrapped args；**1A 调用次数为 0** |
| compress 后最新尾部 | 每次真实 compress 的成功、0-block 拒绝或失败结果末尾附 `Surface`、活跃块检查点 seq 与最多 6 条可压缩区间 | 6/6 成功 compress 的结果都包含三部分尾部 |
| 回归状态 | `npm test` **75/75**；`npm run typecheck` 通过 | 在发布构建上验证 |

说明：`/acp` 的活跃检查点展示仍按 `active && summarySeq !== null` 列出，没有加 surface liveness 过滤；这是 0.3.6 评审报告保留的低优先级项，不影响模型侧 nudge 与 `compress` 校验。

## 3. 协议与环境

- 语料：10M 字未公开中文小说，760 章（10,186,830 字符）。
- `LARGE_CPT=12`：64 个 fill 轮次（每轮 12 章，约 161k 字符），紧接 10 批 × 10 = 100 道开卷探针；`budgetTokens=128000`；模型上下文窗口 1M。
- 宿主：DSH `0.3.0-rc.4`；评测 runner 与隔离的 DSH home 均为仓库外的本地评测环境（不随仓库发布），通过 `link:` 指向 tag `v0.3.6` 的构建；未修改评分或语料。
- 模型：DeepSeek V4.1 Flash。
- 输出与审计：结果、审计与运行日志保存在仓库外的本地临时工作区，不随包发布。
- 评测构建：`dist/index.js` SHA-256 `aaa3c19c13f2a18760212cc27e5d2c05e8b6b5fcb581fc77334d87d783070ebb`。

## 4. 0.3.6 单次运行结果

| 指标 | 0.3.6（本次） | 0.3.5 | 0.3.4 |
| --- | ---: | ---: | ---: |
| 开卷 | **100/100** | 100/100 | 100/100 |
| Fill tokens | 22,258,286 | 22,217,972 | 22,320,954 |
| Question tokens | 2,578,336 | 3,460,619 | 2,543,674 |
| 主流程总 tokens | 24,836,622 | 25,678,591 | 24,864,628 |
| 未缓存输入 tokens | 14,698,316 | 14,155,330 | 14,762,508 |
| 缓存读 tokens | 10,078,976 | 11,460,608 | 10,008,832 |
| 输出 tokens | 59,330 | 62,653 | 93,288 |
| 加权成本（input + 0.1×cacheRead + output） | 15,765,543.6 | **15,364,043.8** | 15,856,679.2 |
| API 请求 | 167 | 169 | 171 |
| 峰值上下文 | 231,904 | 230,699 | 231,248 |
| Fill-end / Flow-end | 44,964 / 81,739 | 47,701 / 164,732 | 46,757 / 35,913 |
| 工具调用（fill / probe / 合计） | 66 / 123 / 189 | 66 / 139 / 205 | 67 / 151 / 218 |
| 模型摘要含 `FACTS:` | **23/23（100%）** | 9/9 | 17/17 |
| 摘要总数（引擎 / 模型） | 94（71 / 23） | 83（74 / 9） | 90（73 / 17） |

**相对 0.3.5：** 总 tokens −3.28%，提问 tokens −25.49%，flow-end −50.38%，fill-end −5.74%，请求 −1.18%，总工具调用 −7.80%；但加权成本 **+2.61%**，未缓存输入 +3.84%，缓存读 −12.06%，输出 −5.30%，fill +0.18%，峰值 +0.52%。加权成本变化由缓存命中结构驱动，不能与总 tokens 混为一谈。

**相对 0.3.4：** 总 tokens −0.11%，加权成本 −0.57%，输出 −36.40%，总工具调用 −13.30%，请求 −2.34%，峰值 +0.28%；提问 tokens +1.36%，flow-end +127.60%，fill −0.28%。

## 5. 审计明细

- **工具调用：** 189 次，分布为 `bash` 64、`compress` 6、`search_context` 7、`decompress` 6、`grep_context` 106；已移除工具调用 0，工具错误 0。0.3.5 的提问阶段以 `decompress` 60 次为主，本轮回到 `grep_context` 106 次、`decompress` 6 次；这与提问 tokens 的下降同时发生，但单次运行不能单独归因。
- **Compress（6 次，全部成功）：**

| call seq | turn / step | 目标 | 块数 / tier | host-meter（shadowed − summary） | 结果后 prune | 新鲜尾部 |
| --- | --- | --- | --- | --- | --- | --- |
| 531 | 23 / 2 | `b17,b19,b18,b20..b24` | 8 / t2–t3 | 1,735 − 821 | 是 | 有 |
| 1537 | 63 / 2 | `b73,b74,b76,b77,b75` | 5 / t2–t3 | 1,318 − 458 | 是 | 有 |
| 1625 | 65 / 4 | `1598..1609` | 1 / t1 | 9,083 − 241 | 是 | 有 |
| 1638 | 65 / 5 | `1612..1620` | 1 / t1 | 11,710 − 193 | 是 | 有 |
| 1717 | 66 / 2 | `1645..1682, 1574..1596, 1623..1623` | 3 / t1 | 21,225 − 465 | 是 | 有 |
| 1885 | 70 / 1 | `1573..1573, 1689..1712, 1732..1788, 1795..1819, 1827..1849` | 5 / t1 | 34,483 − 490 | 是 | 有 |

- **compress 审计：** no-op 0 次（0.3.5 为 0，0.3.4 为 3）；`mNNNNN` 泄漏在 nudge 0、compress 参数 0、assistant 文本 0；6/6 host-meter 数字与 ledger 完全一致；6/6 成功调用产生 `compaction/prune`；23 个模型块全部 `origin=model, trigger=explicit`；引擎块为 `engine/pressure` 与 `engine/rollup`。
- **Preview：** `compress({ preview: true })` 调用 **0 次**；`tests/preview.test.ts` 覆盖 status 只读、带 content 的 dry-run、拒绝范围、wrapped arguments 及真实后续提交等路径。
- **Anchor：** 23 个模型块中 17 个带显式 anchor；未带 anchor 的是 summary seq `1723, 1727, 1887, 1895, 1899, 1903`（块 `b88, b89, b90, b92, b93, b94`）。这些是 tier 1 模型块，`anchor` 字段可选；0.3.5 的 9/9 不能当作 0.3.6 必然保证。
- **Nudge：** 52 条（fill 49 / probe 3），normal 5 / emergency 47；source 元数据 52/52 完整；同一 turn 最多 2 条，同 turn 最小 step 间隔 2；52 条对应 50 个 turn。
- **摘要：** 全程 94 份 summary（引擎 71 / 模型 23），23/23 份模型摘要含 `FACTS:`；`compaction/prune` 事件 6 次。
- **会话校验：** `fillTurns=64`、`turns.length=64`、`probeCount=100`、`open.total=100`、`batches.length=10`，五个 family 各 20/20。

## 6. 跨版本历史对照

完整对照表与表注见 [README 基准评测](../README.md#benchmark) / [README.zh 基准评测](../README.zh.md#基准评测)。同宿主行为 0.3.6 / 0.3.5 / 0.3.4；0.3.3、0.3.1、0.3.0 与上游 0.1.219 为 DSH `0.2.3-alpha.4` 历史行，不能作为同宿主比较。0.3.2 没有独立 1A 运行。

## 7. 限制与未覆盖

- 仅完成单臂、单次运行；另一配置未运行，不能视为与历史 DSH 0.2.3 行同条件的测量。
- 只有单次运行、无重复采样；0.3.6 与 0.3.5 的提问阶段工具组合明显不同（`grep_context` / `decompress`），token 与成本差异不能单独归因于插件改动。
- 只读 preview 在 1A 中未被调用；review-fix 的大多数边界（混合 tier 拒绝、失效活跃块、rollup footer 极端、autoFold 负净收益）由单测覆盖，不是端到端实测。
- anchor 为可选字段，模型本轮只对 17/23 个块写入；若依赖 rollup 的 sticky anchor 保全，模型合规率仍是变量，不是 0.3.6 能保证的硬约束。
- 多父 anchor 的尾部截断边界（父块数量或标签位数极端时）、rollup footer 的“前段保留、后段省略且 seq 位数变化”场景仍由单测/后续补强覆盖。

## 8. 产物与复现

- 0.3.6 结果：`result-large.json`、`answers.md`、`partial-answers.json`、`session.v4.jsonl.zstd`（仓库外本地工作区）。
- 0.3.6 审计：`audit036.json`（统计摘要）与 `audit036-details.txt`（preview、anchor、尾部与 nudge 明细）；运行日志单独保存在同一临时工作区。
- 对照结果：0.3.5 与 0.3.4 的结果同样保存在仓库外本地工作区。
- 运行参数：`LARGE_CPT=12`、`--fill-turns 64 --probe-limit 100 --batch-size 10`；其余运行配置不进入仓库。
- 代码：tag `v0.3.6`。
