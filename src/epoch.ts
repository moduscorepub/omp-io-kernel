/**
 * Standalone SDK module — Sawtooth Epoch Model (unwired in `src/omp-extension.ts`).
 *
 * NOTE: `omp/19.4.8` natively owns `SessionManager`, 20 KB `artifact://` spilling,
 * 4-breakpoint anchoring, and `shake`/`snapcompact`/`handoff` compaction, while live
 * Anthropic cold-cache idle folding lives in `src/idle-fold.ts`. This module is retained
 * strictly as a standalone library export (`omp-io-kernel/epoch`) for custom harnesses.
 *
 * Strictly Anthropic + OpenAI only (zero Gemini).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  COMPACTION_PROMPT,
  sanitizeUntrustedText,
  type CanonicalContentBlock,
  type CanonicalMessage,
  type Provider,
} from "./protocol";
import { patchAnthropicPayload, patchOpenAIPayload } from "./wire-projection";

export interface EpochConfig {
  /** High watermark triggering compaction (e.g., 120_000). */
  wHighTokens: number;
  /** Opportunistic threshold when cache is already idle-cold (e.g., 50_000). */
  wIdleTokens: number;
  /** Max verbatim tokens carried forward into the next epoch's retained tail (e.g., 12_000). */
  wRetainMaxTokens: number;
  /** Active provider cache TTL in ms (e.g., 5 * 60_000 Anthropic; 30 * 60_000 OpenAI). */
  activeCacheTtlMs: number;
  /** Long TTL for Anchor 1 ("1h" Anthropic; "12h" or "24h" OpenAI). */
  longAnchorTtl: "1h" | "12h" | "24h";
  /** Per-tool ingress cap before spilling verbatim output to disk (default: 4_000 tokens). */
  maxToolTokens?: number;
  /** Max content positions between anchors before dropping a spare mid-turn anchor (default: 18). */
  anthropicLookbackThreshold?: number;
}

export interface EpochState {
  epochId: number;
  /** Frozen seed message count for this epoch (Capsule + Ack + clean retained tail). */
  seedBlockCount: number;
  canonicalHistory: CanonicalMessage[];
  estimatedTokens: number;
  lastCacheHitAtMs: number;
}

export type CompactionTriggerReason =
  | "NONE"
  | "HIGH_WATERMARK"
  | "IDLE_COLD_OPPORTUNISTIC"
  | "MANUAL";

export interface BreakEvenParams {
  wHigh: number;
  wLow: number;
  /** Cache-read multiplier relative to base input (e.g., 0.1 Anthropic). */
  cacheReadMultiplier: number;
  /** Cache-write multiplier relative to base input (e.g., 1.25 Anthropic 5m, 2.5 OpenAI 12h). */
  cacheWriteMultiplier: number;
  /** Optional capsule generation output tokens (default: 0 for pure input break-even). */
  summaryOutputTokens?: number;
  /** Output-to-input price ratio when summaryOutputTokens > 0 (default: 5.0). */
  outputToInputPriceRatio?: number;
}

export interface IngressPruneOptions {
  epochId: number;
  turnIndex: number;
  toolName: string;
  callId?: string;
  maxToolTokens?: number;
  headChars?: number;
  tailChars?: number;
  artifactsDir?: string;
  estimateTokens?: (text: string) => number;
  /** Optional custom spill writer (defaults to writing under artifactsDir when provided). */
  writeArtifact?: (filePath: string, content: string) => void;
}

export interface IngressPruneResult {
  text: string;
  spilled: boolean;
  artifactPath: string | null;
  originalTokens: number;
  originalLines: number;
}

export function defaultEstimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function defaultEstimateMessagesTokens(messages: readonly CanonicalMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 4;
    for (const block of msg.content) {
      if (typeof block.text === "string") {
        total += defaultEstimateTextTokens(block.text);
      } else {
        total += defaultEstimateTextTokens(JSON.stringify(block));
      }
    }
  }
  return total;
}

/**
 * Computes minimum post-compaction runway N_min (in turns) for compaction to save spend:
 *   N_min = (w * W_low + r * W_high + rho_out * O_cap) / (r * (W_high - W_low))
 */
