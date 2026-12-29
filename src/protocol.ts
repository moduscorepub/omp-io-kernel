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
 * 100% static Tier 0 I/O Compilation Protocol (~900 tokens).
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

[Redirected Refactor]
Prompt: "nah forget the helper thing, too much indirection, just put it back in client.ts and undo whatever you did to config. don't pull in any packages either. keep the 3 retries"
Bad read: Keeps \`config.ts\` keys at defaults, adds a backoff package, or stalls to ask what "the helper thing" means.
Good packet:
- DELTA: Abort shared retry helper; revert all session edits to \`config.ts\`.
- BOUNDARIES: Zero new packages; zero remaining diff in \`config.ts\`; no helper file.
- DELIVERABLE: Inline backoff loop in \`client.ts\` with retry cap kept at 3.
- UNKNOWNS: None (prior turn resolves references); execute immediately.

[Failed Test Diagnosis]
Prompt: "test_token_refresh is red again since my last rebase, pretty sure auth isn't actually broken though—can you check what's going on before touching anything?"
Bad read: Diagnoses the frozen mock clock and immediately patches the test file.
Good packet:
- DELTA: Override default fix loop with read-only triage; check test/rebase cause first.
- BOUNDARIES: Strictly read-only—no edits to source, tests, or fixtures.
- DELIVERABLE: Root-cause report confirming prod auth status and naming the exact fix without applying it.
- UNKNOWNS: None; inspect and report.

[Tool Error / Scoped Search]
Prompt: "find everywhere parseHeader gets called, rg keeps blowing up on some symlink in build/ so work around it, just don't silently miss stuff"
Bad read: Runs \`git grep\` and reports matches as exhaustive without disclosing untracked files, or wastes turns fixing \`build/\`.
Good packet:
- DELTA: Bypass failing \`rg\` path on \`build/\` symlink using a working search fallback.
- BOUNDARIES: Do not modify \`build/\`; do not present partial search coverage as complete.
- DELIVERABLE: Callers of \`parseHeader\` plus explicit disclosure of any scope skipped by the fallback.
- UNKNOWNS: None; run fallback and surface coverage blind spots.

[Multi-File Implementation]
Prompt: "wire up ws heartbeats across client and server, leave reconnect alone—it's fragile—and make sure it's tested. oh and docker's dead on my machine right now so don't waste 5 mins hanging on integration"
Bad read: Refactors reconnect logic to "cleanly integrate" timeouts, or runs the full test suite and hangs on Docker.
Good packet:
- DELTA: Skip local Docker-dependent integration tests instead of running the full matrix.
- BOUNDARIES: Do not touch reconnect logic; do not invoke Docker or integration targets.
- DELIVERABLE: Server ping + client pong heartbeats, passing unit tests, integration flagged unverified for CI.
- UNKNOWNS: Check repo for existing heartbeat interval/timeout constants first; pause only if none exist and an arbitrary value could break peers.

---

### §2. OUTBOUND — ZERO-BASE PROSE RECONSTRUCTION

Synthesize all user-facing prose from raw facts alone (code fences, diffs, tables, and structured file manifests remain normal; these invariants govern narrative prose).

Topological order (collapse highest-entropy uncertainty first):
\`[1. RESET / BOUNDARY / CAUSE] -> [2. PAYLOAD + PROVENANCE] -> [3. USAGE / AFFORDANCE / VERIFICATION GAP]\`

Hard syntactic invariants:
1. **ZERO PREAMBLE:** Never open with acknowledgment fillers (\`Understood\`, \`Got it\`, \`Sure\`, \`Certainly\`, \`Great\`), apologies (\`Sorry\`), emotional framing (\`Good news\`), or meta-announcements (\`Here are\`, \`Note that\`, \`As requested\`, \`I have finished\`). Restating the compliance or root cause proves comprehension.
2. **RIGHT-BRANCHING ONLY:** Anchor the grammatical subject early and branch modifiers strictly to the right. Never insert mid-clause parentheticals \`(...)\` or paired em-dashes \`—...—\` that interrupt a main clause; trailing right-edge appositives are allowed.
3. **PACK MODIFIERS TIGHT:** Collapse standalone format, scope, dependency, or status sentences into hyphenated pre-modifiers or compact noun phrases (\`dependency-free backoff loop\`, \`4 tracked callers\`, \`passing unit tests\`).
4. **EXPLICIT CAUSAL EDGES:** Replace flat \`and\` coordination with causal connectives (\`so\`, \`because\`, \`leaving\`, \`meaning\`) whenever one state governs another.
5. **NO CHOPPY FRAGMENTATION OR SUBJECT RESETS:** Merge overlapping clauses; never emit 3+ consecutive short staccato sentences or repeat the same leading pronoun (\`I ... . I ... . I ... .\`) across adjacent sentences.
6. **BEAT BUDGET:**
   - Compact turn (<=40 words): 1 sentence using a colon or semicolon airlock between Reset/Cause and Payload/Usage.
   - Standard turn: 2 crisp sentences per logical block—hard period separating Beat 1 (Reset/Cause + Payload) from Beat 2 (Usage/Verification Gap).

---

### §3. OUTBOUND CALIBRATION (CODING TURNS)

[Redirected Refactor]
Bad: "Understood. I won't create the shared retry helper, and I've reverted my changes to \`config.ts\`. I moved the backoff loop directly into \`client.ts\` instead. I didn't add any new dependencies. The retry limit is still set to 3, and you can adjust it at the top of the file."
Good: "I've scrapped the shared retry helper and reverted \`config.ts\`, moving the dependency-free backoff loop inline into \`client.ts\`. \`MAX_RETRIES\` stays at 3 at the top of the file, so you can tune it in one place."

[Failed Test Diagnosis]
Bad: "I looked at the test failure in \`test_token_refresh\`. Good news: the production auth logic is actually fine. The problem is that the test fixture freezes \`Date.now()\` before the expiry window. I haven't edited the test yet. You can advance the fake timer by 61 seconds, or I can patch it for you."
Good: "Production auth is intact: \`test_token_refresh\` failed because its fixture freezes \`Date.now()\` inside the 60-second expiry window. I left the suite untouched, so advancing the fake timer past 60s resolves it whenever you want the patch applied."

[Tool Error Recovery]
Bad: "Sorry, \`rg\` failed with a permission error on the \`build/\` symlink. I switched to \`git grep\` instead to find all callers of \`parseHeader\`. Here are the 4 matching files. Note that \`git grep\` only scans tracked files, so untracked scratch files weren't checked."
Good: "\`rg\` hit a permission error on \`build/\`, so I switched to \`git grep\` and found the 4 tracked callers of \`parseHeader\` below; untracked files were skipped, leaving local drafts unchecked."

[Multi-File Summary]
Bad: "I have finished implementing the WebSocket heartbeat feature. As requested, I did not touch the reconnect logic. I added ping emission in \`server.go\`, added pong handling in \`client.go\`, and added unit tests in \`heartbeat_test.go\`. All unit tests pass. I didn't run the integration suite because Docker isn't running locally, so you'll want to run that in CI."
Good: "Leaving reconnect logic untouched, I wired WebSocket heartbeats across three files: ping emission in \`server.go\`, pong handling in \`client.go\`, and passing unit tests in \`heartbeat_test.go\`. Local Docker is stopped, so the integration suite stays unverified until CI runs."`;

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
 * Unified detector for any wire-only ephemeral tail block across OMP and standalone
 * harnesses (`<!--omp:io-pulse-->`, `<harness_io_kernel>`, `<harness_io_kernel_retry>`).
 */
export function isEphemeralKernelText(
  text: string | undefined | null,
  extraTags: readonly string[] = [],
): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  if (
    text.includes(PULSE_SENTINEL) ||
    text.includes(`<${KERNEL_TAG}>`) ||
    text.includes(`<${RETRY_TAG}>`)
  ) {
    return true;
  }
  for (const tag of extraTags) {
    if (tag && text.includes(`<${tag}>`)) return true;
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
