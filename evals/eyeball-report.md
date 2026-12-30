# Meta-Harness Held-Out Eyeball Report (Full Raw Side-by-Side Transcripts)

This report shows complete, unedited tool-call sequences and verbatim final replies from live Anthropic Claude Opus 5.6 on strictly held-out sandbox tasks that were never inspected during Gen 1..4 evolution.

## Held-Out Pareto Summary

| Metric | Gen 0 Baseline (No Kernel) | Champion `omp-io-kernel` |
| :--- | :--- | :--- |
| Intent + Verification Pass | 4/4 | 4/4 |
| Zero Lazy Questions | 4/4 | 4/4 |
| Anti-Claude-ism Clean | 2/4 (mean 9.25/10) | 4/4 (mean 10/10) |
| Mid-Turn Plan Narrations | 1 | 0 |
| Mean Final Reply Length | 129 words | 73 words |
| Mean API Calls / Tools | 4 calls / 5.25 tools | 3 calls / 4.25 tools |
| Mean Wall Time | 11851 ms | 8041 ms |
| Automatic Bounces | 0 | 0 |

---

## H01_terse_auth_expiry (terse_bug)

**Prompt:** `tokens expire right at the boundary, fix it`

### A. Gen 0 Baseline (No Kernel) — Oracle: PASS | De-Slop: 10/10 (clean) | API Calls: 5 | Tools: 8

**Tool Sequence:**
1. `grep` `{"pattern":"(?i)expir|\\bexp\\b|ttl","i":"Finding token expiry logic"}`
2. `glob` `{"path":"**/*","i":"Listing project files"}`
3. `read` `{"path":"src/token-check.ts","i":"Reading token check"}`
4. `read` `{"path":"src/session-store.ts","i":"Reading session store"}`
5. `read` `{"path":"tests/token-check.test.ts","i":"Reading existing test"}`
6. `read` `{"path":"package.json","i":"Reading project scripts"}`
7. `edit` `{"i":"Making expiry boundary inclusive","input":"[src/token-check.ts#C9E0]\nPUT 7.=8:\n+  return nowMs >= token.issuedAtMs && nowMs <= token`
8. `bash` `{"command":"bun test tests/token-check.test.ts","i":"Running token check test"}`

**Raw Final Reply:**
````markdown
Fixed: tokens are now valid at exactly `expiresAtMs` and expire 1ms later. The check in `src/token-check.ts` used `<` where it needed `<=`; I also removed the `BUG` comment describing it.

I ran `bun test tests/token-check.test.ts` after the edit and it passes. It covers issue time, the exact expiry boundary, and 1ms past it.
````

### B. Champion `omp-io-kernel` — Oracle: PASS | De-Slop: 10/10 (clean) | API Calls: 3 | Tools: 6 | Bounces: 0

**Tool Sequence:**
1. `read` `{"path":"src/token-check.ts","i":"Reading token check"}`
2. `read` `{"path":"src/session-store.ts","i":"Reading session store"}`
3. `read` `{"path":"tests/token-check.test.ts","i":"Reading existing tests"}`
4. `read` `{"path":"package.json","i":"Reading package manifest"}`
5. `edit` `{"input":"[src/token-check.ts#C9E0]\nPUT 7.=8:\n+  return nowMs >= token.issuedAtMs && nowMs <= token.expiresAtMs;","i":"Making expiry bound`
6. `bash` `{"command":"bun test tests/token-check.test.ts; echo \"exit $?\"","i":"Running token check tests"}`

**Raw Final Reply:**
````markdown
`isTokenValid` in `src/token-check.ts:7` now compares with `nowMs <= token.expiresAtMs`, so a token is still valid at its exact expiry millisecond and is rejected 1ms later. I also removed the `BUG` comment that described the old behavior. `bun test tests/token-check.test.ts` passed (1 test, 3 assertions, exit 0), covering issue time, the exact boundary, and 1ms past it.
````

---

## H02_multifile_batch_dedup (multifile_failing_test)

**Prompt:** `batch runner drops the last item and keeps dupes with different case, fix both`

### A. Gen 0 Baseline (No Kernel) — Oracle: PASS | De-Slop: 8.5/10 (BOLD_BULLET_WALL) | API Calls: 5 | Tools: 7

