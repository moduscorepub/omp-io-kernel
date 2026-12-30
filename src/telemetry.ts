/**
 * Zero-dependency Prefix Mutation Detection & Cache Telemetry Probe.
 *
 * Strictly Anthropic + OpenAI (+ OMP normalized AssistantMessage.usage) — zero Gemini.
 *
 * Fixes:
 * - Seam #1: unified ephemeral artifact stripping across PULSE_SENTINEL, <harness_io_kernel>,
 *            and <harness_io_kernel_retry>.
 * - Seam #2: exact Anthropic exclusive-bucket math vs OpenAI inclusive-total math (zero double-counting),
 *            plus native OMP `Usage` (`{ input, cacheRead, cacheWrite }`) support.
 * - Seam #3: strips trailing standalone ephemeral `developer` messages/items pushed on OpenAI
 *            tool returns before byte-framing so valid OpenAI tool loops never false-fire PREFIX_MUTATION.
 */
import {
  isEphemeralKernelText,
  isEphemeralMessageItem,
  type Provider,
} from "./protocol";

export interface NormalizedCacheUsage {
  cache_read_input_tokens: number;
  /** Null when provider/endpoint does not report explicit cache writes separately. */
  cache_creation_input_tokens: number | null;
  uncached_input_tokens: number;
  total_input_tokens: number;
  /** cache_read_input_tokens / total_input_tokens (0 when total === 0). */
  cache_hit_ratio: number;
}

export interface PrefixDiff {
  globalByteOffset: number;
  segment: string; // e.g., "system", "tools", "messages[3]"
  segmentByteOffset: number;
  expectedSnippet: string;
  actualSnippet: string;
}

export type CacheStatus =
  | "COLD_OR_EPOCH_RESET"
  | "OK_CACHE_HIT"
  | "PREFIX_MUTATION"
  | "REMOTE_MISS_NO_DRIFT"
  | "CACHE_READ_DROP";

export interface TurnTelemetryEvent {
  turn: number;
  epoch: number;
  provider: Provider;
  status: CacheStatus;
  usage: NormalizedCacheUsage;
  prefixBytesPrev: number;
  prefixBytesCurr: number;
  diff: PrefixDiff | null;
}

export interface PrefixFrame {
  bytes: Uint8Array;
  segments: Array<{ name: string; start: number; end: number }>;
  /** True when OpenAI Responses API chains state server-side via `previous_response_id` (delta-only `input`). */
  isIncrementalChain: boolean;
}

