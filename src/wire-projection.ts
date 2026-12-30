/**
 * Unified 4-Zone Split-Tier Wire Projection for Anthropic & OpenAI (zero Gemini).
 *
 * Fixes:
 * - Seam #1: unified sentinel detection & defensive stale-pulse stripping.
 * - Seam #2: Gemini removed completely; unsupported providers pass through untouched.
 * - Seam #4: uniform user-message content-array normalization prevents Turn T -> T+1 shape drift.
 * - Seam #5: user_turn injects INBOUND_DIRECT_PULSE so zero-tool turns still enforce §2–§3.
 * - Seam #6: respects Anthropic's 4-breakpoint budget (consolidating static Anchor 1 when needed),
 *            skips thinking/redacted_thinking blocks, and enforces strict 1h-before-5m TTL order.
 */
import {
  INBOUND_DIRECT_PULSE,
  INBOUND_PULSE,
  isEphemeralKernelText,
  isEphemeralMessageItem,
  OUTBOUND_PULSE,
  type AnthropicCacheControl,
  type Provider,
} from "./protocol";

export type TurnPhase = "user_turn" | "tool_return" | "skip";

export interface PulseSelectionOptions {
  /** Optional one-turn K_retry suffix appended strictly inside Zone 4. */
  retryTail?: string;
  /** When true, emit pure INBOUND_PULSE on user turns instead of joint INBOUND_DIRECT_PULSE. */
  separateInboundOnly?: boolean;
}

export interface AnthropicPatchOptions {
  /** Optional index of the frozen Epoch Seed message (Anchor 2) to preserve. */
  seedMessageIndex?: number;
  /** Optional index of a mid-turn lookback anchor (when turn span exceeds ~18 blocks). */
  midTurnAnchorIndex?: number;
  /** TTL for static Anchor 1 and Epoch Seed Anchor 2 when consolidating (default: preserve or "1h"). */
  longAnchorTtl?: "5m" | "1h";
  /** Force consolidating system + tools static breakpoints into 1 shared Anchor 1 slot. */
  consolidateStaticAnchor?: boolean;
}

const ANTHROPIC_MAX_BREAKPOINTS = 4;

/**
 * Resolves supported wire provider strictly to "anthropic" | "openai" | null.
 * Non-Anthropic/OpenAI providers (including Gemini/Google/Antigravity) return null.
 */
export function detectSupportedProvider(
  providerHint: string | undefined,
  payload: unknown,
): Provider | null {
  const hint = (providerHint ?? "").toLowerCase();
  if (hint.includes("gemini") || hint.includes("google") || hint.includes("antigravity")) {
    return null;
  }
  if (hint.includes("anthropic") || hint.includes("claude")) {
    return "anthropic";
  }
  if (hint.includes("openai") || hint.includes("codex")) {
    return "openai";
  }

  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if ("contents" in p || "systemInstruction" in p || "generationConfig" in p) {
    return null;
  }
  if ("anthropic_version" in p || Array.isArray(p.system)) {
    return "anthropic";
  }
  if (Array.isArray(p.input) || Array.isArray(p.messages)) {
    return "openai";
  }
  return null;
}

/**
 * Classifies canonical message frontier into user_turn, tool_return, or skip.
 */
export function detectPhase(messages: readonly Record<string, unknown>[]): TurnPhase {
  if (!messages.length) return "skip";
  const last = messages[messages.length - 1];
  const role = typeof last?.role === "string" ? last.role : "";
  if (role === "user") return "user_turn";
  if (role === "toolResult" || role === "tool") return "tool_return";
  return "skip";
}

/**
 * Selects the phase-appropriate Zone 4 ephemeral pulse (combining optional K_retry).
 */
export function selectPulseText(
  phase: TurnPhase,
  opts: PulseSelectionOptions = {},
): string | null {
  if (phase === "skip") return null;
  const base =
    phase === "user_turn"
      ? opts.separateInboundOnly
        ? INBOUND_PULSE
        : INBOUND_DIRECT_PULSE
      : OUTBOUND_PULSE;
  return opts.retryTail ? `${base}\n\n${opts.retryTail}` : base;
}

/**
 * Bypasses JSON-schema / structured-output utility calls and small classifier calls
 * so auxiliary requests never receive conversational prose pulses.
 */
