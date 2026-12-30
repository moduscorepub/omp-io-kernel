/**
 * Standalone SDK module — Non-blocking streaming prose gate & retry orchestrator
 * (unwired in `src/omp-extension.ts`).
 *
 * NOTE: `omp/19.4.8`'s `ExtensionAPI` does not expose a pre-TUI SSE delta interceptor, so
 * live OMP sessions run post-turn prose checking in `message_end` + Anthropic preamble
 * hygiene in `assistant_message`. This module is retained strictly as a standalone library
 * export (`omp-io-kernel/stream-gate`) for custom streaming harnesses.
 *
 * Runtime invariants:
 * 1. Tool-Call Bypass: thinking and tool_use events pass straight through; the moment
 *    any tool_use begins, buffered text flushes and prose linting is disabled for the turn.
 * 2. Two-Speed Detection with 3-state heading-safe prefix gate:
 *    - Stays pending across leading headings/blank lines/code fences so `# Heading\n`
 *      never bypasses the preamble gate for line 2.
 *    - Checks preamble at most ONCE per attempt in both `next-turn-nudge` and `buffered-retry`.
 * 3. Cache-Preserving Retry: rejected drafts never enter CanonicalStore; retries replay
 *    the identical cached prefix with K_retry appended strictly in Zone 4.
 */
import {
  buildRetryKernel,
  inspectStreamingPrefix,
  lintOutboundProse,
  type LinterConfig,
  type LintViolation,
} from "./linter";

export type StreamEvent =
  | { type: "thinking"; delta: string }
  | { type: "text"; delta: string }
  | { type: "tool_use_start"; id: string; name: string }
  | { type: "tool_use_delta"; id: string; partialJson: string }
  | { type: "done" };

export interface RunTurnOptions {
  /** Streaming provider call; receives an optional ephemeral K_retry suffix + AbortSignal. */
  invokeModel: (args: {
    ephemeralRetryTail?: string;
    signal: AbortSignal;
  }) => AsyncIterable<StreamEvent>;
  /** Downstream UI / tool dispatcher. */
  emit: (event: StreamEvent) => void;
  /**
   * "next-turn-nudge": streams prose live once the preamble gate clears; queues structural fixes for next turn.
   * "buffered-retry": holds non-tool prose until done to allow 1 clean in-place retry on structural violations.
   */
  structuralMode?: "next-turn-nudge" | "buffered-retry";
  /** Prefix window size (in extracted prose chars) for early-abort preamble detection. */
  preambleBufferChars?: number;
  /** Hard cap to prevent retry loops (default: 1). */
  maxRetries?: number;
  /** Optional linter config override. */
  linterConfig?: Partial<LinterConfig>;
}

export interface TurnOutcome {
  committedText: string;
  hadToolCalls: boolean;
  retried: boolean;
  attempts: number;
  violations: LintViolation[];
  /** Non-empty in "next-turn-nudge" mode when a structural violation occurred after streaming began. */
  pendingNextTurnNudge?: string;
}

