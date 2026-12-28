import { Context } from '@deepseek-ai/cordis';
import { CompactionEngine, CompactionTrigger, CompactionResult } from '@deepseek-ai/dsh-compaction';
import { CompressionState, Config, CompressionCore, CoreMessage } from 'acp-kernel';
import { Agent } from '@deepseek-ai/dsh-agent';
import { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { ToolDefinition } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm';

/**
 * per-session ACP kernel state.
 *
 * The in-memory map holds the exact acp-kernel `CompressionState` while a
 * session is live. Durability does not rely on a sidecar file: every durable
 * compression writes a `compaction/summary` event whose shadowed range and
 * summary re-derive the block ledger (`rebuildBlockLedger` in region.ts), so a
 * restarted engine can answer decompress/search/status from the session log
 * alone — DSH's "log is the source of truth" model.
 *
 * Tier-2/3 distillation additionally requires the kernel state to KNOW the
 * blocks: `syncBlocks` deactivates a block whose consumed messages are absent
 * from the message array, and `resolveBoundaries` refuses to anchor a block
 * ref it cannot find — so on first access for a session that already has
 * durable blocks (e.g. after a server restart), the kernel blocks are
 * REHYDRATED from the ledger before use. Live updates continue through `set`.
 * @module dsh-native-billion-context/state
 */

declare class AcpStateStore {
    /**
     * Live kernel states, capped by an LRU policy (issue #113): once the cap is
     * reached the coldest session's state is dropped, and its next access
     * rehydrates through stateFor's log-rebuild path below. Rehydration is
     * deterministic — bN ids are recorded in the durable event or synthesised
     * in ledger order, and run ids continue after the rehydrated max — so block
     * identity survives eviction exactly as it survives a restart. Kernel
     * fields that reset on eviction (tokenSnapshot, nudge cadence, stats
     * counters) all self-heal on the session's next turn.
     */
    private readonly states;
    constructor(limit?: number);
    /** Kernel state for one session, initialised on first access. */
    stateFor(session: Session): CompressionState;
    set(session: Session, state: CompressionState): void;
    delete(session: Session): void;
}

/**
 * Kernel configuration assembly — the DSH counterpart of billion-context-pi's
 * `resolveConfig`: build acp-kernel's `Config` from adapter-level knobs.
 *
 * The kernel's own defaults are 45%–75%, emergency 95%, growth 5%, protected
 * last messages 5. The engine keeps that band; the model decides and there is
 * no automatic fold. Every knob remains optional and an omitted value keeps the
 * kernel default.
 * @module dsh-native-billion-context/config
 */

/** The kernel-facing knobs shared by the nudge path and the compress tool. */
interface KernelConfigInput {
    readonly modelContextLimit: number;
    /** Nudge window lower bound (usage fraction; validation only — the growth-driven trigger has no percentage floor). */
    readonly nudgeMinContextLimitPct?: number;
    /** Nudge window upper bound — over-limit guarantee line. */
    readonly nudgeMaxContextLimitPct?: number;
    /** Emergency nudge threshold (bypasses per-turn dedup; capped at 3 injections per user turn). */
    readonly nudgeEmergencyThresholdPct?: number;
}
/**
 * Assemble the kernel config: `defaultConfig(limit)` merged with the optional
 * nudge thresholds (merged into the defaults, never replacing them wholesale).
 */
declare function kernelConfigFor(input: KernelConfigInput): Config;

/**
 * Auto context-window detection — resolve the model's real context window
 * from the host LLM runtime instead of trusting a hardcoded config default,
 * plus the adapter's per-request output cap (the output reservation subtracted
 * from it so pressure decisions run against the SUSTAINABLE input budget, not
 * the raw window).
 *
 * `agent.ctx.llm` (the cordis `LlmRuntime` service) exposes
 * `resolveModelInfo(provider, model)` →
 * `{ context: { contextWindow }, defaultMaxTokens }` — the exact-route
 * capacity the adapter learned from the provider API (pi-ai reads
 * `context_window`/`context_length` during discovery) plus the output cap it
 * applies when callers omit one. Probing is a standalone capability query —
 * no request is sent.
 * @module dsh-native-billion-context/window
 */

/** Fallback window when auto-detection is unavailable. Same default as acp-kernel's `defaultConfig`. */
declare const DEFAULT_CONTEXT_WINDOW = 128000;
/** The effective context window plus where it came from. */
interface AcpWindow {
    /** Effective context window in tokens. */
    readonly limit: number;
    /** Where the limit came from. */
    readonly source: 'explicit' | 'auto' | 'projection' | 'default';
    /**
     * Route the window was resolved for. 'auto' reports the probed route;
     * 'projection' returns also set it, from the session's LIVE route (its last
     * `request/context` event) — NOT `agent.options`, which is a stale snapshot
     * after a mid-session model switch; `agent.options` is the fallback only
     * before the session has recorded any route. (Inert today: windowSourceLabel
     * never reads these fields for the projection source.)
     */
    readonly provider?: string;
    readonly model?: string;
    /**
     * True only when auto-detection was ATTEMPTED and failed (the probe threw or
     * the model API disclosed no window), so the fallback limit is in use. Not
     * set for explicit config, a successful probe, or disabled auto-detection —
     * those must not look like a failure (issue #63: a misconfigured gateway
     * silently fell back to 128K and produced false emergency nudges).
     */
    readonly probeFailed?: boolean;
    /**
     * The model's TOTAL context window in tokens, before the output reservation
     * was subtracted. Set only when `outputReserved` is set:
     * `limit = rawLimit - outputReserved`.
     */
    readonly rawLimit?: number;
    /**
     * The adapter's per-request output cap (`defaultMaxTokens`) in tokens,
     * subtracted from `rawLimit` to yield `limit` — the output reservation the
     * provider guarantees at the end of the window on every request. Set only
     * when the host discloses it and it is smaller than the raw window.
     */
    readonly outputReserved?: number;
}
/**
 * Read the live context window from the host session projection
 * (`contextPressure.contextWindow` — the newest recorded route capacity).
 * This tracks the session's CURRENT route: after a mid-session model switch
 * `agent.options.provider/model` stays a stale snapshot, so probing THAT route
 * yields the previous model's window (a 1M-window session read as ~96K →
 * false EMERGENCY nudges at 300%+ usage). The projection is refreshed by the
 * host on every request, so it follows the real model without any config.
 * Returns null when the host exposes no projection or disclosed no window.
 */
declare function projectedContextWindow(agent: Agent): number | null;

/**
 * Model-facing tools: compress / decompress / search_context / grep_context,
 * registered through `ctx.tools` (defineTool).
 *
 * compress is the heart of ACP: the model writes the summary and the tool
 * lands it as a durable surface replacement (no second LLM summarization
 * call). decompress recovers shadowed content read-only from the log (DSH
 * keeps the originals — V5). search_context scores blocks rebuilt from the
 * log. grep_context scans folded messages with regex/literals. Slash commands
 * (`/acp`, `/acp-cache`) expose status and cache reports outside the model
 * tool surface.
 * @module dsh-native-billion-context/tools
 */

interface ToolEnvironment extends KernelConfigInput {
    readonly kernel: CompressionCore;
    readonly store: AcpStateStore;
    /** Resolve the effective context window for an agent (optional: status falls back to modelContextLimit). */
    readonly windowFor?: (agent: Agent) => Promise<AcpWindow>;
    /**
     * Call ids of compress invocations that created a durable block. The engine
     * listens for the matching `tool/result` and hides the call/result pair from
     * the surface, preventing the compaction summary from sitting between them
     * (strict providers reject that sequence with HTTP 400).
     */
    readonly compressCallIdsToHide?: Set<string>;
    /** Fold all currently eligible history into a compiled checkpoint (the
     *  `absorb` tool). Returns the folded seq list, or null when nothing is
     *  foldable. Wired by the engine to its foldLargest path. */
    readonly foldNow?: (agent: Agent, signal: AbortSignal) => Promise<{
        shadowedSeqs: number[];
        summarySeq?: number;
    } | null>;
}
declare function makeTools(env: ToolEnvironment): ToolDefinition[];

/**
 * The ACP system-prompt section: the load-bearing compression guidance lives
 * here, ONCE, instead of being re-sent with every nudge. The nudge itself stays
 * a short, advisory notice — ACP is model-driven, the model decides whether and
 * when to compress.
 *
 * The text is DEFAULT_PROMPTS.systemPromptTemplate rendered with the kernel's
 * COMPRESS_PHILOSOPHY and HOW_TO_COMPRESS_RULES; hosts can override the whole
 * section via `config.prompts.systemPrompt`.
 * @module dsh-native-billion-context/system-prompt
 */
declare const ACP_SYSTEM_PROMPT: string;
/** System-prompt section order: tool guidance lives in 100–199. */
declare const ACP_SYSTEM_PROMPT_ORDER = 150;

/**
 * Built-in prompt texts: the model-visible system prompt, tool descriptions,
 * nudge tier line, and range-table templates rendered with `{identifier}`
 * placeholders (literal braces like `compress({ content: [...] })` stay
 * untouched).
 * @module dsh-native-billion-context/prompts
 */
/** Replace `{identifier}` placeholders; throw if a referenced key is missing. */
declare function renderTemplate(template: string, vars: Record<string, string | number>): string;
declare const DEFAULT_PROMPTS: {
    readonly nudge: {
        readonly tier: "Tier {tier}: {count} tier-{prevTier} block(s) distillable ({tokens} tokens) — distill them by compressing their checkpoint seq(s) [seqs {seqs}] as one range: compress({ content: [{ startSeq: {firstSeq}, endSeq: {lastSeq}, summary, facts }] }).";
    };
    readonly rangeTable: {
        readonly header: "Surface: {surface}";
        readonly title: "Compressible ranges ({count}, oldest first; exact surface seqs — usable as-is):";
        readonly line: "  - seq {start}..{end} — {count} messages, ~{tokens} tokens [tool {toolPct}% | text {textPct}%]{media}";
        readonly footer: string;
    };
    readonly tools: {
        readonly compress: "Replace consumed surface spans with dense self-contained summaries. Single or batched disjoint entries in ONE call; call compress alone in its assistant step so its reasoning and tool pair can be pruned. Takes surface seqs (from Surface:/nudge) or a block id (bN) to distill (tier 2/3). Put the exact-value index in the required facts field (or \"none\"); the engine appends it as the trailing FACTS: section. Optional anchor (≈200-300 tokens, one line) keeps the outcome, open items and exact identifiers visible when a later rollup takes this block in. Optional verifiedReadings records prior successful checks. Read-only preview: compress({ preview: true }) returns the current context breakdown, nudge status, active blocks and compressible ranges; add content with preview:true to validate ranges and estimate reclaimed tokens. Preview never writes a block or advances nudge state — use it when no nudge fires or before a tricky compress.";
        readonly decompress: "Read-only recovery of folded originals (blockId as bN/compaction id; omit with seq). Pass query to return focused windows around matches instead of full text; toFile exports large blocks.";
        readonly searchContext: "Hybrid search over folded summaries and paragraph-indexed originals. Returns passage hits (seq N#k) and block refs for decompress. Use short exact terms; on weak hits switch to decompress({ seq, query }) or grep_context.";
        readonly grepContext: "Exact regex/literal scan over folded messages with counts and short snippets. One alternation pattern (a|b|c) can cover several targets in a single call.";
    };
    readonly systemPromptTemplate: "Active Context Pruning (model-driven): you decide when to fold consumed history; nudges are advisory.\n\n# Timing\n- Fold consumed outputs (completed subtasks/phases, dead-end exploration, bulky logs/diffs, duplicate reads, resolved threads) to keep working context lean. Compress by need, not percentage.\n- Unsure what is compressible, or no nudge fired? Call `compress({ preview: true })` for a read-only status/range report; include content to dry-run a planned call without writing.\n- Keep live: active step inputs, the latest user message, protected policy rows, and verbatim sources still needed for citation/audit.\n\n# Writing a Summary (compress)\nEach summary becomes the sole record of its span — self-contained, plain unicode (no \\uXXXX), scannable bullets grouped by theme. Frame task state as history (\"TASK AS OF THIS BLOCK: ...\"), never a live instruction.\n- Keep verbatim: exact names, locations, and load-bearing wording; literal quotes and any exact string that cannot be reconstructed; comparison values and the mechanism behind them; decisions and their rationale (\"chose X over Y because Z\"); constraints, versions, configs, thresholds; user intent (short verbatim quote ONLY with its seq, e.g. `User said (seq 132): \"...\"`, else paraphrase); goal + pivots; purpose behind each action; open TODOs/questions; key seq refs (`seq 420`).\n- Open objectives: carry one line `Open objectives: <text> (ref)` for every still-open user objective. Re-carry verbatim at every tier until completed or superseded.\n- Mid-task state handoff: where you are, remaining TODOs, dead ends ruled out, completed artifacts + paths.\n- Drop the vessel, keep the signal: verbose logs after extracting results/errors; duplicate reads; spent search hits; dead-ends as one line (\"tried X, failed because Y\"). For each large dropped item, write one line describing what it covers (not just its path).\n- Put the exact-value index in the required `facts` field; the engine appends it as the trailing `FACTS:` section (write `none` when none exist).\n- Sticky anchor: pass the optional one-line `anchor` (≈200-300 tokens) whenever the range holds an outcome, open item, or exact identifier that must survive a later rollup. Parent rollups inline each child's anchor under its pointer; an omitted anchor is inherited from distilled parents, otherwise only the pointer survives.\n- Self-clean: call `compress` ALONE in its assistant step (no sibling tool calls). The engine then prunes that step's reasoning and call/result pair from the visible surface; a mixed step cannot be pruned without losing sibling results.\n\n# Tiered Distillation (compressing checkpoint nodes)\n- Tier 2 (50-150 tok/source block, header excluded): start with `Source: bN+bM (XK→YK tok, Zx). [topic]`. Merge related blocks. Keep outcomes, decisions+rationale, lessons (\"tried X, failed because Y\"), constraints, architectural choices, named artifacts/identifiers, `[SUPERSEDED]/[OBSOLETE]` markers, and `Open objectives:`. Drop line numbers, raw logs/output, intermediate process detail, review chatter.\n- Tier 3 (30-60 tok/source block, header included): start with `Source: bN+bM (XK→YK tok, Zx). [topic]`. 1-3 lines: `[subject] — [outcome ≤8 words]`. Keep completed outcomes, pending work + `Open objectives:`, architectural choices, hard constraints; drop rationale, old lessons, obsolete blocks.\n\n# Retrieval\n1. Provenance known (seq or block id from a checkpoint pointer, nudge, or search result) → `decompress({ seq, query })` (or page the block).\n2. Multiple literal/regex targets → `grep_context` with ONE alternation pattern (`a|b|c`) instead of one call per item.\n3. Unknown wording/location → `search_context` with short exact terms, then targeted `decompress({ seq, query })` (or `grep_context` on weak hits).\n4. Large exports → `toFile`.";
};
type ResolvedPrompts = typeof DEFAULT_PROMPTS;
declare function renderSystemPrompt(prompts?: ResolvedPrompts): string;

/**
 * durable block-ledger encoding inside `compaction/summary`.
 *
 * The frozen released-v0 reader (`@deepseek-ai/dsh-session-format-v0-to-v1`)
 * validates every `compaction/summary` payload against an EXACT member
 * allow-list and rejects the first member outside it (issue #141). The six ACP
 * tier/lineage fields used to be written as top-level members, which bricked
 * every pre-upgrade v0 session log the moment the host switched to that
 * reader.
 *
 * The fix moves those fields OUT of the top-level members and INTO the already
 * admitted optional `rawOutput` member, as one text content block carrying a
 * namespaced JSON object. The frozen reader sees only admitted members; the
 * namespaced payload survives losslessly and round-trips back through
 * {@link decodeAcpBlockLedger}. `compaction/*` events are log-only, so this
 * block is inert to the model and to surface derivation — pure durable storage.
 *
 * Decode is strict on the marker/version but lenient per-field, and it NEVER
 * throws: an unknown/absent marker or a future version yields "no ledger data"
 * (the caller falls back to tier-1 reconstruction). Old files and future format
 * generations must degrade, not brick.
 * @module dsh-native-billion-context/block-ledger
 */

/**
 * The ACP tier/lineage fields carried durably per compressed block so a
 * restarted engine rehydrates the SAME kernel blocks (tier, lineage, coverage)
 * instead of collapsing everything to tier 1, plus verified readings.
 */
interface AcpBlockLedgerPayload {
    /** Compression tier: 1 (message range), 2 (distills tier-1), 3 (distills tier-2). */
    readonly tier?: 1 | 2 | 3;
    /** The acp-kernel block id (`bN`) created for this transaction. */
    readonly kernelBlockId?: string;
    /** Short block label (kernel `CompressionBlock.topic`). */
    readonly topic?: string;
    /**
     * Groups the blocks created by one `compress` tool call. The browser half
     * uses it to render one disclosure row for a batched call instead of one
     * row per block. Absent on legacy blocks (each renders on its own).
     */
    readonly batchId?: string;
    /** Durable compaction ids of the blocks distilled into this one. */
    readonly parentBlockIds?: readonly string[];
    /** The kernel block's direct message ids at creation (raw CoreMessage ids). */
    readonly directMessageIds?: readonly string[];
    /** The kernel block's effective message ids at creation (raw CoreMessage ids). */
    readonly effectiveMessageIds?: readonly string[];
    /** acceptance readings already green before compression (e.g. "t0-fastpath 8/8"). */
    readonly verifiedReadings?: readonly string[];
    /** Total tokens of the original raw messages covered by this block (for rollups). */
    readonly effectiveTokenCount?: number;
    /**
     * What the summary was allowed to read when it was written. `range-only`
     * summaries were compiled from the folded span alone and are safe to
     * materialize into an earlier fork; `conversation` summaries used the live
     * conversation and must never be injected across an earlier boundary.
     * Absent on legacy blocks (treated as conversation).
     */
    readonly summaryScope?: 'range-only' | 'conversation';
    /**
     * Sticky semantic anchor for rollup: a compact (≈200–400 tokens) digest of
     * the outcome, open items, and exact identifiers that must survive when a
     * parent rollup hides this block's summary. Inlined under the child pointer.
     */
    readonly anchor?: string;
    /** Producer of this block: model compress, deterministic engine, or Timeline. */
    readonly origin?: 'model' | 'engine' | 'timeline';
    /** What triggered the fold (explicit call, pressure, overflow, rollup, manual, task boundary). */
    readonly trigger?: 'explicit' | 'pressure' | 'overflow' | 'rollup' | 'manual' | 'task-boundary';
    /** Timeline task ids this block is associated with (future TimelineFold wiring). */
    readonly taskRefs?: readonly string[];
}

/** One durable ACP block as rebuilt from the session log. */
interface AcpBlockLedgerEntry {
    /** The compaction transaction id (stable block identity). */
    readonly blockId: string;
    readonly summary: string;
    /** The block's short label (kernel `CompressionBlock.topic`), when the compress request carried one. */
    readonly topic?: string;
    readonly shadowedSeqs: readonly number[];
    readonly shadowedTokenCount: number;
    readonly start: number;
    readonly end: number;
    /** Compression tier: 1 (message range), 2 (distills tier-1 blocks), 3 (distills tier-2 blocks). Legacy blocks default to 1. */
    readonly tier: 1 | 2 | 3;
    /** Compaction ids of the blocks this block distilled (parents). Empty for tier-1 blocks. */
    readonly parentBlockIds: readonly string[];
    /** The acp-kernel block id (`bN`) created for this transaction — absent for legacy blocks (synthesised by order). */
    readonly kernelBlockId?: string;
    /** The surface seq of this block's checkpoint summary node (derived from the log; null when the node is gone). */
    readonly summarySeq?: number;
    /** The kernel block's raw direct/effective message ids at creation (recorded since the tier feature; absent for legacy). */
    readonly directMessageIds?: readonly string[];
    readonly effectiveMessageIds?: readonly string[];
    /** Total tokens of the original raw messages covered by this block (for rollups). */
    readonly effectiveTokenCount?: number;
    /** acceptance readings that were already green before compression (absent when the compress call carried none). */
    readonly verifiedReadings?: readonly string[];
    /** Summary read scope; absent on legacy blocks and treated as conversation. */
    readonly summaryScope?: 'range-only' | 'conversation';
    /** Sticky semantic anchor inlined into parent rollups (~200–400 tokens). */
    readonly anchor?: string;
    /** Producer of this block (model / engine / timeline). */
    readonly origin?: AcpBlockLedgerPayload['origin'];
    /** Trigger that caused this fold. */
    readonly trigger?: AcpBlockLedgerPayload['trigger'];
    /** Timeline task ids attached to this block. */
    readonly taskRefs?: readonly string[];
    /** Unix epoch ms of the compaction/summary event. */
    readonly createdAt: number;
}
/** The open turn number, or null when the log ends between turns. */
declare function findOpenTurn(events: readonly SessionEvent[]): number | null;
/**
 * Reject a second concurrent compaction for the same session.
 *
 * Compaction is synchronous and a session is single-writer, so a
 * `compaction/start` with NO matching `compaction/end` in the durable log can
 * only be a stale leftover from a prior run that died mid-write (a hard kill,
 * not a caught throw — every caught throw is paired with a compensating
 * `compaction/end` in runCompactionTransaction). Such a leftover must NOT
 * permanently block every later compress call: this treats it as stale,
 * surfaces it once, and lets a new compaction proceed. The old "already
 * active" throw only fired when a genuine concurrent compaction existed,
 * which the synchronous single-writer premise makes impossible.
 */
declare function assertNoActiveCompaction(events: readonly SessionEvent[]): void;
/**
 * A requested range whose EVERY live message was already shadowed by one or
 * more blocks. The compress tool catches this and reports the range as already
 * compressed (with the covering block ids) instead of folding block summary
 * nodes as plain messages or erroring out. Distillation stays an explicit act:
 * target a LIVE checkpoint seq directly to distill (tier 2/3).
 */
declare class AlreadyCompressedRangeError extends Error {
    readonly start: number;
    readonly end: number;
    readonly coveringBlockIds: readonly string[];
    constructor(start: number, end: number, coveringBlockIds: readonly string[]);
}
interface ResolvedSurfaceRange {
    readonly start: number;
    readonly end: number;
    /**
     * True when the requested edges were not on the current surface and were
     * remapped to the still-live content of the requested span (an earlier
     * compression shadowed them). Callers surface this so the model sees what
     * was actually compressed instead of silently shadowing a different span.
     */
    readonly recovered?: boolean;
}
/**
 * Validate one inclusive surface span and adjust its edges to a
 * tool-pairing-balanced range whose boundaries anchor (bare-`${seq}` ref,
 * multi-call sub-id, or empty-result fallback — see anchorsRangeEdge,
 * issue #155). Reversed ranges throw. An edge that sits inside a
 * tool-call/result pair is first nudged inward to the nearest clean cut; if
 * that collapses the range (e.g. the model asked for a SINGLE tool result,
 * which can never be balanced alone), the range EXPANDS outward to the
 * enclosing clean pair instead — a lone tool message is almost always a
 * "consumed output" the model genuinely wants to compress. The returned range
 * is what a caller should actually shadow.
 *
 * Missing edges are NOT an immediate error: the seqs were probably shadowed by
 * an earlier compression (stale nudge table / old compress result). The span
 * is rebuilt from its still-live remainder via recoverStaleRange — a fully
 * shadowed span throws AlreadyCompressedRangeError, a genuinely unknown edge
 * throws the not-in-surface guidance error. The returned range is what a
 * caller should actually shadow.
 */
declare function resolveSurfaceRange(session: Session, start: number, end: number): ResolvedSurfaceRange;
/** The surface seqs shadowed by the inclusive positional span. */
declare function shadowedSeqsOf(session: Session, start: number, end: number): number[];
interface CompactionTransactionInput {
    readonly start: number;
    readonly end: number;
    readonly shadowedSeqs: readonly number[];
    readonly summary: ContentBlock[];
    readonly shadowedTokenCount: number;
    readonly provider: string;
    readonly model: string;
    /** Short block label (kernel `CompressionBlock.topic`) — persisted so a restarted engine rehydrates it. */
    readonly topic?: string;
    /** Compression tier of this block (default 1). */
    readonly tier?: 1 | 2 | 3;
    /** The acp-kernel block id (`bN`) created by the kernel for this transaction. */
    readonly kernelBlockId?: string;
    /** Compaction ids of the blocks distilled into this one. */
    readonly parentBlockIds?: readonly string[];
    /** The kernel block's direct/effective message ids (raw CoreMessage ids) — recorded for faithful rehydration. */
    readonly directMessageIds?: readonly string[];
    readonly effectiveMessageIds?: readonly string[];
    /** Total tokens of the original raw messages covered by this block (for rollups). */
    readonly effectiveTokenCount?: number;
    /** 压缩前已绿的验收读数（结构化，压缩后仍可读）。 */
    readonly verifiedReadings?: readonly string[];
    /**
     * What the summary was allowed to read: a `range-only` compiled checkpoint is
     * safe to materialize into an earlier fork; a `conversation` model summary is
     * not. Omitted means conversation (fail closed).
     */
    readonly summaryScope?: 'range-only' | 'conversation';
    /** Sticky semantic anchor for rollups (bounded; stored in the durable ledger). */
    readonly anchor?: string;
    /** Producer of this block (model / engine / timeline). */
    readonly origin?: AcpBlockLedgerPayload['origin'];
    /** Trigger that caused this fold. */
    readonly trigger?: AcpBlockLedgerPayload['trigger'];
    /** Timeline task ids attached to this block. */
    readonly taskRefs?: readonly string[];
    /** Human command that initiated this transaction (manual /compact). */
    readonly sourceCommandId?: string;
    /**
     * Model tool call that produced this block. All blocks created by one
     * batched `compress` call share it; the browser half groups them into one
     * disclosure row without changing the per-block durability.
     */
    readonly batchId?: string;
}
/**
 * Run one durable compression transaction. Throws on invalid state; on success
 * the four events are in the log and the surface has one summary node.
 */
declare function runCompactionTransaction(session: Session, input: CompactionTransactionInput): {
    compactionId: string;
    seqs: number[];
};
/** Rebuild the block ledger from the durable log (no kernel state needed). */
declare function rebuildBlockLedger(events: readonly SessionEvent[]): AcpBlockLedgerEntry[];
/** One self-computed compressible span of the current surface. */
interface SeqCompressibleRange {
    readonly start: number;
    readonly end: number;
    readonly count: number;
    readonly tokens: number;
    /** Share of messages that are tool messages (tool-call or tool-result), 0-100 — kernel `toolPct` parity. */
    readonly toolPct: number;
    /** Image blocks reachable inside the span (directly or through a tool result). */
    readonly images: number;
    /** File blocks reachable inside the span. */
    readonly files: number;
}
/**
 * Hide one successful `compress` tool's call/result pair after its tool/result
 * has been logged. The durable compaction summary is inserted BEFORE the
 * current tool result (the compress tool runs mid-turn), so leaving the pair on
 * the surface would produce `assistant(tool_calls) → user(summary) →
 * tool(result)` — rejected by strict providers. Replacing both nodes with a
 * plain user message (the result text) removes the pair from the derived
 * surface without touching the compaction block.
 */
declare function hideCompressToolPair(session: Session, callId: string, resultSeq?: number): boolean;
/**
 * Surface-level orphan cleanup: hide tool/result nodes with no matching call,
 * assistant tool-call nodes whose calls all lack results, and "broken pairs"
 * whose result is NOT adjacent to the call node on the surface (a
 * non-tool/result node — typically the compaction summary a buggy older
 * version inserted between a compress call and its result — sits between
 * them). A single orphan result corrupts the whole tool-pairing balance cache
 * (every range resolve throws), orphan calls fragment large ranges into tiny
 * uncompressed fragments, and a broken pair cannot serialize for strict
 * providers — the mechanisms behind issue #18's "only ~28 tokens visible".
 * Uses the same durable prune protocol as `hideSurfaceSeqs`, so the removed
 * nodes stay recoverable from the append-only log.
 */
declare function stripOrphanedSurfaceToolMessages(session: Session, inFlightCallIds?: ReadonlySet<string>): number;
/** One block as seen by the tier machinery: durable id ↔ kernel ref (`bN`). */
interface AcpBlockRegistryEntry {
    /** The durable compaction id. */
    readonly blockId: string;
    /** The acp-kernel block ref (`bN`); synthesised by log order for legacy blocks. */
    readonly kernelBlockId: string;
    readonly tier: 1 | 2 | 3;
    /** The surface seq of this block's checkpoint summary node (null when gone). */
    readonly summarySeq: number | null;
    /** True until a LATER block distills this one. Only active blocks are distillable. */
    readonly active: boolean;
    readonly parentBlockIds: readonly string[];
    /** Sticky semantic anchor inlined into parent rollups. */
    readonly anchor?: string;
    readonly origin?: AcpBlockLedgerPayload['origin'];
    readonly trigger?: AcpBlockLedgerPayload['trigger'];
}
/**
 * Rebuild the compactionId ↔ kernel-block-ref registry from the durable log.
 * Legacy blocks (pre-tier, no recorded `kernelBlockId`) are synthesised as
 * `b1`, `b2`, … in log order; recorded ids are kept as-is. A block is active
 * until a later block lists it as a parent.
 */
declare function blockRegistry(session: Session): AcpBlockRegistryEntry[];
/**
 * The kernel block ref (`bN`) for a surface seq, when that seq is the
 * checkpoint summary node of a block — the edge the model must use to
 * distill (T2/T3). Active blocks distill; a stale (already-distilled) node
 * still maps to its `bN` so the kernel reports "already compressed" instead
 * of silently folding the summary as a plain message. Returns null for
 * anything else (plain messages, non-checkpoint nodes).
 */
declare function blockRefForSummarySeq(session: Session, seq: number): string | null;
/** The durable compaction ids distilled by the given kernel block refs (`bN`). */
declare function compactionIdsOfKernelBlocks(session: Session, kernelBlockIds: readonly string[]): string[];
/**
 * The checkpoint summary seq of an ACTIVE kernel block (`bN`) that is still
 * on the current surface, or null. An active block whose carrier left the
 * surface cannot be distilled — its summary is no longer a surface object.
 */
declare function summarySeqOfKernelBlock(session: Session, kernelBlockId: string): number | null;
/**
 * The shadowed seqs of a block, recursing into distilled parent blocks: a
 * tier-2 block shadows its parent's checkpoint node, so recovering its
 * originals requires expanding that node into the parent block's own shadowed
 * seqs. Cycle-safe (a block can never be its own ancestor).
 */
declare function expandShadowedSeqs(session: Session, blockId: string): number[];

/** Kernel inputs the nudge path shares with the compress tool. */
interface NudgeEnvironment extends KernelConfigInput {
    readonly kernel: CompressionCore;
    readonly store: AcpStateStore;
}
interface NudgeOutcome {
    readonly message: UserMessage;
    readonly emergency: boolean;
    /** Surface-seq ranges the same geometry offered the model in the table. */
    readonly ranges: readonly SeqCompressibleRange[];
}
/**
 * Resolve the best available token count for ACP pressure decisions.
 *
 * Priority chain:
 * 1. `sessionProjections.contextPressure.projectedTokens` — matches the UI's
 *    context-occupancy display (includes fixed overhead: system prompt, tool
 *    definitions, AGENTS.md, etc.). Provider-anchored; reacts to compaction.
 * 2. `tokenMeter.measure(session).surfaceTokens` — heuristic surface-only
 *    estimate (pure conversation messages, no fixed overhead). Falls back
 *    when sessionProjections is unavailable or has no provider anchor yet.
 * 3. `defaultCountTokens` character heuristic — last resort for tests and
 *    minimal hosts that lack the token-meter service.
 */
declare function resolveTokenCount(agent: Agent, coreMessages: CoreMessage[]): number;
/**
 * Max emergency nudge injections within a single user turn. Bounds the
 * positive-feedback loop where an unrelieved ≥emergency-threshold pressure
 * re-injects a durable emergency nudge on every pre-step forever (issue #108).
 * Mirrors billion-context-pi commit 414acd1 (cap emergency nudge injections per
 * user turn). Normal-pressure nudges remain limited to one per turn regardless.
 */
declare const EMERGENCY_NUDGE_MAX_PER_TURN = 3;
/** Shared budget across normal and emergency nudges for one user turn. */
declare const NUDGE_MAX_PER_TURN = 3;
/** Minimum step gap between two injected nudges in the same user turn (0 = no step info). */
declare const NUDGE_MIN_STEP_GAP = 2;
/** Unified per-session nudge budget: turn, total count, last step, and normal-nudge turn. */
interface NudgeBudgetState {
    turn: number;
    count: number;
    lastStep: number;
    normalTurn: number;
}
/** Why a kernel-requested nudge was suppressed by the unified budget. */
type NudgeSuppression = 'turn-budget' | 'step-gap' | 'normal-turn';
/**
 * Decide and build one nudge message for the agent's next pre-step. Returns
 * null when the kernel recommends no nudge or the per-turn budget is spent:
 * normal-pressure nudges fire at most once per user turn, and emergency nudges
 * are capped at {@link EMERGENCY_NUDGE_MAX_PER_TURN} per user turn so an
 * unrelieved ≥threshold pressure cannot re-inject a durable nudge on every
 * pre-step forever (issue #108). Also advances the in-memory kernel state (ref
 * assignment) so the compress tool can resolve seq → mNNNNN refs.
 *
 * `onEmergencyCapHit` (optional) fires when the kernel still wants an
 * emergency nudge but the per-turn budget is spent — the host uses it to log
 * why the model stops receiving nudges (issue #108 review).
 */
declare function buildNudge(agent: Agent, env: NudgeEnvironment, nudgeBudgets: Map<string, NudgeBudgetState>, onSuppressed?: (reason: NudgeSuppression) => void, incomingTokens?: number, position?: {
    readonly turn?: number;
    readonly step?: number;
}): NudgeOutcome | null;

declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        acpNudge: {
            kind: 'plugin:acp-nudge';
        };
        acpPrune: {
            kind: 'plugin:dsh-native-billion-context';
        };
        compactCheckpoint: {
            kind: 'compact-checkpoint';
            compactionId: string;
            sourceCommandId?: string;
        };
    }
}
declare function projectEvent(event: SessionEvent, toolNames?: ReadonlyMap<string, string>, kernelBlockIds?: ReadonlyMap<string, string>): CoreMessage[];
/** Project a session's message events into CoreMessage[] in log order. */
declare function eventsToCoreMessages(events: readonly SessionEvent[], toolNames?: ReadonlyMap<string, string>): CoreMessage[];
/** The surface-visible message events of a session, in model-visible order. */
declare function surfaceEventsOf(session: Session): SessionEvent[];
/** Extract the model-facing text of any surface message event. */
declare function extractEventText(event: SessionEvent): string;

