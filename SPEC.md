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
| **Zone 1 (Anchor 1 — Static)** | Base system prompt + Tier 0 Static IO-Kernel (`§1`, `§1B`, `§2`, `§3`, ~1,070 est. tokens, inserted strictly before `<memories>`/`<project-context>`) + sorted tool schemas | Static config | Single shared long-TTL breakpoint (`1h` Anthropic on `system[last]` when cacheable `system` blocks exist else `tools[last]`, per Anthropic `tools -> system -> messages` prefix order; `12h` / `24h` OpenAI developer/prompt-cache key). Never mutates mid-session. |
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
| **6** | Anthropic 4-breakpoint ceiling exhausted by placing separate breakpoints on `system` + `tools` + `Anchor 2` + `Anchor 3`, leaving 0 slots for mid-turn >20-block lookback guard and risking TTL order violation (`1h` after `5m`) | `patchAnthropicPayload()` and `projectEpochTurnAnthropic()` share **1 static Anchor 1 breakpoint** (on the last cacheable `system` block if present, else `tools[last]`), leaving 3 slots for `Anchor 2` (optional epoch seed), `Anchor 3` (`BP_STABLE`), and 1 spare mid-turn lookback anchor when a turn exceeds 18 blocks. `enforceAnthropicTtlOrder()` guarantees `1h` never appears after `5m` and never places `cache_control` on non-cacheable or empty blocks. | `wire-projection.ts`, `epoch.ts` |
| **7** | Split linter logic between Doc 6 (`prose-linter.ts`) and Doc 7 (`outboundLinter.ts`) | Merged into one `src/linter.ts`: single-pass O(n) Markdown line scanner + `Intl.Segmenter("en", { granularity: "sentence" })` with abbreviation merge + O(n) paren depth stack (`nested_parenthetical`, `mid_clause_parenthetical`, `mid_clause_dash_pair`, `stacked_interruptions`) + `subject_reset_run` + `CAUSAL_GLUE_RE` exemption on `short_sentence_run` and `low_avg_sentence_length` + `buildRetryKernel()`. | `linter.ts` |
| **8** | Doc 6 `FENCE_RE` toggled `inFence` without matching fence char/length, and `stacked_interruptions` suppressed duplicates per paragraph instead of per sentence | Fence tracker records `{ char: "`" \| "~", len: number }` and only closes on a matching char of length $\ge$ opening length with no info string. `stacked_interruptions` tracks violations per sentence (`sentenceHadCenterEmbed`). | `linter.ts` |
| **9** | Doc 7 `streamGate.ts` cleared the preamble gate early on `# Heading\n` (zero prose extracted) and re-ran `checkPreamblePrefix` on every delta in `buffered-retry` mode | `inspectStreamingPrefix()` returns `"pending" \| "clean" \| "violation"` — staying `"pending"` while only non-prose lines (headings, blank lines, open fences) have streamed, and running the check **once** per attempt once real prose crosses `preambleBufferChars` or hits a real sentence terminator. | `linter.ts`, `stream-gate.ts` |

---

## 4. Exact OMP 19.4.8 Runtime Grounding

Verified against `omp` (`omp/19.4.8`), `@oh-my-pi/pi-coding-agent`, and `~/.omp/agent/config.yml`:

