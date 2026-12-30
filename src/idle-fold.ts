/**
 * TTL-Aware Cold-Cache Idle Fold for Anthropic Messages payloads (`SF1_idle_fold`).
 *
 * Grounded in Step 0 empirical telemetry across 46,047 real Anthropic calls:
 * - On active 1h cache retention, 93.6% of 5m..30m and 88.1% of 30m..60m turns STILL hit warm cache.
 * - Across >60m idle gaps (just 0.40% of calls), 80.3% pay full cold cache-write rewrites,
 *   accounting for 32.5% of all Anthropic cache-write tokens (~10% of total Anthropic USD).
 *
 * Therefore this module NEVER folds while the active cache TTL (5m or 1h, inferred directly
 * from the payload's cache_control breakpoints) is still warm. Only AFTER the cache has already
 * expired (`idleMs > activeTtlMs + safetyBufferMs`), and only when context >= minContextTokens
 * and deterministic savings >= minSavingsTokens, does it fold older `tool_result` payloads and
 * expired older `thinking` blocks in-place on the wire inside `before_provider_request`.
 *
 * Sticky prefix invariance: once folded at `cutoffIndex`, the exact raw prefix hash and folded
 * message slice are cached in memory for the session so all subsequent warm turns splice the
 * byte-identical folded prefix (0 prefix mutation, 98%+ warm cache hits, 0 SessionManager mutation).
 */
import * as crypto from "node:crypto";
import type { AnthropicCacheControl } from "./protocol";

export interface AnthropicIdleFoldConfig {
  /** Minimum estimated message tokens before considering an idle cold fold (default: 40_000). */
  minContextTokens: number;
  /** Minimum estimated tokens reclaimed by folding before mutating prefix (default: 8_000). */
  minSavingsTokens: number;
  /** Number of most-recent messages preserved verbatim at the tail (default: 4, ~2 turns). */
  keepTailMessages: number;
  /** Max chars kept verbatim in an older `tool_result` before folding it (default: 1_200). */
  maxToolResultChars: number;
  /** Head preview chars retained inside a folded `tool_result` (default: 240). */
  foldedPreviewChars: number;
  /** Extra buffer past TTL before considering the cache cold (default: 15_000 ms). */
  ttlSafetyBufferMs: number;
}

export const DEFAULT_IDLE_FOLD_CONFIG: AnthropicIdleFoldConfig = {
  minContextTokens: 40_000,
  minSavingsTokens: 8_000,
  keepTailMessages: 4,
  maxToolResultChars: 1_200,
  foldedPreviewChars: 240,
  ttlSafetyBufferMs: 15_000,
};

export interface IdleFoldResult {
  payload: Record<string, unknown>;
  /** True on the cold turn that established a new folded prefix (triggers clean telemetry epoch reset). */
  createdNewFold: boolean;
  /** True whenever the outgoing payload carries a folded prefix (new or sticky replay). */
  appliedFold: boolean;
  estimatedSavedTokens: number;
  foldedToolResults: number;
  strippedThinkingBlocks: number;
  activeTtlMs: number;
  idleMs: number | null;
}

export interface PersistedIdleFoldMarker {
  cutoffIndex: number;
  rawPrefixHash: string;
}

interface StickyFoldState {
  cutoffIndex: number;
  rawPrefixHash: string;
  /** Lazily materialized on first matching turn if restored from persisted marker across process restart. */
  foldedPrefix: Array<Record<string, unknown>> | null;
  estimatedSavedTokens: number;
  foldedToolResults: number;
  strippedThinkingBlocks: number;
}

const FIVE_MIN_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

function hasOneHourTtl(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const cc = (item as Record<string, unknown>).cache_control as AnthropicCacheControl | undefined;
    if (cc?.ttl === "1h") return true;
  }
  return false;
}

/**
 * Infers Anthropic's active message/prefix cache TTL directly from the payload's breakpoints
 * (including top-level `payload.cache_control`). If any breakpoint uses `ttl: "1h"`, returns
 * 60 minutes; otherwise 5 minutes.
 */
export function inferAnthropicActiveTtlMs(payload: Record<string, unknown>): number {
  const topCc = payload.cache_control as AnthropicCacheControl | undefined;
  if (topCc?.ttl === "1h") {
    return ONE_HOUR_MS;
  }
  if (hasOneHourTtl(payload.tools) || hasOneHourTtl(payload.system)) {
    return ONE_HOUR_MS;
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of messages) {
    if (m && typeof m === "object" && Array.isArray((m as Record<string, unknown>).content)) {
      if (hasOneHourTtl((m as Record<string, unknown>).content)) {
        return ONE_HOUR_MS;
      }
    }
  }
  return FIVE_MIN_MS;
}

function serializeToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          parts.push(rec.text);
        } else {
          // Non-text block (e.g., image inside tool_result): do not lossily coerce
          return "";
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

function stripMessageCacheControlForHash(msg: unknown): unknown {
  if (!msg || typeof msg !== "object") return msg;
  const rec = msg as Record<string, unknown>;
  if (!Array.isArray(rec.content)) return rec;
  return {
    ...rec,
    content: rec.content.map((b) => {
      if (b && typeof b === "object" && "cache_control" in b) {
        const { cache_control: _cc, ...rest } = b as Record<string, unknown>;
        return rest;
      }
      return b;
    }),
  };
}

function hashRawPrefix(messages: readonly unknown[], cutoffIndex: number): string {
  const h = crypto.createHash("sha256");
  for (let i = 0; i < cutoffIndex; i++) {
    h.update(JSON.stringify(stripMessageCacheControlForHash(messages[i])));
    h.update("\n");
  }
  return h.digest("hex");
}

function estimateMessagesTokens(messages: readonly unknown[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += JSON.stringify(m).length;
  }
  return Math.ceil(chars / 4);
}

/**
 * Deterministically folds older `tool_result` text payloads and expired `thinking` blocks
 * inside `messages[0 .. cutoffIndex - 1]` while preserving 100% of `tool_use_id` pairing,
 * user prompts, assistant prose, and wire schema validity.
 */
function foldMessagePrefix(
  messages: readonly unknown[],
  cutoffIndex: number,
  cfg: AnthropicIdleFoldConfig,
): {
  foldedPrefix: Array<Record<string, unknown>>;
  estimatedSavedTokens: number;
  foldedToolResults: number;
  strippedThinkingBlocks: number;
} {
  let savedChars = 0;
  let foldedToolResults = 0;
  let strippedThinkingBlocks = 0;
  const foldedPrefix: Array<Record<string, unknown>> = [];

  for (let i = 0; i < cutoffIndex; i++) {
    const raw = messages[i];
    if (!raw || typeof raw !== "object") {
      foldedPrefix.push(raw as Record<string, unknown>);
      continue;
    }
    const msg = { ...(raw as Record<string, unknown>) };
    if (!Array.isArray(msg.content)) {
      foldedPrefix.push(msg);
      continue;
    }

    const origBlocks = msg.content as Array<Record<string, unknown>>;
    const nextBlocks: Array<Record<string, unknown>> = [];

    // Pre-check whether stripping thinking blocks from an older assistant message leaves content non-empty
    const nonThinkingCount =
      msg.role === "assistant"
        ? origBlocks.filter(
            (b) =>
              b &&
              typeof b === "object" &&
              b.type !== "thinking" &&
              b.type !== "redacted_thinking",
          ).length
        : origBlocks.length;

    for (const block of origBlocks) {
      if (!block || typeof block !== "object") {
        nextBlocks.push(block);
        continue;
      }

      // 1. Strip expired older thinking blocks when assistant turn has visible prose or tool_use
      if (
        msg.role === "assistant" &&
        (block.type === "thinking" || block.type === "redacted_thinking") &&
        nonThinkingCount > 0
      ) {
        savedChars += JSON.stringify(block).length;
        strippedThinkingBlocks++;
        continue;
      }

      // 2. Fold bulky older tool_result text payloads while keeping tool_use_id & is_error intact
      if (block.type === "tool_result") {
        const text = serializeToolResultContent(block.content);
        if (text.length > cfg.maxToolResultChars) {
          const lineCount = text.split("\n").length;
          const approxToks = Math.ceil(text.length / 4);
          const preview = text.slice(0, cfg.foldedPreviewChars).trimEnd();
          const summary = `[IDLE-COLD FOLDED tool_result: ${lineCount} lines, ~${approxToks} tok omitted after cache TTL expiry; full output remains in local session history]\n${preview}${text.length > cfg.foldedPreviewChars ? "\n..." : ""}`;
          if (summary.length < text.length) {
            savedChars += text.length - summary.length;
            foldedToolResults++;
            const { cache_control: _cc, ...rest } = block;
            nextBlocks.push({ ...rest, content: summary });
            continue;
          }
        }
      }

      // Strip any transient rolling cache_control from ALL blocks inside foldedPrefix so
      // Process A and restarted Process B emit byte-identical prefixes and never leave stale 5m BPs.
      const { cache_control: _cc, ...rest } = block;
      nextBlocks.push(rest);
    }

    msg.content = nextBlocks;
    foldedPrefix.push(msg);
  }

  return {
    foldedPrefix,
    estimatedSavedTokens: Math.floor(savedChars / 4),
    foldedToolResults,
    strippedThinkingBlocks,
  };
}

/**
 * Returns the index of the last user message that does NOT consist solely of `tool_result`
 * blocks (i.e., the boundary where the current assistant turn started). Folding strictly before
 * this boundary guarantees we never strip Anthropic Extended Thinking blocks from an active
 * mid-tool-loop turn (which Anthropic rejects with HTTP 400).
 */
function findCurrentTurnStartIndex(messages: readonly unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const rec = m as Record<string, unknown>;
    if (rec.role !== "user") continue;
    if (typeof rec.content === "string") return i;
    if (Array.isArray(rec.content)) {
      const hasNonToolResult = rec.content.some(
        (b) => b && typeof b === "object" && (b as Record<string, unknown>).type !== "tool_result",
      );
      if (hasNonToolResult) return i;
    }
  }
  return 0;
}

