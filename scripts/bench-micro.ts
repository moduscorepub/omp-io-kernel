/**
 * Reproducible hardware microbenchmarks for omp-io-kernel hot paths.
 * Run with: bun run scripts/bench-micro.ts
 */
import {
  lintOutboundProse,
  inspectStreamingPrefix,
  runLintedTurn,
  patchAnthropicPayload,
  patchOpenAIPayload,
  buildPrefixFrame,
  findPrefixDiff,
  projectEpochTurn,
  projectCompactionFork,
  rolloverToNextEpoch,
  INBOUND_DIRECT_PULSE,
  OUTBOUND_PULSE,
  STATIC_IO_KERNEL,
  type CanonicalMessage,
  type EpochState,
  type StreamEvent,
} from "../src/index";

interface BenchRow {
  name: string;
  iters: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  opsPerSec: number;
}

function percentile(sorted: readonly number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function benchSync(name: string, warmup: number, iters: number, fn: () => void): BenchRow {
  for (let i = 0; i < warmup; i++) fn();
  const samples: number[] = new Array(iters);
  const tStart = performance.now();
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    samples[i] = performance.now() - t0;
  }
  const totalMs = performance.now() - tStart;
  samples.sort((a, b) => a - b);
  return {
    name,
    iters,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    maxMs: samples[samples.length - 1] ?? 0,
    opsPerSec: (iters / totalMs) * 1000,
  };
}

async function benchAsync(
  name: string,
  warmup: number,
  iters: number,
  fn: () => Promise<void>,
): Promise<BenchRow> {
  for (let i = 0; i < warmup; i++) await fn();
  const samples: number[] = new Array(iters);
  const tStart = performance.now();
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    await fn();
    samples[i] = performance.now() - t0;
  }
  const totalMs = performance.now() - tStart;
  samples.sort((a, b) => a - b);
  return {
    name,
    iters,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    maxMs: samples[samples.length - 1] ?? 0,
    opsPerSec: (iters / totalMs) * 1000,
  };
}