export function shouldBypassPayload(payload: unknown, modelId: string): boolean {
  if (!payload || typeof payload !== "object") return true;
  const p = payload as Record<string, unknown>;

  const responseFormat = p.response_format as Record<string, unknown> | undefined;
  if (responseFormat?.type === "json_schema" || responseFormat?.type === "json_object") {
    return true;
  }

  const textConfig = p.text as Record<string, unknown> | undefined;
  const textFormat = textConfig?.format as Record<string, unknown> | undefined;
  if (textFormat?.type === "json_schema" || textFormat?.type === "json_object") {
    return true;
  }

  // Anthropic structured-output config (`output_config.format`) and server-side compaction calls
  const outputConfig = p.output_config as Record<string, unknown> | undefined;
  if (outputConfig?.format !== undefined && outputConfig?.format !== null) {
    return true;
  }
  if (p.compaction !== undefined && p.compaction !== null) {
    return true;
  }

  const maxTokens = Number(p.max_tokens ?? p.max_output_tokens ?? 9999);
  if (/haiku|mini|nano|smol/i.test(modelId) && maxTokens < 512) {
    return true;
  }
  return false;
}

function makeCacheControl(ttl?: "5m" | "1h"): AnthropicCacheControl {
  return ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

function stripCacheControl<T extends Record<string, unknown>>(block: T): T {
  if (!("cache_control" in block)) return block;
  const { cache_control: _removed, ...rest } = block;
  return rest as T;
}

function isAnthropicCacheableBlock(block: unknown): block is Record<string, unknown> {
  if (!block || typeof block !== "object") return false;
  const rec = block as Record<string, unknown>;
  const type = rec.type;
  // Anthropic rejects cache_control on thinking/redacted_thinking and empty text blocks (HTTP 400);
  // OMP also emits synthetic fallback/tool_addition/tool_removal blocks that must not hold cache_control.
  if (
    type === "thinking" ||
    type === "redacted_thinking" ||
    type === "fallback" ||
    type === "tool_addition" ||
    type === "tool_removal"
  ) {
    return false;
  }
  if (type === "text" && (typeof rec.text !== "string" || rec.text.length === 0)) {
    return false;
  }
  return true;
}

function findLastCacheableBlockIndex(blocks: readonly unknown[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (isAnthropicCacheableBlock(blocks[i])) return i;
  }
  return -1;
}

function countBreakpointsOnArray(items: unknown): number {
  if (!Array.isArray(items)) return 0;
  let count = 0;
  for (const item of items) {
    if (item && typeof item === "object" && "cache_control" in item && (item as Record<string, unknown>).cache_control) {
      count++;
    }
  }
  return count;
}

function hasLongTtlOnArray(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    const cc = (item as Record<string, unknown> | null)?.cache_control as AnthropicCacheControl | undefined;
    if (cc?.ttl === "1h") return true;
  }
  return false;
}

/**
 * Enforces Anthropic's strict TTL ordering rule along the wire prefix order
 * (`tools -> system -> messages`): once a 5m breakpoint is encountered, any
 * subsequent 1h breakpoint is downgraded to 5m so Anthropic never returns 400.
 */
export function enforceAnthropicTtlOrder(payload: Record<string, unknown>): void {
  let seenFiveMinute = false;

  const normalizeBlock = (block: Record<string, unknown>): Record<string, unknown> => {
    const cc = block.cache_control as AnthropicCacheControl | undefined;
    if (!cc) return block;
    if (cc.ttl !== "1h") {
      seenFiveMinute = true;
      return block;
    }
    if (seenFiveMinute) {
      return { ...block, cache_control: { type: "ephemeral" } };
    }
    return block;
  };

  if (Array.isArray(payload.tools)) {
    payload.tools = payload.tools.map((t) =>
      t && typeof t === "object" ? normalizeBlock(t as Record<string, unknown>) : t,
    );
  }
  if (Array.isArray(payload.system)) {
    payload.system = payload.system.map((s) =>
      s && typeof s === "object" ? normalizeBlock(s as Record<string, unknown>) : s,
    );
  }
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map((m) => {
      if (!m || typeof m !== "object") return m;
      const msg = m as Record<string, unknown>;
      if (!Array.isArray(msg.content)) return msg;
      return {
        ...msg,
        content: msg.content.map((b) =>
          b && typeof b === "object" ? normalizeBlock(b as Record<string, unknown>) : b,
        ),
      };
    });
  }
}