export function computeBreakEvenRunway(params: BreakEvenParams): number {
  const {
    wHigh,
    wLow,
    cacheReadMultiplier: r,
    cacheWriteMultiplier: w,
    summaryOutputTokens = 0,
    outputToInputPriceRatio = 5.0,
  } = params;

  if (wHigh <= wLow) {
    throw new Error(`wHigh (${wHigh}) must exceed wLow (${wLow}) to achieve positive compaction savings.`);
  }
  if (r <= 0) {
    throw new Error(`cacheReadMultiplier (${r}) must be > 0.`);
  }

  const numerator = w * wLow + r * wHigh + outputToInputPriceRatio * summaryOutputTokens;
  const denominator = r * (wHigh - wLow);
  return numerator / denominator;
}

/**
 * Phase 1: Ingress Pruning (before commit to CanonicalStore, never retroactively).
 * Spills oversized tool outputs to disk and returns a sanitized head/tail preview
 * citing the exact artifact path and line count.
 */
export function pruneToolOutput(
  rawOutput: string,
  opts: IngressPruneOptions,
): IngressPruneResult {
  const estimate = opts.estimateTokens ?? defaultEstimateTextTokens;
  const maxToolTokens = opts.maxToolTokens ?? 4_000;
  const originalTokens = estimate(rawOutput);
  const originalLines = rawOutput.length === 0 ? 0 : rawOutput.split(/\r?\n/).length;

  if (originalTokens <= maxToolTokens) {
    return {
      text: sanitizeUntrustedText(rawOutput),
      spilled: false,
      artifactPath: null,
      originalTokens,
      originalLines,
    };
  }

  const safeTool = opts.toolName.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeId = (opts.callId ?? "0").replace(/[^A-Za-z0-9_-]/g, "_");
  const baseDir = opts.artifactsDir ?? ".omp/artifacts";
  const filename = `epoch_${String(opts.epochId).padStart(3, "0")}_turn_${String(opts.turnIndex).padStart(3, "0")}_${safeTool}_${safeId}.log`;
  const artifactPath = path.join(baseDir, filename);

  if (opts.writeArtifact) {
    opts.writeArtifact(artifactPath, rawOutput);
  } else if (opts.artifactsDir) {
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(artifactPath, rawOutput, "utf8");
  }

  const headChars = opts.headChars ?? 2_400;
  const tailChars = opts.tailChars ?? 2_400;
  const head = sanitizeUntrustedText(rawOutput.slice(0, headChars));
  const tail = sanitizeUntrustedText(rawOutput.slice(-tailChars));
  const omittedChars = Math.max(0, rawOutput.length - headChars - tailChars);

  const preview = [
    `[INGRESS PRUNED: ${originalLines} lines, ~${originalTokens} tokens; verbatim output spilled to ${artifactPath}]`,
    "--- HEAD ---",
    head,
    `--- OMITTED (${omittedChars} chars) ---`,
    "--- TAIL ---",
    tail,
  ].join("\n");

  return {
    text: preview,
    spilled: true,
    artifactPath,
    originalTokens,
    originalLines,
  };
}

/**
 * Phase 2: Evaluates whether to roll over to Epoch k+1 BEFORE appending the incoming user turn.
 */
export function evaluateCompactionTrigger(
  state: EpochState,
  cfg: EpochConfig,
  nowMs: number,
  forceManual = false,
): CompactionTriggerReason {
  if (forceManual) return "MANUAL";
  if (state.estimatedTokens >= cfg.wHighTokens) return "HIGH_WATERMARK";

  const idleMs = nowMs - state.lastCacheHitAtMs;
  if (idleMs >= cfg.activeCacheTtlMs && state.estimatedTokens >= cfg.wIdleTokens) {
    return "IDLE_COLD_OPPORTUNISTIC";
  }
  return "NONE";
}

/**
 * Selects a trailing window of complete user/assistant exchanges from `history`
 * capped at `maxTokens`, avoiding dangling tool_use / tool_result splits.
 */
export function selectRetainedTail(
  history: readonly CanonicalMessage[],
  maxTokens: number,
  estimateTokens: (msgs: readonly CanonicalMessage[]) => number = defaultEstimateMessagesTokens,
): CanonicalMessage[] {
  if (maxTokens <= 0 || history.length === 0) return [];

  // Partition into turn boundaries starting at user messages
  const turnStarts: number[] = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i]?.role === "user") turnStarts.push(i);
  }
  if (turnStarts.length === 0) return [];

  const chosen: CanonicalMessage[] = [];
  for (let t = turnStarts.length - 1; t >= 0; t--) {
    const startIdx = turnStarts[t]!;
    const endIdx = t + 1 < turnStarts.length ? turnStarts[t + 1]! : history.length;
    const slice = history.slice(startIdx, endIdx);
    const candidate = [...slice, ...chosen];
    if (estimateTokens(candidate) <= maxTokens) {
      chosen.unshift(...slice);
    } else {
      break;
    }
  }
  return chosen;
}

