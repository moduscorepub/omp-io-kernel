# Unified IO-Kernel Behavioral Runtime & Wire Architecture Spec (`omp-io-kernel`)

## 1. Scope & Architecture

`omp-io-kernel` compiles one transport-agnostic behavioral runtime (`core/`) into three thin target adapters (`adapters/omp/`, `adapters/droid/`, `adapters/devin/`) while preserving frozen wire/cache plumbing (`src/wire-projection.ts`, `src/idle-fold.ts`, `src/telemetry.ts`).

### Supported Wire Providers (OMP Adapter)

1. **Anthropic Messages API / AWS Bedrock Gateways** (`anthropic`, `anthropic-messages`)
2. **OpenAI Responses / Codex / Chat Completions API** (`openai`, `openai-codex`, `openai-responses`, `openai-codex-responses`, `openai-completions`)

All other providers pass through `before_provider_request` untouched.

### Target Failure Modes Eliminated

1. Asking clarifying questions on terse workspace prompts without calling read/search/git tools first.
2. Performative mid-turn narration (prompt recaps, plan announcements, pre-tool status prose).
3. Abstract corporate-AI jargon replacing concrete artifacts (`file:line`, symbols, commands, exit codes).
4. Unsolicited status reports (`### Summary`, `### What Changed`, `### Next Steps`), bold pseudo-headers (`**Still open:**`, `Two things to note:`), bold-lead bullet walls, and speculative caveat essays.
5. Premature handoffs (`"you can run X next"`) and unverified code edits.

---

## 2. Shared Behavioral Core (`core/`, Zero Runtime Dependencies)

| Module | Responsibility |
| :--- | :--- |
| `core/contract.md` + `core/contract.ts` | Single source of truth (~590 est. tokens; strictly `<16 KiB` Devin auto-load cap) using concrete `Bad -> Good` contrast pairs plus mechanical bounce directives. |
| `core/prefetch.ts` | Fast (`<150 ms`) read-only local snapshot (`branch`, `git status --short`, `git diff --stat`, last 3 commits, complete or recent file list, `package.json` scripts) formatted as `<workspace-snapshot>` for post-Zone-1 injection. |
| `core/ledger.ts` | Session state machine tracking `literalUserGoal`, `dirtyFiles` (including OMP 19.4.8 `[path#HASH]` edit patch headers), normalized `(tool, args)` duplicate-failure hashes, benign fd-redirection stripping (`2>&1`, `>/dev/null`), masked verification-failure detection (`; echo exit=$?`), Droid pending-as-failure tracking, compaction `<goal-anchor>` serializer, and hard bounce caps (`MAX_BOUNCES_PER_TURN = 2`, `MAX_BOUNCES_PER_GATE = 1`). |
| `core/noise-slicer.ts` | Deterministic stdout/stderr trimmer preserving exit code, head lines, regex-extracted error/stack/assertion/`file:line` frames, and tail lines while spilling full output to `/tmp/omp-out-<id>.log`. |
| `core/de-slop.ts` | Deterministic Markdown-fence-aware detector for `UNSOLICITED_REPORT_HEADER` (including bold/colon pseudo-headers), `HANDOFF_OR_PERMISSION_CLOSER`, `PERFORMATIVE_NARRATION`, `CORPORATE_AI_JARGON`, `BOLD_BULLET_WALL` (`>= 2` bold-lead bullets on routine `<= 240`-word replies), plus `looksLikeClarifyingQuestion()`. |
| `core/verifier.ts` | Stateless fresh-context adversarial verifier with strict JSON schema (`additionalProperties: false`, zero `nullable`), seeing ONLY `(literalUserPrompt, gitDiff, rawVerificationOutput, proposedFinalReply)`. Falls back cleanly on `schema_enforcement_failed`, Bedrock HTTP 400, and `refusal`. |

---

## 3. Mandatory Anthropic Opus 5.6 / Sonnet 5.6 & Gateway Safety Invariants

1. **History Immutability Lock (`src/omp-extension.ts`, `adapters/omp/control-plane.ts`):**
   Opus 5.6 and Sonnet 5.6 keep thinking enabled and return HTTP 400 (`"bound to a different conversation"`) if any prior committed assistant message carrying `thinking` / `redacted_thinking` blocks is edited or stripped. `stripTrivialAnthropicPreamble` defaults to `false` and is hard-locked off for `isImmutableHistoryModel(modelId)` and `messageHasThinkingBlocks(msg)`. Output cleanliness is enforced strictly via a bounded non-mutating low-effort rewrite bounce.
2. **Strict-Output & Bedrock Resilience (`adapters/omp/control-plane.ts`, `core/verifier.ts`, `src/omp-extension.ts`):**
   `classifyStopReason()` explicitly handles `"schema_enforcement_failed"`, `"refusal"`, `"aborted"`, `"error"`, and Bedrock HTTP 400 responses in `message_end`, `agent_end`, and `core/verifier.ts` without crashing, stalling, or triggering bounce loops.
