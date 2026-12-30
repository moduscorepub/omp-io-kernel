# omp-io-kernel

`omp-io-kernel` is a TypeScript behavioral runtime and adapter package with zero external runtime dependencies. It enforces direct execution and plain reporting across `omp` (tested on `omp/19.4.8`), Factory Droid, and Devin from one shared core.

## Problems it targets

The runtime blocks five recurring model habits:

- Asking clarifying questions on short repository tasks before reading any files or running git checks.
- Emitting plan narration or prompt recaps before calling tools.
- Using vague corporate wording instead of exact `file:line` paths, symbol names, commands, and exit codes.
- Wrapping routine replies in status headers, bold bullet lists, or unsolicited caveat essays.
- Handing verification back to the user after modifying code.

## Shared core architecture

All three tool adapters compile from `core/`:

- `core/contract.md` and `core/contract.ts` hold the single static behavioral rule set (about 590 estimated tokens) with concrete bad and good contrast pairs.
- `core/prefetch.ts` collects a local git and file snapshot in under 150 ms so the model sees branch state, dirty files, recent commits, file lists, and `package.json` scripts before its first token.
- `core/ledger.ts` tracks the literal user goal, modified files, tool call counts, normalized hashes of failed commands, verification status, and a hard cap of two automatic bounces per turn.
- `core/noise-slicer.ts` trims large stdout and stderr logs while keeping exit codes, head lines, extracted error or stack frames, and tail lines, and writes the full output to `/tmp/omp-out-<id>.log`.
- `core/de-slop.ts` detects unsolicited report headers, bold section labels, premature handoff closers, narration openers, corporate buzzword clusters, and bold bullet lists outside code fences.
- `core/verifier.ts` runs a fresh stateless check over only the literal user prompt, `git diff`, raw verification output, and proposed final reply, with fallback parsing if strict schema enforcement fails or a gateway returns HTTP 400.

## Safety guarantees for Anthropic Claude 5.6 and gateways

The `omp` adapter (`adapters/omp/` and `src/omp-extension.ts`) keeps prompt caching intact while protecting newer Anthropic models and gateway setups:

- History immutability lock prevents any hook from editing or deleting blocks inside committed assistant messages on Claude Opus 5.6 or Sonnet 5.6 or on any message containing `thinking` or `redacted_thinking` blocks.
- Strict output resilience handles `schema_enforcement_failed`, `refusal`, `aborted`, `error`, and Bedrock HTTP 400 responses without stalling or triggering retry loops.
- `adapters/omp/probe-gateway.ts` runs three behavioral checks against an internal gateway or AWS Bedrock endpoint to detect whether later `role: "system"` messages survive, whether request level `output_config.effort` passes through, and whether per message `output_config.effort` is supported.
- When a gateway strips later `role: "system"` messages, the adapter delivers steering inside XML fenced user turns after the static cache boundary. When per message effort is rejected, it holds a fixed session effort instead of changing effort mid session.
- Frozen wire plumbing in `src/wire-projection.ts`, `src/idle-fold.ts`, and `src/telemetry.ts` continues to protect Anthropic four breakpoint caching, cold cache idle folding, and append only OpenAI Codex prefix caching.

## Requirements

- Bun (tested on Bun 1.3.14)
- `omp` CLI (tested on `omp/19.4.8`) when installing the `omp` adapter

No npm package installation is needed to run the extension, the adapters, or the test suite.

## Install for omp

Clone the repository and run the installer:

```sh
git clone https://github.com/moduscorepub/omp-io-kernel.git
cd omp-io-kernel
./scripts/install.sh
```

The script writes `~/.omp/agent/extensions/io-kernel.ts` pointing to your clone and registers it in `~/.omp/agent/config.yml`. Run `/io-kernel status` inside `omp` to verify that it loaded.

To load the extension for a single run without installing it, pass `-e`:

```sh
omp -e /path/to/omp-io-kernel/src/omp-extension.ts
```

To probe an enterprise gateway or AWS Bedrock endpoint and save `~/.omp/agent/io-kernel-gateway-caps.json`, run:

