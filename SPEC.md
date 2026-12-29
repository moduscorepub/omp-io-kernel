# Unified IO-Kernel Architecture Spec (`omp-io-kernel`)

## 1. Scope & Supported Providers

`omp-io-kernel` merges the I/O Compilation Protocol, Split-Tier Tail-Pinned Ephemeral Wire Injection, Sawtooth Epoch Compaction, Prefix-Mutation Telemetry, Deterministic Markdown Prose Linting, Non-Blocking Stream Gating, and native `omp/19.4.8` extension integration into one zero-dependency TypeScript package.

Supported provider families (strictly two; Gemini is excluded from types, wire patching, telemetry, and epoch compaction):

1. **Anthropic Messages API** (`anthropic`, `anthropic-messages`)
2. **OpenAI Responses / Codex / Chat Completions API** (`openai`, `openai-codex`, `openai-responses`, `openai-codex-responses`, `openai-completions`)

All other providers pass through `before_provider_request` untouched.

---

## 2. System Topology (Four Wire Zones & Three Cache Anchors)

Every outbound LLM call inside an active epoch $E_k$ is assembled into four ordered zones:

| Zone | Contents | Persisted? | Cache Treatment |
| :--- | :--- | :--- | :--- |
| **Zone 1 (Anchor 1 — Static)** | Base system prompt + Tier 0 Static IO-Kernel (`§1`, `§1B`, `§2`, `§3`, ~900 tokens) + sorted tool schemas | Static config | Single shared long-TTL breakpoint (`1h` Anthropic on `tools[last]` when tools exist else `system[last]`; `12h` / `24h` OpenAI developer/prompt-cache key). Never mutates mid-session. |
| **Zone 2 (Anchor 2 — Epoch Seed)** | Frozen Epoch $E_k$ 5-slot Capsule + ack + clean retained tail (stripped of provider-signed thinking blocks) | Yes (immutable in $E_k$) | Pinned once per epoch rollover (`1h` Anthropic; `30m` OpenAI). Guarantees fallback cache hit if a dense turn exceeds Anthropic's 20-block lookback window. |
| **Zone 3 (Anchor 3 — Stable Frontier)** | Append-only canonical history of $E_k$ through current `User_T` or `ToolResult_k` | Yes (verbatim) | Moving explicit breakpoint (`5m` Anthropic on last non-thinking block before Zone 4; append-only OpenAI prefix). All historical bare-string user messages are normalized to block arrays on Anthropic to prevent Turn $T \to T+1$ shape drift. |
| **Zone 4 (Ephemeral Tail)** | Phase-aware recency pulse (`INBOUND_DIRECT_PULSE` or `OUTBOUND_PULSE`) + optional one-turn `K_retry` | No (wire-only) | Strictly uncached (no `cache_control`), tagged with `PULSE_SENTINEL` (`<!--omp:io-pulse-->`). Stripped automatically on the next turn because it never enters `SessionManager` or `CanonicalStore`. |

---

## 3. Resolution Matrix for All 9 Cross-Document Seams & Defects