/**
 * Phase 3: Builds a cache-forked compaction request that replays the warm Epoch k
 * prefix verbatim up to Anchor 3, appending COMPACTION_PROMPT as an uncached tail.
 *
 * Uses a single shared static Anchor 1 on Anthropic so Anchor 2 + Anchor 3 fit comfortably
 * within Anthropic's 4-breakpoint limit without wasting a write on the one-shot compaction tail.
 */
export function projectCompactionFork(params: {
  provider: Provider;
  staticSystemPrompt: string;
  sortedToolDefs: unknown[];
  state: EpochState;
  cfg: EpochConfig;
  promptCacheKey?: string;
}): Record<string, unknown> {
  const { provider, staticSystemPrompt, sortedToolDefs, state, cfg, promptCacheKey } = params;
  const msgs = state.canonicalHistory.map((m) => ({
    role: m.role,
    content: m.content.map((b) => ({ ...b })),
  }));

  if (provider === "anthropic") {
    const longTtl = cfg.longAnchorTtl === "1h" ? "1h" : undefined;
    const anchor1Cc = longTtl ? { type: "ephemeral" as const, ttl: "1h" as const } : { type: "ephemeral" as const };

    // Share 1 static Anchor 1 on system[last] (after tools in Anthropic prefix order)
    const system = [{ type: "text", text: staticSystemPrompt, cache_control: anchor1Cc }];
    const tools = sortedToolDefs.map((t) =>
      t && typeof t === "object" ? { ...(t as Record<string, unknown>) } : t,
    );

    // Preserve Anchor 2 on frozen Epoch Seed if present
    if (state.seedBlockCount > 0 && state.seedBlockCount < msgs.length) {
      const seedMsg = msgs[state.seedBlockCount - 1];
      if (seedMsg && seedMsg.content.length > 0) {
        const idx = seedMsg.content.length - 1;
        seedMsg.content[idx] = { ...seedMsg.content[idx]!, cache_control: anchor1Cc };
      }
    }

    // Pin Anchor 3 on last canonical block so compaction fork READS warm prefix at 0.1x
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg && lastMsg.content.length > 0) {
      const idx = lastMsg.content.length - 1;
      lastMsg.content[idx] = { ...lastMsg.content[idx]!, cache_control: { type: "ephemeral" } };
    }

    // Append uncached compaction prompt (NO cache_control -> avoids 1.25x write tax on one-shot fork)
    msgs.push({ role: "user", content: [{ type: "text", text: COMPACTION_PROMPT }] });

    return { system, tools, messages: msgs };
  }

  // OpenAI Responses / Chat-compatible fork with identical prefix + prompt_cache_key
  msgs.push({ role: "user", content: [{ type: "text", text: COMPACTION_PROMPT }] });
  return {
    instructions: staticSystemPrompt,
    tools: sortedToolDefs,
    input: msgs,
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
  };
}

/**
 * Phase 4: Atomically constructs immutable Epoch k+1 from the generated 5-slot capsule
 * and an optional clean retained tail (stripped of provider-signed thinking blocks).
 */
