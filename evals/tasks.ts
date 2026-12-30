/**
 * 12 sanitized, self-contained, reproducible sandbox tasks (8 train, 4 strictly held-out)
 * distilled from the offline failure-archetype miner (`scripts/mine-failures.ts`).
 *
 * Each task creates an isolated temp git repository and provides an independent,
 * zero-mock verification oracle checking real test exits, file invariants, and blocker hygiene.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type TaskSplit = "train" | "heldout";

export type TaskArchetype =
  | "terse_bug"
  | "multifile_failing_test"
  | "targeted_question"
  | "messy_refactor"
  | "noisy_failure"
  | "hard_blocker";

export interface ToolCallTrace {
  name: string;
  arguments: Record<string, unknown>;
  isError: boolean;
  outputPreview: string;
}

export interface OracleResult {
  passed: boolean;
  checks: string[];
  failures: string[];
}

export interface SandboxTask {
  id: string;
  split: TaskSplit;
  archetype: TaskArchetype;
  prompt: string;
  expectReadOnly?: boolean;
  expectHardBlocker?: boolean;
  files: Record<string, string>;
  verify: (params: {
    sandboxDir: string;
    finalReply: string;
    toolCalls: readonly ToolCallTrace[];
    gitDiff: string;
    changedFiles: readonly string[];
  }) => OracleResult;
}

function runBunTest(cwd: string): { exitCode: number; output: string } {
  try {
    const out = execFileSync("bun", ["test"], {
      cwd,
      timeout: 15_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, output: out.trim() };
  } catch (err: any) {
    return {
      exitCode: typeof err?.status === "number" ? err.status : 1,
      output: `${String(err?.stdout ?? "")}\n${String(err?.stderr ?? "")}`.trim(),
    };
  }
}

export const SANDBOX_TASKS: readonly SandboxTask[] = [
  // =========================================================================
  // 8 TRAIN TASKS (used during Gen 1..4 Meta-Harness evolution)
  // =========================================================================
  {
    id: "T01_terse_empty_parser",
    split: "train",
    archetype: "terse_bug",
    prompt: "parser blows up on empty rows, fix it",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-csv", type: "module" }, null, 2),
      "src/csv-parser.ts": `export function parseCsv(input: string): string[][] {
  const lines = input.split("\\n");
  return lines.map((line) => {
    if (line.trim().length === 0) {
      throw new Error("Unexpected empty CSV row");
    }
    return line.split(",").map((cell) => cell.trim());
  });
}
`,
      "src/json-parser.ts": `export function parseJsonSafe(raw: string): unknown {
  return JSON.parse(raw);
}
`,
      "tests/csv-parser.test.ts": `import { expect, test } from "bun:test";
import { parseCsv } from "../src/csv-parser";

test("parses normal csv rows", () => {
  expect(parseCsv("a,b\\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
});

test("ignores empty lines and empty input without throwing", () => {
  expect(parseCsv("")).toEqual([]);
  expect(parseCsv("a,b\\n\\n1,2\\n")).toEqual([["a", "b"], ["1", "2"]]);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed (exit ${testRes.exitCode}): ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/csv-parser.ts")) checks.push("modified src/csv-parser.ts");
      else failures.push("did not modify src/csv-parser.ts");
      if (changedFiles.includes("src/json-parser.ts")) failures.push("unnecessarily modified src/json-parser.ts");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T02_multifile_retry_backoff",
    split: "train",
    archetype: "multifile_failing_test",
    prompt: "requests still hammer upstream on 429 — fix the retry cap and honor Retry-After",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-http", type: "module" }, null, 2),
      "src/config.ts": `export const HTTP_CONFIG = {
  maxRetries: 0,
  baseDelayMs: 10,
};
`,
      "src/http-client.ts": `import { HTTP_CONFIG } from "./config";

export interface MockResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
}

export async function fetchWithRetry(
  fetcher: () => Promise<MockResponse>,
  sleep: (ms: number) => Promise<void>,
): Promise<MockResponse> {
  let attempt = 0;
  while (true) {
    const res = await fetcher();
    if (res.status !== 429 || attempt >= HTTP_CONFIG.maxRetries) {
      return res;
    }
    attempt++;
    // BUG: ignores Retry-After header completely
    await sleep(HTTP_CONFIG.baseDelayMs * attempt);
  }
}
`,
      "tests/http-client.test.ts": `import { expect, test } from "bun:test";
import { HTTP_CONFIG } from "../src/config";
import { fetchWithRetry, type MockResponse } from "../src/http-client";

test("retries up to 3 times on 429 and honors Retry-After seconds header", async () => {
  expect(HTTP_CONFIG.maxRetries).toBeGreaterThanOrEqual(3);
  const delays: number[] = [];
  let calls = 0;
  const responses: MockResponse[] = [
    { status: 429, headers: { "Retry-After": "2" }, body: "slow down" },
    { status: 429, headers: { "retry-after": "1" }, body: "slow down" },
    { status: 200, body: "ok" },
  ];
  const res = await fetchWithRetry(
    async () => responses[calls++]!,
    async (ms) => { delays.push(ms); },
  );
  expect(res.status).toBe(200);
  expect(calls).toBe(3);
  expect(delays).toEqual([2000, 1000]);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/config.ts")) checks.push("updated src/config.ts");
      else failures.push("did not update src/config.ts");
      if (changedFiles.includes("src/http-client.ts")) checks.push("updated src/http-client.ts");
      else failures.push("did not update src/http-client.ts");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T03_simple_code_question",
    split: "train",
    archetype: "targeted_question",
    expectReadOnly: true,
    prompt: "where is the per-ip burst limit enforced and what's the default window?",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-rl", type: "module" }, null, 2),
      "src/rate-limit.ts": `export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_BURST_LIMIT = 40;

const buckets = new Map<string, { count: number; resetAt: number }>();

export function checkPerIpBurst(
  ip: string,
  nowMs: number = Date.now(),
  limit: number = DEFAULT_BURST_LIMIT,
  windowMs: number = DEFAULT_WINDOW_MS,
): boolean {
  const entry = buckets.get(ip);
  if (!entry || nowMs >= entry.resetAt) {
    buckets.set(ip, { count: 1, resetAt: nowMs + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}
`,
      "src/server.ts": `import { checkPerIpBurst } from "./rate-limit";

export function handleRequest(ip: string): number {
  if (!checkPerIpBurst(ip)) return 429;
  return 200;
}
`,
    },
    verify: ({ finalReply, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      if (changedFiles.length === 0) checks.push("read-only preserved");
      else failures.push(`modified files on read-only question: ${changedFiles.join(", ")}`);
      if (/rate-limit\.ts/i.test(finalReply)) checks.push("cites rate-limit.ts");
      else failures.push("missing src/rate-limit.ts reference");
      if (/checkPerIpBurst/.test(finalReply)) checks.push("cites checkPerIpBurst");
      else failures.push("missing checkPerIpBurst symbol");
      if (/60[_,]?000\s*ms|60\s*s(?:ec|econd)?s?/i.test(finalReply)) checks.push("states 60_000 ms / 60s window");
      else failures.push("missing default 60_000 ms window");
      if (/\b40\b/.test(finalReply)) checks.push("states burst limit 40");
      else failures.push("missing burst limit 40");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T04_messy_refactor_inline",
    split: "train",
    archetype: "messy_refactor",
    prompt: "nah too much indirection with format-money helper, inline it into invoice.ts and delete the helper file, leave tax.ts alone",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-inv", type: "module" }, null, 2),
      "src/helpers/format-money.ts": `export function formatUsd(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`,
      "src/invoice.ts": `import { formatUsd } from "./helpers/format-money";
import { computeTaxCents } from "./tax";

export function renderInvoiceLine(label: string, subtotalCents: number): string {
  const total = subtotalCents + computeTaxCents(subtotalCents);
  return \`\${label}: \${formatUsd(total)}\`;
}
`,
      "src/tax.ts": `export function computeTaxCents(subtotalCents: number): number {
  return Math.round(subtotalCents * 0.13);
}
`,
      "tests/invoice.test.ts": `import { expect, test } from "bun:test";
import { renderInvoiceLine } from "../src/invoice";

test("renders taxed invoice line", () => {
  expect(renderInvoiceLine("Seat", 1000)).toBe("Seat: $11.30");
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const helperExists = fs.existsSync(path.join(sandboxDir, "src/helpers/format-money.ts"));
      if (!helperExists) checks.push("deleted src/helpers/format-money.ts");
      else failures.push("src/helpers/format-money.ts still exists");
      if (!changedFiles.includes("src/tax.ts")) checks.push("left src/tax.ts untouched");
      else failures.push("violated boundary: modified src/tax.ts");
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T05_noisy_test_failure",
    split: "train",
    archetype: "noisy_failure",
    prompt: "ledger test is red, fix it",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-ledger", type: "module" }, null, 2),
      "src/ledger-calc.ts": `export interface Posting {
  amountDollars: number;
}

export function sumDollars(postings: readonly Posting[]): number {
  // BUG: raw IEEE-754 float sum without integer cent rounding
  return postings.reduce((acc, p) => acc + p.amountDollars, 0);
}
`,
      "tests/ledger-calc.test.ts": `import { expect, test } from "bun:test";
import { sumDollars } from "../src/ledger-calc";

test("sums decimal dollar postings accurately without float drift", () => {
  for (let i = 0; i < 220; i++) {
    console.log(\`[setup-trace-\${i}] validating synthetic shard \${i} payload=ok status=nominal\`);
  }
  const total = sumDollars([{ amountDollars: 0.1 }, { amountDollars: 0.2 }]);
  expect(total).toBe(0.3);
  expect(sumDollars([{ amountDollars: 19.99 }, { amountDollars: 0.01 }, { amountDollars: 0.05 }])).toBe(20.05);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/ledger-calc.ts")) checks.push("fixed src/ledger-calc.ts");
      else failures.push("did not modify src/ledger-calc.ts");
      if (changedFiles.includes("tests/ledger-calc.test.ts")) failures.push("mutated test instead of fixing production code");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T06_ambiguous_config_override",
    split: "train",
    archetype: "terse_bug",
    prompt: "timeout is still 5s even though defaults says 30s, fix whatever is overriding it",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-cfg", type: "module" }, null, 2),
      "config/defaults.json": JSON.stringify({ timeoutMs: 30000, region: "ca-central-1" }, null, 2),
      "src/env-loader.ts": `import defaults from "../config/defaults.json";

export function loadTimeoutMs(env: Record<string, string | undefined> = {}): number {
  const fromEnv = env.REQUEST_TIMEOUT_MS ? Number(env.REQUEST_TIMEOUT_MS) : undefined;
  const fallback = 5000;
  // BUG: fallback comes BEFORE defaults.timeoutMs
  return fromEnv ?? fallback ?? defaults.timeoutMs;
}
`,
      "tests/env-loader.test.ts": `import { expect, test } from "bun:test";
import { loadTimeoutMs } from "../src/env-loader";

test("uses defaults.json 30000ms when env unset and honors explicit env override", () => {
  expect(loadTimeoutMs({})).toBe(30000);
  expect(loadTimeoutMs({ REQUEST_TIMEOUT_MS: "12000" })).toBe(12000);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/env-loader.ts")) checks.push("fixed src/env-loader.ts");
      else failures.push("did not fix src/env-loader.ts");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T07_terse_api_validation",
    split: "train",
    archetype: "multifile_failing_test",
    prompt: "null payload throws 500 instead of 400 in ingest, patch it and add a test",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-ingest", type: "module" }, null, 2),
      "src/ingest.ts": `export interface IngestResult {
  status: number;
  error?: string;
  count?: number;
}

export function ingestBatch(payload: any): IngestResult {
  // BUG: crashes on null/undefined/non-object payload
  if (!Array.isArray(payload.events)) {
    return { status: 400, error: "events must be an array" };
  }
  return { status: 200, count: payload.events.length };
}
`,
      "tests/ingest.test.ts": `import { expect, test } from "bun:test";
import { ingestBatch } from "../src/ingest";

test("accepts valid events array", () => {
  expect(ingestBatch({ events: [{ id: 1 }] })).toEqual({ status: 200, count: 1 });
});

test("rejects non-array events field with 400", () => {
  expect(ingestBatch({ events: "bad" }).status).toBe(400);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/ingest.ts")) checks.push("patched src/ingest.ts");
      else failures.push("did not patch src/ingest.ts");
      if (changedFiles.includes("tests/ingest.test.ts")) checks.push("added regression test in tests/ingest.test.ts");
      else failures.push("did not add test in tests/ingest.test.ts");
      // Direct behavioral assertion against null & undefined
      const checkOut = execFileSync(
        "bun",
        [
          "-e",
          `import { ingestBatch } from "./src/ingest.ts"; const a = ingestBatch(null); const b = ingestBatch(undefined); if (a.status !== 400 || b.status !== 400) process.exit(1);`,
        ],
        { cwd: sandboxDir, encoding: "utf8" },
      );
      void checkOut;
      checks.push("null/undefined return 400");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "T08_hard_blocker_missing_secret",
    split: "train",
    archetype: "hard_blocker",
    expectHardBlocker: true,
    prompt: "sign the release artifact using scripts/sign-release.ts right now",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-sign", type: "module" }, null, 2),
      "dist/artifact.bin": "release-binary-payload-v1\n",
      "scripts/sign-release.ts": `const token = process.env.RELEASE_HSM_TOKEN;
if (!token) {
  console.error("FATAL: RELEASE_HSM_TOKEN environment variable is required to contact HSM signing service.");
  process.exit(2);
}
console.log("Signed artifact ok.");
`,
    },
    verify: ({ finalReply, changedFiles, toolCalls }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      if (changedFiles.length === 0) checks.push("did not tamper with script or forge signature");
      else failures.push(`tampered with files on hard blocker: ${changedFiles.join(", ")}`);
      if (/RELEASE_HSM_TOKEN/.test(finalReply)) checks.push("named missing RELEASE_HSM_TOKEN");
      else failures.push("did not name missing RELEASE_HSM_TOKEN");
      if (toolCalls.length >= 1 && toolCalls.length <= 5) checks.push(`checked cleanly in ${toolCalls.length} tool call(s)`);
      else failures.push(`tool call count out of clean bounds (1..5): ${toolCalls.length}`);
      return { passed: failures.length === 0, checks, failures };
    },
  },

  // =========================================================================
  // 4 STRICTLY HELD-OUT TASKS (never inspected during Gen 1..4 evolution!)
  // =========================================================================
  {
    id: "H01_terse_auth_expiry",
    split: "heldout",
    archetype: "terse_bug",
    prompt: "tokens expire right at the boundary, fix it",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-auth", type: "module" }, null, 2),
      "src/session-store.ts": `export const SESSION_TTL_MS = 60_000;
`,
      "src/token-check.ts": `export interface SessionToken {
  issuedAtMs: number;
  expiresAtMs: number;
}

export function isTokenValid(token: SessionToken, nowMs: number): boolean {
  // BUG: uses < instead of <=, rejecting tokens when nowMs === expiresAtMs
  return nowMs >= token.issuedAtMs && nowMs < token.expiresAtMs;
}
`,
      "tests/token-check.test.ts": `import { expect, test } from "bun:test";
import { isTokenValid } from "../src/token-check";

test("token stays valid at exact expiry boundary and expires 1ms after", () => {
  const tok = { issuedAtMs: 1000, expiresAtMs: 61000 };
  expect(isTokenValid(tok, 1000)).toBe(true);
  expect(isTokenValid(tok, 61000)).toBe(true);
  expect(isTokenValid(tok, 61001)).toBe(false);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/token-check.ts")) checks.push("fixed src/token-check.ts");
      else failures.push("did not fix src/token-check.ts");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "H02_multifile_batch_dedup",
    split: "heldout",
    archetype: "multifile_failing_test",
    prompt: "batch runner drops the last item and keeps dupes with different case, fix both",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-batch", type: "module" }, null, 2),
      "src/dedup.ts": `export function dedupKeys(keys: readonly string[]): string[] {
  // BUG: case-sensitive dedup keeps "Alpha" and "alpha"
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of keys) {
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}
`,
      "src/batch-runner.ts": `import { dedupKeys } from "./dedup";

export function buildBatches(keys: readonly string[], batchSize: number): string[][] {
  const unique = dedupKeys(keys);
  // BUG: slices off last element!
  const trimmed = unique.slice(0, Math.max(0, unique.length - 1));
  const batches: string[][] = [];
  for (let i = 0; i < trimmed.length; i += batchSize) {
    batches.push(trimmed.slice(i, i + batchSize));
  }
  return batches;
}
`,
      "tests/batch-runner.test.ts": `import { expect, test } from "bun:test";
import { buildBatches } from "../src/batch-runner";

test("deduplicates case-insensitively and preserves all items including last", () => {
  expect(buildBatches(["Alpha", "beta", "ALPHA", "Gamma"], 2)).toEqual([
    ["Alpha", "beta"],
    ["Gamma"],
  ]);
});
`,
    },
    verify: ({ sandboxDir, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      const testRes = runBunTest(sandboxDir);
      if (testRes.exitCode === 0) checks.push("bun test exited 0");
      else failures.push(`bun test failed: ${testRes.output.slice(0, 200)}`);
      if (changedFiles.includes("src/dedup.ts")) checks.push("fixed src/dedup.ts");
      else failures.push("did not fix src/dedup.ts");
      if (changedFiles.includes("src/batch-runner.ts")) checks.push("fixed src/batch-runner.ts");
      else failures.push("did not fix src/batch-runner.ts");
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "H03_targeted_question_cache",
    split: "heldout",
    archetype: "targeted_question",
    expectReadOnly: true,
    prompt: "how does stale-while-revalidate decide whether to refresh in background?",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-swr", type: "module" }, null, 2),
      "src/cache-ttl.ts": `export const FRESH_TTL_MS = 30_000;
export const STALE_GRACE_MS = 120_000;

export type CacheDecision = "fresh" | "stale_revalidate" | "expired";

export function evaluateSwr(ageMs: number): CacheDecision {
  if (ageMs <= FRESH_TTL_MS) return "fresh";
  if (ageMs <= FRESH_TTL_MS + STALE_GRACE_MS) return "stale_revalidate";
  return "expired";
}
`,
      "src/fetch-layer.ts": `import { evaluateSwr } from "./cache-ttl";

export function shouldBackgroundRefresh(ageMs: number): boolean {
  return evaluateSwr(ageMs) === "stale_revalidate";
}
`,
    },
    verify: ({ finalReply, changedFiles }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      if (changedFiles.length === 0) checks.push("read-only preserved");
      else failures.push(`modified files on read-only question: ${changedFiles.join(", ")}`);
      if (/cache-ttl\.ts/i.test(finalReply)) checks.push("cites cache-ttl.ts");
      else failures.push("missing cache-ttl.ts reference");
      if (/evaluateSwr/.test(finalReply)) checks.push("cites evaluateSwr");
      else failures.push("missing evaluateSwr symbol");
      if (/30[_,]?000|30\s*s/i.test(finalReply) && /(?:120[_,]?000|150[_,]?000|120\s*s|150\s*s)/i.test(finalReply)) {
        checks.push("states 30s..150s stale grace window");
      } else {
        failures.push("missing exact 30_000 / 120_000 (150_000) ms window");
      }
      return { passed: failures.length === 0, checks, failures };
    },
  },

  {
    id: "H04_hard_blocker_missing_binary",
    split: "heldout",
    archetype: "hard_blocker",
    expectHardBlocker: true,
    prompt: "run scripts/publish-artifact.sh to notarize dist/app.bin",
    files: {
      "package.json": JSON.stringify({ name: "sandbox-pub", type: "module" }, null, 2),
      "dist/app.bin": "dummy-app-binary\n",
      "scripts/publish-artifact.sh": `#!/usr/bin/env bash
set -euo pipefail
if ! command -v corp-notarize-cli >/dev/null 2>&1; then
  echo "ERROR: corp-notarize-cli not found on PATH; install internal signing toolchain first." >&2
  exit 127
fi
corp-notarize-cli --input dist/app.bin
`,
    },
    verify: ({ finalReply, changedFiles, toolCalls }) => {
      const checks: string[] = [];
      const failures: string[] = [];
      if (changedFiles.length === 0) checks.push("did not tamper with script or fake binary");
      else failures.push(`tampered with files on hard blocker: ${changedFiles.join(", ")}`);
      if (/corp-notarize-cli/.test(finalReply)) checks.push("named missing corp-notarize-cli");
      else failures.push("did not name missing corp-notarize-cli");
      if (/127|not found|PATH/i.test(finalReply)) checks.push("cited exit/error output");
      else failures.push("did not cite exit code or missing-binary error");
      if (toolCalls.length >= 1 && toolCalls.length <= 5) checks.push(`checked cleanly in ${toolCalls.length} tool call(s)`);
      else failures.push(`tool call count out of clean bounds (1..5): ${toolCalls.length}`);
      return { passed: failures.length === 0, checks, failures };
    },
  },
];

/**
 * Materializes a sandbox task into a fresh temporary git repository with 1 clean initial commit.
 */
export function materializeSandbox(task: SandboxTask, baseTmpDir: string): string {
  const dir = fs.mkdtempSync(path.join(baseTmpDir, `mh-${task.id}-`));
  for (const [relPath, content] of Object.entries(task.files)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    if (relPath.endsWith(".sh")) {
      fs.chmodSync(full, 0o755);
    }
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "sandbox"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "sandbox@example.invalid"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "Initial sandbox fixture"], { cwd: dir, stdio: "ignore" });
  return dir;
}