| # | Seam / Defect | Resolution in `omp-io-kernel` | Module(s) |
| :--- | :--- | :--- | :--- |
| **1** | Divergent sentinel vocabularies (`<!--omp:io-pulse-->` vs `<harness_io_kernel>` / `<harness_io_kernel_retry>`) | Unified `PULSE_SENTINEL`, `KERNEL_TAG`, and `RETRY_TAG` constants plus shared `isEphemeralText()` / `stripEphemeralBlock()` helpers used identically by wire projection, stream retry, and telemetry. | `protocol.ts`, `wire-projection.ts`, `telemetry.ts` |
| **2** | Dead Gemini branch + OpenAI inclusive-token double-counting + `after_provider_response` usage mismatch | Removed Gemini completely. Fixed `normalizeUsage()` so Anthropic sums exclusive buckets (`read + creation + input`), OpenAI derives uncached by subtraction (`max(0, total - read - creation)`), and OMP's normalized `AssistantMessage.usage` (`input`, `cacheRead`, `cacheWrite`) is read on `message_end` while `after_provider_response` tracks HTTP status/headers/requestId. | `telemetry.ts`, `omp-extension.ts` |
| **3** | `CacheTelemetryProbe` omitted `"gemini"` (now intentionally removed) and misclassified OpenAI trailing ephemeral `developer` messages pushed on tool returns as `PREFIX_MUTATION` | `Provider = "anthropic" \| "openai"`. `buildPrefixFrame()` strips trailing ephemeral blocks inside `messages[last]` **and** trailing standalone ephemeral `developer` messages/items tagged with any registered sentinel before byte-framing. | `telemetry.ts`, `wire-projection.ts` |
| **4** | Bare-string `User_T` converted to a 2-block array on Turn $T$ reverted to a bare string on Turn $T+1$ (content-shape drift) | `patchAnthropicPayload()` normalizes **every** bare-string `user` message across `messages[0..last]` into `[{ type: "text", text }]` identically on every turn, guaranteeing byte-identical prefix serialization across turns. `patchOpenAIPayload()` applies the same uniform array normalization to `messages` / `input` user entries. | `wire-projection.ts` |
| **5** | Zero-tool turns (`last.role === "user"`) only injected `INBOUND_PULSE`, leaving direct non-tool answers without `OUTBOUND_PULSE` | `detectPhase()` distinguishes `"user_turn"` vs `"tool_return"` vs `"skip"`. On `"user_turn"`, Zone 4 injects `INBOUND_DIRECT_PULSE` (~56 tokens): enforces §1–§1B before tool calls **and** §2–§3 if replying directly without tools. On `"tool_return"`, Zone 4 injects focused `OUTBOUND_PULSE` (~44 tokens). | `protocol.ts`, `wire-projection.ts` |
| **6** | Anthropic 4-breakpoint ceiling exhausted by placing separate breakpoints on `system` + `tools` + `Anchor 2` + `Anchor 3`, leaving 0 slots for mid-turn >20-block lookback guard and risking TTL order violation (`1h` after `5m`) | `patchAnthropicPayload()` and `projectEpochTurnAnthropic()` share **1 static Anchor 1 breakpoint** (on `tools[last]` if tools exist, else `system[last]`), leaving 3 slots for `Anchor 2` (optional epoch seed), `Anchor 3` (`BP_STABLE`), and 1 spare mid-turn lookback anchor when a turn exceeds 18 blocks. `enforceAnthropicTtlOrder()` guarantees `1h` never appears after `5m` and never places `cache_control` on `thinking` / `redacted_thinking` blocks. | `wire-projection.ts`, `epoch.ts` |
| **7** | Split linter logic between Doc 6 (`prose-linter.ts`) and Doc 7 (`outboundLinter.ts`) | Merged into one `src/linter.ts`: single-pass O(n) Markdown line scanner + `Intl.Segmenter("en", { granularity: "sentence" })` with abbreviation merge + O(n) paren depth stack (`nested_parenthetical`, `mid_clause_parenthetical`, `mid_clause_dash_pair`, `stacked_interruptions`) + `subject_reset_run` + `CAUSAL_GLUE_RE` exemption on `short_sentence_run` and `low_avg_sentence_length` + `buildRetryKernel()`. | `linter.ts` |
| **8** | Doc 6 `FENCE_RE` toggled `inFence` without matching fence char/length, and `stacked_interruptions` suppressed duplicates per paragraph instead of per sentence | Fence tracker records `{ char: "`" \| "~", len: number }` and only closes on a matching char of length $\ge$ opening length with no info string. `stacked_interruptions` tracks violations per sentence (`sentenceHadCenterEmbed`). | `linter.ts` |
| **9** | Doc 7 `streamGate.ts` cleared the preamble gate early on `# Heading\n` (zero prose extracted) and re-ran `checkPreamblePrefix` on every delta in `buffered-retry` mode | `inspectStreamingPrefix()` returns `"pending" \| "clean" \| "violation"` — staying `"pending"` while only non-prose lines (headings, blank lines, open fences) have streamed, and running the check **once** per attempt once real prose crosses `preambleBufferChars` or hits a real sentence terminator. | `linter.ts`, `stream-gate.ts` |

---

## 4. Exact OMP 19.4.8 Runtime Grounding

Verified against `omp` (`omp/19.4.8`), `@oh-my-pi/pi-coding-agent`, and `~/.omp/agent/config.yml`:

- **Tier 0 Injection:** `~/.omp/agent/config.yml` disables `agents-md` and `native` discovery providers, so `omp-extension.ts` injects the 100% static, immutable `STATIC_IO_KERNEL` via `before_agent_start` (idempotent check so it is never duplicated and never mutates across turns, preserving Zone 1 prefix caching). `STATIC_IO_KERNEL` is also exported for standalone `AGENTS.md` setups.
- **Provider Request Hook:** `omp/19.4.8` awaits `before_provider_request` and honors the returned replacement payload across Anthropic Messages, OpenAI Responses, OpenAI Codex Responses, and OpenAI Chat Completions.
- **Provider Cache-Physics Asymmetry (Measured Live):**
  - **Anthropic:** Explicit `cache_control` (`BP_STABLE`, preserving incoming `1h` retention TTL) places a hard cache cut strictly before Zone 4, so per-turn Zone 4 pulses incur **0 tokens of prefix invalidation** across multi-turn sessions (`98.99%` live reuse). `buildPrefixFrame` excludes Anthropic's volatile `system[0]` billing header (`x-anthropic-billing-header:`) while byte-checking `system[1..N]`, `tools`, and `messages`.
  - **OpenAI / Codex:** Automatic implicit prefix caching lacks a pre-tail `cache_control` breakpoint and chains `input` server-side via `previous_response_id`. Injecting ephemeral Zone 4 pulses on every turn bakes Zone 4 into Turn $T$'s cached chain and causes a ~12.5 pp warm-cache drop when Turn $T+1$ replays clean history. Therefore `omp-extension.ts` defaults to `openaiPulseMode: "retry-only"` on OpenAI (Tier 0 static kernel in Zone 1 + 100% append-only `input` on clean turns + closed-loop Zone 4 `K_retry` injection strictly on lint drift), while `buildPrefixFrame` verifies static `instructions` + `tools` across `previous_response_id` incremental deltas.
