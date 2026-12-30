/**
 * Canonical I/O Compilation Protocol definitions, unified ephemeral sentinels,
 * Tier 0 static kernel, phase-aware Tier 1 pulses, and untrusted-text sanitization.
 *
 * Strictly Anthropic + OpenAI only (zero Gemini support by design).
 */

import { BEHAVIORAL_CONTRACT, STATIC_KERNEL_MARKER } from "../core/contract";

export type Provider = "anthropic" | "openai";

export type AnthropicCacheControl = {
  type: "ephemeral";
  ttl?: "5m" | "1h";
};

export interface CanonicalContentBlock {
  type: string;
  text?: string;
  cache_control?: AnthropicCacheControl;
  [key: string]: unknown;
}

export interface CanonicalMessage {
  role: "user" | "assistant" | "developer" | "tool" | "toolResult";
  content: CanonicalContentBlock[];
}

export const PULSE_SENTINEL = "<!--omp:io-pulse-->";
export const KERNEL_TAG = "harness_io_kernel";
export const RETRY_TAG = "harness_io_kernel_retry";
export const COMPACTION_TAG = "harness_epoch_compaction";
export { STATIC_KERNEL_MARKER };

/**
 * Pure inbound pulse (~38 tokens) when a caller explicitly separates
 * inbound-only tool planning from outbound prose synthesis.
 */
export const INBOUND_PULSE = `${PULSE_SENTINEL}
[IO-KERNEL: INBOUND] Inspect files/git first before asking questions; do not recap the prompt or recite a plan. Extract DELTA | BOUNDARIES | DELIVERABLE | UNKNOWNS silently and call tools directly.`;

/**
 * Joint user-turn pulse (~62 tokens): enforces Inbound §1–§1B before any tool call
 * AND Outbound §2–§3 if the model replies directly without invoking tools.
 */
export const INBOUND_DIRECT_PULSE = `${PULSE_SENTINEL}
[IO-KERNEL: INBOUND -> DIRECT] Follow §1–§1B: inspect workspace first; call tools silently with zero pre-tool narration (use files listed in <workspace-snapshot> directly instead of glob/ls). If replying directly without tools, follow §2–§3: 2–4 plain sentences with concrete file:line/symbols/counts, no headers, bold-lead bullets, caveats, or filler.`;

/**
 * Outbound pulse (~58 tokens): fires after tool results right at the recency boundary
 * before the next tool call or final prose synthesis.
 */
export const OUTBOUND_PULSE = `${PULSE_SENTINEL}
[IO-KERNEL: OUTBOUND] If more tool calls are needed, emit them silently with zero prose. When finished (verify code edits first), reply in 2–4 plain sentences with file:line, symbols, command, and exit code, then stop—no unsolicited caveats, status headers, bold pseudo-headers, bold-lead bullets, corporate-AI jargon, or handoff closers.`;

/**
 * 100% static Tier 0 Behavioral Contract (~460 est. tokens, single source of truth from `core/contract.md`).
 * Must remain byte-identical across every turn in a session so Zone 1 prefix caching stays warm.
 */
export const STATIC_IO_KERNEL = BEHAVIORAL_CONTRACT;

/**
 * Deterministic 5-slot Strip-to-Zero Epoch Capsule compaction prompt.
 */
export const COMPACTION_PROMPT = `<${COMPACTION_TAG}>
Compress all prior conversation history into a deterministic Epoch Capsule (<= 3,500 tokens).
Apply Strip-to-Zero rules: zero preamble, right-branching prose, exact paths/symbols, explicit causal links.
Output ONLY these 5 Markdown sections:
1. STANDING_CONSTRAINTS (user rules, rejected designs, dropped plans, tone/output invariants)
2. CODEBASE_STATE (modified files, key symbols, current build/test status)
3. DECISIONS_AND_RATIONALE (settled choices and dead ends not to retry)
4. ACTIVE_WORK_QUEUE (pending edits, failing assertions, immediate next step)
5. ARTIFACT_INDEX (exact local disk paths to spilled logs/diffs)
</${COMPACTION_TAG}>`;