3. **Behavioral Gateway Capability Probing (`adapters/omp/probe-gateway.ts`):**
   Enterprise proxies fronting AWS Bedrock often return HTTP 200 while silently stripping mid-conversation `role: "system"` frames or rejecting per-message `output_config.effort`. `probe-gateway.ts` tests actual model behavior across three probes and writes `gateway-caps.json`:
   - If `supportsMidConversationSystem === false`: steering/snapshots/anchors are injected inside XML-fenced `<harness_steering>` blocks in Zone 4 (outside Zone 1 cache, automatically stripped by frozen `src/telemetry.ts`).
   - If `supportsPerMessageEffort === false`: top-level `output_config.effort` is held strictly constant at `fixedSessionEffort` (defeating Opus 5.6's silent `medium` default without mutating top-level effort mid-session and busting the prompt cache).

---

## 4. Three Target Adapters

| Target | Adapter Files | Enforcement Surface | Key Platform Quirks Handled |
| :--- | :--- | :--- | :--- |
| **`omp` (Gateway -> Bedrock or Direct)** | `adapters/omp/`, `src/omp-extension.ts`, `scripts/install.sh` | `before_agent_start`, `tool_call`, `tool_result`, `before_provider_request`, `assistant_message`, `message_end`, `agent_end` (`pi.sendMessage(..., { deliverAs: "nextTurn", triggerTurn: true })`) | Frozen `wire-projection.ts` / `idle-fold.ts` / `telemetry.ts`; Zone 1 placement before `<memories>`; Opus 5.6 immutability lock; gateway capability fallback. |
| **Factory Droid (Direct)** | `adapters/droid/`, `scripts/install-droid.ts` | Consolidated `hooks.json` (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SubagentStop`, `PreCompact`), `.factory/droids/verifier.md`, `AGENTS.md` | Warns on same-directory `settings.json` hook event replacement; tracks pending `Execute` hashes in `PreToolUse` because Droid omits `PostToolUse` on failed `Execute` calls; blocks via exit code `2` / `onFailure: "block"`; ignores user-aborted stops. |
| **Devin (Direct)** | `adapters/devin/`, `scripts/install-devin.ts` | Repo-root `AGENTS.md` (+ optional `~/.config/devin/AGENTS.md`) + standalone `.agents/skills/execution-rigor/SKILL.md` | Asserts `AGENTS.md` fits strictly under Devin's 16 KiB (`16,384` byte) auto-load cap; standalone `SKILL.md` needs no plugin manifest; pairs with Devin Review Auto-Fix. |

---

## 5. Frozen Four-Zone Wire Topology & Cache Plumbing

The three frozen modules (`src/wire-projection.ts`, `src/idle-fold.ts`, `src/telemetry.ts`) preserve byte-identical caching across all turns:

| Zone | Contents | Persisted? | Cache Treatment |
| :--- | :--- | :--- | :--- |
| **Zone 1 (Anchor 1 — Static)** | Base system prompt + `BEHAVIORAL_CONTRACT` (~590 est. tokens, inserted strictly before `<memories>`/`<project-context>`) + sorted tool schemas | Static config | Single shared long-TTL breakpoint (`1h` Anthropic on `system[last]` else `tools[last]`; immutable across session). |
| **Zone 2 (Anchor 2 — Epoch Seed)** | Optional Epoch $E_k$ 5-slot Capsule + retained tail | Immutable in $E_k$ | Pinned once per epoch rollover (`1h` Anthropic). |
| **Zone 3 (Anchor 3 — Stable Frontier)** | Append-only canonical history through `User_T` / `ToolResult_k` (plus TTL-expired cold-cache idle folding on Anthropic via `src/idle-fold.ts`) | Verbatim | Moving explicit `BP_STABLE` (`5m` Anthropic on final cacheable block; append-only OpenAI input). |
| **Zone 4 (Ephemeral Tail)** | Phase-aware `INBOUND_DIRECT_PULSE` or `OUTBOUND_PULSE` + `<workspace-snapshot>` / `<goal-anchor>` / `K_retry` (wire-only) | Never persisted | Strictly uncached; stripped automatically before next-turn prefix framing via `PULSE_SENTINEL`. |

---

## 6. Meta-Harness Evaluation & Package Layout

Offline mining (`scripts/mine-failures.ts`) and live Anthropic Opus 5.6 evolutionary evaluation (`scripts/meta-harness-eval.ts`, `evals/tasks.ts`: 8 train + 4 strictly held-out sandbox tasks) live strictly outside the enterprise install payload, with raw traces gitignored (`evals/runs/`, `evals/sandboxes/`, `evals/mined-*.json`).

```text
omp-io-kernel/
├── core/                  # Transport-agnostic behavioral runtime (zero external deps)
├── adapters/
│   ├── omp/               # Anthropic 2026 control plane & gateway capability probe
│   ├── droid/             # Factory Droid hook runner & hooks.json/verifier.md/AGENTS.md generator
│   └── devin/             # Devin AGENTS.md (<16 KiB) & .agents/skills/execution-rigor/SKILL.md generator
├── src/
│   ├── omp-extension.ts   # Native omp/19.4.8 ExtensionFactory + /io-kernel command
│   ├── protocol.ts        # Static contract bridge, Zone 4 pulses, anchored sentinels, retry builder
│   ├── linter.ts          # O(n) Markdown-safe prose linter + core/de-slop integration
│   ├── wire-projection.ts # FROZEN: 4-zone Anthropic & OpenAI wire patching + 4-BP/TTL guard
│   ├── idle-fold.ts       # FROZEN: TTL-aware Anthropic cold-cache idle folding
│   ├── telemetry.ts       # FROZEN: Multi-provider usage math & append-only byte-frame diff
│   ├── stream-gate.ts     # Standalone SDK export
│   └── epoch.ts           # Standalone SDK export
├── scripts/               # Installers (omp/droid/devin), offline miner, Meta-Harness eval runner
├── evals/                 # Sanitized 12-task benchmark + held-out eyeball-report.md (raw runs gitignored)
└── tests/                 # 64 tests across 9 files + 2,000-iter randomized wire & immutability fuzzing
```