- **Tier 0 Injection:** `~/.omp/agent/config.yml` disables `agents-md` and `native` discovery providers, so `omp-extension.ts` injects the 100% static, immutable `STATIC_IO_KERNEL` (~1,070 est. tokens) via `before_agent_start` strictly **before** OMP's dynamic `<memories>` / `<project-context>` blocks (matching OMP's `Cs()` static system breakpoint placement, with an idempotent guard so it is never duplicated or mutated across turns).
- **Provider Request Hook & Cold-Cache Idle Fold:** `omp/19.4.8` awaits `before_provider_request` and honors the returned replacement payload across Anthropic Messages, OpenAI Responses, OpenAI Codex Responses, and OpenAI Chat Completions. On Anthropic, `AnthropicIdleFolder` (`src/idle-fold.ts`) infers active cache TTL (`5m` vs `1h`) directly from incoming breakpoints, never folds while warm, and folds older bulky `tool_result` + expired `thinking` blocks only after cache expiry while persisting a lightweight `(cutoffIndex, rawPrefixHash)` marker so warm follow-ups (including across `omp -c`/`omp -r` restarts) replay byte-identical prefixes.
- **Provider Cache-Physics Asymmetry (Measured Live):**
  - **Anthropic:** Explicit `cache_control` (`BP_STABLE`, pinned on the last cacheable block skipping `thinking`, `redacted_thinking`, `fallback`, `tool_addition`, `tool_removal`, and empty `text`, while respecting zero-breakpoint `dropCacheControl` retries) places a hard cache cut strictly before Zone 4, so per-turn Zone 4 pulses incur **0 tokens of prefix invalidation**. `buildPrefixFrame` excludes Anthropic's volatile `system[0]` billing header (`x-anthropic-billing-header:`) and static `cache_control` markers while byte-checking `system[1..N]`, `tools`, and `messages`. `assistant_message` strips unambiguous punctuation-delimited fillers strictly on Anthropic non-tool replies before `SessionManager` commit.
  - **OpenAI / Codex:** Automatic implicit prefix caching lacks a pre-tail `cache_control` breakpoint and chains `input` server-side via `previous_response_id`. Injecting ephemeral Zone 4 pulses on every turn bakes Zone 4 into Turn $T$'s cached chain and causes a warm-cache drop when Turn $T+1$ replays clean history. Therefore `omp-extension.ts` defaults to `openaiPulseMode: "retry-only"` on OpenAI (Tier 0 static kernel in Zone 1 + 100% append-only `input` on clean turns + closed-loop Zone 4 `K_retry` injection strictly on lint drift), while `buildPrefixFrame` verifies static `instructions` + `tools` across `previous_response_id` incremental deltas and retains `prevFullFrame` for full resends after chain expiry.
- **Provider Response vs. Usage Hooks:** `after_provider_response` fires on HTTP headers (`status`, `headers`, `requestId`) before stream consumption; normalized token/cache usage (`Usage: { input, output, cacheRead, cacheWrite, totalTokens, cttl, cost }`) arrives on `message_end` (`event.message.role === "assistant"`). Aborted/errored/zero-token assistant messages are discarded via `probe.discardPending()`, and mid-session provider switches automatically advance the telemetry epoch.
- **Compaction Hooks & Standalone SDK Modules:** `session.compacting` injects the 5-slot Strip-to-Zero Epoch Capsule schema on OMP's LLM-summary compaction fallback; `session_compact`, `session_start`, `session_switch`, and `session_branch` call `probe.markCompactionEpoch()`. `src/epoch.ts` and `src/stream-gate.ts` remain standalone library exports (`omp-io-kernel/epoch`, `omp-io-kernel/stream-gate`) and are intentionally unwired in `omp-extension.ts` because OMP natively owns compaction/artifact spilling and exposes no pre-TUI SSE delta hook.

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
│   ├── protocol.ts         # Tier 0 Static IO-Kernel (~1,070 tok), anchored sentinels, pulses, retry builder
│   ├── linter.ts           # Merged O(n) Markdown-safe prose linter + 3-state streaming prefix gate
│   ├── wire-projection.ts  # Anthropic & OpenAI 4-zone wire patching, shape normalization, 4-BP & TTL guard
│   ├── telemetry.ts        # CacheTelemetryProbe (Anthropic/OpenAI/OMP usage + append-only byte-frame diff)
│   ├── idle-fold.ts        # TTL-aware Anthropic cold-cache idle folder with sticky persisted prefix hash
│   ├── omp-extension.ts    # Native omp/19.4.8 ExtensionFactory + /io-kernel command
│   ├── stream-gate.ts      # Standalone SDK export (unwired in omp-extension.ts)
│   └── epoch.ts            # Standalone SDK export (unwired in omp-extension.ts)
├── scripts/
│   ├── install.sh                 # Portable ~/.omp/agent extension wrapper + config.yml installer
│   ├── audit-session-telemetry.ts # Read-only $0 offline corpus telemetry & kill-test auditor
│   ├── bench-micro.ts             # Reproducible local CPU microbenchmarks
│   └── bench-live-ab.ts           # Controlled multi-turn live A/B benchmark harness
└── tests/
    ├── linter.test.ts          # Benchmark passages + fence/paren/causal/FP/streaming edge cases
    ├── stream-gate.test.ts     # Standalone stream-gate unit tests
    ├── wire-projection.test.ts # Anthropic 4-BP/TTL/mixed-block/zero-cache/prompt-safety, OpenAI Responses+Chat
    ├── telemetry.test.ts       # Multi-provider math, byte-offset diff, static BP/chain/switch/abort handling
    ├── idle-fold.test.ts       # TTL inference, warm guard, cold fold, sticky replay, restart persistence
    ├── epoch.test.ts           # Standalone epoch SDK unit tests
    └── omp-extension.test.ts   # End-to-end OMP lifecycle round-trip across Anthropic & OpenAI multi-turn loops
```