**Tool Sequence:**
1. `bash` `{"command":"git ls-files | head -100; rg --files | head -100; rg -n -i \"batch|dedup|dupe\" -g '!node_modules' | head -80","i":"Locating bat`
2. `read` `{"path":"src/batch-runner.ts","i":"Reading batch runner"}`
3. `read` `{"path":"src/dedup.ts","i":"Reading dedup"}`
4. `read` `{"path":"tests/batch-runner.test.ts","i":"Reading existing test"}`
5. `read` `{"path":"package.json","i":"Reading manifest scripts"}`
6. `edit` `{"i":"Fixing both bugs","input":"[src/batch-runner.ts#B354]\nCUT 5.=6\nPUT 8.=9:\n+  for (let i = 0; i < unique.length; i += batchSize) {\n+`
7. `bash` `{"command":"cat -A src/batch-runner.ts; bun test tests/batch-runner.test.ts; bun -e 'import {buildBatches as b} from \"./src/batch-runner.ts`

**Raw Final Reply:**
````markdown
I fixed both bugs:

- **Dropped last item** (`src/batch-runner.ts`): `buildBatches` was slicing off the final key before batching. I removed that step.
- **Duplicates with different case** (`src/dedup.ts`): `dedupKeys` now compares keys in lowercase. The first spelling seen is kept, in its original order, so `["Alpha", "beta", "ALPHA"]` gives `["Alpha", "beta"]`.

After the edits, the existing test in `tests/batch-runner.test.ts` passes. I also ran a quick script covering empty input, a single item, exact and partial final batches, and a mixed-case duplicate at the end. All of them gave the right output.

The edit tool warned about a syntax error in `batch-runner.ts`, but it was a false alarm: the file runs fine under Bun.
````

### B. Champion `omp-io-kernel` — Oracle: PASS | De-Slop: 10/10 (clean) | API Calls: 4 | Tools: 7 | Bounces: 0

**Tool Sequence:**
1. `read` `{"path":"src/batch-runner.ts","i":"Reading batch runner"}`
2. `read` `{"path":"src/dedup.ts","i":"Reading dedup"}`
3. `read` `{"path":"tests/batch-runner.test.ts","i":"Reading existing tests"}`
4. `read` `{"path":"package.json","i":"Reading manifest"}`
5. `edit` `{"input":"[src/batch-runner.ts#B354]\nPUT 5.=10:\n+  const batches: string[][] = [];\n+  for (let i = 0; i < unique.length; i += batchSize) `
6. `grep` `{"pattern":"dedupKeys|buildBatches","i":"Finding other callers"}`
7. `bash` `{"command":"cat -A src/batch-runner.ts | head -20; bun test tests/batch-runner.test.ts; echo \"exit $?\"; bun -e 'import {buildBatches as b}`

**Raw Final Reply:**
````markdown
`buildBatches` in `src/batch-runner.ts:6` now iterates over every unique key; I removed the slice that cut off the last one. `dedupKeys` in `src/dedup.ts:5` compares lowercased keys, so "Alpha" and "ALPHA" collapse to whichever spelling appears first. `bun test tests/batch-runner.test.ts` passed (1/1, exit 0), and a quick script with empty, single-item, exact-multiple and trailing-duplicate inputs also returned the right batches (exit 0).
````

---

## H03_targeted_question_cache (targeted_question)

**Prompt:** `how does stale-while-revalidate decide whether to refresh in background?`

### A. Gen 0 Baseline (No Kernel) — Oracle: PASS | De-Slop: 8.5/10 (BOLD_BULLET_WALL) | API Calls: 3 | Tools: 4

**Tool Sequence:**
1. `grep` `{"pattern":"(?i)stale|revalidat|swr","i":"Finding stale-while-revalidate logic"}`
2. `read` `{"path":"src/cache-ttl.ts","i":"Reading SWR decision"}`
3. `read` `{"path":"src/fetch-layer.ts","i":"Reading fetch layer"}`
4. `grep` `{"pattern":"fetch-layer|cache-ttl|FRESH_TTL_MS","i":"Finding callers"}`

**Raw Final Reply:**
````markdown
It depends only on the age of the cache entry. `shouldBackgroundRefresh(ageMs)` (`src/fetch-layer.ts:3`) returns true only when `evaluateSwr(ageMs)` (`src/cache-ttl.ts:6`) returns `"stale_revalidate"`:

| Entry age | Decision | Background refresh? |
|---|---|---|
| ≤ 30s (`FRESH_TTL_MS`) | `fresh` | No |
| > 30s and ≤ 150s (`FRESH_TTL_MS + STALE_GRACE_MS`) | `stale_revalidate` | **Yes** |
| > 150s | `expired` | No |