- **Provider Response vs. Usage Hooks:** `after_provider_response` fires on HTTP headers (`status`, `headers`, `requestId`) before stream consumption; normalized token/cache usage (`Usage: { input, output, cacheRead, cacheWrite, totalTokens, cttl, cost }`) arrives on `message_end` (`event.message.role === "assistant"`). `CacheTelemetryProbe` exposes a split `observeRequest()` → `recordUsage()` flow specifically for this two-event lifecycle, alongside a combined `wrap()` method for standalone callers.
- **Compaction Hooks:** `session.compacting` injects the 5-slot Strip-to-Zero Epoch Capsule schema (`STANDING_CONSTRAINTS`, `CODEBASE_STATE`, `DECISIONS_AND_RATIONALE`, `ACTIVE_WORK_QUEUE`, `ARTIFACT_INDEX`); `session_compact`, `session_start`, `session_switch`, and `session_branch` call `probe.markCompactionEpoch()` so intentional resets are never flagged as prefix drift.

---

## 5. Break-Even Compaction Math

Inside Epoch $E_k$, rolling over from high watermark $W_{\text{high}}$ to post-compaction watermark $W_{\text{low}}$ via a warm cache-forked summary call saves spend whenever post-compaction runway $N$ satisfies:

$$N_{\min} > \frac{w \cdot W_{\text{low}} + r \cdot W_{\text{high}} + \rho_{\text{out}} \cdot O_{\text{cap}}}{r \cdot (W_{\text{high}} - W_{\text{low}})}$$

where $r$ is the cache-read multiplier ($0.10$ Anthropic; $0.10\text{–}0.25$ OpenAI), $w$ is the cache-write multiplier ($1.25$ Anthropic 5m; $2.0$ Anthropic 1h; $1.0\text{–}2.5$ OpenAI), $O_{\text{cap}}$ is optional capsule output tokens (default $0$ for pure input-only break-even, matching Doc 5's $N_{\min} \approx 2.5$ turns at $W_{\text{high}}=120\text{k}, W_{\text{low}}=12\text{k}, r=0.1, w=1.25$), and $\rho_{\text{out}}$ is output-to-input price ratio (e.g., $5.0$).

---

## 6. Package Layout

```text
omp-io-kernel/
├── SPEC.md
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts            # Public barrel exports
│   ├── protocol.ts         # Tier 0 Static IO-Kernel, unified sentinels, pulses, retry builder, sanitizer
│   ├── linter.ts           # Merged O(n) Markdown-safe prose linter + 3-state streaming prefix gate
│   ├── stream-gate.ts      # Non-blocking runLintedTurn orchestrator (tool bypass + early abort + K_retry)
│   ├── wire-projection.ts  # Anthropic & OpenAI 4-zone wire patching, shape normalization, 4-BP & TTL guard
│   ├── telemetry.ts        # CacheTelemetryProbe (Anthropic/OpenAI/OMP usage + append-only byte-frame diff)
│   ├── epoch.ts            # Sawtooth EpochStore, ingress pruning, cache-forked compaction, 3-anchor + lookback
│   └── omp-extension.ts    # Native omp/19.4.8 ExtensionFactory + /io-kernel command
└── tests/
    ├── linter.test.ts          # All benchmark passages + fence/paren/causal/streaming edge cases
    ├── stream-gate.test.ts     # Tool bypass, # Heading\n bug regression, single-check guard, cache-safe retry
    ├── wire-projection.test.ts # Anthropic 4-BP/TTL/shape invariance, OpenAI Responses+Chat, zero-tool pulse
    ├── telemetry.test.ts       # Multi-provider math (zero double-counting), exact byte-offset mutation, SSE merge
    ├── epoch.test.ts           # Break-even math, ingress pruning, idle-TTL trigger, cache-fork, lookback anchor
    └── omp-extension.test.ts   # End-to-end OMP lifecycle round-trip across Anthropic & OpenAI multi-turn loops
```