/**
 * dsh-native-billion-context — model-driven context folding for the DeepSeek
 * Harness, delivered as a native `CompactionEngine` backend.
 *
 * The model decides when and what to compress:
 *  - `compress` durably replaces a consumed surface span with the model-written
 *    summary; there is no second summarization call;
 *  - originals stay in the append-only session log, so `decompress`,
 *    `search_context`, replay, resume, and fork work;
 *  - refs are surface seqs carried by the nudge's range table; the host request
 *    is never rewritten in place;
 *  - pressure policy only nudges. The one automatic action is a single
 *    provider-confirmed context-overflow recovery.
 *
 * Mount it where a compaction backend is expected:
 *
 * ```yaml
 * - id: compaction-billion-context
 *   name: dsh-native-billion-context
 *   config:
 *     modelContextLimit: 200000
 * ```
 *
 * The package registers `ctx.compaction` and the four model tools when the
 * hosting composition provides `ctx.tools`.
 * @module dsh-native-billion-context
 */

/** Engine configuration. All knobs are optional; omitted values use the defaults documented in README. */
interface AcpConfig {
    /**
     * Budget window for pressure decisions, in tokens. Default 128000: a fixed
     * sustainable input budget with autoFold enabled. Set `0` to auto-detect:
     * `tokenMeter.contextPressure().contextWindow`, then an LLM model probe,
     * then DEFAULT_CONTEXT_WINDOW (128k).
     */
    readonly modelContextLimit?: number;
    /** Nudge window lower bound (kernel default 0.45; validation only). */
    readonly nudgeMinContextLimitPct?: number;
    /** Over-limit nudge line. */
    readonly nudgeMaxContextLimitPct?: number;
    /** Emergency nudge line. */
    readonly nudgeEmergencyThresholdPct?: number;
    /** One owned overflow recovery per unrelieved overflow. Default 1. */
    readonly maxOverflowRetries?: number;
    /**
     * Fold deterministically when the projected request crosses 90% of the
     * budget. This is the VCC-style pressure guard: it keeps a long session
     * inside the window even when the model ignores the advisory nudge.
     * Default true; no model call and no format-specific extraction.
     */
    readonly autoFold?: boolean;
}
/** Resolve defaults and reject an inverted nudge window. */
declare function resolveAcpConfig(config?: Partial<AcpConfig>): AcpConfig;
/**
 * Loader-visible Config schema. Every field is volatile so DSH 0.3's plugin
 * settings page can edit it and commit the change into the running instance
 * without a profile restart. Defaults mirror DEFAULT_CONFIG, which makes the
 * form show the effective values before the user overrides anything.
 */
