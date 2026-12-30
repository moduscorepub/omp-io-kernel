/**
 * Native OMP 19.4.8 Behavioral Runtime Extension (`src/omp-extension.ts`).
 *
 * Wires the transport-agnostic `core/` modules + `adapters/omp/control-plane.ts` onto
 * verified `omp/19.4.8` extension hooks while keeping frozen wire/cache plumbing
 * (`wire-projection.ts`, `idle-fold.ts`, `telemetry.ts`) intact:
 *
 * - `before_agent_start`: inserts compact static `BEHAVIORAL_CONTRACT` into Zone 1 strictly
 *   BEFORE `<memories>`/`<project-context>`, initializes `SessionLedger`, and runs `<150 ms`
 *   read-only `prefetchWorkspace(ctx.cwd)` for post-Zone-1 injection on repo-scoped prompts.
 * - `tool_call`: duplicate-failure loop guard (`ledger.checkDuplicateFailure` -> `{ block: true, reason }`).
 * - `tool_result`: records exit codes & dirty files in `ledger`, trims noisy stdout/stderr via
 *   `core/noise-slicer.ts` (spilling full logs to `/tmp/omp-out-*.log`), and escalates effort on failures.
 * - `before_provider_request`: TTL-aware Anthropic idle fold + Zone 4 pulse/prefetch/goal-anchor
 *   + gateway-capable Anthropic 2026 control plane (`role: "system"` vs XML-fenced fallback,
 *   fixed session-level vs per-message `output_config.effort`) + byte-level prefix verification.
 * - `assistant_message`: HISTORY IMMUTABILITY LOCK — disabled by default and hard-locked off
 *   for Opus 5.6 / Sonnet 5.6 and any message containing `thinking` / `redacted_thinking` blocks
 *   (preventing HTTP 400 "bound to a different conversation" errors).
 * - `message_end`: resiliently handles `schema_enforcement_failed`, `refusal`, `aborted`, `error`
 *   without crashing or stalling; records cache telemetry & outbound lint.
 * - `agent_end`: bounded mechanical agency gates via verified `pi.sendMessage(..., { deliverAs: "nextTurn", triggerTurn: true })`
 *   (max 2 bounces per user turn, max 1 per gate): Recon-Before-Asking, Unverified-Edit / Handoff,
 *   optional Fresh-Context Verifier (`core/verifier.ts`), and Non-Mutating Output Firewall.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import {
  applyAnthropicControlPlane,
  classifyStopReason,
  formatGatewaySafeSteering,
  isImmutableHistoryModel,
  loadGatewayCapabilities,
  messageHasThinkingBlocks,
  type EffortLevel,
  type GatewayCapabilities,
} from "../adapters/omp/control-plane";
import {
  buildOutputRewriteBounceDirective,
  buildReconBounceDirective,
  buildUnverifiedEditBounceDirective,
  buildVerifierBounceDirective,
} from "../core/contract";
import { detectClaudeIsm, looksLikeClarifyingQuestion } from "../core/de-slop";
import { SessionLedger } from "../core/ledger";
import { sliceToolOutput, type NoiseSlicerConfig } from "../core/noise-slicer";
import {
  formatWorkspaceSnapshot,
  isRepoScopedPrompt,
  prefetchWorkspace,
  type PrefetchOptions,
} from "../core/prefetch";
import {
  isVerifierFailure,
  runFreshContextVerifier,
  type VerifierConfig,
  type VerifierVerdict,
} from "../core/verifier";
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
  /** Zone 4 injection strategy on OpenAI / Codex (default: "retry-only"). */
  openaiPulseMode?: OpenAIPulseMode;
  /** Inject immutable STATIC_IO_KERNEL via before_agent_start if absent (default: true). */
  injectStaticKernel?: boolean;
  /**
   * Legacy opt-in trivial preamble strip on `assistant_message` (default: false).
   * HARD-LOCKED OFF on Opus 5.6 / Sonnet 5.6 and any message containing `thinking` or
   * `redacted_thinking` blocks to guarantee Anthropic history immutability.
   */
  stripTrivialAnthropicPreamble?: boolean;
  /** Enable TTL-aware cold-cache idle folding strictly on Anthropic (default: true). */
  idleFoldEnabled?: boolean;
  /** Optional thresholds for Anthropic cold-cache idle folding. */
  idleFoldConfig?: Partial<AnthropicIdleFoldConfig>;
  /** Enable zero-turn workspace prefetcher on repo-scoped prompts (default: true). */
  enablePrefetch?: boolean;
  /** Prefetch options (timeout budget, max files). */
  prefetchOptions?: PrefetchOptions;
  /** Enable deterministic tool-ingress noise slicing (default: true). */
  enableNoiseSlicer?: boolean;
  /** Optional noise-slicer threshold overrides. */
  noiseSlicerConfig?: Partial<NoiseSlicerConfig>;
  /** Enable duplicate-failure loop guard on `tool_call` (default: true). */
  enableDuplicateFailureGuard?: boolean;
  /** Enable bounded automatic continuation bounces on `agent_end` (default: true). */
  enableMechanicalGates?: boolean;
  /** Optional fresh-context verifier configuration for non-trivial code edits. */
  verifierConfig?: VerifierConfig & { enabled?: boolean };
  /** Explicit gateway capabilities override (defaults to loading `gateway-caps.json` or safe fallback). */
  gatewayCapabilities?: GatewayCapabilities;
  /** Path to cached `gateway-caps.json` file. */
  gatewayCapsPath?: string;
  /** Tool-call count threshold before injecting recency `<goal-anchor>` (default: 5). */
  goalAnchorToolThreshold?: number;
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
  /** Optional verifier verdict callback for logging/testing. */
  onVerifier?: (verdict: VerifierVerdict) => void;
}