export function rolloverToNextEpoch(params: {
  prevState: EpochState;
  capsuleMarkdown: string;
  retainedTurns: readonly CanonicalMessage[];
  estimateTokens?: (msgs: readonly CanonicalMessage[]) => number;
  nowMs: number;
  archivePath?: string;
}): EpochState {
  const {
    prevState,
    capsuleMarkdown,
    retainedTurns,
    estimateTokens = defaultEstimateMessagesTokens,
    nowMs,
    archivePath,
  } = params;

  if (archivePath) {
    fs.mkdirSync(path.dirname(archivePath), { recursive: true });
    const lines = prevState.canonicalHistory.map((m) => JSON.stringify(m)).join("\n");
    fs.writeFileSync(archivePath, lines.length > 0 ? `${lines}\n` : "", "utf8");
  }

  // Strip provider-signed thinking/redacted_thinking blocks from copied tail turns
  const cleanTail: CanonicalMessage[] = retainedTurns
    .map((msg) => ({
      role: msg.role,
      content: msg.content
        .filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking")
        .map((b) => ({ ...b })),
    }))
    .filter((msg) => msg.content.length > 0);

  const nextEpochId = prevState.epochId + 1;
  const epochSeed: CanonicalMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `[EPOCH ${nextEpochId} CHECKPOINT — IMMUTABLE SUMMARY OF EPOCHS 0..${prevState.epochId}]\n\n${sanitizeUntrustedText(capsuleMarkdown)}`,
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Epoch ${nextEpochId} checkpoint loaded; continuing from active work queue.`,
        },
      ],
    },
    ...cleanTail,
  ];

  return {
    epochId: nextEpochId,
    seedBlockCount: epochSeed.length,
    canonicalHistory: epochSeed,
    estimatedTokens: estimateTokens(epochSeed),
    lastCacheHitAtMs: nowMs,
  };
}

/**
 * Counts Anthropic lookback positions between `startIdx` (exclusive) and `endIdx` (inclusive),
 * returning a mid-turn anchor message index if the span exceeds `threshold` (default 18,
 * safely inside Anthropic's 20-block lookback window).
 */
export function computeMidTurnLookbackAnchor(
  history: readonly CanonicalMessage[],
  anchor2Index: number,
  threshold = 18,
): number | undefined {
  const lastIdx = history.length - 1;
  if (lastIdx <= anchor2Index + 1) return undefined;

  let blockPositions = 0;
  let midpointIdx: number | undefined;
  const targetMid = Math.floor(threshold / 2);

  for (let i = anchor2Index + 1; i <= lastIdx; i++) {
    const content = history[i]?.content ?? [];
    blockPositions += Math.max(1, content.length);
    if (midpointIdx === undefined && blockPositions >= targetMid && i < lastIdx) {
      midpointIdx = i;
    }
  }

  return blockPositions > threshold ? midpointIdx : undefined;
}

/**
 * Upgraded 3-Anchor (+ optional mid-turn lookback anchor) Post-Tail Projection
 * for active Epoch turns across Anthropic and OpenAI.
 *
 * Uses at most 4 breakpoints on Anthropic:
 *   1. Shared Anchor 1 on static prefix (`1h`)
 *   2. Anchor 2 on frozen Epoch Seed (`1h`)
 *   3. Optional mid-turn lookback anchor (`5m`) when span > 18 blocks
 *   4. Anchor 3 (`BP_STABLE`, `5m`) strictly before unmarked Zone 4 ephemeral pulse
 */
export function projectEpochTurn(params: {
  provider: Provider;
  staticSystemPrompt: string;
  sortedToolDefs: unknown[];
  state: EpochState;
  ephemeralKernelText: string;
  cfg?: Partial<EpochConfig>;
  promptCacheKey?: string;
}): Record<string, unknown> {
  const {
    provider,
    staticSystemPrompt,
    sortedToolDefs,
    state,
    ephemeralKernelText,
    cfg,
    promptCacheKey,
  } = params;

  const history = state.canonicalHistory.map((m) => ({
    role: m.role,
    content: m.content.map((b) => ({ ...b })) as CanonicalContentBlock[],
  }));

  if (provider === "anthropic") {
    const seedIdx =
      state.seedBlockCount > 0 && state.seedBlockCount < history.length
        ? state.seedBlockCount - 1
        : undefined;
    const lookbackThreshold = cfg?.anthropicLookbackThreshold ?? 18;
    const midTurnIdx = computeMidTurnLookbackAnchor(
      state.canonicalHistory,
      seedIdx ?? -1,
      lookbackThreshold,
    );

    const basePayload: Record<string, unknown> = {
      system: [
        {
          type: "text",
          text: staticSystemPrompt,
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
      tools: sortedToolDefs.map((t) =>
        t && typeof t === "object" ? { ...(t as Record<string, unknown>) } : t,
      ),
      messages: history,
    };

    return patchAnthropicPayload(basePayload, ephemeralKernelText, {
      seedMessageIndex: seedIdx,
      midTurnAnchorIndex: midTurnIdx,
      longAnchorTtl: cfg?.longAnchorTtl === "1h" || cfg?.longAnchorTtl === undefined ? "1h" : "5m",
      consolidateStaticAnchor: true,
    });
  }

  // OpenAI Responses API projection
  const basePayload: Record<string, unknown> = {
    instructions: staticSystemPrompt,
    tools: sortedToolDefs,
    input: history,
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
  };
  return patchOpenAIPayload(basePayload, ephemeralKernelText);
}