/**
 * Anthropic Messages API wire patcher:
 * 1. Strips top-level auto `cache_control` so it cannot land on Zone 4.
 * 2. Normalizes EVERY bare-string `user` message across `messages` into a block array
 *    so Turn T and Turn T+1 serialize identically (eliminates content-shape drift).
 * 3. Preserves Anchor 1 (consolidating `system` + `tools` into 1 shared breakpoint when
 *    needed to stay within Anthropic's 4-BP budget alongside Anchor 2 & mid-turn anchors).
 * 4. Pins `BP_STABLE` on the last cacheable (non-thinking) block of Zone 3 and appends
 *    Zone 4 pulse strictly after `BP_STABLE` with NO `cache_control`.
 * 5. Enforces strict `1h`-before-`5m` TTL ordering.
 */
export function patchAnthropicPayload<T extends Record<string, unknown>>(
  payload: T,
  pulseText: string,
  opts: AnthropicPatchOptions = {},
): T {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : null;
  if (!rawMessages || rawMessages.length === 0) return payload;

  // Detect whether the caller intentionally disabled caching (`dropCacheControl` / `cacheRetention: "none"`).
  // When incoming payload carries zero breakpoints and no explicit epoch/consolidation options were requested,
  // respect zero-cache mode instead of re-introducing cache_control markers.
  let incomingMessageBps = 0;
  for (const raw of rawMessages) {
    const rec = raw as Record<string, unknown> | null;
    if (rec && Array.isArray(rec.content)) {
      incomingMessageBps += countBreakpointsOnArray(rec.content);
    }
  }
  const incomingTotalBps =
    countBreakpointsOnArray(payload.tools) +
    countBreakpointsOnArray(payload.system) +
    incomingMessageBps +
    ("cache_control" in payload && payload.cache_control ? 1 : 0);
  const preserveZeroCacheMode =
    incomingTotalBps === 0 &&
    opts.seedMessageIndex === undefined &&
    opts.midTurnAnchorIndex === undefined &&
    !opts.consolidateStaticAnchor;

  const nextPayload: Record<string, unknown> = { ...payload };
  if ("cache_control" in nextPayload) {
    delete nextPayload.cache_control;
  }

  // Normalize all user messages uniformly to block arrays (eliminates Turn T -> T+1 shape drift)
  const msgs: Array<Record<string, unknown>> = rawMessages.map((raw, idx) => {
    const msg = { ...(raw as Record<string, unknown>) };
    const isLast = idx === rawMessages.length - 1;

    if (typeof msg.content === "string") {
      if (msg.role === "user" || isLast) {
        msg.content = [{ type: "text", text: msg.content }];
      }
      return msg;
    }

    if (Array.isArray(msg.content)) {
      const cloned = msg.content.map((b) =>
        b && typeof b === "object" ? { ...(b as Record<string, unknown>) } : b,
      );
      if (isLast) {
        const filtered = cloned.filter(
          (b) =>
            !(
              b &&
              typeof b === "object" &&
              (b as Record<string, unknown>).type === "text" &&
              isEphemeralKernelText((b as Record<string, unknown>).text as string | undefined)
            ),
        );
        // Never erase the entire message if the sole user block happened to start with a sentinel
        msg.content = filtered.length > 0 ? filtered : cloned;
      } else {
        msg.content = cloned;
      }
    }
    return msg;
  });

  const lastIdx = msgs.length - 1;
  const lastMsg = msgs[lastIdx];
  if (!lastMsg || !Array.isArray(lastMsg.content) || lastMsg.content.length === 0) {
    return payload;
  }

  if (preserveZeroCacheMode) {
    (lastMsg.content as Array<Record<string, unknown>>).push({
      type: "text",
      text: pulseText,
    });
    nextPayload.messages = msgs;
    return nextPayload as T;
  }

  // Clone system & tools and strip illegal cache_control from non-cacheable blocks across system/messages
  if (Array.isArray(nextPayload.system)) {
    nextPayload.system = nextPayload.system.map((s) => {
      if (!s || typeof s !== "object") return s;
      const cloned = { ...(s as Record<string, unknown>) };
      return isAnthropicCacheableBlock(cloned) ? cloned : stripCacheControl(cloned);
    });
  }
  if (Array.isArray(nextPayload.tools)) {
    nextPayload.tools = nextPayload.tools.map((t) =>
      t && typeof t === "object" ? { ...(t as Record<string, unknown>) } : t,
    );
  }
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    m.content = (m.content as Array<Record<string, unknown>>).map((b) =>
      b && typeof b === "object" && !isAnthropicCacheableBlock(b) ? stripCacheControl(b) : b,
    );
  }

  const pinnedMessageIndices = new Set<number>([lastIdx]);
  if (
    opts.seedMessageIndex !== undefined &&
    opts.seedMessageIndex >= 0 &&
    opts.seedMessageIndex < lastIdx
  ) {
    pinnedMessageIndices.add(opts.seedMessageIndex);
  }
  if (
    opts.midTurnAnchorIndex !== undefined &&
    opts.midTurnAnchorIndex >= 0 &&
    opts.midTurnAnchorIndex < lastIdx
  ) {
    pinnedMessageIndices.add(opts.midTurnAnchorIndex);
  }

  const initialStaticBps =
    countBreakpointsOnArray(nextPayload.system) + countBreakpointsOnArray(nextPayload.tools);

  // Consolidate static Anchor 1 into 1 shared breakpoint when explicitly requested OR
  // when system + tools + pinned message anchors would exceed Anthropic's 4-BP ceiling.
  if (
    opts.consolidateStaticAnchor ||
    (initialStaticBps > 1 && initialStaticBps + pinnedMessageIndices.size > ANTHROPIC_MAX_BREAKPOINTS)
  ) {
    const inferredLong =
      opts.longAnchorTtl === "1h" ||
      (opts.longAnchorTtl === undefined &&
        (hasLongTtlOnArray(nextPayload.system) || hasLongTtlOnArray(nextPayload.tools)));
    const anchor1Cc = makeCacheControl(inferredLong ? "1h" : "5m");

    if (Array.isArray(nextPayload.system)) {
      nextPayload.system = nextPayload.system.map((s) =>
        s && typeof s === "object" ? stripCacheControl(s as Record<string, unknown>) : s,
      );
    }
    if (Array.isArray(nextPayload.tools)) {
      nextPayload.tools = nextPayload.tools.map((t) =>
        t && typeof t === "object" ? stripCacheControl(t as Record<string, unknown>) : t,
      );
    }

    // Anthropic prefix order is tools -> system -> messages; place the single Anchor 1 on the
    // last cacheable block of system if one exists, else tools[last].
    let placedAnchor1 = false;
    if (Array.isArray(nextPayload.system) && nextPayload.system.length > 0) {
      const sysArr = nextPayload.system as Array<Record<string, unknown>>;
      const idx = findLastCacheableBlockIndex(sysArr);
      if (idx !== -1) {
        sysArr[idx] = { ...sysArr[idx], cache_control: anchor1Cc };
        placedAnchor1 = true;
      }
    }
    if (!placedAnchor1 && Array.isArray(nextPayload.tools) && nextPayload.tools.length > 0) {
      const toolArr = nextPayload.tools as Array<Record<string, unknown>>;
      const idx = toolArr.length - 1;
      toolArr[idx] = { ...toolArr[idx], cache_control: anchor1Cc };
    }
  }

  // Pin Anchor 2 (seedMessageIndex) and optional mid-turn lookback anchor
  const seedTtl: "5m" | "1h" =
    opts.longAnchorTtl ??
    (hasLongTtlOnArray(nextPayload.system) || hasLongTtlOnArray(nextPayload.tools) ? "1h" : "5m");

  const pinMessageBreakpoint = (msgIdx: number, ttl?: "5m" | "1h"): boolean => {
    const m = msgs[msgIdx];
    if (!m || !Array.isArray(m.content) || m.content.length === 0) return false;
    const blocks = m.content as Array<Record<string, unknown>>;
    // Always clear existing breakpoints inside this message first so an uncacheable message never leaks stale BPs
    for (let j = 0; j < blocks.length; j++) {
      blocks[j] = stripCacheControl(blocks[j]!);
    }
    const targetIdx = findLastCacheableBlockIndex(blocks);
    if (targetIdx === -1) return false;
    blocks[targetIdx] = { ...blocks[targetIdx], cache_control: makeCacheControl(ttl) };
    return true;
  };

  if (
    opts.seedMessageIndex !== undefined &&
    opts.seedMessageIndex >= 0 &&
    opts.seedMessageIndex < lastIdx
  ) {
    pinMessageBreakpoint(opts.seedMessageIndex, seedTtl);
  }
  if (
    opts.midTurnAnchorIndex !== undefined &&
    opts.midTurnAnchorIndex >= 0 &&
    opts.midTurnAnchorIndex < lastIdx &&
    opts.midTurnAnchorIndex !== opts.seedMessageIndex
  ) {
    pinMessageBreakpoint(opts.midTurnAnchorIndex, "5m");
  }

  // Pin BP_STABLE (Anchor 3) on last stable cacheable block of Zone 3.
  // Preserve incoming 1h TTL on lastMsg if the provider configured long cache retention
  // (avoiding a 5m -> 1h cache-bucket split between step 1 and step 2), while enforceAnthropicTtlOrder
  // still guarantees strict 1h-before-5m monotonicity across the full request.
  const existingLastTtl: "5m" | "1h" = hasLongTtlOnArray(lastMsg.content) ? "1h" : "5m";
  pinMessageBreakpoint(lastIdx, existingLastTtl);

  // Enforce Anthropic's 4-breakpoint ceiling across all messages, protecting pinnedMessageIndices
  const staticBps =
    countBreakpointsOnArray(nextPayload.system) + countBreakpointsOnArray(nextPayload.tools);
  const maxMessageBps = Math.max(1, ANTHROPIC_MAX_BREAKPOINTS - staticBps);

  // First count exact breakpoints held by pinned messages
  let usedMessageBps = 0;
  for (const idx of pinnedMessageIndices) {
    const m = msgs[idx];
    if (m && Array.isArray(m.content)) {
      usedMessageBps += countBreakpointsOnArray(m.content);
    }
  }

  // Enforce strict 4-BP ceiling across tools + system + messages (if static already took >=4, trim oldest static BPs)
  const overflow = staticBps + usedMessageBps - ANTHROPIC_MAX_BREAKPOINTS;
  if (overflow > 0) {
    let toRemove = overflow;
    for (const arr of [nextPayload.tools, nextPayload.system]) {
      if (!Array.isArray(arr) || toRemove <= 0) continue;
      for (let i = 0; i < arr.length && toRemove > 0; i++) {
        const item = arr[i];
        if (item && typeof item === "object" && (item as Record<string, unknown>).cache_control) {
          arr[i] = stripCacheControl(item as Record<string, unknown>);
          toRemove--;
        }
      }
    }
  }

  const finalStaticBps =
    countBreakpointsOnArray(nextPayload.system) + countBreakpointsOnArray(nextPayload.tools);
  const effectiveMaxMessageBps = Math.max(0, ANTHROPIC_MAX_BREAKPOINTS - finalStaticBps);

  // Keep only the most recent non-pinned rolling message breakpoints that fit inside budget
  let remainingOptionalBps = Math.max(0, effectiveMaxMessageBps - usedMessageBps);
  for (let i = lastIdx - 1; i >= 0; i--) {
    if (pinnedMessageIndices.has(i)) continue;
    const m = msgs[i];
    if (!m || !Array.isArray(m.content)) continue;
    const msgBpCount = countBreakpointsOnArray(m.content);
    if (msgBpCount === 0) continue;

    if (remainingOptionalBps > 0) {
      // Keep at most 1 breakpoint on this message
      let keptOne = false;
      m.content = (m.content as Array<Record<string, unknown>>).map((b) => {
        if (!b.cache_control) return b;
        if (!keptOne) {
          keptOne = true;
          return b;
        }
        return stripCacheControl(b);
      });
      remainingOptionalBps--;
    } else {
      m.content = (m.content as Array<Record<string, unknown>>).map((b) =>
        b && typeof b === "object" ? stripCacheControl(b) : b,
      );
    }
  }

  // Append Zone 4 strictly AFTER BP_STABLE with NO cache_control
  (lastMsg.content as Array<Record<string, unknown>>).push({
    type: "text",
    text: pulseText,
  });

  nextPayload.messages = msgs;
  enforceAnthropicTtlOrder(nextPayload);
  return nextPayload as T;
}