export interface PendingRequestObservation {
  provider: Provider;
  frame: PrefixFrame;
  diff: PrefixDiff | null;
  wasColdOrReset: boolean;
  prefixBytesPrev: number;
  prefixBytesCurr: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Merges Anthropic SSE opening `message_start.message.usage` (which carries
 * `cache_read_input_tokens` and `cache_creation_input_tokens`) with final
 * `message_delta.usage` (which carries final `output_tokens`) without losing cache fields.
 */
export function mergeAnthropicStreamUsage(
  messageStartUsage: Record<string, unknown> | undefined | null,
  messageDeltaUsage: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  return {
    ...(messageStartUsage ?? {}),
    ...(messageDeltaUsage ?? {}),
    input_tokens:
      messageDeltaUsage?.input_tokens ?? messageStartUsage?.input_tokens ?? 0,
    cache_read_input_tokens:
      messageDeltaUsage?.cache_read_input_tokens ??
      messageStartUsage?.cache_read_input_tokens ??
      0,
    cache_creation_input_tokens:
      messageDeltaUsage?.cache_creation_input_tokens ??
      messageStartUsage?.cache_creation_input_tokens ??
      0,
  };
}

/**
 * Extracts normalized cache metrics across:
 * 1. OMP normalized `AssistantMessage.usage` (`{ input, cacheRead, cacheWrite }`)
 * 2. Raw Anthropic Messages API responses (exclusive buckets)
 * 3. Raw OpenAI Responses & Chat Completions responses (inclusive total)
 */
export function normalizeUsage(
  provider: Provider,
  rawResponseOrUsage: unknown,
): NormalizedCacheUsage {
  const root = (rawResponseOrUsage ?? {}) as Record<string, unknown>;
  const u = (root.usage ?? root) as Record<string, unknown>;

  // 1. OMP normalized Usage shape (`input` = non-cached input, `cacheRead`, `cacheWrite`)
  if (typeof u.cacheRead === "number" || typeof u.cacheWrite === "number") {
    const read = Number(u.cacheRead ?? 0);
    const creation = u.cacheWrite !== undefined ? Number(u.cacheWrite) : null;
    const uncached = Number(u.input ?? 0);
    const total = read + (creation ?? 0) + uncached;
    return {
      cache_read_input_tokens: read,
      cache_creation_input_tokens: creation,
      uncached_input_tokens: uncached,
      total_input_tokens: total,
      cache_hit_ratio: total > 0 ? read / total : 0,
    };
  }

  // 2. Anthropic Messages API (exclusive buckets: total = read + creation + input_tokens)
  if (provider === "anthropic") {
    const read = Number(u.cache_read_input_tokens ?? 0);
    const creation = Number(u.cache_creation_input_tokens ?? 0);
    const uncached = Number(u.input_tokens ?? 0);
    const total = read + creation + uncached;
    return {
      cache_read_input_tokens: read,
      cache_creation_input_tokens: creation,
      uncached_input_tokens: uncached,
      total_input_tokens: total,
      cache_hit_ratio: total > 0 ? read / total : 0,
    };
  }

  // 3. OpenAI Responses / Chat Completions API (inclusive total: cached_tokens is INSIDE total)
  const details = (u.input_tokens_details ?? u.prompt_tokens_details ?? {}) as Record<
    string,
    unknown
  >;
  const total = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
  const read = Number(details.cached_tokens ?? 0);
  const hasWrite =
    details.cache_write_tokens !== undefined && details.cache_write_tokens !== null;
  const creation = hasWrite ? Number(details.cache_write_tokens) : null;
  const uncached = Math.max(0, total - read - (creation ?? 0));
  return {
    cache_read_input_tokens: read,
    cache_creation_input_tokens: creation,
    uncached_input_tokens: uncached,
    total_input_tokens: total,
    cache_hit_ratio: total > 0 ? read / total : 0,
  };
}

/**
 * Strips ONLY intentional per-turn ephemeral artifacts from a message before hashing:
 * 1. Ephemeral tail pulse / retry blocks on the final message (matching any unified sentinel).
 * 2. Sliding message-level `cache_control` markers (Anchor 3 advances forward every turn).
 * Preserves exact wire key order everywhere else so accidental serialization drift is caught.
 */
function stripEphemeralMessageArtifacts(
  msg: unknown,
  isLast: boolean,
  extraTags: readonly string[],
): unknown {
  if (!msg || typeof msg !== "object") return msg;
  const record = msg as Record<string, unknown>;
  const content = record.content;

  if (!Array.isArray(content)) return msg;

  const cleaned = content
    .filter((block, idx) => {
      if (!isLast || idx !== content.length - 1) return true;
      if (!block || typeof block !== "object") return true;
      const text = (block as Record<string, unknown>).text;
      return !isEphemeralKernelText(typeof text === "string" ? text : undefined, extraTags);
    })
    .map((block) => {
      if (block && typeof block === "object" && "cache_control" in block) {
        const { cache_control: _slidingAnchor, ...rest } = block as Record<string, unknown>;
        return rest;
      }
      return block;
    });

  return { ...record, content: cleaned };
}

/**
 * Normalizes Anthropic's volatile server-excluded billing header (`system[0]` starting with
 * `x-anthropic-billing-header:`) so per-request metadata like `cc_prev_req=...` doesn't
 * cause false-positive PREFIX_MUTATION alerts on warm cache hits, while keeping every real
 * system prompt block (`system[1..N]`) byte-verified.
 */
function stripCacheControlFromArray(items: unknown): unknown {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (item && typeof item === "object" && "cache_control" in item) {
      const { cache_control: _cc, ...rest } = item as Record<string, unknown>;
      return rest;
    }
    return item;
  });
}

function normalizeSystemForPrefixFrame(system: unknown): unknown {
  if (!Array.isArray(system) || system.length === 0) return system;
  const first = system[0];
  const sliced =
    first &&
    typeof first === "object" &&
    typeof (first as Record<string, unknown>).text === "string" &&
    ((first as Record<string, unknown>).text as string).startsWith("x-anthropic-billing-header:")
      ? system.slice(1)
      : system;
  return stripCacheControlFromArray(sliced);
}

/**
 * Encodes the cacheable wire prefix as an append-only framed byte stream (`system`, `tools`,
 * `messages[0..N]`), stripping trailing standalone ephemeral `developer` nudge messages/items
 * (OpenAI tool-return nudges), trailing ephemeral blocks on the last message, and Anthropic's
 * server-excluded `x-anthropic-billing-header:` block while preserving exact wire key order.
 */
