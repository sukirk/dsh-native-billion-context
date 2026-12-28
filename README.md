<p align="center">
  <img src="icon.svg" width="104" height="104" alt="Native Billion Context logo">
</p>

<h1 align="center">dsh-native-billion-context</h1>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <strong>Native context folding for DeepSeek Harness</strong> — <em>fold history, keep the thread.</em>
</p>

<p align="center">
  A <code>ctx.compaction</code> backend that runs inside DSH: no HTTP proxy, no request rewriting, and no format-specific extraction. Folded conversations stay durable, searchable, fork-safe, and media-safe.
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
  DeepSeek Harness 0.3 · Web / CLI / ACP profiles · 100% in-process
</p>

---

> **Context folding at a glance:** on the 10M-character / 100-probe 1A benchmark, the latest measured build (0.3.6) scores **100/100** with **24.84M** total tokens, **15.77M** weighted cost, and a **231.9k** peak context. Against upstream `billion-context` 0.1.219, 0.3.6 uses **56.6% fewer** total tokens, **49.6% lower** peak context, and **76.5% less** cache read. Originals stay in the append-only session log for `decompress`, `search_context`, and `grep_context`.

It is the native counterpart of [billion-context](https://github.com/ranxianglei/billion-context). The compression core is [acp-kernel](https://github.com/ranxianglei/acp-kernel).

## Why

Long-running agent sessions accumulate history until every request pays for it: input tokens grow, latency rises, and cache behavior becomes less predictable. Folded context solves the window limit, but a naive summary loses detail, breaks replay, or lives outside the host where fork and media semantics cannot see it.

`billion-context` has already proven that a model-driven compression loop can keep long sessions affordable; however, it is not a DSH-native plugin and has unresolved limitations in forking (including cache reuse) and multimodal handling. This plugin is a DSH-native implementation, with additional optimizations:

- **Native by construction** — a fold is an ordinary sequence of `compaction/*` events plus a replacement message in the host session log. Resume, fork, replay, and Web UI already understand it.
- **Recoverable, not destroyed** — the append-only log keeps the originals. Search, count, page, or fetch them back with host surface sequence IDs.
- **Bounded, not hopeful** — advisory nudges are followed by a deterministic checkpoint at 90% of the budget, so an ignored nudge cannot grow the request forever.
- **Fork-safe and media-safe** — folded image and file blocks travel by attachment reference; an early-boundary fork materializes safe parent checkpoints into the child.
- **No sidecar** — no proxy process, port, HTTP rewriting, or format-specific adapters. The engine is a `ctx.compaction` backend in the same DSH process.

## How it works

![Architecture](docs/ARCHITECTURE.svg)

A fold writes the host's normal compaction envelope:

```text
compaction/start
compaction/summary        (summary + block ledger; rawOutput carries the ledger)
user/message              (surfaceOp: replace startSeq..endSeq; source: compact-checkpoint)
compaction/end
```

The original events are never deleted. The model-visible surface is a derived fold over the append-only log, which gives the engine four properties:

- **Resume** rebuilds the same surface from the log.
- **Fork** replays compaction events and replacement nodes. When the fork point is earlier than the parent's last checkpoint, the engine materializes safe `range-only` parent blocks into the child from the inherited raw prefix; a `conversation`-scoped block is never materialized across an earlier boundary.
- **Media** — image and file blocks in a folded span are copied by attachment reference into the replacement checkpoint, including early-boundary fork materialization. Multiple images/files are deduplicated by attachment id. A text-only model route receives the host's placeholder projection; a multimodal route can resolve the reference at read time.
- **Manual compaction** — when this engine is the active compaction backend, `/compact` selects a VCC-style retained-tail range (one recent turn, balanced tool pairs, never the system head) and compiles a sequence-pointered view from original text. Details remain recoverable through `decompress` / `search_context`. See [Install](#install) for the Web preset note.

### Selection and pressure

Compression is model-driven: the model calls `compress` with one or more disjoint surface ranges, a compact self-contained summary, and a required `facts` field. The engine validates the ranges, appends `facts` as the trailing `FACTS:` section, and commits the fold as host events; it never makes a second summarization call. Summaries preserve exact identifiers and quoting without assuming a content domain.

- Selection never breaks a tool-call/result pair, never folds the system head, and protects the current copy of an injected instruction file from being folded (which would make the host re-inject it).
- Pressure is advisory up to the hard guard: suggestions start at 45% of the budget, over-budget nudges at 75%, and emergency nudges at 95%. Normal and emergency nudges share one budget — at most three injections per user turn, normal at most once, and successive injections at least two steps apart.
- At 90% of the configured budget, `autoFold` compiles and writes a deterministic checkpoint itself — no model call — so long sessions stay inside a fixed budget even when the model ignores the advisory nudge.
- A provider-confirmed context overflow gets up to `maxOverflowRetries` engine-side recoveries before the original error is preserved.

The engine uses the host's token-meter vocabulary for `shadowedTokenCount` claims, so durable accounting does not overdraw the host meter on CJK-heavy sessions. Context-overflow recovery is bounded by `maxOverflowRetries` and is the only automatic model-free fold outside `autoFold`.

### The algebra of folding: tiers and bN boundaries

A fold is not a recursive summary of an old summary; it adds a directed node to the block ledger. Each block (written `bN` below) records `tier`, `parentBlockIds`, `shadowedSeqs`, `trigger`, `batchId`, and an optional `anchor`. The current `surface` is only a projection of “active root blocks + unfolded raw messages”; the log and ledger retain every old block and original message.

- **`tier` is lineage height, not fold count.** `child = min(max(parent tier) + 1, 3)`: no parent means tier 1; consuming a tier-1 block means tier 2; a parent at tier ≥ 2 means tier 3; folding a tier-3 block again stays at tier 3 (the cap). The same history can therefore be folded any number of times without the label increasing. For example, `b10` folds raw messages as tier 1, `b20` folds `b10 + b11` as tier 2, `b30` folds `b20 + b21` as tier 3, and `b31` folding `b30` stays at tier 3.
- **Repeated compression targets live checkpoints.** An old raw seq span is already shadowed: compressing it again returns `0 blocks` (`AlreadyCompressedRange`) while `decompress` still recovers the originals. A plain seq range that crosses an active checkpoint is rejected, and an inactive `bN` reports not active. The valid entry point is the currently active `bN` as `startSeq` / `endSeq`, or several active `bN` boundaries in one call; the new tier follows the highest parent.
- **Rollup is a pointer index, not a nested summary.** When active flat checkpoints reach 10 at ≥85% pressure, or when a 90% pressure event has no foldable raw range but at least 4 foldable checkpoints, `autoFold` rolls up to 8 oldest checkpoints into one flat pointer block (`MAX_ROLLUP_BATCH = 8`). Child `summary` bodies and originals are not written into the parent; each child keeps one pointer line, and details stay behind `decompress` / `search_context`. Surface size is not inflated by nested summaries: flat checkpoints trigger rollup at 10, and rollups add only pointer lines.
- **Sticky anchors carry semantic state upward.** The model may write a line-sized `anchor` (~200–300 tokens) per block; if omitted, the engine inherits the parent anchor or derives one deterministically from the summary. When rollup absorbs children, each child's anchor is lifted into the parent (at most 800 characters, ~200 tokens per child), so outcomes, open items, and exact identifiers remain visible after the summary body leaves the surface.

### Key design choices

- **The model owns meaning; the engine owns structure.** The model chooses breakpoints and writes `summary`, required `facts`, and optional `anchor`; the engine validates ranges, computes tiers, commits host events, and emits pointers. `autoFold`, rollup, and `/compact` share the same ledger and surface-replacement path without calling a second model; structural folds and semantic summaries can stack without competing for “the truth”.
- **Lossless log, bounded surface.** Every fold writes standard `compaction/*` events; originals, old summaries, FACTS, and media references remain in the log. `surface` projects only active roots and the unfolded tail. The search corpus covers every non-retired block (including inactive blocks) and expanded original messages, while raw messages still visible on the surface are not indexed because they are already in context. `search_context` searches summaries and originals; `grep_context` scans exact matches in shadowed originals only.
- **Two layers of pressure control, with host-native accounting.** The 45% / 75% / 95% nudges are advisory; one user turn allows at most 3 injections, normal at most 1, successive injections at least 2 steps apart, and the host and preset keep only one injection for the same step. `autoFold` at 90% is the deterministic backstop that does not depend on model cooperation. `shadowedTokenCount` uses the host token meter so CJK-heavy sessions do not overstate savings.
- **Temporary references stay out of the visible view.** Every nudge's compressible ranges and every tool's `Surface` tail refer to currently active blocks, never to dead `mNNNNN` ranges. If only old blocks remain, the choice is an active `bN` or a guided 0-block result rather than a silent success. The 0.3.6 1A audit recorded 6/6 successful `compress` calls, 0 no-ops, and 0 leaked m references.

## Features

- **Native and durable** — folds are host events, not an out-of-process wire rewrite. Resume and fork replay the same folded surface.
- **`/compact` works** — the engine implements `compactNow`; where this engine is the active compaction backend (CLI/TUI/headless, or a Web preset that mounts it), `/compact` produces a deterministic, sequence-pointered checkpoint.
- **Deterministic auto-fold** — at 90% of the configured budget, the engine folds the oldest eligible range with a compiled checkpoint (no model call).
- **Retrieval built for long histories** — paragraph-level search, a folded-message navigation index, targeted `decompress({ seq, query })`, exact `grep_context` counts, and `toFile` exports for the host's file tools.
- **Fork-safe, media-safe** — image and file blocks travel by attachment reference; early-boundary forks materialize safe `range-only` parent checkpoints.
- **DSH-native Web UI** — “上下文已压缩” expands the Markdown summary inline, using the host's own disclosure and Markdown components. A batch of blocks from one `compress` call is shown as one row.
- **Focused tool surface** — four model-callable tools: `compress`, `decompress`, `search_context`, and `grep_context`. `compress({ preview: true })` adds a read-only status/preflight mode (breakdown, nudge state, active blocks and compressible ranges; add `content` to dry-run validation and savings without writing). Full status and cache reports stay behind the `/acp` and `/acp-cache` commands instead of zero-use model tools.

## Install

### Requirements

- DeepSeek Harness `0.3.0` (verified with `0.3.0-rc.1`; the manifest also accepts `0.2.3-alpha.4` and later `0.3.x`)
- Node.js 20+
- A DSH profile that supports `dsh plugin` bundles (the Web profile is the main target)

### From GitHub

```bash
dsh plugin --profile web add github:sukirk/dsh-native-billion-context
```

Pin a release tag when one exists:

```bash
dsh plugin --profile web add github:sukirk/dsh-native-billion-context#v0.3.6
```

Replace `web` with the profile you use. The package ships its built `dist/`, so no build step is needed after installation. Restart the profile (or let its plugin manager reload it) and refresh the Web page.

The bundle patch disables the host's `compaction-basic` row and inserts `compaction-billion-context`; it leaves the host's `command-compact` row unchanged. Where that command runs against this host backend (non-Web profiles, or a Web preset that mounts this engine), `/compact` calls `compactNow`. To check the composition:

```bash
dsh --profile web --dump-config | grep -A 2 compaction-billion-context
```

### Web presets and `/compact`

DSH Web's shipped agent presets (`standard`, `chat`, `ptc`, `minimal`, `cordis`) each isolate their own compaction group and mount `@deepseek-ai/dsh-compaction-basic` inside it. The plugin's bundle patch replaces only the host-level row. After a plain install in a clean Web profile:

- this engine is the host backend: its tools, `/acp` and `/acp-cache` commands, advisory nudges, deterministic `autoFold`, overflow recovery, and inline summary UI are active for Web sessions;
- the preset's own `/compact` still calls that preset's isolated `compaction-basic`, because agent-scoped commands shadow the host command and the preset owns its own `ctx.compaction` service.

To make preset-side compaction (including `/compact`) run this engine in a shipped Web preset, override the preset declaration in your profile's `cordis.patch.yml`: copy `@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`, convert that `- insert:` block into an override by its Loader row id (`- id: preset-<id>`, `name: '@deepseek-ai/dsh-agent-preset'`, and the same `config`), then in the `compaction` group replace the `compaction-basic` row's `name` with `dsh-native-billion-context` (add `config: {}` or your engine options). Restart the profile and start a new session. CLI, TUI, headless, and ACP profiles without a preset-local compactor use this engine's host backend directly, so `/compact` is already handled there.

### From a local checkout

Build and test:

```bash
npm install
npm run typecheck
npm test
npm run build
```

Then point a profile at the checkout with a link dependency:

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

Run `pnpm install` in the profile directory and restart it. The plugin's host packages (`@deepseek-ai/dsh-*`) are supplied by the DSH installation that runs the profile.

## Configuration

Edit the engine settings from the **Plugins** page only: open **Plugins**, open **Native Billion Context** (`dsh-native-billion-context`), and click the row for component `compaction-billion-context` to open its configuration page. This entry is available on the Plugins page; it is not listed under Settings. No edit to `cordis.patch.yml` is required.

The configuration page exposes these six options. All of them are live-editable: saving applies the change to the running engine without restarting the profile. The values are stored in the profile's settings document and can be reset per field.

| Option | Default | Meaning |
| --- | --- | --- |
| `modelContextLimit` | `128000` | Sustainable input budget in tokens. `0` enables live-route auto-detection (the session's live projection, then a model probe, then the 128k fallback). |
| `nudgeMinContextLimitPct` | `0.45` | Lower advisory nudge bound; the model still decides. |
| `nudgeMaxContextLimitPct` | `0.75` | Over-budget advisory nudge line. |
| `nudgeEmergencyThresholdPct` | `0.95` | Emergency nudge line; normal + emergency share at most three injections per user turn and a two-step minimum gap. |
| `maxOverflowRetries` | `1` | Provider-confirmed context-overflow recoveries per unrelieved overflow. |
| `autoFold` | `true` | At 90% of the budget, fold the oldest eligible range with a deterministic compiled checkpoint. No model call. |

The default is a fixed 128k sustainable budget with `autoFold` enabled. This is deliberately smaller than a model's native window: the goal is to keep request size and total tokens bounded. Set `modelContextLimit` to another positive value for a different fixed budget, or to `0` to follow the live route's window.

There are no regex KEEP bands and no auxiliary summarization calls. Model-driven folds are written by the model; when this engine is the active backend, the manual `/compact` path and `autoFold` write a deterministic, sequence-pointered checkpoint compiled from original text.

## Tools

| Tool | Purpose |
| --- | --- |
| `compress` | Fold one or more disjoint surface ranges. `content` is an array, so one call can batch several blocks. Each entry requires `summary` and `facts`; the engine appends `facts` as a trailing `FACTS:` section so the durable index is always present. The optional one-line `anchor` (≈200-300 tokens) keeps the outcome, open items and exact identifiers visible when a later rollup absorbs the block; missing anchors inherit the parents' anchors or are derived deterministically from the summary. A read-only `preview: true` mode reports context breakdown, nudge state, active blocks/checkpoint seqs and compressible ranges without content, or validates `content` and estimates host-meter savings without writing. |
| `decompress` | Read originals of a compressed block. Supports paged reads, `{ seq, query, radius }` targeted windows, `startId` / `endId`, `toFile`, and `maxChars`. |
| `search_context` | Hybrid search over summaries and shadowed originals. Messages over ~1.8k characters are split into paragraph-aligned passages (`seq N#k`); a hit returns the matched passage, so ranking and display use the same span. |
| `grep_context` | Regex or literal scan with exact match counts and short snippets; one alternation pattern can cover multiple targets in a single call. |

Commands: `/compact` (host command; calls this engine when it is the active compaction backend — see [Web presets and `/compact`](#web-presets-and-compact)), `/acp` (status), and `/acp-cache` (surface/cache report).

The retrieval paths are designed in order of determinism:

1. With provenance known (a seq or block id from a checkpoint pointer, nudge, or search result), read it with `decompress({ seq, query })`.
2. Search by content with `search_context`.
3. Scan exact literals or regexes with `grep_context`; one alternation pattern can cover several targets.
4. Page or export a full block with `decompress` (`toFile`, `maxChars`) only when the faster paths are not enough.

`acp_delegate`, `acp_delegate_wait`, and `acp_delegate_cancel` from the upstream pi integration are intentionally not implemented: they are pi-specific subagent tools, and DSH has its own subagent tools.

## Web chat UI

The package includes a browser half (`client.js`) that is enabled by `dsh.client` in Web profiles. It shadows the stock automatic-compaction marker (`conversation.chat.node`, key `compaction`, priority `-1`) and renders:

- click-to-expand Markdown inline, without calling `ctx.sidebarRight`;
- the host's `DisclosureRow` plus the context-injection row's body geometry and typography;
- emphasized fixed labels (`[Model-written summary ...]`, `TASK AS OF THIS BLOCK:`, `Open objectives:`, `FACTS:`, `Source:`, status markers, and compiled-checkpoint `(seq N role)` prefixes), leaving fenced code untouched;
- the context-injection loading/error typography while the summary is being read;
- block provenance and sticky-anchor markers (`origin`, `trigger`, `taskRefs`, `anchor`) read from the durable block ledger. Nudge messages carry durable source metadata (`engine`, `turn`, `step`, `mode`, `activeBlocks`) that the host context-injection row can show without spending model-visible prompt tokens.

When one `compress` call lands several blocks, the browser half shows **one** row at the last block's position with aggregated item/token counts, and expanding it shows every block's summary inline. Grouping uses the durable `batchId` in the block ledger; legacy blocks without one fall back to the enclosing `tool/call compress … tool/result` window. No synthetic compaction events are added. Manual `/compact` command cards remain the host's renderer (whichever compactor handles them); see [Web presets and `/compact`](#web-presets-and-compact). A profile that does not load browser plugins (ACP, CLI, headless) simply ignores this half.

The browser half relies on DSH's `conversation.chat.node` slot and its `MarkdownText` / `DisclosureRow` components. The server half does not depend on it.

## Benchmark

**Setup.** One session per arm; a previously unpublished 760-chapter Chinese novel of **10,186,830 characters**; 64 fill turns of 12 chapters (~161k characters per turn); 100 open-book probes in 10 batches of 10 (20 each: direct fact lookup, natural language, multi-hop, arithmetic, chapter-level counting). The 0.3.4, 0.3.5 and 0.3.6 rows use DSH `0.3.0-rc.4`; the 0.3.0, 0.3.1, 0.3.3 and upstream rows use DSH `0.2.3-alpha.4`. All rows use DeepSeek V4.1 Flash. This is the single summary table for the 1A runs.

| Method | Open-book | Probe tool calls | Fill tokens | Question tokens | Total tokens | Weighted cost | Fill-end context | Flow-end context | Peak context | Uncached input | Cache read |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| dsh-native-billion-context 0.3.6 | **100/100** | **123** | <u>22.26M</u> | 2.58M | **24.84M** | 15.77M | **45.0k** | 81.7k | 231.9k (22.1%) | 14.70M | <u>10.08M</u> |
| dsh-native-billion-context 0.3.5 | **100/100** | <u>139</u> | **22.22M** | 3.46M | 25.68M | **15.36M** | 47.7k | 164.7k | **230.7k (22.0%)** | **14.16M** | 11.46M |
| dsh-native-billion-context 0.3.4 | **100/100** | 151 | 22.32M | **2.54M** | <u>24.86M</u> | 15.86M | <u>46.8k</u> | **35.9k** | <u>231.2k (22.1%)</u> | 14.76M | **10.01M** |
| dsh-native-billion-context 0.3.3 | **100/100** | 211 | 22.71M | <u>2.57M</u> | 25.28M | <u>15.45M</u> | 47.8k | <u>64.7k</u> | 233.0k (22.2%) | 14.31M | 10.91M |
| dsh-native-billion-context 0.3.1 | **100/100** | 145 | 23.29M | 2.85M | 26.14M | 15.76M | 51.8k | 71.0k | 236.7k (22.6%) | 14.54M | 11.53M |
| dsh-native-billion-context 0.3.0 | **100/100** | 185 | 23.14M | 3.49M | 26.63M | 15.83M* | 51.0k | 85.4k | 235.7k (22.5%) | 14.55M | 12.00M |
| upstream billion-context 0.1.219 | **100/100** | 208 | 43.61M | 13.62M | 57.23M | 18.67M | 181.7k | 192.8k | 459.9k (43.9%) | <u>14.30M</u> | 42.84M |

**Table notes.** Bold marks the best value in each column (all open-book rows tie at 100/100 and are bold); underline marks the second-best; lower is better except for open-book. “Probe tool calls” is the probe-phase count used by the original 0.3.3 table; for the 0.3.0 and upstream rows, the original single tool-call figure is reproduced. Fill / probe / total tool calls are 66 / 123 / 189 for 0.3.6, 66 / 139 / 205 for 0.3.5, 67 / 151 / 218 for 0.3.4, 69 / 211 / 280 for 0.3.3, and 69 / 145 / 214 for 0.3.1. All rows use 74 turns (64 fill + 10 probe batches) and a 1,048,576-token window. API requests were 167 / 169 / 171 / 170 / 167 / 179 for 0.3.6 / 0.3.5 / 0.3.4 / 0.3.3 / 0.3.1 / 0.3.0. Weighted cost is `uncached input + 0.1 × cache read + output`; the 0.3.0 figure marked `*` is recomputed from its reported components. 0.3.2 has no standalone 1A run.

**What the 0.3.6 run shows.** The 0.3.6 build (tag `v0.3.6`, `dist/index.js` SHA-256 `aaa3c19c…`) scored **100/100** (20/20 in every family) with **24.84M** total tokens, **15.77M** weighted cost, 167 requests, a **231.9k** peak, 45.0k fill-end and 81.7k flow-end contexts, and 66 fill / 123 probe / 189 total tool calls. All **23/23** model-written summaries contain `FACTS:`. The audit recorded **6/6** successful `compress` calls, **0** no-op compressions, **0** `mNNNNN` leaks, **0** removed-tool calls and **0** tool errors; all 6 results ended with fresh `Surface` / checkpoint-seq tails. The run made **0** `compress({ preview: true })` calls; **17/23** model blocks carried the optional explicit anchor. Against 0.3.5, total tokens fell **3.28%** and question tokens **25.49%**, while weighted cost rose **2.61%** because cache-read tokens fell **12.06%** and uncached input rose **3.84%**. Against 0.3.4, total tokens and weighted cost are near parity (**−0.11%** and **−0.57%**).

**Against upstream `billion-context`.** The latest 0.3.6 row against upstream `billion-context` 0.1.219: **24.84M** vs **57.23M** total tokens (**−56.6%**), **231.9k** vs **459.9k** peak context (**−49.6%**), **10.08M** vs **42.84M** cache read (**−76.5%**), and **15.77M** vs **18.67M** weighted cost (**−15.5%**).

**Metric definitions.** “Fill-end” is the last assistant request's `totalTokens` after the 64 fill turns; “flow-end” is the value after the 10 question batches; “peak” is the maximum provider-reported request `totalTokens`; “uncached input” and “cache read” come from the provider usage fields (`input`, `cacheRead`, `total`). Peak percent is relative to the model's 1,048,576-token window. The configured engine budget is 128k; peak can exceed it when one turn is larger than the budget.

**Scope of the suite.** The arithmetic family includes both numbers in the question itself, so that family measures arithmetic rather than retrieval; the counting family requires exact enumeration over the novel. Detailed audits: [0.3.6](docs/BENCH-0.3.6-1A.md), [0.3.5](docs/BENCH-0.3.5-1A.md), [0.3.4](docs/BENCH-0.3.4-1A.md).

## Compared with upstream

[`billion-context`](https://github.com/ranxianglei/billion-context) is a mature wire-level proxy that supports multiple agents. This plugin is not a proxy; it is a native DSH compaction backend. They share the model-driven compression idea, but make different trade-offs.

| Area | upstream billion-context | dsh-native-billion-context |
| --- | --- | --- |
| Form factor | Out-of-process proxy that rewrites outbound requests; also ships DSH integration | In-process `ctx.compaction` backend inside DSH |
| Hosts | pi, OpenCode, Codex, Claude Code, Kimi, DSH, and others | DSH-native (in-process `ctx.compaction` backend) |
| Session log | In the DSH lane, compression happens on the wire; the host does not get compaction events | Standard `compaction/start → summary → replacement → end` events in the host log |
| `/compact` | Its DSH bundle disables `command-compact` and `compaction-basic` | `compactNow` is implemented; `/compact` uses the engine wherever it is the active compaction backend (Web presets must mount it — see [Web presets and `/compact`](#web-presets-and-compact)) |
| Pressure control | Upstream's own automatic proxy compaction policy | Advisory nudge band plus deterministic `autoFold` at 90% of the budget |
| Resume / fork | Depends on proxy state and host replay | Folded surface is derived from the host log and rebuilt on resume/fork |
| Large tool outputs | Proxy-side storage and retrieval | Host-side block ledger; paged `decompress`, `toFile`, exact `grep_context` |
| Media | Supported by the proxy's request pipeline | Durable attachment references in checkpoints, including early-boundary forks |
| DSH Web chat | No host compaction rows to preview | Inline Markdown summary, batch grouping, no dependency on the right sidebar |
| pi-only subagent tools | `acp_delegate*` | Not applicable; DSH uses its own subagent tools |

### Gaps and fixes addressed in the native design

- **Restored `/compact`.** Upstream's DSH bundle disables the host's `/compact` command because its wire guard rejects that host-side call. This plugin implements the `ctx.compaction` contract, so `/compact` produces a real, durable checkpoint wherever this engine supplies `ctx.compaction` (CLI/TUI/headless, or a Web preset that mounts it).
- **Compression is visible in the session log.** Every folded block has a `compaction/summary` with its ledger, checkpoint sequence, and shadowed range. The `/acp` command can audit it, and a fork/resume can rebuild the surface.
- **Early-boundary fork is safe.** A child forked before the parent's last checkpoint gets the parent's safe `range-only` blocks, with media references, without leaking a `conversation`-scoped block.
- **Retrieval is direct.** The folded-message index, paragraph-level search, targeted `decompress({ seq, query })`, and `grep_context` turn long-history recall into a bounded lookup instead of a whole-message dump. The sequence IDs are host surface IDs, not private proxy refs.
- **A pressure guard that does not call a model.** `autoFold` compiles a deterministic checkpoint at 90% of the budget. It prevents an ignored nudge from growing the request without bound.
- **Load-safe DSH 0.3 integration.** Optional command registration is guarded, image output schemas are accepted by DSH 0.3's tool-schema DSL, and host packages are resolved from the running DSH installation.

### Trade-offs and known limits

- **`autoFold` rewrites the visible prefix.** Against upstream `billion-context` 0.1.219, 0.3.6 uses 24.84M vs 57.23M total tokens and 10.08M vs 42.84M cache read, while raw uncached input is 14.70M vs 14.30M (about 2.8% higher). At a cache-read price of 10% of input and equal output price, weighted cost is about 15.5% lower for this plugin; if cache reads were free, the upstream arm's slightly smaller uncached input would make it marginally cheaper.
- **`autoFold` is not a semantic summary.** It keeps sequence pointers and original snippets, not a model-written distillation. Closed-book recall can be lower than with a model-written summary. If memory-only recall matters more than a hard budget ceiling, set `autoFold: false`.
- **A single huge turn can exceed the budget.** The guard keeps at least the latest complete turn. In the benchmark a 12-chapter fill turn could exceed 128k on its own, so the observed peak was 235.7k. This is a limit of any “keep the latest turn” policy, not a failure to fold older turns.
- **Web presets can isolate their own compaction row.** Web's built-in agent presets ship a realm-local `compaction-basic`; the default bundle patch replaces only the host-level row. As a result, in a clean Web profile the preset's `/compact` still uses that local compactor, while this engine's tools, `/acp`, `/acp-cache`, nudges, `autoFold`, and inline summary UI operate from the host backend. To make preset `/compact` use this engine, mount it in the preset explicitly — see [Web presets and `/compact`](#web-presets-and-compact).
- **The browser half depends on host UI slots.** It uses the DSH Web chat's `conversation.chat.node`, `MarkdownText`, and `DisclosureRow`. A future DSH chat UI change may require a small update; the server half is independent.

## Development and verification

```bash
npm install
npm run typecheck
npm test
npm run build
npm pack --dry-run
```

- `npm test` — **75/75** tests pass.
- `npm run typecheck` — clean.
- `npm run build` — succeeds; `dist/index.js` inlines `acp-kernel`.
- `npm pack --dry-run` — includes `dist`, `client.js`, `cordis.patch.yml`, `docs`, `locale`, `icon.svg`, `README.md`, `README.zh.md`, `LICENSE`, and `NOTICE`.
- Verified with DSH `0.3.0-rc.1` and `0.2.3-alpha.4` host packages. The Web half was loaded and exercised in a DSH `0.3.0-rc.1` Web profile (inline summary, Markdown rendering, batch grouping, no right-sidebar dependency).

The test suite covers summary framing, sequence-pointered checkpoints, `/compact` on a real `Session`, image retention through a compaction checkpoint, early-boundary fork materialization, refusal to materialize a `conversation`-scoped block across an earlier boundary, multi-image deduplication, fork seed creation, paragraph splitting, query windows, and the block-ledger parsing. See `tests/`.


## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the upstream works this project is derived from (billion-context, acp-kernel, billion-context-dsh, and the DeepSeek Harness host protocol).