export class AnthropicIdleFolder {
  private readonly cfg: AnthropicIdleFoldConfig;
  private sticky: StickyFoldState | null = null;
  private lastSuccessAtMs: number | null = null;
  private totalFolds = 0;
  private totalTokensSaved = 0;

  constructor(config: Partial<AnthropicIdleFoldConfig> = {}) {
    this.cfg = { ...DEFAULT_IDLE_FOLD_CONFIG, ...config };
  }

  public reset(): void {
    this.sticky = null;
    this.lastSuccessAtMs = null;
  }

  public clearFoldOnly(): void {
    this.sticky = null;
  }

  public seedLastActivity(timestampMs: number | null): void {
    if (timestampMs !== null && Number.isFinite(timestampMs) && timestampMs > 0) {
      this.lastSuccessAtMs = timestampMs;
    }
  }

  public recordSuccessfulCall(nowMs: number = Date.now()): void {
    this.lastSuccessAtMs = nowMs;
  }

  public seedPersistedFold(marker: PersistedIdleFoldMarker | null): void {
    if (
      marker &&
      typeof marker.cutoffIndex === "number" &&
      marker.cutoffIndex > 0 &&
      typeof marker.rawPrefixHash === "string" &&
      marker.rawPrefixHash.length > 0
    ) {
      this.sticky = {
        cutoffIndex: marker.cutoffIndex,
        rawPrefixHash: marker.rawPrefixHash,
        foldedPrefix: null,
        estimatedSavedTokens: 0,
        foldedToolResults: 0,
        strippedThinkingBlocks: 0,
      };
    }
  }

  public getPersistedMarker(): PersistedIdleFoldMarker | null {
    if (!this.sticky) return null;
    return {
      cutoffIndex: this.sticky.cutoffIndex,
      rawPrefixHash: this.sticky.rawPrefixHash,
    };
  }

  public getStats(): {
    activeFoldCutoff: number | null;
    totalFolds: number;
    totalTokensSaved: number;
  } {
    return {
      activeFoldCutoff: this.sticky?.cutoffIndex ?? null,
      totalFolds: this.totalFolds,
      totalTokensSaved: this.totalTokensSaved,
    };
  }