/** Structural subset of OMP 19.4.8 ExtensionAPI (zero runtime dependency). */
export interface OmpExtensionContext {
  cwd?: string;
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
  sendMessage?(
    message: {
      customType: string;
      content: string;
      display?: boolean;
      attribution?: "agent" | "user";
      details?: Record<string, unknown>;
    },
    options?: {
      deliverAs?: "nextTurn" | "aside";
      triggerTurn?: boolean;
    },
  ): void;
}

const STATE_KEY = "local.io-kernel.state";
const IDLE_FOLD_KEY = "local.io-kernel.idle-fold";
const BOUNCE_CUSTOM_TYPE = "io-kernel-bounce";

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

function isNonNormalOrEmptyAssistantMessage(msg: Record<string, unknown>): boolean {
  const stopClass = classifyStopReason(msg);
  if (stopClass !== "ok") return true;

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

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
    .map((b) => String(b.text ?? ""))
    .join("\n");
}

function extractExitCodeFromToolResult(event: Record<string, unknown>): number | null {
  const details = event.details as Record<string, unknown> | undefined;
  if (details && typeof details.exitCode === "number") return details.exitCode;
  if (details && typeof details.code === "number") return details.code;
  if (typeof event.exitCode === "number") return event.exitCode;
  if (event.isError === true) return 1;
  return 0;
}

