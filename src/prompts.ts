/**
 * Built-in prompt texts: the model-visible system prompt, tool descriptions,
 * nudge tier line, and range-table templates rendered with `{identifier}`
 * placeholders (literal braces like `compress({ content: [...] })` stay
 * untouched).
 * @module dsh-native-billion-context/prompts
 */

/** Replace `{identifier}` placeholders; throw if a referenced key is missing. */
export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const value = vars[name]
    if (value === undefined) {
      throw new Error(
        `renderTemplate: missing value for placeholder {${name}} in template "${template.slice(0, 60)}…"`,
      )
    }
    return String(value)
  })
}

export const DEFAULT_PROMPTS = {
  nudge: {
    tier: 'Tier {tier}: {count} tier-{prevTier} block(s) distillable ({tokens} tokens) — distill them by compressing their checkpoint seq(s) [seqs {seqs}] as one range: compress({ content: [{ startSeq: {firstSeq}, endSeq: {lastSeq}, summary, facts }] }).',
  },
  rangeTable: {
    header: 'Surface: {surface}',
    title: 'Compressible ranges ({count}, oldest first; exact surface seqs — usable as-is):',
    line: '  - seq {start}..{end} — {count} messages, ~{tokens} tokens [tool {toolPct}% | text {textPct}%]{media}',
    footer: 'Compress with: compress({ content: [{ startSeq, endSeq, summary, facts }] }) — content is an array: batch multiple unrelated segments in one call, each entry its own block. Keep ranges disjoint.\n'
      + 'Snapshot taken at nudge time: if earlier compressions move the surface, stale edges are remapped to live content or reported as already compressed.\n'
      + 'If you have consumed a listed range, call compress for it in THIS turn — do not defer to a later turn. Call compress ALONE in its assistant step (no sibling tool calls): when it lands, the engine prunes that step\'s reasoning and call/result pair from the visible surface; a step mixed with other tool calls must stay visible. Batch multiple ranges inside ONE compress call. Refusing is allowed only when the span still holds live task state (where you are in the task / open TODOs, paths already ruled out, artifacts already done and where they live); in that case carry that state into your summary or keep the span live. Older user messages (earlier requests) are compressible once consumed; only the latest user message is protected.',
  },
  tools: {
    compress: 'Replace consumed surface spans with dense self-contained summaries. Single or batched disjoint entries in ONE call; call compress alone in its assistant step so its reasoning and tool pair can be pruned. Takes surface seqs (from Surface:/nudge) or a block id (bN) to distill (tier 2/3). Put the exact-value index in the required facts field (or "none"); the engine appends it as the trailing FACTS: section. Optional anchor (≈200-300 tokens, one line) keeps the outcome, open items and exact identifiers visible when a later rollup takes this block in. Optional verifiedReadings records prior successful checks. Read-only preview: compress({ preview: true }) returns the current context breakdown, nudge status, active blocks and compressible ranges; add content with preview:true to validate ranges and estimate reclaimed tokens. Preview never writes a block or advances nudge state — use it when no nudge fires or before a tricky compress.',
    decompress: 'Read-only recovery of folded originals (blockId as bN/compaction id; omit with seq). Pass query to return focused windows around matches instead of full text; toFile exports large blocks.',
    searchContext: 'Hybrid search over folded summaries and paragraph-indexed originals. Returns passage hits (seq N#k) and block refs for decompress. Use short exact terms; on weak hits switch to decompress({ seq, query }) or grep_context.',
    grepContext: 'Exact regex/literal scan over folded messages with counts and short snippets. One alternation pattern (a|b|c) can cover several targets in a single call.',
  },
  systemPromptTemplate: `Active Context Pruning (model-driven): you decide when to fold consumed history; nudges are advisory.

# Timing
- Fold consumed outputs (completed subtasks/phases, dead-end exploration, bulky logs/diffs, duplicate reads, resolved threads) to keep working context lean. Compress by need, not percentage.
- Unsure what is compressible, or no nudge fired? Call \`compress({ preview: true })\` for a read-only status/range report; include content to dry-run a planned call without writing.
- Keep live: active step inputs, the latest user message, protected policy rows, and verbatim sources still needed for citation/audit.

# Writing a Summary (compress)
Each summary becomes the sole record of its span — self-contained, plain unicode (no \\uXXXX), scannable bullets grouped by theme. Frame task state as history ("TASK AS OF THIS BLOCK: ..."), never a live instruction.
- Keep verbatim: exact names, locations, and load-bearing wording; literal quotes and any exact string that cannot be reconstructed; comparison values and the mechanism behind them; decisions and their rationale ("chose X over Y because Z"); constraints, versions, configs, thresholds; user intent (short verbatim quote ONLY with its seq, e.g. \`User said (seq 132): "..."\`, else paraphrase); goal + pivots; purpose behind each action; open TODOs/questions; key seq refs (\`seq 420\`).
- Open objectives: carry one line \`Open objectives: <text> (ref)\` for every still-open user objective. Re-carry verbatim at every tier until completed or superseded.
- Mid-task state handoff: where you are, remaining TODOs, dead ends ruled out, completed artifacts + paths.
- Drop the vessel, keep the signal: verbose logs after extracting results/errors; duplicate reads; spent search hits; dead-ends as one line ("tried X, failed because Y"). For each large dropped item, write one line describing what it covers (not just its path).
- Put the exact-value index in the required \`facts\` field; the engine appends it as the trailing \`FACTS:\` section (write \`none\` when none exist).
- Sticky anchor: pass the optional one-line \`anchor\` (≈200-300 tokens) whenever the range holds an outcome, open item, or exact identifier that must survive a later rollup. Parent rollups inline each child's anchor under its pointer; an omitted anchor is inherited from distilled parents, otherwise only the pointer survives.
- Self-clean: call \`compress\` ALONE in its assistant step (no sibling tool calls). The engine then prunes that step's reasoning and call/result pair from the visible surface; a mixed step cannot be pruned without losing sibling results.

# Tiered Distillation (compressing checkpoint nodes)
- Tier 2 (50-150 tok/source block, header excluded): start with \`Source: bN+bM (XK→YK tok, Zx). [topic]\`. Merge related blocks. Keep outcomes, decisions+rationale, lessons ("tried X, failed because Y"), constraints, architectural choices, named artifacts/identifiers, \`[SUPERSEDED]/[OBSOLETE]\` markers, and \`Open objectives:\`. Drop line numbers, raw logs/output, intermediate process detail, review chatter.
- Tier 3 (30-60 tok/source block, header included): start with \`Source: bN+bM (XK→YK tok, Zx). [topic]\`. 1-3 lines: \`[subject] — [outcome ≤8 words]\`. Keep completed outcomes, pending work + \`Open objectives:\`, architectural choices, hard constraints; drop rationale, old lessons, obsolete blocks.

# Retrieval
1. Provenance known (seq or block id from a checkpoint pointer, nudge, or search result) → \`decompress({ seq, query })\` (or page the block).
2. Multiple literal/regex targets → \`grep_context\` with ONE alternation pattern (\`a|b|c\`) instead of one call per item.
3. Unknown wording/location → \`search_context\` with short exact terms, then targeted \`decompress({ seq, query })\` (or \`grep_context\` on weak hits).
4. Large exports → \`toFile\`.`,
} as const

export type ResolvedPrompts = typeof DEFAULT_PROMPTS

export function renderSystemPrompt(prompts: ResolvedPrompts = DEFAULT_PROMPTS): string {
  return prompts.systemPromptTemplate
}