  /**
   * Projects an Anthropic wire payload through the sticky idle-fold state machine:
   * 1. If a sticky fold is active and raw `messages[0..cutoff-1]` hash still matches,
   *    replays the byte-identical folded prefix (preserving 98%+ warm prompt cache).
   * 2. If the Anthropic cache has ALREADY expired (`nowMs - lastSuccessAtMs > activeTtlMs + buffer`)
   *    and context/savings exceed thresholds, establishes a new sticky fold at `len - keepTailMessages`.
   * 3. Otherwise passes the payload through untouched (0 warm-cache invalidation).
   */
  public apply(
    payload: Record<string, unknown>,
    nowMs: number = Date.now(),
  ): IdleFoldResult {
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : null;
    const activeTtlMs = inferAnthropicActiveTtlMs(payload);
    const idleMs =
      this.lastSuccessAtMs !== null ? Math.max(0, nowMs - this.lastSuccessAtMs) : null;

    if (!rawMessages || rawMessages.length <= this.cfg.keepTailMessages) {
      return {
        payload,
        createdNewFold: false,
        appliedFold: false,
        estimatedSavedTokens: 0,
        foldedToolResults: 0,
        strippedThinkingBlocks: 0,
        activeTtlMs,
        idleMs,
      };
    }

    const candidateCutoff = Math.min(
      rawMessages.length - this.cfg.keepTailMessages,
      findCurrentTurnStartIndex(rawMessages),
    );

    // Check if an existing sticky fold still matches raw history prefix
    if (this.sticky) {
      if (
        rawMessages.length > this.sticky.cutoffIndex &&
        hashRawPrefix(rawMessages, this.sticky.cutoffIndex) === this.sticky.rawPrefixHash
      ) {
        // Lazily materialize deterministic folded prefix if restored from persisted session marker
        if (!this.sticky.foldedPrefix) {
          const rebuilt = foldMessagePrefix(rawMessages, this.sticky.cutoffIndex, this.cfg);
          this.sticky.foldedPrefix = rebuilt.foldedPrefix;
          this.sticky.estimatedSavedTokens = rebuilt.estimatedSavedTokens;
          this.sticky.foldedToolResults = rebuilt.foldedToolResults;
          this.sticky.strippedThinkingBlocks = rebuilt.strippedThinkingBlocks;
        }
        // Replay existing sticky fold cleanly when still warm OR on an in-flight retry at the exact same cutoff
        const isColdWithNewMessages =
          idleMs !== null &&
          idleMs > activeTtlMs + this.cfg.ttlSafetyBufferMs &&
          candidateCutoff > this.sticky.cutoffIndex;
        if (!isColdWithNewMessages) {
          const spliced = [
            ...this.sticky.foldedPrefix.map((m) => ({ ...m })),
            ...rawMessages.slice(this.sticky.cutoffIndex),
          ];
          return {
            payload: { ...payload, messages: spliced },
            createdNewFold: false,
            appliedFold: true,
            estimatedSavedTokens: this.sticky.estimatedSavedTokens,
            foldedToolResults: this.sticky.foldedToolResults,
            strippedThinkingBlocks: this.sticky.strippedThinkingBlocks,
            activeTtlMs,
            idleMs,
          };
        }
      } else {
        // OMP compacted, branched, or edited earlier history — fail-safe clear
        this.sticky = null;
      }
    }

    // Only establish a new fold when the Anthropic prompt cache is ALREADY cold
    const isCold = idleMs !== null && idleMs > activeTtlMs + this.cfg.ttlSafetyBufferMs;
    if (!isCold || candidateCutoff <= 0) {
      return {
        payload,
        createdNewFold: false,
        appliedFold: false,
        estimatedSavedTokens: 0,
        foldedToolResults: 0,
        strippedThinkingBlocks: 0,
        activeTtlMs,
        idleMs,
      };
    }

    const fallbackSticky = (): IdleFoldResult => {
      if (
        this.sticky &&
        this.sticky.foldedPrefix &&
        rawMessages.length > this.sticky.cutoffIndex &&
        hashRawPrefix(rawMessages, this.sticky.cutoffIndex) === this.sticky.rawPrefixHash
      ) {
        const spliced = [
          ...this.sticky.foldedPrefix.map((m) => ({ ...m })),
          ...rawMessages.slice(this.sticky.cutoffIndex),
        ];
        return {
          payload: { ...payload, messages: spliced },
          createdNewFold: false,
          appliedFold: true,
          estimatedSavedTokens: this.sticky.estimatedSavedTokens,
          foldedToolResults: this.sticky.foldedToolResults,
          strippedThinkingBlocks: this.sticky.strippedThinkingBlocks,
          activeTtlMs,
          idleMs,
        };
      }
      return {
        payload,
        createdNewFold: false,
        appliedFold: false,
        estimatedSavedTokens: 0,
        foldedToolResults: 0,
        strippedThinkingBlocks: 0,
        activeTtlMs,
        idleMs,
      };
    };

    const cutoffIndex = candidateCutoff;
    const totalEstTokens = estimateMessagesTokens(rawMessages);
    if (totalEstTokens < this.cfg.minContextTokens) {
      return fallbackSticky();
    }

    const folded = foldMessagePrefix(rawMessages, cutoffIndex, this.cfg);
    if (folded.estimatedSavedTokens < this.cfg.minSavingsTokens) {
      return fallbackSticky();
    }

    const rawPrefixHash = hashRawPrefix(rawMessages, cutoffIndex);
    this.sticky = {
      cutoffIndex,
      rawPrefixHash,
      foldedPrefix: folded.foldedPrefix,
      estimatedSavedTokens: folded.estimatedSavedTokens,
      foldedToolResults: folded.foldedToolResults,
      strippedThinkingBlocks: folded.strippedThinkingBlocks,
    };
    this.totalFolds++;
    this.totalTokensSaved += folded.estimatedSavedTokens;

    const spliced = [
      ...folded.foldedPrefix.map((m) => ({ ...m })),
      ...rawMessages.slice(cutoffIndex),
    ];

    return {
      payload: { ...payload, messages: spliced },
      createdNewFold: true,
      appliedFold: true,
      estimatedSavedTokens: folded.estimatedSavedTokens,
      foldedToolResults: folded.foldedToolResults,
      strippedThinkingBlocks: folded.strippedThinkingBlocks,
      activeTtlMs,
      idleMs,
    };
  }
}
