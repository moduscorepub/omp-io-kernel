/**
 * Native OMP 19.4.8 Extension (`@oh-my-pi/pi-coding-agent` ExtensionAPI compatible).
 *
 * Grounded in the real OMP 19.4.8 runtime lifecycle:
 * - `before_agent_start`: idempotently inserts immutable Tier 0 STATIC_IO_KERNEL into Zone 1
 *   strictly BEFORE OMP's dynamic `<memories>` / `<project-context>` blocks (matching `Cs()`).
 * - `context`: read-only phase observation (never mutates SessionManager).
 * - `before_provider_request`: TTL-aware Anthropic cold-cache idle fold (`AnthropicIdleFolder`) +
 *   Anthropic/OpenAI 4-zone wire patching + retry-safe phase/nudge correlation + immediate
 *   byte-level prefix-mutation detection (non-Anthropic/OpenAI passes through untouched).
 * - `after_provider_response`: records real ProviderResponseMetadata (HTTP status/requestId).
 * - `assistant_message`: strips unambiguous punctuation-delimited opening fillers strictly on
 *   Anthropic non-tool replies before SessionManager commit ($0 anti-poisoning).
 * - `message_end`: evaluates real AssistantMessage.usage cache hit rate (ignoring aborted/error
 *   turns) + pure-prose outbound lint (bypassed whenever assistant output includes tool calls) +
 *   queues next-turn K_retry nudge.
 * - `session.compacting`: injects the 5-slot Strip-to-Zero Epoch Capsule instructions.
 * - `session_start` / `session_switch` / `session_branch` / `session_tree` / `session_compact`:
 *   restores persisted mode, seeds last Anthropic activity timestamp for `omp -r` idle-fold
 *   detection, and resets telemetry epochs cleanly.
 */
import * as fs from "node:fs";
import {
  AnthropicIdleFolder,
  type AnthropicIdleFoldConfig,
} from "./idle-fold";
import {
  buildRetryKernel,
  lintOutboundProse,
  type LinterConfig,
  type LintResult,
} from "./linter";
import {
  COMPACTION_PROMPT,
  STATIC_IO_KERNEL,
  STATIC_KERNEL_MARKER,
  type Provider,
} from "./protocol";
import {
  CacheTelemetryProbe,
  formatTelemetryLine,
  type TurnTelemetryEvent,
} from "./telemetry";
import {
  detectPhase,
  detectSupportedProvider,
  patchProviderPayload,
  selectPulseText,
  shouldBypassPayload,
  type TurnPhase,
} from "./wire-projection";

export type IoKernelMode = "on" | "off";
export type IoKernelLintMode = "nudge" | "observe" | "off";
export type OpenAIPulseMode = "retry-only" | "always";

export interface IoKernelExtensionOptions {
  /** Initial enablement state (default: "on"). */
  defaultMode?: IoKernelMode;
  /** Outbound prose linting policy on message_end (default: "nudge"). */
  defaultLintMode?: IoKernelLintMode;
  /**
   * Zone 4 injection strategy on OpenAI / Codex (default: "retry-only").
   * OpenAI uses implicit prefix caching without mid-message cache_control breakpoints
   * and chains `input` server-side via `previous_response_id`, so per-turn ephemeral
   * pulses invalidate Turn T+1 prefixes. "retry-only" keeps Tier 0 static kernel in
   * Zone 1 and injects Zone 4 on OpenAI strictly when outbound lint detects drift.
   */
  openaiPulseMode?: OpenAIPulseMode;
  /** Inject immutable STATIC_IO_KERNEL via before_agent_start if absent (default: true). */
  injectStaticKernel?: boolean;
  /**
   * Strip unambiguous punctuation-delimited opening fillers (`Understood. `, `Got it. `, etc.)
   * via OMP's `assistant_message` hook strictly on stateless Anthropic non-tool replies
   * before SessionManager commit (default: true). Never mutates OpenAI chained sessions.
   */
  stripTrivialAnthropicPreamble?: boolean;
  /**
   * Enable TTL-aware cold-cache idle folding strictly on Anthropic payloads after the active
   * cache TTL (`5m` or `1h`, inferred from breakpoints) has already expired (default: true).
   */
  idleFoldEnabled?: boolean;
  /** Optional thresholds for Anthropic cold-cache idle folding. */
  idleFoldConfig?: Partial<AnthropicIdleFoldConfig>;
  /** Optional clock injection for deterministic testing (default: Date.now). */
  now?: () => number;
  /** Warn when warm cache hit ratio drops below this threshold (default: 0.7). */
  lowCacheHitWarnThreshold?: number;
  /** Minimum total input tokens before evaluating low-cache-hit warning (default: 4096). */
  minCacheWarnTokens?: number;
  /** Optional linter threshold overrides. */
  linterConfig?: Partial<LinterConfig>;
  /** Optional telemetry callback for external logging/testing. */
  onTelemetry?: (event: TurnTelemetryEvent) => void;
  /** Optional outbound lint callback for external logging/testing. */
  onLint?: (result: LintResult) => void;
}

