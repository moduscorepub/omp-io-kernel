/**
 * Native OMP 19.4.8 Extension (`@oh-my-pi/pi-coding-agent` ExtensionAPI compatible).
 *
 * Grounded in the real OMP 19.4.8 runtime lifecycle:
 * - `before_agent_start`: idempotently appends immutable Tier 0 STATIC_IO_KERNEL to Zone 1
 *   (works even when `agents-md` / `native` providers are disabled in `~/.omp/agent/config.yml`).
 * - `context`: read-only phase observation (never mutates SessionManager).
 * - `before_provider_request`: Anthropic/OpenAI 4-zone wire patching + K_retry injection +
 *   immediate byte-level prefix-mutation detection (non-Anthropic/OpenAI passes through untouched).
 * - `after_provider_response`: records real ProviderResponseMetadata (HTTP status/requestId).
 * - `message_end`: evaluates real AssistantMessage.usage cache hit rate + pure-prose outbound lint
 *   (bypassed whenever assistant output includes tool calls) + queues next-turn K_retry nudge.
 * - `session.compacting`: injects the 5-slot Strip-to-Zero Epoch Capsule instructions.
 * - `session_start` / `session_switch` / `session_branch` / `session_tree` / `session_compact`:
 *   restores persisted mode and resets telemetry epochs cleanly.
 */
import * as fs from "node:fs";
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
    getBranch?(): Array<{ type?: string; customType?: string; data?: Record<string, unknown> }>;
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

export function createIoKernelExtension(options: IoKernelExtensionOptions = {}) {
  const injectStaticKernel = options.injectStaticKernel ?? true;
  const openaiPulseMode: OpenAIPulseMode = options.openaiPulseMode ?? "retry-only";
  const lowCacheHitWarnThreshold = options.lowCacheHitWarnThreshold ?? 0.7;
  const minCacheWarnTokens = options.minCacheWarnTokens ?? 4096;

  return function ioKernelExtension(pi: OmpExtensionAPI): void {
    let mode: IoKernelMode = options.defaultMode ?? "on";
    let lintMode: IoKernelLintMode = options.defaultLintMode ?? "nudge";
    let activePhase: TurnPhase = "skip";
    let lastRequestProvider: Provider | null = null;
    let lastHttpStatus: number | null = null;
    let lastRequestId: string | null = null;
    let pendingRetryNudge: string | null = null;
    let lastLint: LintResult | null = null;

    const emitTrace = (kind: string, data: Record<string, unknown>) => {
      const tracePath = process.env.OMP_IO_KERNEL_TRACE_FILE;
      if (!tracePath) return;
      try {
        fs.appendFileSync(
          tracePath,
          `${JSON.stringify({ ts: Date.now(), kind, ...data })}\n`,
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
      const entries = ctx.sessionManager?.getBranch?.() ?? [];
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
      }
      activePhase = "skip";
      lastRequestProvider = null;
      pendingRetryNudge = null;
      lastLint = null;
      probe.markCompactionEpoch();
      updateStatus(ctx);
    };

    for (const ev of ["session_start", "session_switch", "session_branch", "session_tree"]) {
      pi.on(ev, restoreSession);
    }

    pi.on("agent_end", (_event, ctx) => {
      updateStatus(ctx);
    });

    pi.on("session_compact", (_event, ctx) => {
      pendingRetryNudge = null;
      activePhase = "skip";
      probe.markCompactionEpoch();
      updateStatus(ctx);
    });

    // Inject Strip-to-Zero 5-slot Epoch Capsule structure into OMP's native compaction pass
    pi.on("session.compacting", () => {
      if (mode === "off") return undefined;
      return {
        context: [
          "Preserve exact Strip-to-Zero invariants across compaction: zero preamble, right-branching prose, exact paths/symbols, explicit causal links.",
        ],
        prompt: COMPACTION_PROMPT,
      };
    });

    // Tier 0: Immutable Zone 1 static IO-Kernel injection (only for Anthropic / OpenAI models)
    pi.on("before_agent_start", (event, ctx) => {
      if (mode === "off" || !injectStaticKernel) return undefined;
      const provider = detectSupportedProvider(ctx.model?.provider, undefined);
      if (ctx.model?.provider && !provider) return undefined;
      if (hasStaticKernelAlready(event?.systemPrompt)) return undefined;

      const current = Array.isArray(event?.systemPrompt)
        ? event.systemPrompt
        : typeof event?.systemPrompt === "string"
          ? [event.systemPrompt]
          : [];

      emitTrace("before_agent_start", {
        provider: ctx.model?.provider ?? null,
        model: ctx.model?.id ?? null,
        injectedStaticKernel: true,
        systemPromptBlocks: current.length + 1,
      });

      return {
        systemPrompt: [...current, STATIC_IO_KERNEL],
      };
    });

    // Phase 1: Observe canonical message frontier (read-only: zero SessionManager mutation)
    pi.on("context", (event) => {
      if (mode === "off") {
        activePhase = "skip";
        return undefined;
      }
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      activePhase = detectPhase(messages);
      return undefined;
    });

    // Phase 2: Patch wire payload strictly in Zone 4 (Anthropic + OpenAI only) & verify prefix
    pi.on("before_provider_request", (event, ctx) => {
      const phase = activePhase;
      // Consume phase immediately so out-of-band utility requests don't inherit stale state
      activePhase = "skip";

      if (mode === "off" || phase === "skip" || !event?.payload) return undefined;

      const modelId = String(ctx.model?.id ?? event.payload.model ?? "");
      if (shouldBypassPayload(event.payload, modelId)) return undefined;

      const provider = detectSupportedProvider(ctx.model?.provider, event.payload);
      if (!provider) return undefined;

      const retryTail = pendingRetryNudge ?? undefined;

      // On OpenAI / Codex in default "retry-only" mode, keep `input` 100% append-only when clean
      // (avoiding implicit prefix-cache / previous_response_id chain invalidation on Turn T+1),
      // while still running telemetry prefix verification and injecting Zone 4 on lint drift.
      if (provider === "openai" && openaiPulseMode === "retry-only" && !retryTail) {
        lastRequestProvider = provider;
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
          pulseSkippedReason: "openai_retry_only_clean",
          hadRetryTail: false,
          prefixBytesPrev: obs.prefixBytesPrev,
          prefixBytesCurr: obs.prefixBytesCurr,
          hasPrefixDiff: Boolean(obs.diff),
          anthropicBreakpoints: null,
        });
        return undefined;
      }

      const pulseText = selectPulseText(phase, { retryTail });
      if (!pulseText) return undefined;

      const patched = patchProviderPayload({
        providerHint: ctx.model?.provider ?? provider,
        payload: event.payload,
        pulseText,
      });
      if (!patched) return undefined;

      // Consume one-turn K_retry nudge once attached to Zone 4
      pendingRetryNudge = null;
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
        hadRetryTail: Boolean(retryTail),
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

    // Phase 3b: Real OMP message_end carries normalized AssistantMessage.usage + completed assistant content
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
          ctx.ui?.notify?.(
            `IO-Kernel mode=${mode} lint=${lintMode} epoch=${probe.getEpoch()} ${httpSummary}\n${telemetrySummary}\nlast lint: ${lintSummary}`,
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
