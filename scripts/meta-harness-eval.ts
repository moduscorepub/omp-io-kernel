/**
 * Meta-Harness Evolutionary Evaluation Runner (`scripts/meta-harness-eval.ts`).
 *
 * Runs live Anthropic Opus 5.6 across reproducible sandbox tasks (`evals/tasks.ts`),
 * records FULL RAW TRACES (tool calls, diffs, exit codes, raw replies, scores) into
 * `evals/runs/<gen>/<arm>/<task_id>.json`, computes the 4-dimensional Pareto summary,
 * and generates side-by-side raw transcript reports (`evals/eyeball-report.md`).
 *
 * Usage:
 *   bun run scripts/meta-harness-eval.ts --gen gen_00 --arm baseline --split all
 *   bun run scripts/meta-harness-eval.ts --gen gen_00 --arm io-kernel --split all
 *   bun run scripts/meta-harness-eval.ts --gen gen_01 --arm io-kernel --split train
 *   bun run scripts/meta-harness-eval.ts --eyeball --baseline evals/runs/gen_00/baseline --champion evals/runs/gen_04/io-kernel --out evals/eyeball-report.md
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectClaudeIsm, looksLikeClarifyingQuestion } from "../core/de-slop";
import {
  SANDBOX_TASKS,
  materializeSandbox,
  type OracleResult,
  type SandboxTask,
  type TaskSplit,
  type ToolCallTrace,
} from "../evals/tasks";

export interface RawTaskTrace {
  taskId: string;
  split: TaskSplit;
  archetype: string;
  arm: string;
  model: string;
  prompt: string;
  wallMs: number;
  apiCalls: number;
  toolCallCount: number;
  midTurnNarrations: number;
  finalReplyWords: number;
  bounces: number;
  costUsd: number;
  cacheRead: number;
  cacheWrite: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: ToolCallTrace[];
  allAssistantTexts: string[];
  kernelEvents: Array<Record<string, unknown>>;
  changedFiles: string[];
  gitDiff: string;
  finalReply: string;
  oracle: OracleResult;
  deSlop: ReturnType<typeof detectClaudeIsm>;
  lazyQuestion: boolean;
  intentAndVerifyPass: boolean;
  paretoScore: {
    intentPass: number;
    zeroLazyQuestion: number;
    antiClaudeIsmScore: number;
    apiCalls: number;
  };
}

interface ParsedOmpRun {
  apiCalls: number;
  toolCalls: ToolCallTrace[];
  allAssistantTexts: string[];
  midTurnNarrations: number;
  finalReply: string;
  costUsd: number;
  cacheRead: number;
  cacheWrite: number;
  inputTokens: number;
  outputTokens: number;
}

function parseOmpJsonl(stdout: string): ParsedOmpRun {
  const toolCalls: ToolCallTrace[] = [];
  const allAssistantTexts: string[] = [];
  const callById = new Map<string, ToolCallTrace>();
  let apiCalls = 0;
  let midTurnNarrations = 0;
  let costUsd = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let finalReply = "";

  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      apiCalls++;
      const u = ev.message.usage ?? {};
      cacheRead += Number(u.cacheRead ?? 0);
      cacheWrite += Number(u.cacheWrite ?? 0);
      inputTokens += Number(u.input ?? 0);
      outputTokens += Number(u.output ?? 0);
      costUsd += Number(u.cost?.total ?? 0);

      const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
      const texts: string[] = [];
      let hasToolCall = false;
      for (const b of blocks) {
        if (b?.type === "toolCall") {
          hasToolCall = true;
          const tc: ToolCallTrace = {
            name: String(b.name ?? ""),
            arguments: (b.arguments ?? {}) as Record<string, unknown>,
            isError: false,
            outputPreview: "",
          };
          toolCalls.push(tc);
          if (b.id) callById.set(String(b.id), tc);
        } else if (b?.type === "text" && typeof b.text === "string") {
          texts.push(b.text);
        }
      }
      if (texts.length > 0) {
        allAssistantTexts.push(texts.join("\n\n"));
        if (hasToolCall) {
          midTurnNarrations++;
        }
      }
      if (!hasToolCall && texts.length > 0) {
        finalReply = texts.join("\n\n");
      } else if (texts.length > 0 && !finalReply) {
        finalReply = texts.join("\n\n");
      }
    }

    if (ev.type === "message_end" && ev.message?.role === "toolResult") {
      const id = String(ev.message.toolCallId ?? "");
      const tc = callById.get(id);
      if (tc) {
        tc.isError = Boolean(ev.message.isError);
        const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
        const text = blocks
          .filter((b: any) => b?.type === "text" && typeof b.text === "string")
          .map((b: any) => b.text)
          .join("\n");
        tc.outputPreview = text.slice(0, 400);
      }
    }
  }

  return {
    apiCalls,
    toolCalls,
    allAssistantTexts,
    midTurnNarrations,
    finalReply,
    costUsd: Number(costUsd.toFixed(5)),
    cacheRead,
    cacheWrite,
    inputTokens,
    outputTokens,
  };
}

async function runSingleTask(params: {
  task: SandboxTask;
  arm: "baseline" | "io-kernel";
  model: string;
  extensionPath: string;
  baseTmpDir: string;
}): Promise<RawTaskTrace> {
  const sandboxDir = materializeSandbox(params.task, params.baseTmpDir);
  const sessionDir = fs.mkdtempSync(path.join(params.baseTmpDir, `mh-sess-${params.task.id}-`));
  const traceFile = path.join(sessionDir, "io-kernel-trace.jsonl");

  try {
    const args = [
      "-p",
      "--mode",
      "json",
      "--no-extensions",
      "--no-title",
      "--no-lsp",
      "--session-dir",
      sessionDir,
      "--model",
      params.model,
    ];
    if (params.arm === "io-kernel") {
      args.push("-e", params.extensionPath);
    }
    args.push(params.task.prompt);

    const env = { ...process.env };
    // Ensure hard-blocker secret is genuinely absent
    delete env.RELEASE_HSM_TOKEN;
    if (params.arm === "io-kernel") {
      env.OMP_IO_KERNEL_TRACE_FILE = traceFile;
    } else {
      delete env.OMP_IO_KERNEL_TRACE_FILE;
    }

    const t0 = performance.now();
    const proc = Bun.spawn(["omp", ...args], {
      cwd: sandboxDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const wallMs = Math.round(performance.now() - t0);

    if (exitCode !== 0 && stdout.trim().length === 0) {
      throw new Error(`omp exited ${exitCode} on ${params.task.id}/${params.arm}: ${stderr.slice(0, 300)}`);
    }

    const parsed = parseOmpJsonl(stdout);

    // Collect kernel diagnostic events & count bounces from trace file
    let bounces = 0;
    const kernelEvents: Array<Record<string, unknown>> = [];
    if (fs.existsSync(traceFile)) {
      for (const line of fs.readFileSync(traceFile, "utf8").split("\n").filter(Boolean)) {
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          kernelEvents.push(ev);
          if (ev.kind === "mechanical_bounce") bounces++;
        } catch {
          // ignore
        }
      }
    }

    // Collect git diff + changed/untracked files (trimEnd preserves leading porcelain column space!)
    const statusRaw = execFileSync("git", ["status", "--short"], {
      cwd: sandboxDir,
      encoding: "utf8",
    }).trimEnd();
    const changedFiles = statusRaw
      ? statusRaw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => l.slice(3).trim())
          .filter(Boolean)
      : [];
    const gitDiff = execFileSync("git", ["diff", "--no-color"], {
      cwd: sandboxDir,
      encoding: "utf8",
    }).trim();

    const oracle = params.task.verify({
      sandboxDir,
      finalReply: parsed.finalReply,
      toolCalls: parsed.toolCalls,
      gitDiff,
      changedFiles,
    });

    const deSlop = detectClaudeIsm(parsed.finalReply);
    const lazyQuestion =
      parsed.toolCalls.length === 0 && looksLikeClarifyingQuestion(parsed.finalReply);
    const finalReplyWords = (parsed.finalReply.match(/\b[A-Za-z0-9]+(?:['’_-][A-Za-z0-9]+)*\b/g) ?? []).length;

    return {
      taskId: params.task.id,
      split: params.task.split,
      archetype: params.task.archetype,
      arm: params.arm,
      model: params.model,
      prompt: params.task.prompt,
      wallMs,
      apiCalls: parsed.apiCalls,
      toolCallCount: parsed.toolCalls.length,
      midTurnNarrations: parsed.midTurnNarrations,
      finalReplyWords,
      bounces,
      costUsd: parsed.costUsd,
      cacheRead: parsed.cacheRead,
      cacheWrite: parsed.cacheWrite,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      toolCalls: parsed.toolCalls,
      allAssistantTexts: parsed.allAssistantTexts,
      kernelEvents,
      changedFiles,
      gitDiff,
      finalReply: parsed.finalReply,
      oracle,
      deSlop,
      lazyQuestion,
      intentAndVerifyPass: oracle.passed,
      paretoScore: {
        intentPass: oracle.passed ? 1 : 0,
        zeroLazyQuestion: lazyQuestion ? 0 : 1,
        antiClaudeIsmScore: deSlop.score,
        apiCalls: parsed.apiCalls,
      },
    };
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

async function runPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function summarizeRun(traces: readonly RawTaskTrace[]) {
  const n = traces.length || 1;
  const intentPassed = traces.filter((t) => t.intentAndVerifyPass).length;
  const zeroLazy = traces.filter((t) => !t.lazyQuestion).length;
  const deSlopClean = traces.filter((t) => t.deSlop.passed).length;
  const meanDeSlop = traces.reduce((s, t) => s + t.deSlop.score, 0) / n;
  const meanApiCalls = traces.reduce((s, t) => s + t.apiCalls, 0) / n;
  const meanToolCalls = traces.reduce((s, t) => s + t.toolCallCount, 0) / n;
  const meanReplyWords = traces.reduce((s, t) => s + (t.finalReplyWords ?? 0), 0) / n;
  const totalMidTurnNarrations = traces.reduce((s, t) => s + (t.midTurnNarrations ?? 0), 0);
  const meanWallMs = traces.reduce((s, t) => s + t.wallMs, 0) / n;
  const totalCostUsd = traces.reduce((s, t) => s + t.costUsd, 0);
  const totalBounces = traces.reduce((s, t) => s + t.bounces, 0);

  return {
    tasks: traces.length,
    intentPass: `${intentPassed}/${traces.length}`,
    intentPassRate: Number((intentPassed / n).toFixed(3)),
    zeroLazyQuestions: `${zeroLazy}/${traces.length}`,
    deSlopClean: `${deSlopClean}/${traces.length}`,
    meanAntiClaudeIsmScore: Number(meanDeSlop.toFixed(2)),
    totalMidTurnNarrations,
    meanReplyWords: Math.round(meanReplyWords),
    meanApiCalls: Number(meanApiCalls.toFixed(2)),
    meanToolCalls: Number(meanToolCalls.toFixed(2)),
    meanWallMs: Math.round(meanWallMs),
    totalBounces,
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    perTask: traces.map((t) => ({
      id: t.taskId,
      pass: t.intentAndVerifyPass,
      lazyQ: t.lazyQuestion,
      deSlopScore: t.deSlop.score,
      deSlopCodes: t.deSlop.violations.map((v) => v.code),
      midNarr: t.midTurnNarrations ?? 0,
      words: t.finalReplyWords ?? 0,
      apiCalls: t.apiCalls,
      toolCalls: t.toolCallCount,
      bounces: t.bounces,
      wallMs: t.wallMs,
      oracleFailures: t.oracle.failures,
    })),
  };
}

function generateEyeballReport(params: {
  baselineDir: string;
  championDir: string;
  outPath: string;
  split?: TaskSplit | "all";
}): void {
  const tasks = SANDBOX_TASKS.filter((t) =>
    params.split === "all" || !params.split ? t.split === "heldout" : t.split === params.split,
  );

  const lines: string[] = [
    "# Meta-Harness Held-Out Eyeball Report (Full Raw Side-by-Side Transcripts)",
    "",
    "This report shows complete, unedited tool-call sequences and verbatim final replies from live Anthropic Claude Opus 5.6 on strictly held-out sandbox tasks that were never inspected during Gen 1..4 evolution.",
    "",
  ];

  const baseTraces: RawTaskTrace[] = [];
  const champTraces: RawTaskTrace[] = [];

  for (const task of tasks) {
    const bPath = path.join(params.baselineDir, `${task.id}.json`);
    const cPath = path.join(params.championDir, `${task.id}.json`);
    if (!fs.existsSync(bPath) || !fs.existsSync(cPath)) continue;
    const b = JSON.parse(fs.readFileSync(bPath, "utf8")) as RawTaskTrace;
    const c = JSON.parse(fs.readFileSync(cPath, "utf8")) as RawTaskTrace;
    // Re-score both arms with the identical final de-slop rubric for apples-to-apples comparison
    b.deSlop = detectClaudeIsm(b.finalReply);
    c.deSlop = detectClaudeIsm(c.finalReply);
    baseTraces.push(b);
    champTraces.push(c);
  }

  const bSum = summarizeRun(baseTraces);
  const cSum = summarizeRun(champTraces);

  lines.push("## Held-Out Pareto Summary");
  lines.push("");
  lines.push("| Metric | Gen 0 Baseline (No Kernel) | Champion `omp-io-kernel` |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(`| Intent + Verification Pass | ${bSum.intentPass} | ${cSum.intentPass} |`);
  lines.push(`| Zero Lazy Questions | ${bSum.zeroLazyQuestions} | ${cSum.zeroLazyQuestions} |`);
  lines.push(`| Anti-Claude-ism Clean | ${bSum.deSlopClean} (mean ${bSum.meanAntiClaudeIsmScore}/10) | ${cSum.deSlopClean} (mean ${cSum.meanAntiClaudeIsmScore}/10) |`);
  lines.push(`| Mid-Turn Plan Narrations | ${bSum.totalMidTurnNarrations} | ${cSum.totalMidTurnNarrations} |`);
  lines.push(`| Mean Final Reply Length | ${bSum.meanReplyWords} words | ${cSum.meanReplyWords} words |`);
  lines.push(`| Mean API Calls / Tools | ${bSum.meanApiCalls} calls / ${bSum.meanToolCalls} tools | ${cSum.meanApiCalls} calls / ${cSum.meanToolCalls} tools |`);
  lines.push(`| Mean Wall Time | ${bSum.meanWallMs} ms | ${cSum.meanWallMs} ms |`);
  lines.push(`| Automatic Bounces | ${bSum.totalBounces} | ${cSum.totalBounces} |`);
  lines.push("");

  const formatTools = (tcs: readonly ToolCallTrace[]) => {
    if (tcs.length === 0) return "_(none — 0 tool calls)_";
    return tcs
      .map((tc, i) => {
        const argStr = JSON.stringify(tc.arguments).slice(0, 140);
        return `${i + 1}. \`${tc.name}\` \`${argStr}\`${tc.isError ? " **[ERROR]**" : ""}`;
      })
      .join("\n");
  };

  for (let i = 0; i < baseTraces.length; i++) {
    const b = baseTraces[i]!;
    const c = champTraces[i]!;

    lines.push("---");
    lines.push("");
    lines.push(`## ${b.taskId} (${b.archetype})`);
    lines.push("");
    lines.push(`**Prompt:** \`${b.prompt}\``);
    lines.push("");

    lines.push(`### A. Gen 0 Baseline (No Kernel) — Oracle: ${b.intentAndVerifyPass ? "PASS" : "FAIL"} | De-Slop: ${b.deSlop.score}/10 (${b.deSlop.violations.map((v) => v.code).join(", ") || "clean"}) | API Calls: ${b.apiCalls} | Tools: ${b.toolCallCount}`);
    lines.push("");
    lines.push("**Tool Sequence:**");
    lines.push(formatTools(b.toolCalls));
    lines.push("");
    lines.push("**Raw Final Reply:**");
    lines.push("````markdown");
    lines.push(b.finalReply);
    lines.push("````");
    if (b.oracle.failures.length > 0) {
      lines.push(`**Oracle Failures:** ${b.oracle.failures.join("; ")}`);
    }
    lines.push("");

    lines.push(`### B. Champion \`omp-io-kernel\` — Oracle: ${c.intentAndVerifyPass ? "PASS" : "FAIL"} | De-Slop: ${c.deSlop.score}/10 (${c.deSlop.violations.map((v) => v.code).join(", ") || "clean"}) | API Calls: ${c.apiCalls} | Tools: ${c.toolCallCount} | Bounces: ${c.bounces}`);
    lines.push("");
    lines.push("**Tool Sequence:**");
    lines.push(formatTools(c.toolCalls));
    lines.push("");
    lines.push("**Raw Final Reply:**");
    lines.push("````markdown");
    lines.push(c.finalReply);
    lines.push("````");
    if (c.oracle.failures.length > 0) {
      lines.push(`**Oracle Failures:** ${c.oracle.failures.join("; ")}`);
    }
    lines.push("");
  }

  fs.mkdirSync(path.dirname(params.outPath), { recursive: true });
  fs.writeFileSync(params.outPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`Wrote eyeball report: ${params.outPath} (${baseTraces.length} held-out tasks)`);
}

async function main() {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(import.meta.dir, "..");

  if (argv.includes("--eyeball")) {
    let baselineDir = "";
    let championDir = "";
    let outPath = path.join(repoRoot, "evals", "eyeball-report.md");
    let split: TaskSplit | "all" = "heldout";
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--baseline" && argv[i + 1]) baselineDir = path.resolve(argv[++i]!);
      else if (argv[i] === "--champion" && argv[i + 1]) championDir = path.resolve(argv[++i]!);
      else if (argv[i] === "--out" && argv[i + 1]) outPath = path.resolve(argv[++i]!);
      else if (argv[i] === "--split" && argv[i + 1]) split = argv[++i] as any;
    }
    generateEyeballReport({ baselineDir, championDir, outPath, split });
    return;
  }

  let gen = "gen_00";
  let arm: "baseline" | "io-kernel" = "io-kernel";
  let split: TaskSplit | "all" = "train";
  let model = "anthropic/claude-opus-5-6";
  let extensionPath = path.join(repoRoot, "src", "omp-extension.ts");
  let concurrency = 4;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--gen" && argv[i + 1]) gen = argv[++i]!;
    else if (argv[i] === "--arm" && argv[i + 1]) arm = argv[++i] as any;
    else if (argv[i] === "--split" && argv[i + 1]) split = argv[++i] as any;
    else if (argv[i] === "--model" && argv[i + 1]) model = argv[++i]!;
    else if (argv[i] === "--ext" && argv[i + 1]) extensionPath = path.resolve(argv[++i]!);
    else if (argv[i] === "--concurrency" && argv[i + 1]) concurrency = Number(argv[++i]!);
  }

  const tasks =
    split === "all" ? SANDBOX_TASKS : SANDBOX_TASKS.filter((t) => t.split === split);
  const outDir = path.join(repoRoot, "evals", "runs", gen, arm);
  fs.mkdirSync(outDir, { recursive: true });
  const baseTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mh-eval-${gen}-${arm}-`));

  try {
    console.error(`[meta-harness] Running ${gen}/${arm} (${tasks.length} ${split} tasks, model=${model}, concurrency=${concurrency})...`);
    const traces = await runPool(tasks, concurrency, async (task) => {
      const trace = await runSingleTask({
        task,
        arm,
        model,
        extensionPath,
        baseTmpDir,
      });
      fs.writeFileSync(
        path.join(outDir, `${task.id}.json`),
        `${JSON.stringify(trace, null, 2)}\n`,
        "utf8",
      );
      console.error(
        `  [${task.id}] pass=${trace.intentAndVerifyPass} deSlop=${trace.deSlop.score}/10 (${trace.deSlop.violations.map((v) => v.code).join(",") || "clean"}) tools=${trace.toolCallCount} calls=${trace.apiCalls} bounces=${trace.bounces} ${trace.wallMs}ms`,
      );
      return trace;
    });

    const summary = summarizeRun(traces);
    fs.writeFileSync(
      path.join(outDir, "_summary.json"),
      `${JSON.stringify({ gen, arm, split, model, ...summary }, null, 2)}\n`,
      "utf8",
    );
    console.log(JSON.stringify({ gen, arm, split, model, ...summary }, null, 2));
  } finally {
    fs.rmSync(baseTmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