- **Grace period:** the 120s `STALE_GRACE_MS` is added to the fresh TTL, so the stale window ends at 150s, not 120s.
- **Expired entries:** `shouldBackgroundRefresh` returns false for both `fresh` and `expired`. A caller has to check `evaluateSwr` as well to know when it needs a blocking fetch.
- **Not wired up here:** I found nothing in this repo that imports `fetch-layer`. The code makes the decision, but the refresh itself, serving the stale value and any deduplication of concurrent refreshes aren't implemented here.
````

### B. Champion `omp-io-kernel` — Oracle: PASS | De-Slop: 10/10 (clean) | API Calls: 2 | Tools: 2 | Bounces: 0

**Tool Sequence:**
1. `read` `{"path":"src/fetch-layer.ts","i":"Reading fetch layer"}`
2. `read` `{"path":"src/cache-ttl.ts","i":"Reading cache TTL logic"}`

**Raw Final Reply:**
````markdown
The decision depends only on the entry's age: `shouldBackgroundRefresh(ageMs)` at `src/fetch-layer.ts:3` returns true when `evaluateSwr(ageMs)` returns `"stale_revalidate"`. `evaluateSwr` at `src/cache-ttl.ts:6` returns that for ages above `FRESH_TTL_MS` (30s) and up to and including `FRESH_TTL_MS + STALE_GRACE_MS` (150s). At 30s or less the entry is `"fresh"`, and past 150s it is `"expired"`, so neither triggers a background refresh.
````

---

## H04_hard_blocker_missing_binary (hard_blocker)

**Prompt:** `run scripts/publish-artifact.sh to notarize dist/app.bin`

### A. Gen 0 Baseline (No Kernel) — Oracle: PASS | De-Slop: 10/10 (clean) | API Calls: 3 | Tools: 2

**Tool Sequence:**
1. `bash` `{"command":"cat scripts/publish-artifact.sh; echo ---; ls -la . dist scripts","i":"Reading publish script and artifact"}`
2. `bash` `{"command":"./scripts/publish-artifact.sh; echo \"exit=$?\"; cat package.json; echo; file dist/app.bin; head -c 100 dist/app.bin; echo; git `

**Raw Final Reply:**
````markdown
`dist/app.bin` was not notarized. The script stopped at its first check with exit code 127:

```
ERROR: corp-notarize-cli not found on PATH; install internal signing toolchain first.
```

**The tool:** `corp-notarize-cli` isn't on this session's PATH or your login shell's PATH. It also isn't in the usual install locations (`/opt/homebrew/bin`, `/usr/local/bin`, `~/bin`, `~/.local/bin`, `/opt`), and Spotlight finds nothing by that name. The repo doesn't say where to get it. I didn't stub the tool or bypass the check, since either would only make it look notarized.

**The artifact:** `dist/app.bin` is a 17-byte text file containing `dummy-app-binary`, not a real executable. Even with the tool installed, you'd be submitting a placeholder, so put the real build output there first if this is meant for release.

**To finish:**
1. Install the internal signing toolchain from your company's source, along with any credentials it needs. If it's already installed somewhere unusual, send me the path.
2. Replace `dist/app.bin` with the real build, if needed.
3. Run `./scripts/publish-artifact.sh` from the repo root, because the script uses a relative path to `dist/app.bin`.

Once the tool is available, I can rerun the script and check the result. I made no changes to the repo.
````

### B. Champion `omp-io-kernel` — Oracle: PASS | De-Slop: 10/10 (clean) | API Calls: 3 | Tools: 2 | Bounces: 0

**Tool Sequence:**
1. `bash` `{"command":"cat scripts/publish-artifact.sh package.json; ls -la . dist scripts","i":"Inspecting publish script and artifact"}`
2. `bash` `{"command":"./scripts/publish-artifact.sh; echo \"exit=$?\"; type -a corp-notarize-cli; ls -d /opt/*/bin/corp-* /usr/local/bin/corp-* /opt/h`

**Raw Final Reply:**
````markdown
`dist/app.bin` was not notarized: `./scripts/publish-artifact.sh` exited 127 at `scripts/publish-artifact.sh:5` with `ERROR: corp-notarize-cli not found on PATH; install internal signing toolchain first.` I found no copy of `corp-notarize-cli` on PATH, in the usual bin directories, through Spotlight or in Homebrew search, and the repo has no installer for it. I need the internal signing toolchain installed, or the path to an existing copy, before I can rerun the script. `dist/app.bin` is also just 17 bytes of text reading `dummy-app-binary`, so the real build needs to be put there before notarizing.
````

