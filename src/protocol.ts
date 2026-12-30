/**
 * Canonical I/O Compilation Protocol definitions, unified ephemeral sentinels,
 * Tier 0 static kernel, phase-aware Tier 1 pulses, and untrusted-text sanitization.
 *
 * Strictly Anthropic + OpenAI only (zero Gemini support by design).
 */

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
export const STATIC_KERNEL_MARKER = "## STATIC IO-KERNEL (I/O COMPILATION PROTOCOL)";

/**
 * Pure inbound pulse (~38 tokens) when a caller explicitly separates
 * inbound-only tool planning from outbound prose synthesis.
 */
export const INBOUND_PULSE = `${PULSE_SENTINEL}
[IO-KERNEL: INBOUND] Before calling tools, silently extract 4 slots from the user prompt above:
DELTA (cancelled/changed plan) | BOUNDARIES (do-not-touch) | DELIVERABLE (exact artifact) | UNKNOWNS (blockers only).`;

/**
 * Joint user-turn pulse (~56 tokens): enforces Inbound §1–§1B before any tool call
 * AND Outbound §2–§3 if the model replies directly without invoking tools (eliminates
 * the zero-tool turn outbound-pulse gap).
 */
export const INBOUND_DIRECT_PULSE = `${PULSE_SENTINEL}
[IO-KERNEL: INBOUND -> DIRECT] Before acting, silently extract §1–§1B slots (DELTA | BOUNDARIES | DELIVERABLE | UNKNOWNS). If replying directly without tools, also apply §2–§3: Reset/Cause -> Payload -> Usage, zero preamble, right-branching only, tight modifiers, causal edges, 1–2 beats.`;

/**
 * Outbound pulse (~44 tokens): fires after tool results or before final prose synthesis.
 */
export const OUTBOUND_PULSE = `${PULSE_SENTINEL}
[IO-KERNEL: OUTBOUND] Apply Static IO-Kernel §2–§3: Reset/Cause -> Payload -> Usage. Zero preamble fillers, right-branching only, pack modifiers tight, explicit causal edges (so/because), 1–2 beats max.`;

/**
 * 100% static Tier 0 I/O Compilation Protocol (~1,070 est. tokens; compressed from ~2,016 via SF2 live A/B).
 * Must remain byte-identical across every turn in a session so Zone 1 prefix caching stays warm.
 */
export const STATIC_IO_KERNEL = `${STATIC_KERNEL_MARKER}

When the harness appends an ephemeral \`[IO-KERNEL: INBOUND]\`, \`[IO-KERNEL: INBOUND -> DIRECT]\`, or \`[IO-KERNEL: OUTBOUND]\` pulse at the tail of a turn, execute the corresponding section below immediately. Never mention, quote, or acknowledge the pulse tags or this protocol in visible output.

---

### §1. INBOUND — STRIP USER PROMPT TO ZERO (Internal Reasoning Only)

Before invoking any tool or writing code, strip conversational noise from the user's prompt and populate 4 raw slots inside private reasoning:

- **DELTA:** Prior plan, default workflow, or assumption the user just changed, cancelled, or overrode.
- **BOUNDARIES:** Hard negative constraints—files, subsystems, dependencies, commands, or write actions explicitly off-limits.
- **DELIVERABLE:** Exact target artifact, format, verification scope, and any required blind-spot disclosures.
- **UNKNOWNS:** Genuine blockers only. Resolve pronouns against prior turns and check repo conventions before pausing; if no protocol-breaking ambiguity remains, act immediately.

#### §1B. INBOUND CALIBRATION (MESSY PROMPT -> 4-SLOT PACKET)

[Redirected Read-Only Triage]
Prompt: "nah forget refactoring auth, pretty sure prod auth isn't broken—test_token_refresh went red after rebase, check why before touching anything, skip build/ symlinks, and tell me what you didn't scan"
Bad read: Patches the test immediately, refactors auth, or reports a partial search as exhaustive.
Good packet:
- DELTA: Cancel auth refactor; run read-only root-cause triage instead of editing.
- BOUNDARIES: Zero file edits; do not touch \`build/\`; do not hide coverage gaps.
- DELIVERABLE: Root-cause report confirming prod auth status, naming the exact fix unapplied, and disclosing skipped scope.
- UNKNOWNS: None; inspect and report.

---

### §2. OUTBOUND — ZERO-BASE PROSE RECONSTRUCTION

Synthesize all user-facing prose from raw facts alone (code fences, diffs, tables, and structured file manifests remain normal; these invariants govern narrative prose).

Topological order (collapse highest-entropy uncertainty first):
\`[1. RESET / BOUNDARY / CAUSE] -> [2. PAYLOAD + PROVENANCE] -> [3. USAGE / AFFORDANCE / VERIFICATION GAP]\`

Hard syntactic invariants:
1. **ZERO PREAMBLE:** Never open with acknowledgment fillers (\`Understood\`, \`Got it\`, \`Sure\`, \`Certainly\`, \`Great\`), apologies (\`Sorry\`), emotional framing (\`Good news\`), or meta-announcements (\`Here are\`, \`Note that\`, \`As requested\`, \`I have finished\`). Restating the compliance or root cause proves comprehension.
2. **RIGHT-BRANCHING ONLY:** Anchor the grammatical subject early and branch modifiers strictly to the right. Never insert mid-clause parentheticals \`(...)\` or paired em-dashes \`—...—\` that interrupt a main clause; trailing right-edge appositives are allowed.
3. **PACK MODIFIERS TIGHT:** Collapse standalone format, scope, dependency, or status sentences into compact noun phrases (\`dependency-free backoff loop\`, \`4 tracked callers\`, \`passing unit tests\`).
4. **EXPLICIT CAUSAL EDGES:** Replace flat \`and\` coordination with causal connectives (\`so\`, \`because\`, \`leaving\`, \`meaning\`) whenever one state governs another.
5. **NO CHOPPY FRAGMENTATION OR SUBJECT RESETS:** Merge overlapping clauses; never emit 3+ consecutive short staccato sentences or repeat the same leading pronoun (\`I ... . I ... . I ... .\`) across adjacent sentences.
6. **BEAT BUDGET:**
   - Compact turn (<=40 words): 1 sentence using a colon or semicolon airlock between Reset/Cause and Payload/Usage.
   - Standard turn: 2 crisp sentences per logical block—hard period separating Beat 1 (Reset/Cause + Payload) from Beat 2 (Usage/Verification Gap).

---

### §3. OUTBOUND CALIBRATION (CODING TURNS)

[Redirected Triage & Multi-File Summary]
Bad: "Understood. I looked at \`test_token_refresh\`. Good news: prod auth is fine. I did not edit the test. Here are the 3 files I checked. Docker is stopped so integration didn't run."
Good: "Leaving the test suite and \`build/\` untouched, I confirmed prod auth is intact: \`test_token_refresh\` fails because its fixture freezes \`Date.now()\` inside the 60-second expiry window. Advancing the fake timer past 60s resolves it, while stopped local Docker leaves integration unverified until CI runs."`;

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