```sh
bun run adapters/omp/probe-gateway.ts --url https://your-gateway/v1/messages --model claude-opus-5-6
```

## Install for Factory Droid

Generate consolidated `hooks.json`, `.factory/droids/verifier.md`, and `AGENTS.md` from `core/`:

```sh
bun run scripts/install-droid.ts --project /path/to/your-repo
```

Pass `--user` instead of `--project` to install into `~/.factory`. Because Factory Droid replaces a `settings.json` hook event whenever `hooks.json` defines that same event in the same directory, the installer checks `settings.json` and prints a warning for any overlapping event. Because Factory Droid does not run `PostToolUse` when an `Execute` command fails, `adapters/droid/hook-runner.ts` tracks pending commands from `PreToolUse` and blocks repeated identical failures with exit code 2.

## Install for Devin

Generate a repository root `AGENTS.md` (verified under Devin's 16 KiB load limit) and the standalone skill at `.agents/skills/execution-rigor/SKILL.md`:

```sh
bun run scripts/install-devin.ts --project /path/to/your-repo
```

Pass `--global` to also write `~/.config/devin/AGENTS.md`. See `adapters/devin/README.md` for Devin Review Auto-Fix setup notes.

## Commands inside omp

Once loaded, `/io-kernel` provides these subcommands:

- `/io-kernel status` shows the active mode, gateway capabilities, bounce count, idle fold savings, cache hit rate, last HTTP status, and last lint result.
- `/io-kernel on` enables the extension for the current session.
- `/io-kernel off` disables the extension for the current session.
- `/io-kernel nudge` enables prose checks and queues a single turn correction note on drift.
- `/io-kernel observe` runs prose checks and logs findings without queuing correction notes.
- `/io-kernel lint-off` disables prose checks while keeping cache protection active.
- `/io-kernel reset` clears pending notes, drops any active idle fold, resets the session ledger, and starts a new telemetry epoch.

## Tests and local evaluation tools

Run the unit, core, adapter, and lifecycle test suite:

```sh
bun test
```

Run the local offline failure miner over `~/.omp/agent/sessions/` (read-only, zero API calls, writes only to gitignored `evals/`):

```sh
bun run scripts/mine-failures.ts
```

Run the sandbox evaluation runner against live `omp` and build a raw side-by-side comparison report:

```sh
bun run scripts/meta-harness-eval.ts --gen gen_00 --arm baseline --split heldout
bun run scripts/meta-harness-eval.ts --gen gen_champ --arm io-kernel --split heldout
bun run scripts/meta-harness-eval.ts --eyeball --baseline evals/runs/gen_00/baseline --champion evals/runs/gen_champ/io-kernel --out evals/eyeball-report.md --split heldout
```

## Repository layout

- `core/` holds the shared behavioral contract, workspace prefetcher, session ledger, noise slicer, Claude-ism detector, and fresh verifier.
- `adapters/omp/` holds the Anthropic 2026 control plane, gateway capability fallback logic, and `probe-gateway.ts`.
- `adapters/droid/` holds the Factory Droid hook runner and generator for `hooks.json`, `verifier.md`, and `AGENTS.md`.
- `adapters/devin/` holds the Devin generator for `AGENTS.md` and `.agents/skills/execution-rigor/SKILL.md`.
- `src/` holds the `omp` extension entrypoint (`omp-extension.ts`), protocol definitions, prose linter, and frozen wire cache plumbing (`wire-projection.ts`, `idle-fold.ts`, `telemetry.ts`).
- `scripts/` holds the installers (`install.sh`, `install-droid.ts`, `install-devin.ts`) plus offline mining and evaluation runners kept out of the install payload.
- `tests/` holds 64 automated tests across 9 files covering core modules, adapters, safety invariants, wire projection, idle folding, telemetry, and `omp` lifecycle integration.
- `SPEC.md` documents the wire zones, safety invariants, and cross-adapter architecture.

## License

This project uses the MIT license. See `LICENSE` for the full text.
