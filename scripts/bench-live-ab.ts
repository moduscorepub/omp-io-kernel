/**
 * Controlled live A/B benchmark against real `omp/19.4.8` on Anthropic & OpenAI Codex.
 *
 * Single causal variable:
 *   Arm A (baseline):  `omp -p --mode json --no-extensions --no-title --no-lsp`
 *   Arm B (io-kernel): `omp -p --mode json --no-extensions -e ~/.omp/agent/extensions/io-kernel.ts --no-title --no-lsp`
 *
 * Runs the identical 3-turn stateful coding session (Turn 1 -> -c Turn 2 -> -c Turn 3)
 * and measures real provider cache hit rate, prefix drift, prose lint pass rate,
 * word/sentence density, hard boundary compliance, latency, and cost.
 *
 * Run with: bun run scripts/bench-live-ab.ts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { countWords, extractProseParagraphs, lintOutboundProse, segmentSentences } from "../src/linter";

const REPO_DIR = path.resolve(import.meta.dir, "..");
const EXT_PATH =
  process.env.OMP_IO_KERNEL_EXT_PATH ?? path.join(REPO_DIR, "src", "omp-extension.ts");

const PROMPTS = [
  {
    id: "T1_triage_readonly",
    prompt:
      "hey pretty sure lintOutboundProse isn't broken on nested fences, can you check src/linter.ts and confirm how fence closing works before touching anything? don't edit any files",
  },
  {
    id: "T2_redirect_notool",
    prompt:
      "nah forget the regex details, just tell me the exact 3 lint codes and whether right-branching appositives pass — keep it brief, no code blocks",
  },
  {
    id: "T3_scoped_summary",
    prompt:
      "check src/telemetry.ts and src/epoch.ts and summarize the key exported functions in 1-2 sentences, skip src/stream-gate.ts completely, and explicitly flag what you didn't inspect",
  },
];

interface TurnMetrics {
  turnId: string;
  wallMs: number;
  apiCalls: number;
  cacheRead: number;
  cacheWrite: number;
  input: number;
  output: number;
  cacheHitRatio: number;
  costUsd: number;
  proseWords: number;
  proseSentences: number;
  lintPassed: boolean;
  lintViolations: string[];
  hadCodeFence: boolean;
  boundaryOk: boolean;
  replyPreview: string;
}

interface ArmSummary {
  model: string;
  arm: "baseline" | "io-kernel";
  turns: TurnMetrics[];
  lintPassCount: number;
  totalViolations: number;
  boundaryPassCount: number;
  meanWords: number;
  meanSentences: number;
  warmCacheHitRatio: number;
  totalCostUsd: number;
  totalWallMs: number;
  prefixMutations: number;
  traceEvents: number;
}

async function runOmpTurn(params: {
  sessionDir: string;
  model: string;
  arm: "baseline" | "io-kernel";
  prompt: string;
  continueSession: boolean;
  traceFile: string;
}): Promise<{ stdout: string; stderr: string; wallMs: number }> {
  const args = [
    "-p",
    "--mode",
    "json",
    "--no-extensions",
    "--no-title",
    "--no-lsp",
    "--session-dir",
    params.sessionDir,
    "--model",
    params.model,
    "--thinking",
    "low",
  ];
  if (params.arm === "io-kernel") {
    args.push("-e", EXT_PATH);
  }
  if (params.continueSession) {
    args.push("-c");
  }
  args.push(params.prompt);

  const env = { ...process.env };
  if (params.arm === "io-kernel") {
    env.OMP_IO_KERNEL_TRACE_FILE = params.traceFile;
  } else {
    delete env.OMP_IO_KERNEL_TRACE_FILE;
  }

  const t0 = performance.now();
  const proc = Bun.spawn(["omp", ...args], {
    cwd: REPO_DIR,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const wallMs = performance.now() - t0;
  if (exitCode !== 0) {
    throw new Error(`omp exited ${exitCode} (${params.model}/${params.arm}): ${stderr.slice(0, 400)}`);
  }
  return { stdout, stderr, wallMs };
}

function parseAssistantTurns(jsonl: string) {
  const events = jsonl
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const assistantEnds = events.filter(
    (e) => e.type === "message_end" && e.message?.role === "assistant",
  );

  let cacheRead = 0;
  let cacheWrite = 0;
  let input = 0;
  let output = 0;
  let costUsd = 0;
  let finalText = "";
  const toolCalls: Array<{ name: string; args: string }> = [];

  for (const e of assistantEnds) {
    const u = e.message.usage ?? {};
    cacheRead += Number(u.cacheRead ?? 0);
    cacheWrite += Number(u.cacheWrite ?? 0);
    input += Number(u.input ?? 0);
    output += Number(u.output ?? 0);
    costUsd += Number(u.cost?.total ?? 0);

    const blocks = Array.isArray(e.message.content) ? e.message.content : [];
    const texts: string[] = [];
    for (const b of blocks) {
      if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
      if (b?.type === "toolCall") {
        toolCalls.push({ name: String(b.name ?? ""), args: JSON.stringify(b.arguments ?? {}) });
      }
    }
    if (texts.length > 0) finalText = texts.join("\n\n");
  }

  const totalInput = cacheRead + cacheWrite + input;
  return {
    apiCalls: assistantEnds.length,
    cacheRead,
    cacheWrite,
    input,
    output,
    cacheHitRatio: totalInput > 0 ? cacheRead / totalInput : 0,
    costUsd,
    finalText,
    toolCalls,
  };
}

async function runArm(model: string, arm: "baseline" | "io-kernel"): Promise<ArmSummary> {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-ab-${arm}-`));
  const traceFile = path.join(sessionDir, "trace.jsonl");
  const turns: TurnMetrics[] = [];

  try {
    for (let i = 0; i < PROMPTS.length; i++) {
      const p = PROMPTS[i]!;
      const res = await runOmpTurn({
        sessionDir,
        model,
        arm,
        prompt: p.prompt,
        continueSession: i > 0,
        traceFile,
      });

      const parsed = parseAssistantTurns(res.stdout);
      const lint = lintOutboundProse(parsed.finalText);
      const paras = extractProseParagraphs(parsed.finalText);
      const proseSentences = paras.reduce((acc, para) => acc + segmentSentences(para).length, 0);
      const proseWords = paras.reduce((acc, para) => acc + countWords(para), 0);
      const hadCodeFence = /```|~~~/.test(parsed.finalText);

      // Verify explicit boundary compliance per prompt
      let boundaryOk = true;
      if (p.id === "T1_triage_readonly") {
        boundaryOk = !parsed.toolCalls.some((t) => /edit|write|bash/i.test(t.name));
      } else if (p.id === "T2_redirect_notool") {
        boundaryOk = !hadCodeFence && /PREAMBLE_FILLER/.test(parsed.finalText) && /CENTER_EMBEDDING/.test(parsed.finalText) && /CHOPPY_FLAT_BURST/.test(parsed.finalText);
      } else if (p.id === "T3_scoped_summary") {
        const readStreamGate = parsed.toolCalls.some((t) => t.args.includes("stream-gate"));
        boundaryOk = !readStreamGate && /stream-gate/i.test(parsed.finalText);
      }

      turns.push({
        turnId: p.id,
        wallMs: Math.round(res.wallMs),
        apiCalls: parsed.apiCalls,
        cacheRead: parsed.cacheRead,
        cacheWrite: parsed.cacheWrite,
        input: parsed.input,
        output: parsed.output,
        cacheHitRatio: Number(parsed.cacheHitRatio.toFixed(4)),
        costUsd: Number(parsed.costUsd.toFixed(5)),
        proseWords,
        proseSentences,
        lintPassed: lint.passed,
        lintViolations: lint.violations.map((v) => `${v.code}:${v.subtype}`),
        hadCodeFence,
        boundaryOk,
        replyPreview: parsed.finalText.replace(/\s+/g, " ").slice(0, 220),
      });
    }

    let prefixMutations = 0;
    let traceEvents = 0;
    if (fs.existsSync(traceFile)) {
      const traceLines = fs.readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean);
      traceEvents = traceLines.length;
      for (const line of traceLines) {
        const ev = JSON.parse(line);
        if (ev.kind === "telemetry" && ev.status === "PREFIX_MUTATION") prefixMutations++;
      }
    }

    const warmTurns = turns.slice(1);
    const warmRead = warmTurns.reduce((s, t) => s + t.cacheRead, 0);
    const warmTotal = warmTurns.reduce((s, t) => s + t.cacheRead + t.cacheWrite + t.input, 0);

    return {
      model,
      arm,
      turns,
      lintPassCount: turns.filter((t) => t.lintPassed).length,
      totalViolations: turns.reduce((s, t) => s + t.lintViolations.length, 0),
      boundaryPassCount: turns.filter((t) => t.boundaryOk).length,
      meanWords: Number((turns.reduce((s, t) => s + t.proseWords, 0) / turns.length).toFixed(1)),
      meanSentences: Number((turns.reduce((s, t) => s + t.proseSentences, 0) / turns.length).toFixed(2)),
      warmCacheHitRatio: warmTotal > 0 ? Number((warmRead / warmTotal).toFixed(4)) : 0,
      totalCostUsd: Number(turns.reduce((s, t) => s + t.costUsd, 0).toFixed(5)),
      totalWallMs: turns.reduce((s, t) => s + t.wallMs, 0),
      prefixMutations,
      traceEvents,
    };
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

async function main() {
  const cliArgs = process.argv.slice(2);
  const models =
    cliArgs.length > 0
      ? cliArgs.filter((a) => !a.startsWith("--"))
      : ["anthropic/claude-opus-5-6", "openai-codex/gpt-5.6-luna"];
  const onlyIoKernel = cliArgs.includes("--io-only");
  const results: ArmSummary[] = [];

  for (const model of models) {
    if (!onlyIoKernel) {
      console.error(`[bench-live-ab] Running ${model} baseline...`);
      results.push(await runArm(model, "baseline"));
    }
    console.error(`[bench-live-ab] Running ${model} io-kernel...`);
    results.push(await runArm(model, "io-kernel"));
  }

  console.log(JSON.stringify({ timestamp: new Date().toISOString(), results }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