export function buildPrefixFrame(
  wireRequest: unknown,
  extraTags: readonly string[] = [],
): PrefixFrame {
  const req = (wireRequest ?? {}) as Record<string, unknown>;
  const isIncrementalChain =
    typeof req.previous_response_id === "string" && req.previous_response_id.length > 0;
  const sourceMessages: unknown[] = Array.isArray(req.messages)
    ? req.messages
    : Array.isArray(req.input)
      ? req.input
      : [];

  // Drop trailing standalone ephemeral developer nudge items pushed on OpenAI tool returns
  let effectiveLen = sourceMessages.length;
  while (
    effectiveLen > 0 &&
    isEphemeralMessageItem(sourceMessages[effectiveLen - 1], extraTags)
  ) {
    effectiveLen--;
  }

  const entries: Array<[string, unknown]> = [
    ["system", normalizeSystemForPrefixFrame(req.system ?? req.instructions ?? null)],
    ["tools", stripCacheControlFromArray(req.tools ?? null)],
  ];

  // For OpenAI stateful chained Responses (`previous_response_id`), `input` contains only the
  // incremental delta; verify static prefix (`system` + `tools`) without comparing delta `input`
  // against turn 0's full history.
  if (!isIncrementalChain) {
    for (let i = 0; i < effectiveLen; i++) {
      const isLast = i === effectiveLen - 1;
      entries.push([
        `messages[${i}]`,
        stripEphemeralMessageArtifacts(sourceMessages[i], isLast, extraTags),
      ]);
    }
  }

  const chunks: Uint8Array[] = [];
  const segments: Array<{ name: string; start: number; end: number }> = [];
  let offset = 0;

  for (const [name, payload] of entries) {
    // Raw JSON.stringify preserves exact wire key order to catch nondeterministic ordering bugs
    const chunk = encoder.encode(`${name}:${JSON.stringify(payload)}\n`);
    chunks.push(chunk);
    segments.push({ name, start: offset, end: offset + chunk.length });
    offset += chunk.length;
  }

  const bytes = new Uint8Array(offset);
  let cursor = 0;
  for (const c of chunks) {
    bytes.set(c, cursor);
    cursor += c.length;
  }
  return { bytes, segments, isIncrementalChain };
}

/**
 * Returns the exact first differing byte offset against the previous turn's prefix,
 * or null when Turn t's byte stream is an exact immutable prefix of Turn t+1's byte stream.
 * For OpenAI stateful chained Responses (`previous_response_id`), compares static segments
 * (`system` and `tools`) strictly while allowing server-chained incremental `input` deltas.
 */
export function findPrefixDiff(prev: PrefixFrame, curr: PrefixFrame): PrefixDiff | null {
  const staticEndPrev =
    prev.segments.find((s) => s.name === "tools")?.end ?? prev.bytes.length;
  const compareLenPrev = curr.isIncrementalChain ? staticEndPrev : prev.bytes.length;
  const limit = Math.min(compareLenPrev, curr.bytes.length);
  let diffAt = -1;

  for (let i = 0; i < limit; i++) {
    if (prev.bytes[i] !== curr.bytes[i]) {
      diffAt = i;
      break;
    }
  }

  // No early mismatch, but current prefix shrank without an intentional compaction epoch reset
  if (diffAt === -1 && curr.bytes.length < compareLenPrev) {
    diffAt = curr.bytes.length;
  }
  if (diffAt === -1) return null;

  const seg =
    prev.segments.find((s) => diffAt >= s.start && diffAt < s.end) ??
    prev.segments[prev.segments.length - 1] ?? { name: "unknown", start: 0, end: 0 };

  const win = 40;
  const expectedSnippet = decoder.decode(
    prev.bytes.subarray(Math.max(0, diffAt - win), Math.min(prev.bytes.length, diffAt + win)),
  );
  const actualSnippet = decoder.decode(
    curr.bytes.subarray(Math.max(0, diffAt - win), Math.min(curr.bytes.length, diffAt + win)),
  );

  return {
    globalByteOffset: diffAt,
    segment: seg.name,
    segmentByteOffset: diffAt - seg.start,
    expectedSnippet,
    actualSnippet,
  };
}

export class CacheTelemetryProbe {
  private turn = 0;
  private epoch = 0;
  private prevFrame: PrefixFrame | null = null;
  /** Preserves the last full (non-incremental) frame so OpenAI `previous_response_id` delta turns don't blind full-resend diffing. */
  private prevFullFrame: PrefixFrame | null = null;
  private prevProvider: Provider | null = null;
  private prevCacheRead = 0;
  private pending: PendingRequestObservation | null = null;
  private lastEvent: TurnTelemetryEvent | null = null;

  constructor(
    private readonly opts: {
      extraTags?: readonly string[];
      onEvent?: (e: TurnTelemetryEvent) => void;
    } = {},
  ) {}

  public getEpoch(): number {
    return this.epoch;
  }

