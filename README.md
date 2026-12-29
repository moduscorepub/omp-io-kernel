# omp-io-kernel

`omp-io-kernel` is a TypeScript extension and library for `omp` (tested on `omp/19.4.8`) with no external runtime dependencies. It supports Anthropic Messages and OpenAI Responses or Chat Completions sessions. All other providers pass through without changes.

## What it does

- Adds a static input and output rule set to the start of the system prompt without mutating it between turns.
- Keeps prompt prefixes stable across turns so provider prompt caches stay warm.
- Normalizes bare string user messages on Anthropic into text block arrays so message shapes do not drift from turn to turn.
- Limits Anthropic cache breakpoints to four and keeps longer retention rules before shorter ones.
- Defaults OpenAI and Codex sessions to a retry mode that keeps the input array append only on clean turns so automatic prefix caching stays intact.
- Checks completed assistant replies for filler openings, mid sentence interruptions, or strings of choppy short sentences, and adds a correction note on the next turn when drift appears.
- Skips prose checks whenever an assistant reply contains tool calls.
- Tracks prompt cache hit rates and reports the exact byte offset if a request prefix changes unexpectedly.
- Supplies a five section summary format when `omp` compacts a long session.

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

- `/io-kernel status` shows the current mode, cache hit telemetry, last HTTP status, and last prose check result.
- `/io-kernel on` enables the extension for the current session.
- `/io-kernel off` disables the extension for the current session.
- `/io-kernel nudge` enables prose checking and queues a one turn correction nudge on drift.
- `/io-kernel observe` runs prose checks and logs findings without queuing correction nudges.
- `/io-kernel lint-off` disables prose checks while keeping prompt cache protection active.
- `/io-kernel reset` clears pending nudges and starts a new telemetry epoch.

## Diagnostic trace log

Set `OMP_IO_KERNEL_TRACE_FILE` to a file path if you want a JSON Lines log of every hook event and telemetry record:

```sh
OMP_IO_KERNEL_TRACE_FILE=/tmp/io-kernel-trace.jsonl omp
```

## Tests and benchmarks

Run the unit and lifecycle test suite:

```sh
bun test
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

- `src/protocol.ts` holds the static rule set, per turn pulse templates, marker tags, and retry message builder.
- `src/linter.ts` implements the Markdown prose linter and streaming prefix check.
- `src/stream-gate.ts` provides a streaming wrapper with tool call bypass and early abort retry.
- `src/wire-projection.ts` patches Anthropic and OpenAI payloads while preserving cache anchors.
- `src/telemetry.ts` normalizes provider usage fields and compares prompt prefixes byte by byte.
- `src/epoch.ts` handles epoch rollover, oversized tool output spilling to disk, and compaction break even math.
- `src/omp-extension.ts` connects the modules to `omp` lifecycle hooks and `/io-kernel`.
- `tests/` contains 42 tests covering every module and the `omp` extension lifecycle.
- `SPEC.md` documents the full wire architecture and defect resolution notes.

## License

This project uses the MIT license. See `LICENSE` for the full text.