const HARNESS_SENTINEL_RE = new RegExp(
  `(${PULSE_SENTINEL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|<\\/?(?:${KERNEL_TAG}|${RETRY_TAG}|${COMPACTION_TAG})\\b[^>]*>)`,
  "gi",
);

/**
 * Neutralizes harness-reserved sentinel/tag tokens inside untrusted text (tool output,
 * user content, or LLM-generated epoch capsules) so untrusted payloads cannot spoof
 * ephemeral boundaries or confuse prefix-telemetry stripping.
 */
export function sanitizeUntrustedText(text: string): string {
  return text.replace(HARNESS_SENTINEL_RE, (match) =>
    match.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  );
}

/**
 * Unified detector for wire-only ephemeral tail blocks across OMP and standalone
 * harnesses (`<!--omp:io-pulse-->`, `<harness_io_kernel>`, `<harness_io_kernel_retry>`).
 *
 * Strictly matches genuine harness-framed pulse/retry blocks so normal user or tool
 * text that merely mentions or even starts with a sentinel string (e.g., debugging this
 * package) is never misclassified or stripped.
 */
export function isEphemeralKernelText(
  text: string | undefined | null,
  extraTags: readonly string[] = [],
): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  const trimmed = text.trimStart();
  if (trimmed.startsWith(PULSE_SENTINEL)) {
    const after = trimmed.slice(PULSE_SENTINEL.length).replace(/^\r?\n/, "");
    if (
      after.startsWith("[IO-KERNEL:") ||
      after.startsWith(`<${RETRY_TAG}>`) ||
      after.startsWith(`<${KERNEL_TAG}>`)
    ) {
      return true;
    }
    return false;
  }
  if (trimmed.startsWith(`<${KERNEL_TAG}>`) && trimmed.includes(`</${KERNEL_TAG}>`)) {
    return true;
  }
  if (trimmed.startsWith(`<${RETRY_TAG}>`) && trimmed.includes(`</${RETRY_TAG}>`)) {
    return true;
  }
  for (const tag of extraTags) {
    if (tag && trimmed.startsWith(`<${tag}>`) && trimmed.includes(`</${tag}>`)) return true;
  }
  return false;
}

/**
 * Detects whether a message item (e.g., an OpenAI Responses / Chat trailing
 * `{ role: "developer", content: ... }` nudge) is strictly an ephemeral pulse message.
 */
export function isEphemeralMessageItem(
  msg: unknown,
  extraTags: readonly string[] = [],
): boolean {
  if (!msg || typeof msg !== "object") return false;
  const record = msg as Record<string, unknown>;
  if (record.role !== "developer") return false;

  if (typeof record.content === "string") {
    return isEphemeralKernelText(record.content, extraTags);
  }
  if (Array.isArray(record.content) && record.content.length > 0) {
    return record.content.every((part) => {
      if (!part || typeof part !== "object") return false;
      const p = part as Record<string, unknown>;
      return typeof p.text === "string" && isEphemeralKernelText(p.text, extraTags);
    });
  }
  return false;
}

/**
 * Builds a compact (~35–60 token) ephemeral K_retry tail tagged with both PULSE_SENTINEL
 * and <harness_io_kernel_retry> so every wire patcher and telemetry probe strips it identically.
 */
export function formatRetryTail(
  directives: ReadonlyArray<{ code: string; fixDirective: string }>,
): string {
  const lines = directives
    .map((d) => `- ${d.code}: ${d.fixDirective}`)
    .join("\n");

  return `${PULSE_SENTINEL}
<${RETRY_TAG}>
Your previous draft tripped deterministic prose invariants. Rewrite the final response cleanly while preserving all facts:
${lines}
</${RETRY_TAG}>`;
}