declare const AcpPluginConfigSchema: z<Schemastery.ObjectS<NoInfer<{
    modelContextLimit: z<number, number, "volatile-defined">;
    nudgeMinContextLimitPct: z<number, number, "volatile-defined">;
    nudgeMaxContextLimitPct: z<number, number, "volatile-defined">;
    nudgeEmergencyThresholdPct: z<number, number, "volatile-defined">;
    maxOverflowRetries: z<number, number, "volatile-defined">;
    autoFold: z<boolean, boolean, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    modelContextLimit: z<number, number, "volatile-defined">;
    nudgeMinContextLimitPct: z<number, number, "volatile-defined">;
    nudgeMaxContextLimitPct: z<number, number, "volatile-defined">;
    nudgeEmergencyThresholdPct: z<number, number, "volatile-defined">;
    maxOverflowRetries: z<number, number, "volatile-defined">;
    autoFold: z<boolean, boolean, "volatile-defined">;
}>>, "plain">;
/**
 * Process-global symbol carrying a unique per-instance id on every
 * `AcpCompactionEngine` so identity survives both separate ESM module loads
 * AND Cordis `Service` proxy wrappers (where `active === this` is false even
 * for the exact same instance).
 */
declare const ACP_ENGINE_INSTANCE_ID: unique symbol;
declare class AcpCompactionEngine extends CompactionEngine {
    /** Cross-module, proxy-transparent instance identity checked by `isActiveEngineFor`. */
    readonly [ACP_ENGINE_INSTANCE_ID]: string;
    /**
     * Static plugin config schema — cordis reads `plugin.Config` off the raw
     * plugin value at fiber start and validates the composition row against it
     * (`resolveConfig`). The same schema is what DSH's settings service projects
     * into the plugin page; volatile fields are editable there and committed
     * into the running instance.
     */
    static readonly Config: z<Schemastery.ObjectS<NoInfer<{
        modelContextLimit: z<number, number, "volatile-defined">;
        nudgeMinContextLimitPct: z<number, number, "volatile-defined">;
        nudgeMaxContextLimitPct: z<number, number, "volatile-defined">;
        nudgeEmergencyThresholdPct: z<number, number, "volatile-defined">;
        maxOverflowRetries: z<number, number, "volatile-defined">;
        autoFold: z<boolean, boolean, "volatile-defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        modelContextLimit: z<number, number, "volatile-defined">;
        nudgeMinContextLimitPct: z<number, number, "volatile-defined">;
        nudgeMaxContextLimitPct: z<number, number, "volatile-defined">;
        nudgeEmergencyThresholdPct: z<number, number, "volatile-defined">;
        maxOverflowRetries: z<number, number, "volatile-defined">;
        autoFold: z<boolean, boolean, "volatile-defined">;
    }>>, "plain">;
    /** The framework-agnostic ACP compression core, reused verbatim. */
    readonly kernel: CompressionCore;
    /** Per-session kernel state. */
    readonly store: AcpStateStore;
    /** Latest effective configuration, resolved from the live (possibly volatile) entry values. */
    get config(): AcpConfig;
    /** Resolved prompt templates (validated at construction — fail-fast on template typos). */
    /**
     * The environment wired into tools and nudge. Exposed so tests (and
     * introspection) can assert the forwarding actually happened: the config
     * chain user config → this.config → env → kernelConfigFor is all OPTIONAL
     * fields, so a dropped forwarding line fails typecheck silently and would
     * revive lost-config bugs with every unit test green.
     */
    readonly env: ToolEnvironment;
    /** Unified per-session nudge budget: normal + emergency share one turn cap and step gap. */
    private readonly nudgeBudgets;
    /** Successful compress call ids awaiting their tool/result so the pair can be hidden. */
    private readonly compressCallIdsToHide;
    /** Per provider/model route the resolved window (probe failures cached too). */
    private readonly windowCache;
    /** Per route the adapter's per-request output cap (the output reservation); null = undisclosed. */
    private readonly outputReservationCache;
    /** Per-agent context-overflow recovery budget (mirrors the host's `overflowRetries`). */
    private readonly overflowRetries;
    /** Per-session overflow agents, so session progress can reset the recovery budget. */
    private readonly overflowSessions;
    /** Raw entry config, retaining any live volatile references owned by Cordis. */
    private readonly configSource;
    constructor(ctx: Context, config?: Partial<AcpConfig>);
    /**
     * True when this instance should handle `agent`'s lifecycle hooks.
     *
     * When a Web preset overrides `compaction-basic` with its own isolated
     * `dsh-native-billion-context` instance, Cordis isolates only the
     * `ctx.compaction` service — NOT `agent/pre-step`, `agent/request-error`, or
     * `agent/status` waterfalls. Both the host-level bundle instance and the
     * preset's isolated instance then fire on every step, causing double
     * `acp-nudge` messages, diverged `AcpStateStore` ledgers, and double
     * overflow-retry budgets.
     *
     * Yield whenever the agent's active compaction service (preset-isolated via
     * `agentPresets.serviceFor`, falling back to `agent.ctx.get('compaction')`)
     * is a *different* `AcpCompactionEngine` instance. Keep running when the
     * preset mounts a different backend (e.g. clean Web profile with default
     * `compaction-basic`), so host-level nudges and `autoFold` stay active.
     */
    private isActiveEngineFor;
    /**
     * Resolve the effective context window for an agent. An explicitly
     * configured `modelContextLimit` (the default 128000) always wins (no
     * probe); `0` opts into auto-detection. Otherwise the live
     * session projection (`contextPressure.contextWindow`) is preferred when it
     * discloses one — it tracks the session's CURRENT route, so a mid-session
     * model switch repairs itself without a restart or config (see
     * projectedContextWindow). Falls back to probing the model's real window
     * via `agent.ctx.llm.resolveModelInfo` (cached per provider/model route,
     * probe failures cached too) and finally to DEFAULT_CONTEXT_WINDOW when
     * auto-detection is disabled or unavailable. On the auto-detected paths the
     * adapter's per-request output cap is then SUBTRACTED from the window
     * (applyReservation): every downstream usage computation must run against
     * the SUSTAINABLE input budget (window minus output reservation), not the
     * raw window — a 96K window with a 16K cap carries at most 80K of input,
     * so the raw denominator understates usage by cap/window (≈17% there, and
     * far worse on short-window models). An explicit limit keeps the operator's
     * exact value (they own the denominator); a failed probe keeps the raw
     * fallback.
     */
    windowFor(agent: Agent): Promise<AcpWindow>;
    /**
     * The adapter's per-request output cap for a route, from one
     * probeModelWindow call (a local catalog lookup — no request is sent),
     * cached per route like the window itself.
     */
    private outputCapFor;
    /**
     * Subtract the output reservation from a resolved window: `limit` becomes
     * the SUSTAINABLE input budget (`rawLimit - outputReserved`) that every
     * downstream usage computation (nudge tiers, truncate, growth) measures
     * against. No-op when the cap is unknown or not smaller than the window
     * (degenerate config) — the raw-window behavior is preserved.
     */
    private applyReservation;
    /** Allocate the next non-colliding `bN` kernel block ref from the durable registry. */
    private nextKernelBlockIdFor;
    /** Build checkpoint pointer metadata keyed by surface summary seq. */
    private checkpointMetaBySeq;
    /** Collect parent lineage and next tier for any checkpoint carriers inside `shadowed`. */
    private parentLineageForSpan;
    /**
     * Explicitly roll up the oldest contiguous run of flat checkpoint carriers
     * into one flat pointer-only tier-2/3 block (never inlining old bodies).
     */
    private rollupOldestCheckpoints;
    /**
     * Deterministic fold of the oldest uncompacted retained-tail range.
     *
     * Shared by `/compact` (idle, owner null), `absorb`, automatic pressure fold,
     * and provider-confirmed overflow recovery. No LLM call: the checkpoint is a
     * flat, engine-written seq-pointered index, registered with a real `bN`
     * kernel block id in the durable block ledger so `summaryOfBlockId` and
     * `liveCheckpointCarriersInSpan` stay aligned.
     */
    private foldLargest;
    /**
     * Automatic pressure stays advisory (the pre-step nudge is the driver); the
     * only automatic fold is one provider-confirmed context-overflow recovery.
     */
    compactIfNeeded(agent: Agent, trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null>;
    /**
     * Official `/compact`: an idle, standalone fold of the oldest retained-tail
     * range into a compiled checkpoint, then a durability checkpoint. This is the
     * backend-independent command contract the host `command-compact` calls.
     */
    compactNow(agent: Agent, signal: AbortSignal, sourceCommandId?: CompactionResult['sourceCommandId']): Promise<CompactionResult | null>;
    /**
     * Fold one caller-supplied balanced surface span. The core does not call
     * this, but the seam exposes it and tools/tests may; it uses the same durable
     * transaction and a compiled checkpoint (no second LLM call).
     */
    compactRegion(start: number, end: number, agent: Agent, signal?: AbortSignal): Promise<CompactionResult>;
}

export { ACP_SYSTEM_PROMPT, ACP_SYSTEM_PROMPT_ORDER, type AcpBlockLedgerEntry, AcpCompactionEngine, type AcpConfig, AcpPluginConfigSchema, AcpStateStore, type AcpWindow, AlreadyCompressedRangeError, type CompactionTransactionInput, DEFAULT_CONTEXT_WINDOW, DEFAULT_PROMPTS, EMERGENCY_NUDGE_MAX_PER_TURN, type KernelConfigInput, NUDGE_MAX_PER_TURN, NUDGE_MIN_STEP_GAP, type NudgeBudgetState, type NudgeEnvironment, type NudgeOutcome, type NudgeSuppression, type ResolvedSurfaceRange, type ToolEnvironment, assertNoActiveCompaction, blockRefForSummarySeq, blockRegistry, buildNudge, compactionIdsOfKernelBlocks, AcpCompactionEngine as default, eventsToCoreMessages, expandShadowedSeqs, extractEventText, findOpenTurn, hideCompressToolPair, kernelConfigFor, makeTools, projectEvent, projectedContextWindow, rebuildBlockLedger, renderSystemPrompt, renderTemplate, resolveAcpConfig, resolveSurfaceRange, resolveTokenCount, runCompactionTransaction, shadowedSeqsOf, stripOrphanedSurfaceToolMessages, summarySeqOfKernelBlock, surfaceEventsOf };