/** Structural subset of OMP 19.4.8 ExtensionAPI (zero runtime dependency). */
export interface OmpExtensionContext {
  model?: { id?: string; provider?: string; api?: string };
  hasUI?: boolean;
  ui?: {
    notify?(message: string, type?: "info" | "warning" | "error"): void;
    setStatus?(key: string, text: string | undefined): void;
  };
  sessionManager?: {
    getBranch?(): Array<{
      type?: string;
      customType?: string;
      data?: Record<string, unknown>;
      timestamp?: string | number;
      message?: Record<string, unknown>;
    }>;
  };
}

export interface OmpExtensionAPI {
  logger?: {
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
    debug?(message: string, meta?: Record<string, unknown>): void;
  };
  on(event: string, handler: (event: any, ctx: OmpExtensionContext) => any): void;
  registerCommand?(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: OmpExtensionContext) => Promise<void> | void;
    },
  ): void;
  appendEntry?(customType: string, data?: unknown): void;
}

const STATE_KEY = "local.io-kernel.state";
const IDLE_FOLD_KEY = "local.io-kernel.idle-fold";

// Strictly punctuation-delimited unambiguous opening fillers (never clips "Great workarounds...")
const TRIVIAL_ANTHROPIC_PREAMBLE_RE =
  /^(?:Understood|Got it|Certainly|Sure|Apologies)[.!]\s+/;

function extractAssistantProseAndToolFlag(message: Record<string, unknown>): {
  prose: string;
  hasToolCalls: boolean;
} {
  const content = message.content;
  if (typeof content === "string") {
    return { prose: content, hasToolCalls: false };
  }
  if (!Array.isArray(content)) {
    return { prose: "", hasToolCalls: false };
  }

  let hasToolCalls = false;
  const textParts: string[] = [];

  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (type === "toolCall" || type === "tool_use" || type === "function_call") {
      hasToolCalls = true;
    } else if (type === "text" && typeof rec.text === "string") {
      textParts.push(rec.text);
    }
  }

  return { prose: textParts.join("\n\n"), hasToolCalls };
}

function hasStaticKernelAlready(systemPrompt: unknown): boolean {
  if (typeof systemPrompt === "string") {
    return systemPrompt.includes(STATIC_KERNEL_MARKER);
  }
  if (Array.isArray(systemPrompt)) {
    return systemPrompt.some(
      (block) =>
        (typeof block === "string" && block.includes(STATIC_KERNEL_MARKER)) ||
        (block &&
          typeof block === "object" &&
          typeof (block as Record<string, unknown>).text === "string" &&
          ((block as Record<string, unknown>).text as string).includes(STATIC_KERNEL_MARKER)),
    );
  }
  return false;
}

/**
 * Inserts STATIC_IO_KERNEL strictly before OMP's dynamic `<memories>` or `<project-context>`
 * blocks so Anthropic's static `system` breakpoint (`Cs()`) always caches the static kernel.
 * Preserves the caller's block shape (string array vs `{ type: "text", text }` block array)
 * and splits single-string prompts containing `<memories>` / `<project-context>` mid-string.
 */