  public getTurn(): number {
    return this.turn;
  }

  public getLastEvent(): TurnTelemetryEvent | null {
    return this.lastEvent;
  }

  /** Call right before an intentional context compaction or session switch so reset isn't flagged as drift. */
  public markCompactionEpoch(): void {
    this.epoch += 1;
    this.prevFrame = null;
    this.prevFullFrame = null;
    this.prevCacheRead = 0;
    this.pending = null;
  }

  /** Discards an in-flight observation (e.g., when a request aborts or errors) without corrupting baseline state. */
  public discardPending(): void {
    this.pending = null;
  }

  /**
   * Phase 1 of split-hook telemetry (e.g., OMP `before_provider_request`):
   * Frames the outgoing wire payload and detects any local prefix mutation immediately.
   * Automatically advances the epoch if the provider switches mid-session.
   */
  public observeRequest(
    provider: Provider,
    wireRequest: unknown,
  ): PendingRequestObservation {
    if (this.prevProvider !== null && this.prevProvider !== provider) {
      this.markCompactionEpoch();
    }
    const frame = buildPrefixFrame(wireRequest, this.opts.extraTags ?? []);
    const baseline = frame.isIncrementalChain
      ? this.prevFrame
      : (this.prevFullFrame ?? this.prevFrame);
    const diff = baseline ? findPrefixDiff(baseline, frame) : null;
    const obs: PendingRequestObservation = {
      provider,
      frame,
      diff,
      wasColdOrReset: baseline === null,
      prefixBytesPrev: baseline?.bytes.length ?? 0,
      prefixBytesCurr: frame.bytes.length,
    };
    this.pending = obs;
    return obs;
  }

  /**
   * Phase 2 of split-hook telemetry (e.g., OMP `message_end`):
   * Pairs the observed wire prefix with the completed turn's normalized usage.
   */
  public recordUsage(
    provider: Provider,
    rawResponseOrUsage: unknown,
  ): TurnTelemetryEvent | null {
    const obs = this.pending;
    if (!obs) return null;
    this.pending = null;

    const usage = normalizeUsage(provider, rawResponseOrUsage);

    let status: CacheStatus;
    if (obs.wasColdOrReset) {
      status = "COLD_OR_EPOCH_RESET";
    } else if (obs.diff) {
      status = "PREFIX_MUTATION";
    } else if (usage.cache_read_input_tokens === 0) {
      status = "REMOTE_MISS_NO_DRIFT";
    } else if (usage.cache_read_input_tokens + 128 < this.prevCacheRead) {
      status = "CACHE_READ_DROP";
    } else {
      status = "OK_CACHE_HIT";
    }

    const telemetry: TurnTelemetryEvent = {
      turn: ++this.turn,
      epoch: this.epoch,
      provider,
      status,
      usage,
      prefixBytesPrev: obs.prefixBytesPrev,
      prefixBytesCurr: obs.prefixBytesCurr,
      diff: obs.diff,
    };

    this.prevProvider = provider;
    this.prevFrame = obs.frame;
    if (!obs.frame.isIncrementalChain) {
      this.prevFullFrame = obs.frame;
    }
    this.prevCacheRead = usage.cache_read_input_tokens;
    this.lastEvent = telemetry;
    this.opts.onEvent?.(telemetry);

    return telemetry;
  }

  /**
   * Combined wrapper for standalone harness dispatch calls.
   */
  public async wrap<T>(
    provider: Provider,
    wireRequest: unknown,
    dispatch: (req: unknown) => Promise<T>,
  ): Promise<{ response: T; telemetry: TurnTelemetryEvent }> {
    this.observeRequest(provider, wireRequest);
    const response = await dispatch(wireRequest);
    const telemetry = this.recordUsage(provider, response)!;
    return { response, telemetry };
  }
}

export function formatTelemetryLine(e: TurnTelemetryEvent): string {
  const hitPct = (e.usage.cache_hit_ratio * 100).toFixed(1);
  const base = `[cache t=${e.turn} ep=${e.epoch} ${e.provider}] ${e.status} | read=${e.usage.cache_read_input_tokens} write=${e.usage.cache_creation_input_tokens ?? "n/a"} uncached=${e.usage.uncached_input_tokens} total=${e.usage.total_input_tokens} (${hitPct}% hit)`;
  if (!e.diff) return base;
  return `${base}\n  MUTATION @ byte ${e.diff.globalByteOffset} (${e.diff.segment} +${e.diff.segmentByteOffset}B)\n  prev: ${JSON.stringify(e.diff.expectedSnippet)}\n  curr: ${JSON.stringify(e.diff.actualSnippet)}`;
}