export async function runLintedTurn(opts: RunTurnOptions): Promise<TurnOutcome> {
  const mode = opts.structuralMode ?? "next-turn-nudge";
  const prefixWindow = opts.preambleBufferChars ?? 64;
  const maxRetries = opts.maxRetries ?? 1;

  let attempt = 0;
  let retryTail: string | undefined;

  while (true) {
    const controller = new AbortController();
    let hadToolCalls = false;
    let prefixCleared = false;
    let preambleChecked = false;
    let prefixBuffer = "";
    let fullText = "";
    let earlyAbortViolation: LintViolation | null = null;

    const flushPrefixBuffer = () => {
      if (prefixBuffer.length > 0) {
        opts.emit({ type: "text", delta: prefixBuffer });
        prefixBuffer = "";
      }
      prefixCleared = true;
    };

    try {
      for await (const ev of opts.invokeModel({
        ephemeralRetryTail: retryTail,
        signal: controller.signal,
      })) {
        // 1. Thinking passes straight through—never linted or delayed.
        if (ev.type === "thinking") {
          opts.emit(ev);
          continue;
        }

        // 2. First tool call immediately disables prose linting for this turn.
        if (ev.type === "tool_use_start" || ev.type === "tool_use_delta") {
          hadToolCalls = true;
          if (!prefixCleared) flushPrefixBuffer();
          opts.emit(ev);
          continue;
        }

        if (ev.type === "text") {
          fullText += ev.delta;

          if (hadToolCalls) {
            opts.emit(ev);
            continue;
          }

          // In buffered-retry mode, hold all non-tool text until stream completes
          // while checking preamble at most ONCE for early abort.
          if (mode === "buffered-retry") {
            prefixBuffer += ev.delta;
            if (!preambleChecked && attempt < maxRetries) {
              const verdict = inspectStreamingPrefix(prefixBuffer, {
                prefixWindowChars: prefixWindow,
                isFinal: false,
              });
              if (verdict.state === "violation") {
                preambleChecked = true;
                earlyAbortViolation = verdict.violation;
                controller.abort();
                break;
              }
              if (verdict.state === "clean") {
                preambleChecked = true;
              }
            }
            continue;
          }

          // In next-turn-nudge mode, hold text only until the 3-state preamble gate resolves.
          if (!prefixCleared) {
            prefixBuffer += ev.delta;
            if (attempt >= maxRetries) {
              preambleChecked = true;
              flushPrefixBuffer();
              continue;
            }

            const verdict = inspectStreamingPrefix(prefixBuffer, {
              prefixWindowChars: prefixWindow,
              isFinal: false,
            });
            if (verdict.state === "violation") {
              preambleChecked = true;
              earlyAbortViolation = verdict.violation;
              controller.abort();
              break;
            }
            if (verdict.state === "clean") {
              preambleChecked = true;
              flushPrefixBuffer();
            }
          } else {
            opts.emit(ev);
          }
        }

        if (ev.type === "done") {
          // Very short reply that finished before the prose window resolved.
          if (!hadToolCalls && !preambleChecked && attempt < maxRetries) {
            const verdict = inspectStreamingPrefix(prefixBuffer, {
              prefixWindowChars: prefixWindow,
              isFinal: true,
            });
            preambleChecked = true;
            if (verdict.state === "violation") {
              earlyAbortViolation = verdict.violation;
              break;
            }
          }
        }
      }
    } catch (err) {
      // Swallow our own intentional early-abort; rethrow genuine API/network errors.
      if (!earlyAbortViolation) throw err;
    }

    // Handle very short stream ending cleanly without an explicit { type: "done" } event.
    if (
      !earlyAbortViolation &&
      !hadToolCalls &&
      !preambleChecked &&
      attempt < maxRetries &&
      prefixBuffer.length > 0
    ) {
      const verdict = inspectStreamingPrefix(prefixBuffer, {
        prefixWindowChars: prefixWindow,
        isFinal: true,
      });
      preambleChecked = true;
      if (verdict.state === "violation") {
        earlyAbortViolation = verdict.violation;
      }
    }

    // Case A: Early-aborted due to preamble filler -> retry once on identical cached prefix
    if (earlyAbortViolation && attempt < maxRetries) {
      attempt++;
      retryTail = buildRetryKernel([earlyAbortViolation]);
      continue;
    }

    // Case B: Tool turn -> bypass structural linting completely
    if (hadToolCalls) {
      opts.emit({ type: "done" });
      return {
        committedText: fullText,
        hadToolCalls: true,
        retried: attempt > 0,
        attempts: attempt + 1,
        violations: [],
      };
    }

    // Case C: Pure prose turn -> run full structural lint
    const lint = lintOutboundProse(fullText, opts.linterConfig);

    if (!lint.passed && mode === "buffered-retry" && attempt < maxRetries) {
      attempt++;
      retryTail = buildRetryKernel(lint.violations);
      continue;
    }

    if (!prefixCleared) flushPrefixBuffer();
    opts.emit({ type: "done" });

    return {
      committedText: fullText,
      hadToolCalls: false,
      retried: attempt > 0,
      attempts: attempt + 1,
      violations: lint.violations,
      pendingNextTurnNudge:
        !lint.passed && mode === "next-turn-nudge"
          ? buildRetryKernel(lint.violations)
          : undefined,
    };
  }
}