function insertStaticKernelBeforeDynamicBlocks(
  systemPrompt: unknown,
  kernel: string,
): unknown[] {
  if (typeof systemPrompt === "string") {
    const tagMatch = systemPrompt.match(/(?:^|\n)(?=<memories>|<project-context>)/);
    if (tagMatch && tagMatch.index !== undefined) {
      const splitAt = tagMatch.index + (tagMatch[0].startsWith("\n") ? 1 : 0);
      const before = systemPrompt.slice(0, splitAt).trimEnd();
      const after = systemPrompt.slice(splitAt);
      return before.length > 0 ? [before, kernel, after] : [kernel, after];
    }
    return systemPrompt.length > 0 ? [systemPrompt, kernel] : [kernel];
  }

  const blocks = Array.isArray(systemPrompt) ? systemPrompt : [];
  const usesTextObjects =
    blocks.length > 0 &&
    blocks.every(
      (b) => b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string",
    );
  const kernelEntry: unknown = usesTextObjects ? { type: "text", text: kernel } : kernel;

  const dynamicIdx = blocks.findIndex((block) => {
    const text =
      typeof block === "string"
        ? block
        : block &&
            typeof block === "object" &&
            typeof (block as Record<string, unknown>).text === "string"
          ? ((block as Record<string, unknown>).text as string)
          : "";
    const trimmed = text.trimStart();
    return trimmed.startsWith("<memories>") || trimmed.startsWith("<project-context>");
  });

  if (dynamicIdx === -1) {
    return [...blocks, kernelEntry];
  }
  return [...blocks.slice(0, dynamicIdx), kernelEntry, ...blocks.slice(dynamicIdx)];
}