function hasDirtyGitWorktree(cwd: string | undefined): boolean {
  if (!cwd) return false;
  try {
    const out = execFileSync("git", ["status", "--short"], {
      cwd,
      timeout: 1_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function readGitDiff(cwd: string | undefined): string {
  if (!cwd) return "";
  try {
    return execFileSync("git", ["diff", "--no-color"], {
      cwd,
      timeout: 2_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 512 * 1024,
    }).trim();
  } catch {
    return "";
  }
}

export function createIoKernelExtension(options: IoKernelExtensionOptions = {}) {
  const injectStaticKernel = options.injectStaticKernel ?? true;
  const openaiPulseMode: OpenAIPulseMode = options.openaiPulseMode ?? "retry-only";
  // Safety Invariant #1: disabled by default and hard-blocked on Opus/Sonnet 5.6 & thinking blocks
  const stripTrivialAnthropicPreamble = options.stripTrivialAnthropicPreamble ?? false;
  const idleFoldEnabled = options.idleFoldEnabled ?? true;
  const enablePrefetch = options.enablePrefetch ?? true;
  const enableNoiseSlicer = options.enableNoiseSlicer ?? true;
  const enableDuplicateFailureGuard = options.enableDuplicateFailureGuard ?? true;
  const enableMechanicalGates = options.enableMechanicalGates ?? true;
  const goalAnchorToolThreshold = options.goalAnchorToolThreshold ?? 5;
  const lowCacheHitWarnThreshold = options.lowCacheHitWarnThreshold ?? 0.7;
  const minCacheWarnTokens = options.minCacheWarnTokens ?? 4096;
  const now = options.now ?? (() => Date.now());
  const gatewayCaps: GatewayCapabilities =
    options.gatewayCapabilities ?? loadGatewayCapabilities(options.gatewayCapsPath);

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
    let pendingWorkspaceSnapshot: string | null = null;
    let pendingBounceInFlight = false;
    let desiredPhaseEffort: EffortLevel = gatewayCaps.fixedSessionEffort;
    let lastVerificationRawOutput = "";
    let lastAssistantMessage: Record<string, unknown> | null = null;
    let lastLint: LintResult | null = null;

    const ledger = new SessionLedger();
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
      ledger.resetSession();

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
        if (
          entry.type === "message" &&
          entry.message &&
          entry.message.role === "assistant" &&
          detectSupportedProvider(String(entry.message.provider ?? ""), undefined) === "anthropic" &&
          !isNonNormalOrEmptyAssistantMessage(entry.message)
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
      pendingWorkspaceSnapshot = null;
      pendingBounceInFlight = false;
      desiredPhaseEffort = gatewayCaps.fixedSessionEffort;
      lastVerificationRawOutput = "";
      lastAssistantMessage = null;
      lastLint = null;
      probe.markCompactionEpoch();
      updateStatus(ctx);
    };

    for (const ev of ["session_start", "session_switch", "session_branch", "session_tree"]) {
      pi.on(ev, restoreSession);
    }

    pi.on("session_compact", (_event, ctx) => {
      pendingRetryNudge = null;
      activePhase = "skip";
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;
      turnInFlight = false;
      nudgeDispatchedForTurn = false;
      pendingBounceInFlight = false;
      ledger.markCompacted();
      idleFolder.clearFoldOnly();
      pi.appendEntry?.(IDLE_FOLD_KEY, { cutoffIndex: 0, rawPrefixHash: "" });
      probe.markCompactionEpoch();
      updateStatus(ctx);
    });

    // Inject Strip-to-Zero 5-slot Epoch Capsule + Machine State Ledger into OMP's compaction fallback
    pi.on("session.compacting", () => {
      if (mode === "off") return undefined;
      const anchor = ledger.serializeGoalAnchor();
      return {
        context: [
          "Preserve exact concrete artifacts (file:line, symbols, verification status) and active session ledger across compaction:",
          anchor,
        ],
        prompt: COMPACTION_PROMPT,
      };
    });

    // Stage A: Static Zone 1 Behavioral Contract + <150ms Zero-Turn Workspace Prefetcher
    pi.on("before_agent_start", (event, ctx) => {
      if (mode === "off") return undefined;
      const provider = detectSupportedProvider(ctx.model?.provider, undefined);
      if (ctx.model?.provider && !provider) return undefined;

      const promptText = typeof event?.prompt === "string" ? event.prompt : "";
      const isBounceStart = pendingBounceInFlight;
      if (!isBounceStart && promptText.length > 0) {
        const repoScoped = isRepoScopedPrompt(promptText);
        ledger.beginUserTurn(promptText, repoScoped);
        lastVerificationRawOutput = "";
        lastAssistantMessage = null;
        desiredPhaseEffort = gatewayCaps.fixedSessionEffort;

        if (enablePrefetch && repoScoped && ctx.cwd) {
          const snap = prefetchWorkspace(ctx.cwd, options.prefetchOptions);
          if (snap) {
            pendingWorkspaceSnapshot = formatWorkspaceSnapshot(snap);
            emitTrace("workspace_prefetch", {
              durationMs: snap.durationMs,
              isGitRepo: snap.isGitRepo,
              statusCount: snap.statusShort.length,
              recentFilesCount: snap.recentFiles.length,
            });
          }
        } else {
          pendingWorkspaceSnapshot = null;
        }
      }
      pendingBounceInFlight = false;

      if (!injectStaticKernel || hasStaticKernelAlready(event?.systemPrompt)) {
        return undefined;
      }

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

    // Stage B1: Duplicate-Failure Loop Guard on `tool_call`
    pi.on("tool_call", (event) => {
      if (mode === "off") return undefined;
      const toolName = String(event?.toolName ?? "");
      const input = event?.input ?? {};

      if (enableDuplicateFailureGuard) {
        const dup = ledger.checkDuplicateFailure(toolName, input);
        if (dup?.block) {
          emitTrace("duplicate_failure_blocked", {
            toolName,
            hash: dup.hash,
            reason: dup.reason,
          });
          return {
            block: true,
            reason: dup.reason,
          };
        }
      }

      ledger.recordToolStart(toolName, input, now());
      return undefined;
    });

    // Stage B2: Exit-Code Ledger + Deterministic Tool-Ingress Noise Slicer on `tool_result`
    pi.on("tool_result", (event) => {
      if (mode === "off") return undefined;
      const toolName = String(event?.toolName ?? "");
      const input = event?.input ?? {};
      const rawText = extractToolResultText(event?.content);
      const exitCode = extractExitCodeFromToolResult(event ?? {});
      const isError = Boolean(event?.isError) || (exitCode !== null && exitCode !== 0);

      ledger.recordToolResult({
        toolName,
        input,
        isError,
        exitCode,
        outputText: rawText,
        nowMs: now(),
      });

      const snap = ledger.snapshot();
      if (snap.lastVerification && snap.lastVerification.timestampMs === now()) {
        lastVerificationRawOutput = rawText.slice(0, 6_000);
      }

      // Escalate phase effort on non-zero failure when per-message effort is supported
      if (isError) {
        desiredPhaseEffort = snap.consecutiveFailuresThisTurn >= 2 ? "xhigh" : "high";
      }

      if (enableNoiseSlicer && rawText.length > 0 && Array.isArray(event?.content)) {
        const sliced = sliceToolOutput(rawText, {
          toolName,
          exitCode,
          callId: typeof event?.toolCallId === "string" ? event.toolCallId : undefined,
          config: options.noiseSlicerConfig,
        });
        if (sliced.sliced) {
          emitTrace("noise_sliced", {
            toolName,
            originalChars: sliced.originalChars,
            originalLines: sliced.originalLines,
            extractedErrorLines: sliced.extractedErrorLines,
            spillPath: sliced.spillPath,
          });
          // Preserve any non-text blocks (e.g., images) alongside the sliced text block
          const nonText = (event.content as unknown[]).filter(
            (b) => !(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"),
          );
          return {
            content: [{ type: "text", text: sliced.text }, ...nonText],
          };
        }
      }

      return undefined;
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

    // Phase 2: Frozen idle-fold + Zone 4 wire patch + Anthropic 2026 control plane + prefix verification
    pi.on("before_provider_request", (event, ctx) => {
      if (mode === "off" || !event?.payload) {
        activePhase = "skip";
        return undefined;
      }

      const modelId = String(ctx.model?.id ?? event.payload.model ?? "");
      if (shouldBypassPayload(event.payload, modelId)) {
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
        phase = retryEligiblePhase;
        isProviderRetry = true;
      } else {
        return undefined;
      }

      if (lastSessionProvider !== null && lastSessionProvider !== provider) {
        idleFolder.clearFoldOnly();
      }
      lastSessionProvider = provider;

      const retryTail = pendingRetryNudge ?? undefined;

      // On OpenAI / Codex in default "retry-only" mode, keep `input` 100% append-only when clean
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

      // Frozen TTL-aware cold-cache idle fold strictly on Anthropic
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

      // Build ephemeral steering context (workspace snapshot on Turn 1 + recency goal anchor on >5 tools / post-compaction)
      const steeringParts: string[] = [];
      if (pendingWorkspaceSnapshot && phase === "user_turn") {
        steeringParts.push(pendingWorkspaceSnapshot);
      }
      if (ledger.shouldInjectGoalAnchor(goalAnchorToolThreshold)) {
        steeringParts.push(ledger.serializeGoalAnchor());
      }
      const steeringText = steeringParts.length > 0 ? steeringParts.join("\n") : undefined;

      // When gateway strips mid-conversation role:"system" (or on OpenAI), attach steering inside Zone 4
      // strictly AFTER BP_STABLE (automatically stripped by frozen telemetry.ts via PULSE_SENTINEL!).
      const embedSteeringInZone4 =
        Boolean(steeringText) &&
        (provider !== "anthropic" || !gatewayCaps.supportsMidConversationSystem);

      let pulseText = selectPulseText(phase, { retryTail });
      if (!pulseText) return undefined;
      if (embedSteeringInZone4 && steeringText) {
        pulseText = `${pulseText}\n\n${formatGatewaySafeSteering(steeringText)}`;
      }

      const patched = patchProviderPayload({
        providerHint: ctx.model?.provider ?? provider,
        payload: workingPayload,
        pulseText,
      });
      if (!patched) return undefined;

      nudgeDispatchedForTurn = Boolean(retryTail);
      lastRequestProvider = patched.provider;

      // Observe canonical prefix BEFORE appending optional trailing mid-conversation role:"system"
      // so frozen `telemetry.ts` never false-fires PREFIX_MUTATION.
      const obs = probe.observeRequest(patched.provider, patched.payload);
      if (obs.diff) {
        pi.logger?.warn?.(
          `[io-kernel] Pre-dispatch PREFIX_MUTATION @ byte ${obs.diff.globalByteOffset} (${obs.diff.segment} +${obs.diff.segmentByteOffset}B)`,
        );
      }

      let finalPayload = patched.payload;
      let usedMidConversationSystem = false;
      let appliedEffort: EffortLevel | null = null;

      if (patched.provider === "anthropic") {
        const cp = applyAnthropicControlPlane({
          payload: patched.payload,
          caps: gatewayCaps,
          steeringText: embedSteeringInZone4 ? undefined : steeringText,
          phaseEffort: desiredPhaseEffort,
        });
        finalPayload = cp.payload;
        usedMidConversationSystem = cp.usedMidConversationSystem;
        appliedEffort = cp.appliedEffort;
      }

      const anthropicBreakpoints =
        patched.provider === "anthropic"
          ? [
              ...(Array.isArray(finalPayload.tools) ? finalPayload.tools : []),
              ...(Array.isArray(finalPayload.system) ? finalPayload.system : []),
              ...(Array.isArray(finalPayload.messages)
                ? (finalPayload.messages as Array<Record<string, unknown>>).flatMap((m) =>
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
        usedMidConversationSystem,
        appliedEffort,
        hasPrefetch: Boolean(pendingWorkspaceSnapshot && phase === "user_turn"),
        hasGoalAnchor: ledger.shouldInjectGoalAnchor(goalAnchorToolThreshold),
        prefixBytesPrev: obs.prefixBytesPrev,
        prefixBytesCurr: obs.prefixBytesCurr,
        hasPrefixDiff: Boolean(obs.diff),
        anthropicBreakpoints,
      });

      return finalPayload;
    });

    // Phase 3a: HTTP response metadata
    pi.on("after_provider_response", (event) => {
      lastHttpStatus = typeof event?.status === "number" ? event.status : null;
      lastRequestId = typeof event?.requestId === "string" ? event.requestId : null;
      emitTrace("after_provider_response", {
        status: lastHttpStatus,
        requestId: lastRequestId,
      });
    });

    // Safety Invariant #1 — History Immutability Lock on `assistant_message`
    // Disabled by default and HARD-LOCKED OFF for Opus 5.6 / Sonnet 5.6 and any message containing
    // `thinking` / `redacted_thinking` blocks so committed history never triggers HTTP 400.
    pi.on("assistant_message", (event, ctx) => {
      if (mode === "off" || !stripTrivialAnthropicPreamble) return undefined;
      const msg = event?.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") return undefined;

      // HARD IMMUTABILITY LOCK: never mutate messages carrying thinking blocks or Opus/Sonnet 5.6
      const modelId = String(msg.model ?? ctx.model?.id ?? "");
      if (messageHasThinkingBlocks(msg) || isImmutableHistoryModel(modelId)) {
        emitTrace("assistant_message_immutable_lock", { model: modelId, hasThinking: messageHasThinkingBlocks(msg) });
        return undefined;
      }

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
            return { ...rec, text: stripped };
          }
        }
        return block;
      });

      if (!modified) return undefined;
      return { message: { ...msg, content: nextContent } };
    });

    // Phase 3c: Usage telemetry, strict-output resilience, and outbound lint
    pi.on("message_end", (event, ctx) => {
      const msg = event?.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") return;

      lastAssistantMessage = msg;

      const provider =
        lastRequestProvider ??
        detectSupportedProvider(
          String(ctx.model?.provider ?? msg.provider ?? ""),
          undefined,
        );
      lastRequestProvider = null;

      // Safety Invariant #2: cleanly ignore aborted, error, refusal, schema_enforcement_failed, and empty turns
      const stopClass = classifyStopReason(msg);
      if (isNonNormalOrEmptyAssistantMessage(msg)) {
        probe.discardPending();
        turnInFlight = false;
        nudgeDispatchedForTurn = false;
        emitTrace("message_end_ignored", {
          provider,
          stopReason: msg.stopReason ?? msg.stop_reason ?? null,
          stopClass,
        });
        updateStatus(ctx);
        return;
      }

      turnInFlight = false;
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;
      pendingWorkspaceSnapshot = null;
      ledger.consumePostCompactionAnchor();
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

    // Stage C & D: Bounded Mechanical Agency Gates + Fresh-Context Verifier + Non-Mutating Output Firewall
    pi.on("agent_end", async (event, ctx) => {
      turnInFlight = false;
      retryEligiblePhase = "skip";
      inFlightMessageCount = null;

      if (mode === "off" || !enableMechanicalGates || !pi.sendMessage) {
        updateStatus(ctx);
        return;
      }

      const provider = detectSupportedProvider(ctx.model?.provider, undefined);
      if (ctx.model?.provider && !provider) {
        updateStatus(ctx);
        return;
      }

      // Find the last assistant message in event.messages (or cached lastAssistantMessage)
      let finalMsg: Record<string, unknown> | null = lastAssistantMessage;
      if (Array.isArray(event?.messages)) {
        for (let i = event.messages.length - 1; i >= 0; i--) {
          const m = event.messages[i] as Record<string, unknown> | undefined;
          if (m && m.role === "assistant") {
            finalMsg = m;
            break;
          }
        }
      }
      if (!finalMsg) {
        updateStatus(ctx);
        return;
      }

      // Never bounce aborted, errored, refused, or schema_enforcement_failed turns
      const stopClass = classifyStopReason(finalMsg);
      if (stopClass !== "ok") {
        emitTrace("agent_end_skip_non_ok", { stopClass });
        updateStatus(ctx);
        return;
      }

      const { prose, hasToolCalls } = extractAssistantProseAndToolFlag(finalMsg);
      if (hasToolCalls || prose.trim().length === 0) {
        updateStatus(ctx);
        return;
      }

      const snap = ledger.snapshot();

      const fireBounce = (gate: "recon" | "unverified_edit" | "verifier" | "de_slop", directive: string, effort: EffortLevel) => {
        ledger.recordBounce(gate);
        pendingBounceInFlight = true;
        desiredPhaseEffort = effort;
        emitTrace("mechanical_bounce", {
          gate,
          bouncesThisTurn: ledger.snapshot().bouncesThisTurn,
          effort,
        });
        pi.sendMessage?.(
          {
            customType: BOUNCE_CUSTOM_TYPE,
            content: directive,
            display: false,
            attribution: "agent",
          },
          { deliverAs: "nextTurn", triggerTurn: true },
        );
      };

      // Gate 1: Recon-before-asking (0 tool calls + clarifying question on repo prompt)
      if (
        snap.repoScopedTurn &&
        snap.toolCallsThisTurn === 0 &&
        looksLikeClarifyingQuestion(prose) &&
        ledger.canBounce("recon")
      ) {
        fireBounce("recon", buildReconBounceDirective(snap.literalUserGoal), "high");
        updateStatus(ctx);
        return;
      }

      // Gate 2: Unverified-edit / premature-handoff barrier
      const deSlop = detectClaudeIsm(prose);
      const handoffs = deSlop.violations
        .filter((v) => v.code === "HANDOFF_OR_PERMISSION_CLOSER")
        .map((v) => v.excerpt);
      const hasUnverifiedEdits =
        snap.mutatingCallsThisTurn > 0 &&
        !snap.verificationPassedSinceLastEdit &&
        (snap.dirtyFiles.length > 0 || !ctx.cwd || hasDirtyGitWorktree(ctx.cwd));

      if ((hasUnverifiedEdits || handoffs.length > 0) && ledger.canBounce("unverified_edit")) {
        fireBounce(
          "unverified_edit",
          buildUnverifiedEditBounceDirective({ dirtyFiles: snap.dirtyFiles, handoffMatches: handoffs }),
          "high",
        );
        updateStatus(ctx);
        return;
      }

      // Gate 3: Fresh-Context Adversarial Verifier on non-trivial code edits
      if (
        options.verifierConfig?.enabled &&
        snap.mutatingCallsThisTurn > 0 &&
        ledger.canBounce("verifier")
      ) {
        const diff = readGitDiff(ctx.cwd);
        const verdict = await runFreshContextVerifier(
          {
            literalUserPrompt: snap.literalUserGoal,
            gitDiff: diff,
            rawVerificationOutput: lastVerificationRawOutput || snap.lastVerification?.summary || "",
            proposedFinalReply: prose,
          },
          options.verifierConfig,
        );
        options.onVerifier?.(verdict);
        emitTrace("fresh_context_verifier", {
          solved: verdict.solved_real_intent,
          handoff: verdict.handoff_or_theatre_detected,
          missingCount: verdict.missing_or_half_done.length,
          claudeIsmCount: verdict.claude_ism_violations.length,
          fallbackUsed: Boolean(verdict.fallbackUsed),
          stopReason: verdict.stopReason ?? null,
        });
        if (isVerifierFailure(verdict)) {
          fireBounce(
            "verifier",
            buildVerifierBounceDirective({
              missing: verdict.missing_or_half_done,
              claudeIsmViolations: verdict.claude_ism_violations,
              handoffDetected: verdict.handoff_or_theatre_detected,
            }),
            "high",
          );
          updateStatus(ctx);
          return;
        }
      }

      // Gate 4: Non-Mutating Output Firewall (low-effort rewrite bounce; never mutates committed history)
      if (!deSlop.passed && ledger.canBounce("de_slop")) {
        fireBounce(
          "de_slop",
          buildOutputRewriteBounceDirective(deSlop.violations.map((v) => `${v.code}: ${v.detail}`)),
          "low",
        );
        updateStatus(ctx);
        return;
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
          const snap = ledger.snapshot();
          const gwSummary = `gw=${gatewayCaps.dialect} (midSys=${gatewayCaps.supportsMidConversationSystem}, perMsgEff=${gatewayCaps.supportsPerMessageEffort}, bounces=${snap.bouncesThisTurn})`;
          ctx.ui?.notify?.(
            `IO-Kernel mode=${mode} lint=${lintMode} epoch=${probe.getEpoch()} ${httpSummary} ${foldSummary}\n${gwSummary}\n${telemetrySummary}\nlast lint: ${lintSummary}`,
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
          pendingWorkspaceSnapshot = null;
          pendingBounceInFlight = false;
          lastLint = null;
          ledger.resetSession();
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