/**
 * OpenAI Responses API (`input` array) & Chat Completions API (`messages` array) wire patcher:
 * - Uniformly normalizes bare-string user content to block arrays to prevent Turn T -> T+1 shape drift.
 * - Defensively strips any stale trailing ephemeral pulse blocks or ephemeral developer items.
 * - Appends Zone 4 strictly at the tail of the last user message, or as a PULSE_SENTINEL-tagged
 *   trailing `developer` item/message when the frontier ends on a tool output.
 */
export function patchOpenAIPayload<T extends Record<string, unknown>>(
  payload: T,
  pulseText: string,
): T {
  // 1. OpenAI Responses / Codex Responses API (`input` array)
  if (Array.isArray(payload.input) && payload.input.length > 0) {
    const input = payload.input.map((item) =>
      item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : item,
    );

    // Strip any stale trailing ephemeral developer nudge
    while (input.length > 0 && isEphemeralMessageItem(input[input.length - 1])) {
      input.pop();
    }
    if (input.length === 0) return payload;

    // Uniformly normalize bare-string user items across history to input_text block arrays
    for (let i = 0; i < input.length; i++) {
      const item = input[i];
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.role === "user" && typeof rec.content === "string") {
        rec.content = [{ type: "input_text", text: rec.content }];
      }
    }

    const lastIdx = input.length - 1;
    const last = input[lastIdx] as Record<string, unknown>;

    if (last && typeof last === "object" && last.role === "user" && Array.isArray(last.content)) {
      const filtered = last.content.filter(
        (b) =>
          !(
            b &&
            typeof b === "object" &&
            isEphemeralKernelText((b as Record<string, unknown>).text as string | undefined)
          ),
      );
      // Defensive guard: never erase a user prompt if the only block matched a sentinel
      const cleaned = filtered.length > 0 ? filtered : [...last.content];
      cleaned.push({ type: "input_text", text: pulseText });
      last.content = cleaned;
      input[lastIdx] = last;
      return { ...payload, input };
    }

    // Tool output (`function_call_output`) or non-user frontier: append tagged ephemeral developer item
    input.push({
      role: "developer",
      content: [{ type: "input_text", text: pulseText }],
    });
    return { ...payload, input };
  }

  // 2. OpenAI Chat Completions API (`messages` array)
  if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    const messages = payload.messages.map((m) =>
      m && typeof m === "object" ? { ...(m as Record<string, unknown>) } : m,
    );

    while (messages.length > 0 && isEphemeralMessageItem(messages[messages.length - 1])) {
      messages.pop();
    }
    if (messages.length === 0) return payload;

    // Uniformly normalize bare-string user messages across history to text block arrays
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || typeof m !== "object") continue;
      const rec = m as Record<string, unknown>;
      if (rec.role === "user" && typeof rec.content === "string") {
        rec.content = [{ type: "text", text: rec.content }];
      }
    }

    const lastIdx = messages.length - 1;
    const last = messages[lastIdx] as Record<string, unknown>;

    if (last && typeof last === "object" && last.role === "user" && Array.isArray(last.content)) {
      const filtered = last.content.filter(
        (b) =>
          !(
            b &&
            typeof b === "object" &&
            isEphemeralKernelText((b as Record<string, unknown>).text as string | undefined)
          ),
      );
      const cleaned = filtered.length > 0 ? filtered : [...last.content];
      cleaned.push({ type: "text", text: pulseText });
      last.content = cleaned;
      messages[lastIdx] = last;
      return { ...payload, messages };
    }

    messages.push({ role: "developer", content: pulseText });
    return { ...payload, messages };
  }

  return payload;
}

/**
 * Dispatches wire patching for Anthropic or OpenAI payloads; returns undefined for unsupported providers.
 */
export function patchProviderPayload(params: {
  providerHint?: string;
  payload: unknown;
  pulseText: string;
  anthropicOptions?: AnthropicPatchOptions;
}): { provider: Provider; payload: Record<string, unknown> } | undefined {
  const provider = detectSupportedProvider(params.providerHint, params.payload);
  if (!provider || !params.payload || typeof params.payload !== "object") {
    return undefined;
  }
  const obj = params.payload as Record<string, unknown>;
  if (provider === "anthropic") {
    return {
      provider,
      payload: patchAnthropicPayload(obj, params.pulseText, params.anthropicOptions),
    };
  }
  return {
    provider,
    payload: patchOpenAIPayload(obj, params.pulseText),
  };
}