function payloadMessageCount(payload: unknown): number {
  if (!payload || typeof payload !== "object") return 0;
  const p = payload as Record<string, unknown>;
  if (Array.isArray(p.messages)) return p.messages.length;
  if (Array.isArray(p.input)) return p.input.length;
  return 0;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isAbortedOrEmptyAssistantMessage(msg: Record<string, unknown>): boolean {
  const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
  if (stopReason === "aborted" || stopReason === "error") {
    return true;
  }
  const u = msg.usage as Record<string, unknown> | undefined;
  if (u && typeof u === "object") {
    const total = Number(u.totalTokens ?? 0);
    const input = Number(u.input ?? u.input_tokens ?? u.prompt_tokens ?? 0);
    const read = Number(u.cacheRead ?? u.cache_read_input_tokens ?? 0);
    const write = Number(u.cacheWrite ?? u.cache_creation_input_tokens ?? 0);
    const out = Number(u.output ?? u.output_tokens ?? 0);
    if (total === 0 && input === 0 && read === 0 && write === 0 && out === 0) {
      return true;
    }
  }
  return false;
}

export function createIoKernelExtension(options: IoKernelExtensionOptions = {}) {
  const injectStaticKernel = options.injectStaticKernel ?? true;
  const openaiPulseMode: OpenAIPulseMode = options.openaiPulseMode ?? "retry-only";
  const stripTrivialAnthropicPreamble = options.stripTrivialAnthropicPreamble ?? true;
  const idleFoldEnabled = options.idleFoldEnabled ?? true;
  const lowCacheHitWarnThreshold = options.lowCacheHitWarnThreshold ?? 0.7;
  const minCacheWarnTokens = options.minCacheWarnTokens ?? 4096;
  const now = options.now ?? (() => Date.now());

  return function ioKernelExtension(pi: OmpExtensionAPI): void {
    let mode: IoKernelMode = options.defaultMode ?? "on";
    let lintMode: IoKernelLintMode = options.defaultLintMode ?? "nudge";
    let activePhase: TurnPhase = "skip";
    let retryEligiblePhase: TurnPhase = "skip";
    let inFlightMessageCount: number | null = null;
    let turnInFlight = false;
    let nudgeDispatchedForTurn = false;
    let lastRequestProvider: Provider | null = null;
    let lastSessionProvider: Provider | null = null;
    let lastHttpStatus: number | null = null;
    let lastRequestId: string | null = null;
    let pendingRetryNudge: string | null = null;
    let lastLint: LintResult | null = null;

    const idleFolder = new AnthropicIdleFolder(options.idleFoldConfig);

    const emitTrace = (kind: string, data: Record<string, unknown>) => {
      const tracePath = process.env.OMP_IO_KERNEL_TRACE_FILE;
      if (!tracePath) return;
      try {
        fs.appendFileSync(
          tracePath,
          `${JSON.stringify({ ts: now(), kind, ...data })}\n`,
          "utf8",
        );
      } catch {
        // Diagnostic trace is best-effort and must never break a turn.
      }
    };

    const probe = new CacheTelemetryProbe({
      onEvent: (event) => {
        options.onTelemetry?.(event);
        emitTrace("telemetry", {
          turn: event.turn,
          epoch: event.epoch,
          provider: event.provider,
          status: event.status,
          usage: event.usage,
          prefixBytesPrev: event.prefixBytesPrev,
          prefixBytesCurr: event.prefixBytesCurr,
          diff: event.diff,
        });
        if (event.status === "PREFIX_MUTATION") {
          pi.logger?.warn?.(`[io-kernel] ${formatTelemetryLine(event)}`);
        } else if (
          event.status !== "COLD_OR_EPOCH_RESET" &&
          event.usage.total_input_tokens >= minCacheWarnTokens &&
          event.usage.cache_hit_ratio < lowCacheHitWarnThreshold
        ) {
          pi.logger?.warn?.(
            `[io-kernel] Low prompt cache hit (${(event.usage.cache_hit_ratio * 100).toFixed(1)}%) — ${formatTelemetryLine(event)}`,
          );
        } else {
          pi.logger?.debug?.(`[io-kernel] ${formatTelemetryLine(event)}`);
        }
      },
    });

    const updateStatus = (ctx?: OmpExtensionContext) => {
      if (!ctx?.ui?.setStatus) return;
      if (mode === "off") {
        ctx.ui.setStatus("io-kernel", "io: off");
        return;
      }
      const lastTelem = probe.getLastEvent();
      const cachePart = lastTelem
        ? lastTelem.status === "PREFIX_MUTATION"
          ? "DRIFT"
          : `${(lastTelem.usage.cache_hit_ratio * 100).toFixed(0)}%`
        : "cold";
      const lintPart =
        lintMode === "off"
          ? "lint:off"
          : lastLint && !lastLint.passed
            ? `lint:${lastLint.violations.length}`
            : "clean";
      ctx.ui.setStatus("io-kernel", `io: ${cachePart} | ${lintPart}`);
    };

    const restoreSession = (_event: unknown, ctx: OmpExtensionContext) => {
      mode = options.defaultMode ?? "on";
      lintMode = options.defaultLintMode ?? "nudge";
      idleFolder.reset();

      const entries = ctx.sessionManager?.getBranch?.() ?? [];
      let latestAnthropicTs: number | null = null;
      let latestFoldMarker: { cutoffIndex: number; rawPrefixHash: string } | null = null;
      for (const entry of entries) {
        if (entry.type === "custom" && entry.customType === STATE_KEY && entry.data) {
          if (entry.data.mode === "on" || entry.data.mode === "off") {
            mode = entry.data.mode;
          }
          if (
            entry.data.lintMode === "nudge" ||
            entry.data.lintMode === "observe" ||
            entry.data.lintMode === "off"
          ) {
            lintMode = entry.data.lintMode;
          }
        }
        if (entry.type === "custom" && entry.customType === IDLE_FOLD_KEY && entry.data) {
          const ci = entry.data.cutoffIndex;
          const rh = entry.data.rawPrefixHash;
          if (typeof ci === "number" && ci > 0 && typeof rh === "string" && rh.length > 0) {
            latestFoldMarker = { cutoffIndex: ci, rawPrefixHash: rh };
          } else {
            latestFoldMarker = null;
          }
        }
        // Seed last Anthropic activity timestamp so `omp -r` after >TTL idle triggers cold fold cleanly
        if (
          entry.type === "message" &&
          entry.message &&
          entry.message.role === "assistant" &&
          detectSupportedProvider(String(entry.message.provider ?? ""), undefined) === "anthropic" &&
          !isAbortedOrEmptyAssistantMessage(entry.message)
        ) {
          const ts = parseTimestampMs(entry.message.timestamp ?? entry.timestamp);
          if (ts !== null) latestAnthropicTs = ts;
        }
      }
      idleFolder.seedLastActivity(latestAnthropicTs);
      idleFolder.seedPersistedFold(latestFoldMarker);

      activePhase = "skip";
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;
      turnInFlight = false;
      nudgeDispatchedForTurn = false;
      lastRequestProvider = null;
      lastSessionProvider = null;
      pendingRetryNudge = null;
      lastLint = null;
      probe.markCompactionEpoch();
      updateStatus(ctx);
    };

    for (const ev of ["session_start", "session_switch", "session_branch", "session_tree"]) {
      pi.on(ev, restoreSession);
    }

    pi.on("agent_end", (_event, ctx) => {
      turnInFlight = false;
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;
      updateStatus(ctx);
    });

    pi.on("session_compact", (_event, ctx) => {
      pendingRetryNudge = null;
      activePhase = "skip";
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;
      turnInFlight = false;
      nudgeDispatchedForTurn = false;
      idleFolder.clearFoldOnly();
      pi.appendEntry?.(IDLE_FOLD_KEY, { cutoffIndex: 0, rawPrefixHash: "" });
      probe.markCompactionEpoch();
      updateStatus(ctx);
    });

    // Inject Strip-to-Zero 5-slot Epoch Capsule structure into OMP's LLM-summary compaction fallback
    pi.on("session.compacting", () => {
      if (mode === "off") return undefined;
      return {
        context: [
          "Preserve exact Strip-to-Zero invariants across compaction: zero preamble, right-branching prose, exact paths/symbols, explicit causal links.",
        ],
        prompt: COMPACTION_PROMPT,
      };
    });

    // Tier 0: Immutable Zone 1 static IO-Kernel injection (strictly before <memories>/<project-context>)
    pi.on("before_agent_start", (event, ctx) => {
      if (mode === "off" || !injectStaticKernel) return undefined;
      const provider = detectSupportedProvider(ctx.model?.provider, undefined);
      if (ctx.model?.provider && !provider) return undefined;
      if (hasStaticKernelAlready(event?.systemPrompt)) return undefined;

      const nextSystemPrompt = insertStaticKernelBeforeDynamicBlocks(
        event?.systemPrompt,
        STATIC_IO_KERNEL,
      );

      emitTrace("before_agent_start", {
        provider: ctx.model?.provider ?? null,
        model: ctx.model?.id ?? null,
        injectedStaticKernel: true,
        systemPromptBlocks: nextSystemPrompt.length,
      });

      return {
        systemPrompt: nextSystemPrompt,
      };
    });

    // Phase 1: Observe canonical message frontier (read-only: zero SessionManager mutation)
    pi.on("context", (event) => {
      if (mode === "off") {
        activePhase = "skip";
        retryEligiblePhase = "skip";
        return undefined;
      }
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      activePhase = detectPhase(messages);
      retryEligiblePhase = activePhase;
      return undefined;
    });

    // Phase 2: Idle-cold Anthropic fold + Zone 4 wire patch + retry-safe prefix verification
    pi.on("before_provider_request", (event, ctx) => {
      if (mode === "off" || !event?.payload) {
        activePhase = "skip";
        return undefined;
      }

      const modelId = String(ctx.model?.id ?? event.payload.model ?? "");
      if (shouldBypassPayload(event.payload, modelId)) {
        // Do NOT consume activePhase/retry state on auxiliary JSON-schema / compaction / smol side-calls
        return undefined;
      }

      const provider = detectSupportedProvider(ctx.model?.provider, event.payload);
      if (!provider) {
        activePhase = "skip";
        return undefined;
      }

      const msgCount = payloadMessageCount(event.payload);
      let phase: TurnPhase;
      let isProviderRetry = false;

      if (activePhase !== "skip") {
        phase = activePhase;
        activePhase = "skip";
        inFlightMessageCount = msgCount;
        turnInFlight = true;
      } else if (
        turnInFlight &&
        retryEligiblePhase !== "skip" &&
        inFlightMessageCount !== null &&
        msgCount === inFlightMessageCount
      ) {
        // Provider retry (429 / 400 fallback) re-invokes onPayload without re-emitting `context`
        phase = retryEligiblePhase;
        isProviderRetry = true;
      } else {
        // Unrelated side-call with a different message shape/count: ignore cleanly
        return undefined;
      }

      // Reset sticky Anthropic fold if the user switched providers mid-session via `/model`
      if (lastSessionProvider !== null && lastSessionProvider !== provider) {
        idleFolder.clearFoldOnly();
      }
      lastSessionProvider = provider;

      const retryTail = pendingRetryNudge ?? undefined;

      // On OpenAI / Codex in default "retry-only" mode, keep `input` 100% append-only when clean
      // (avoiding implicit prefix-cache / previous_response_id chain invalidation on Turn T+1),
      // while still running telemetry prefix verification and injecting Zone 4 on lint drift.
      if (provider === "openai" && openaiPulseMode === "retry-only" && !retryTail) {
        lastRequestProvider = provider;
        nudgeDispatchedForTurn = false;
        const obs = probe.observeRequest(provider, event.payload);
        if (obs.diff) {
          pi.logger?.warn?.(
            `[io-kernel] Pre-dispatch PREFIX_MUTATION @ byte ${obs.diff.globalByteOffset} (${obs.diff.segment} +${obs.diff.segmentByteOffset}B)`,
          );
        }
        emitTrace("before_provider_request", {
          provider,
          model: modelId,
          phase,
          isProviderRetry,
          pulseSkippedReason: "openai_retry_only_clean",
          hadRetryTail: false,
          prefixBytesPrev: obs.prefixBytesPrev,
          prefixBytesCurr: obs.prefixBytesCurr,
          hasPrefixDiff: Boolean(obs.diff),
          anthropicBreakpoints: null,
        });
        return undefined;
      }

      // Optional TTL-aware cold-cache idle fold strictly on Anthropic (zero warm-cache invalidation)
      let workingPayload = event.payload as Record<string, unknown>;
      let idleFoldApplied = false;
      let idleFoldCreated = false;
      let idleFoldSavedTokens = 0;

      if (provider === "anthropic" && idleFoldEnabled) {
        const foldRes = idleFolder.apply(workingPayload, now());
        workingPayload = foldRes.payload;
        idleFoldApplied = foldRes.appliedFold;
        idleFoldCreated = foldRes.createdNewFold;
        idleFoldSavedTokens = foldRes.estimatedSavedTokens;
        if (foldRes.createdNewFold) {
          probe.markCompactionEpoch();
          const marker = idleFolder.getPersistedMarker();
          if (marker) {
            pi.appendEntry?.(IDLE_FOLD_KEY, marker);
          }
          pi.logger?.info?.(
            `[io-kernel] Cold-cache idle fold reclaimed ~${foldRes.estimatedSavedTokens} tok (${foldRes.foldedToolResults} tool_results, ${foldRes.strippedThinkingBlocks} thinking blocks) after ${Math.round((foldRes.idleMs ?? 0) / 60000)}m idle`,
          );
        }
      }

      const pulseText = selectPulseText(phase, { retryTail });
      if (!pulseText) return undefined;

      const patched = patchProviderPayload({
        providerHint: ctx.model?.provider ?? provider,
        payload: workingPayload,
        pulseText,
      });
      if (!patched) return undefined;

      // Mark nudge as dispatched; only clear pendingRetryNudge on successful message_end so retries keep it
      nudgeDispatchedForTurn = Boolean(retryTail);
      lastRequestProvider = patched.provider;

      // Immediate byte-level prefix mutation observation (before HTTP send)
      const obs = probe.observeRequest(patched.provider, patched.payload);
      if (obs.diff) {
        pi.logger?.warn?.(
          `[io-kernel] Pre-dispatch PREFIX_MUTATION @ byte ${obs.diff.globalByteOffset} (${obs.diff.segment} +${obs.diff.segmentByteOffset}B)`,
        );
      }

      const anthropicBreakpoints =
        patched.provider === "anthropic"
          ? [
              ...(Array.isArray(patched.payload.tools) ? patched.payload.tools : []),
              ...(Array.isArray(patched.payload.system) ? patched.payload.system : []),
              ...(Array.isArray(patched.payload.messages)
                ? (patched.payload.messages as Array<Record<string, unknown>>).flatMap((m) =>
                    Array.isArray(m.content) ? m.content : [],
                  )
                : []),
            ].filter(
              (b) => b && typeof b === "object" && Boolean((b as Record<string, unknown>).cache_control),
            ).length
          : null;

      emitTrace("before_provider_request", {
        provider: patched.provider,
        model: modelId,
        phase,
        isProviderRetry,
        hadRetryTail: Boolean(retryTail),
        idleFoldApplied,
        idleFoldCreated,
        idleFoldSavedTokens,
        prefixBytesPrev: obs.prefixBytesPrev,
        prefixBytesCurr: obs.prefixBytesCurr,
        hasPrefixDiff: Boolean(obs.diff),
        anthropicBreakpoints,
      });

      return patched.payload;
    });

    // Phase 3a: Real OMP after_provider_response carries HTTP headers/status/requestId before stream body
    pi.on("after_provider_response", (event) => {
      lastHttpStatus = typeof event?.status === "number" ? event.status : null;
      lastRequestId = typeof event?.requestId === "string" ? event.requestId : null;
      emitTrace("after_provider_response", {
        status: lastHttpStatus,
        requestId: lastRequestId,
      });
    });

    // Phase 3b: Zero-cost Anthropic transcript hygiene via OMP's `assistant_message` hook
    // Strips unambiguous punctuation-delimited fillers before SessionManager commit so bad
    // openings never self-reinforce on Turn T+1..N (never mutates OpenAI chained transcripts).
    pi.on("assistant_message", (event, ctx) => {
      if (mode === "off" || !stripTrivialAnthropicPreamble) return undefined;
      const msg = event?.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") return undefined;

      // Prefer explicit message/context provider before falling back to lastRequestProvider
      const explicitHint =
        typeof msg.provider === "string" && msg.provider.length > 0
          ? msg.provider
          : ctx.model?.provider;
      const provider = explicitHint
        ? detectSupportedProvider(explicitHint, undefined)
        : lastRequestProvider;
      if (provider !== "anthropic") return undefined;

      const { hasToolCalls } = extractAssistantProseAndToolFlag(msg);
      if (hasToolCalls) return undefined;

      if (typeof msg.content === "string") {
        const stripped = msg.content.replace(TRIVIAL_ANTHROPIC_PREAMBLE_RE, "");
        if (stripped !== msg.content && stripped.trim().length >= 12) {
          emitTrace("assistant_message_strip", { provider, strippedChars: msg.content.length - stripped.length });
          return { message: { ...msg, content: stripped } };
        }
        return undefined;
      }

      if (!Array.isArray(msg.content)) return undefined;
      let checkedFirstTextBlock = false;
      let modified = false;
      const nextContent = msg.content.map((block) => {
        if (checkedFirstTextBlock || !block || typeof block !== "object") return block;
        const rec = block as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim().length > 0) {
          checkedFirstTextBlock = true;
          const stripped = rec.text.replace(TRIVIAL_ANTHROPIC_PREAMBLE_RE, "");
          if (stripped !== rec.text && stripped.trim().length >= 12) {
            modified = true;
            emitTrace("assistant_message_strip", { provider, strippedChars: rec.text.length - stripped.length });
            return { ...rec, text: stripped };
          }
        }
        return block;
      });

      if (!modified) return undefined;
      return { message: { ...msg, content: nextContent } };
    });

    // Phase 3c: Real OMP message_end carries normalized AssistantMessage.usage + completed assistant content
    pi.on("message_end", (event, ctx) => {
      const msg = event?.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") return;

      const provider =
        lastRequestProvider ??
        detectSupportedProvider(
          String(ctx.model?.provider ?? msg.provider ?? ""),
          undefined,
        );
      lastRequestProvider = null;

      // Ignore aborted / errored / zero-token responses so they never poison baseline telemetry or consume retries
      if (isAbortedOrEmptyAssistantMessage(msg)) {
        probe.discardPending();
        turnInFlight = false;
        nudgeDispatchedForTurn = false;
        emitTrace("message_end_ignored", {
          provider,
          stopReason: msg.stopReason ?? null,
        });
        updateStatus(ctx);
        return;
      }

      turnInFlight = false;
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;
      if (nudgeDispatchedForTurn) {
        pendingRetryNudge = null;
        nudgeDispatchedForTurn = false;
      }

      if (provider === "anthropic") {
        idleFolder.recordSuccessfulCall(now());
      }

      if (provider && msg.usage) {
        probe.recordUsage(provider, msg.usage);
      }

      if (mode === "on" && lintMode !== "off") {
        const { prose, hasToolCalls } = extractAssistantProseAndToolFlag(msg);
        // Tool-call bypass invariant: never lint or queue retry nudges on tool turns
        if (!hasToolCalls && prose.trim().length > 0) {
          const lint = lintOutboundProse(prose, options.linterConfig);
          lastLint = lint;
          options.onLint?.(lint);
          emitTrace("outbound_lint", {
            passed: lint.passed,
            durationMs: lint.durationMs,
            violations: lint.violations.map((v) => `${v.code}:${v.subtype}`),
          });
          if (!lint.passed && lintMode === "nudge") {
            pendingRetryNudge = buildRetryKernel(lint.violations);
          }
        } else if (hasToolCalls) {
          emitTrace("outbound_lint_bypass", { reason: "tool_call" });
        }
      }

      updateStatus(ctx);
    });

    // Interactive /io-kernel command for live inspection & runtime control
    pi.registerCommand?.("io-kernel", {
      description: "Inspect or control IO-Kernel: status | on | off | nudge | observe | lint-off | reset",
      handler: async (args, ctx) => {
        const cmd = args.trim().toLowerCase();
        const persist = () => pi.appendEntry?.(STATE_KEY, { mode, lintMode });

        if (!cmd || cmd === "status") {
          const last = probe.getLastEvent();
          const telemetrySummary = last ? formatTelemetryLine(last) : "no turns recorded";
          const lintSummary = lastLint
            ? lastLint.passed
              ? `clean (${lastLint.durationMs.toFixed(2)}ms)`
              : `${lastLint.violations.length} violation(s): ${lastLint.violations.map((v) => `${v.code}:${v.subtype}`).join(", ")}`
            : "n/a";
          const httpSummary =
            lastHttpStatus !== null
              ? `http=${lastHttpStatus}${lastRequestId ? ` req=${lastRequestId}` : ""}`
              : "http=n/a";
          const foldStats = idleFolder.getStats();
          const foldSummary = idleFoldEnabled
            ? `idleFold=on (folds=${foldStats.totalFolds}, saved≈${foldStats.totalTokensSaved}tok, activeCutoff=${foldStats.activeFoldCutoff ?? "none"})`
            : "idleFold=off";
          ctx.ui?.notify?.(
            `IO-Kernel mode=${mode} lint=${lintMode} epoch=${probe.getEpoch()} ${httpSummary} ${foldSummary}\n${telemetrySummary}\nlast lint: ${lintSummary}`,
            "info",
          );
          return;
        }

        if (cmd === "on" || cmd === "off") {
          mode = cmd;
          persist();
          updateStatus(ctx);
          ctx.ui?.notify?.(`IO-Kernel set to ${mode}`, "info");
          return;
        }

        if (cmd === "nudge" || cmd === "observe" || cmd === "lint-off") {
          lintMode = cmd === "lint-off" ? "off" : cmd;
          if (lintMode !== "nudge") pendingRetryNudge = null;
          persist();
          updateStatus(ctx);
          ctx.ui?.notify?.(`IO-Kernel lint mode set to ${lintMode}`, "info");
          return;
        }

        if (cmd === "reset") {
          pendingRetryNudge = null;
          lastLint = null;
          idleFolder.clearFoldOnly();
          pi.appendEntry?.(IDLE_FOLD_KEY, { cutoffIndex: 0, rawPrefixHash: "" });
          probe.markCompactionEpoch();
          updateStatus(ctx);
          ctx.ui?.notify?.(`IO-Kernel telemetry epoch reset to ${probe.getEpoch()}`, "info");
          return;
        }

        ctx.ui?.notify?.(
          "Usage: /io-kernel status|on|off|nudge|observe|lint-off|reset",
          "warning",
        );
      },
    });
  };
}

/** Default OMP extension entrypoint (`extensions: [/path/to/omp-io-kernel/src/omp-extension.ts]`). */
export default createIoKernelExtension();