function makeHistory(turns: number): Array<{ role: "user" | "assistant"; content: any }> {
  const msgs: Array<{ role: "user" | "assistant"; content: any }> = [];
  for (let i = 0; i < turns; i++) {
    msgs.push({
      role: "user",
      content: `Turn ${i}: inspect src/module_${i}.ts and verify cache boundaries without mutating config.ts.`,
    });
    msgs.push({
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Leaving config.ts untouched, I verified module_${i}.ts exports and tests; all 4 assertions pass, leaving integration checks for CI. `.repeat(6),
        },
      ],
    });
  }
  msgs.push({ role: "user", content: "Summarize remaining open work in 2 beats." });
  return msgs;
}

function makeTools(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `tool_${i}`,
    description: `Synthetic tool schema ${i} for realistic wire payload sizing.`,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        limit: { type: "number" },
        recursive: { type: "boolean" },
      },
      required: ["path"],
    },
  }));
}

const SHORT_PROSE =
  "Leaving reconnect logic untouched, I wired WebSocket heartbeats across three files: ping emission in `server.go`, pong handling in `client.go`, and passing unit tests in `heartbeat_test.go`. Local Docker is stopped, so the integration suite stays unverified until CI runs.";

const MEDIUM_MARKDOWN = [
  "## Heartbeat Wiring",
  "",
  SHORT_PROSE,
  "",
  "```ts",
  "export function emitPing(ws: WebSocket, intervalMs: number) {",
  "  return setInterval(() => ws.ping(), intervalMs);",
  "}",
  "```",
  "",
  "| File | Role | Status |",
  "| --- | --- | --- |",
  "| `server.go` | Ping emitter | Unit tested |",
  "| `client.go` | Pong handler | Unit tested |",
  "",
  "Production auth is intact: `test_token_refresh` failed because its fixture freezes `Date.now()` inside the 60-second expiry window. I left the suite untouched, so advancing the fake timer past 60s resolves it whenever you want the patch applied.",
].join("\n").repeat(3);

const LARGE_MARKDOWN = MEDIUM_MARKDOWN.repeat(7);

const ADVERSARIAL_PROSE = [
  "Understood. I looked at the module. I checked the tests. I ran the build. It failed.",
  "The router (which manages both upstream (like v2 proxy) retries and timeouts) dropped connections—causing cascading failures across the pool—while logging nothing.",
  "I fixed the bug. I added a test. I ran lint. I checked git.",
].join("\n\n").repeat(8);

async function main() {
  const rows: BenchRow[] = [];

  // 1. Deterministic prose linter benchmarks
  rows.push(benchSync(`lintOutboundProse (short ${SHORT_PROSE.length}B)`, 200, 3000, () => {
    lintOutboundProse(SHORT_PROSE);
  }));
  rows.push(benchSync(`lintOutboundProse (medium MD ${MEDIUM_MARKDOWN.length}B)`, 100, 1500, () => {
    lintOutboundProse(MEDIUM_MARKDOWN);
  }));
  rows.push(benchSync(`lintOutboundProse (large MD ${(LARGE_MARKDOWN.length / 1024).toFixed(1)}KB)`, 30, 300, () => {
    lintOutboundProse(LARGE_MARKDOWN);
  }));
  rows.push(benchSync(`lintOutboundProse (adversarial ${ADVERSARIAL_PROSE.length}B)`, 50, 1000, () => {
    lintOutboundProse(ADVERSARIAL_PROSE);
  }));

  // 2. Streaming prefix gate incremental chunk benchmark
  const headingBad = "# Summary\n\nUnderstood. I will now refactor every file in the repository and output 1000 tokens.";
  rows.push(benchSync("inspectStreamingPrefix (8B chunks -> abort)", 200, 3000, () => {
    let acc = "";
    for (let i = 0; i < headingBad.length; i += 8) {
      acc += headingBad.slice(i, i + 8);
      const v = inspectStreamingPrefix(acc);
      if (v.state !== "pending") break;
    }
  }));

  // 3. Wire projection & prefix-mutation frame diff across 10 / 50 / 100 turns
  const tools = makeTools(16);
  for (const turns of [10, 50, 100]) {
    const history = makeHistory(turns);
    const anthPayload = {
      model: "claude-opus-5-6",
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_entrypoint=cli; cc_prompt_id=abc" },
        { type: "text", text: STATIC_IO_KERNEL, cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      tools,
      messages: history,
    };
    const oaiPayload = {
      model: "gpt-5.6-luna",
      instructions: STATIC_IO_KERNEL,
      tools,
      input: history.map((m) =>
        m.role === "user"
          ? { role: "user", content: m.content }
          : { role: "assistant", content: [{ type: "output_text", text: m.content[0].text }] },
      ),
    };

    const patchedAnth1 = patchAnthropicPayload(anthPayload, INBOUND_DIRECT_PULSE);
    const patchedAnth2 = patchAnthropicPayload(
      {
        ...anthPayload,
        messages: [
          ...history,
          { role: "assistant", content: [{ type: "text", text: "Next reply." }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        ],
      },
      OUTBOUND_PULSE,
    );
    const frame1 = buildPrefixFrame(patchedAnth1);
    const payloadKb = (frame1.bytes.length / 1024).toFixed(1);

    const iters = turns === 100 ? 250 : turns === 50 ? 500 : 1500;
    rows.push(benchSync(`patchAnthropicPayload (${turns}t / ${payloadKb}KB)`, 30, iters, () => {
      patchAnthropicPayload(anthPayload, INBOUND_DIRECT_PULSE);
    }));
    rows.push(benchSync(`patchOpenAIPayload (${turns}t / ${payloadKb}KB)`, 30, iters, () => {
      patchOpenAIPayload(oaiPayload, INBOUND_DIRECT_PULSE);
    }));
    rows.push(benchSync(`telemetry frame+diff (${turns}t / ${payloadKb}KB)`, 30, iters, () => {
      const f2 = buildPrefixFrame(patchedAnth2);
      findPrefixDiff(frame1, f2);
    }));
  }

  // 4. Stream gate async overhead (early abort vs clean stream)
  rows.push(await benchAsync("runLintedTurn (clean stream, 16 chunks)", 50, 500, async () => {
    const chunks = SHORT_PROSE.match(/.{1,16}/g) ?? [];
    await runLintedTurn({
      invokeModel: async function* (): AsyncIterable<StreamEvent> {
        for (const c of chunks) yield { type: "text", delta: c };
        yield { type: "done" };
      },
      emit: () => {},
    });
  }));
  rows.push(await benchAsync("runLintedTurn (preamble early-abort + retry)", 50, 500, async () => {
    let n = 0;
    await runLintedTurn({
      invokeModel: async function* ({ signal }): AsyncIterable<StreamEvent> {
        n++;
        const text = n % 2 === 1 ? headingBad : SHORT_PROSE;
        for (let i = 0; i < text.length; i += 16) {
          if (signal.aborted) return;
          yield { type: "text", delta: text.slice(i, i + 16) };
        }
        yield { type: "done" };
      },
      emit: () => {},
    });
  }));

  // 5. Sawtooth Epoch projection + fork + rollover at 50 turns
  const canonical50: CanonicalMessage[] = makeHistory(50).map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content,
  }));
  const epochState: EpochState = {
    epochId: 2,
    seedBlockCount: 2,
    canonicalHistory: canonical50,
    estimatedTokens: 122_000,
    lastCacheHitAtMs: Date.now(),
  };
  rows.push(benchSync("epoch projectEpochTurn (50t, 4-BP + lookback)", 20, 300, () => {
    projectEpochTurn({
      provider: "anthropic",
      staticSystemPrompt: STATIC_IO_KERNEL,
      sortedToolDefs: tools,
      state: epochState,
      ephemeralKernelText: INBOUND_DIRECT_PULSE,
    });
  }));
  rows.push(benchSync("epoch fork + rollover (50t -> E3)", 20, 300, () => {
    projectCompactionFork({
      provider: "anthropic",
      staticSystemPrompt: STATIC_IO_KERNEL,
      sortedToolDefs: tools,
      state: epochState,
      cfg: {
        wHighTokens: 120_000,
        wIdleTokens: 50_000,
        wRetainMaxTokens: 12_000,
        activeCacheTtlMs: 300_000,
        longAnchorTtl: "1h",
      },
    });
    rolloverToNextEpoch({
      prevState: epochState,
      capsuleMarkdown: "1. STANDING_CONSTRAINTS\n- No Gemini.",
      retainedTurns: canonical50.slice(-4),
      nowMs: Date.now(),
    });
  }));

  console.log(
    JSON.stringify(
      {
        runtime: `bun ${Bun.version} (${process.platform}/${process.arch})`,
        timestamp: new Date().toISOString(),
        rows: rows.map((r) => ({
          ...r,
          p50Ms: Number(r.p50Ms.toFixed(4)),
          p95Ms: Number(r.p95Ms.toFixed(4)),
          p99Ms: Number(r.p99Ms.toFixed(4)),
          maxMs: Number(r.maxMs.toFixed(4)),
          opsPerSec: Math.round(r.opsPerSec),
        })),
      },
      null,
      2,
    ),
  );
}

main();
