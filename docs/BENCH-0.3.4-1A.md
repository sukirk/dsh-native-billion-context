# NBC 0.3.4 — 1A 评测

日期：2026-12-26  
构建：`dsh-native-billion-context` **0.3.4**（`dist/index.js` SHA-256 `7bdd4543e4022c1dccf9d4907eb725357de67c345f14cb8512482062d4a8ebcd`）

## 1. 结论

- **主评测**：1A 100/100（五类各 20/20），主流程总 tokens **24,864,628**，加权成本 **15,856,679.2**，171 次请求，峰值 **231,248**；工具调用 fill 67 / probe 151 / 合计 218。**17/17 份模型摘要均包含行首 `FACTS:` 段（100%）**；未调用已移除工具；无工具错误。
- 本轮为单臂、单次运行；未在 DSH `0.3.0-rc.4` 上运行上游同宿主对照。历史跨宿主数据见第 5 节，只作方向性参考，不能当作同条件直接比较。

## 2. 0.3.4 修复内容与验证

| 项 | 0.3.4 实现 |
| --- | --- |
| 摘要/蒸馏先验 | 重写 `src/prompts.ts`：去掉 FACTS 固定类别表、`PR/Issue/Version` 与代码/评审例子、`chapter/task` 措辞；Tier 3 改为领域中性的 `[subject] — [outcome]`；`grep_context` 不再把“计数/枚举”写成首选任务类型。 |
| 检查点选择先验 | `src/selection.ts` 删除 `HIGH_SIGNAL_LINE` 关键词正则；`compileCheckpoint` 仅按结构保留指针、两端、用户消息与最新尾部。测试改为断言“内容关键词不驱动保留”。 |
| FACTS 100% | `compress` schema 新增必填 `facts` 字符串字段；`validateContentItems` 校验 `facts` 非空；`composeSummaryWithFacts` 统一追加规范 `FACTS:` 段；若历史/回放调用缺 `facts`，兜底写 `FACTS: none`，因此引擎不会落盘无 `FACTS:` 的摘要。移除旧的软提醒。 |
| 零调用工具 | 模型工具面从 13 个减为 4 个：`compress`、`decompress`、`search_context`、`grep_context`。移除 `acp_status`、`acp_retrieve`、`acp_rule`、`absorb`、`acp_retire`、`acp_restore`、`acp_rewrite`、`acp_cache`、`acp_read_original_image` 的模型注册与提示词描述；`/acp`、`/acp-cache` 运维命令保留。 |
| 指向已移除工具的文字 | 提示词、范围表、压缩/解压/检索错误文案与 README 中不再要求模型调用 `acp_status` 或其它已移除工具。 |

静态验证：`npm run typecheck` 通过；`npm run build` 通过；单测 **54/54** 通过（含新增 `tests/facts.test.ts`、`tests/prompts.test.ts`、更新后的 `tests/selection.test.ts`）。构建产物直接导入后 `makeTools` 仅返回四个工具名。

## 3. 1A 协议与环境

- 语料：10M 字未公开中文小说，760 章（10,186,830 字符）。
- `LARGE_CPT=12`：64 个 fill 轮次（每轮 12 章，约 161k 字符），紧接 10 批 × 10 = 100 道开卷探针；`budgetTokens=128000`；模型上下文窗口 1M。
- 宿主：DSH `0.3.0-rc.4`；评测 runner 与隔离的 DSH home 均为仓库外的本地评测环境（不随仓库发布），通过 `link:` 指向 0.3.4 构建；未修改评分或语料。
- 模型：DeepSeek V4.1 Flash。
- 输出与隔离环境：结果与隔离目录保存在仓库外的本地临时工作区，不随包发布。

## 4. 0.3.4 单次运行结果

| 指标 | 值 |
| --- | ---: |
| 开卷 | **100/100**（direct / natural / multihop / math / counting 各 20/20） |
| Fill tokens | 22,320,954 |
| Question tokens | 2,543,674 |
| 主流程总 tokens | 24,864,628 |
| 输入 tokens | 14,762,508 |
| 缓存读 tokens | 10,008,832 |
| 输出 tokens | 93,288 |
| 加权成本（input + 0.1×cacheRead + output） | 15,856,679.2 |
| API 请求 | 171 |
| 峰值上下文 | 231,248 |
| Fill-end / Flow-end | 46,757 / 35,913 |
| 工具调用（fill / probe / 合计） | 67 / 151 / 218 |
| 工具分布 | bash 64、compress 8、grep_context 102、search_context 39、decompress 5 |
| 已移除工具调用 | 0 |
| 工具错误 | 0 |
| 模型摘要含 `FACTS:` | **17/17（100%）** |
| 引擎摘要 / 模型摘要 / 摘要合计 | 73 / 17 / 90 |
| 填充压缩次数 | 71 |

会话校验：`fillTurns=64`、`turns.length=64`、`probeCount=100`、`open.total=100`、`batches.length=10` 均通过。

## 5. 历史 NBC 版本（跨宿主，方向性参考）

历史行在 DSH `0.2.3-alpha.4` 下测得；0.3.4 行在 DSH `0.3.0-rc.4` 下测得。宿主不同，**不能**作为同条件直接比较。

| 版本 | 开卷 | 总 tokens | 加权成本 | 请求 | 峰值 | 工具调用（fill/probe/合计） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **NBC 0.3.4**（DSH 0.3.0-rc.4） | **100/100** | **24,864,628** | **15,856,679.2** | 171 | 231,248 | 67 / 151 / 218 |
| NBC 未发布迭代（0.3.4 基座；DSH 0.2.3） | 100/100 | 25,222,394 | 15,328,442 | 170 | 232,264 | 71 / 115 / 186 |
| NBC 0.3.3（DSH 0.2.3） | 100/100 | 25,276,392 | 15,454,670.4 | 170 | 232,954 | 69 / 211 / 280 |
| NBC 0.3.1（DSH 0.2.3） | 100/100 | 26,142,235 | 15,764,173.9 | 167 | 236,658 | 69 / 145 / 214 |

相对上一次未发布迭代（0.3.4 基座；DSH 0.2.3）：0.3.4 总 tokens −1.42%、加权成本 +3.45%、probe 工具调用 +31.30%、fill 工具调用 −5.63%、模型摘要 FACTS 从 0/4 提升到 17/17。由于 0.3.4 更换了评测环境且宿主升级到 0.3.0-rc.4，这个差值混合了版本差异与环境差异，不能单独归因于插件改动。

## 6. 产物与复现

- 0.3.4 结果：`result-large.json`、`answers.md`、`partial-answers.json`、`session.v4.jsonl.zstd`（仓库外本地工作区）。
- 0.3.4 审计：`audit-sem-s1.json`；原始运行日志保存在同一临时工作区。
- 评测环境：隔离的 Stage 与 DSH home 位于仓库外；运行配置不进入仓库。
- 历史 NBC 基线结果同样保存在仓库外本地工作区。

## 7. 剩余限制

- 仅完成单臂、单次运行；另一配置未运行，不能视为与历史 DSH 0.2.3 行同条件的测量。
- 没有在 DSH `0.3.0-rc.4` 上重跑 NBC 0.3.3 或上一次未发布迭代；历史 NBC 行只作方向性参考。
- 通用但非测试集级的结构启发式仍保留（例如检查点按角色/长度的截断、内核搜索角色权重、CJK token 计数、Markdown 代码围栏判定），未发现针对该评测小说的答案形态、章节或人物运行时抽取规则。
