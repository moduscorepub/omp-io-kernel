# omp-io-kernel

`omp-io-kernel` is a TypeScript extension and library for `omp` (tested on `omp/19.4.8`) with no external runtime dependencies. It supports Anthropic Messages and OpenAI Responses or Chat Completions sessions. All other providers pass through without changes.

## What it does

- Inserts a compact static input and output rule set (about 1,070 tokens) into the system prompt before dynamic `<memories>` or `<project-context>` blocks so Anthropic caches it on every turn.
- Normalizes bare string user messages on Anthropic into text block arrays so message shapes do not drift from turn to turn.
- Pins the Anthropic cache breakpoint on the final cacheable block (including trailing `tool_result` and `image` blocks), skips non-cacheable or empty blocks, limits breakpoints to four, and respects zero-cache retry payloads.
- Folds bulky older `tool_result` payloads and expired older `thinking` blocks on Anthropic strictly after the active cache retention window (5 minutes or 1 hour, inferred from payload breakpoints) has expired, and persists a compact hash marker so warm follow-up turns replay identical prefix bytes without touching local session history.
- Defaults OpenAI and Codex sessions to a retry mode that keeps the input array append only on clean turns so automatic prefix caching stays intact.
- Checks completed assistant replies for filler openings, mid sentence interruptions, or strings of choppy short sentences, and adds a one turn correction note on the next turn when drift appears.
- Strips trivial punctuation delimited opening fillers (e.g., `Understood. `) on Anthropic non tool replies before session commit so bad openings do not repeat in later turns.
- Skips prose checks whenever an assistant reply contains tool calls.
- Tracks prompt cache hit rates, ignores aborted or errored turns, resets epochs on provider switches, and reports the exact byte offset if a request prefix changes unexpectedly.
- Supplies a five section summary format when `omp` runs its fallback compaction pass.

## Requirements

- Bun (tested on Bun 1.3.14)
- `omp` CLI (tested on `omp/19.4.8`)

No package installation is required to run the extension or the test suite.

## Install on a machine

Clone the repository and run the install script:

```sh
git clone https://github.com/moduscorepub/omp-io-kernel.git
cd omp-io-kernel
./scripts/install.sh
```

The script writes `~/.omp/agent/extensions/io-kernel.ts` pointing to your local clone and adds that path to `~/.omp/agent/config.yml`. Start `omp` and run `/io-kernel status` to confirm that the extension loaded.

If you use OpenAI Codex and keep `textVerbosity: high` in `~/.omp/agent/config.yml`, consider lowering it to `medium` or `low` so it does not push against the concise reply rules.

To keep `config.yml` unchanged and edit it yourself, pass `--no-config`:

```sh
./scripts/install.sh --no-config
```

To remove the wrapper file and its `config.yml` entry, run:

```sh
./scripts/install.sh --uninstall
```

## Use without installing

You can load the extension for a single `omp` run by passing `-e`:

```sh
omp -e /path/to/omp-io-kernel/src/omp-extension.ts
```

## Commands inside OMP

Once loaded, the extension registers the `/io-kernel` command with these subcommands:

- `/io-kernel status` shows the active mode, idle fold savings, cache hit telemetry, last HTTP status, and last prose check result.
- `/io-kernel on` enables the extension for the current session.
- `/io-kernel off` disables the extension for the current session.
- `/io-kernel nudge` enables prose checking and queues a one turn correction note on drift.
- `/io-kernel observe` runs prose checks and logs findings without queuing correction notes.
- `/io-kernel lint-off` disables prose checks while keeping prompt cache protection active.
- `/io-kernel reset` clears pending notes, drops any active idle fold, and starts a new telemetry epoch.

## Diagnostic trace log

Set `OMP_IO_KERNEL_TRACE_FILE` to a file path if you want a JSON Lines log of every hook event and telemetry record:

```sh
OMP_IO_KERNEL_TRACE_FILE=/tmp/io-kernel-trace.jsonl omp
```

## Tests, offline audit, and benchmarks

Run the unit and lifecycle test suite:

```sh
bun test
```

Run the read only offline session telemetry audit over `~/.omp/agent/sessions/` (emits aggregate statistics only and makes zero API calls):

```sh
bun run scripts/audit-session-telemetry.ts
```

Run the local microbenchmarks:

```sh
bun run scripts/bench-micro.ts
```

Run the live A/B benchmark against `omp` (requires configured provider credentials):

```sh
bun run scripts/bench-live-ab.ts
```

## Repository layout

- `src/protocol.ts` holds the compact static rule set, per turn pulse templates, anchored marker detectors, and retry message builder.
- `src/linter.ts` implements the Markdown prose linter and streaming prefix check.
- `src/wire-projection.ts` patches Anthropic and OpenAI payloads while preserving cache anchors and user prompts.
- `src/telemetry.ts` normalizes provider usage fields and compares prompt prefixes byte by byte.
- `src/idle-fold.ts` implements TTL aware cold cache idle folding for Anthropic with sticky persisted prefix hashing.
- `src/omp-extension.ts` connects the live modules to `omp` lifecycle hooks and `/io-kernel`.
- `src/epoch.ts` and `src/stream-gate.ts` are standalone library exports kept for custom harnesses and are not wired into `src/omp-extension.ts`.
- `scripts/install.sh` installs or uninstalls the extension wrapper for `omp`.
- `scripts/audit-session-telemetry.ts` computes aggregate prompt cache, idle cliff, reuse, and linter statistics from local session logs.
- `tests/` contains 52 tests covering every module and the `omp` extension lifecycle.
- `SPEC.md` documents the wire architecture and defect resolution notes.

## License

This project uses the MIT license. See `LICENSE` for the full text.
