/**
 * Read-only offline corpus telemetry audit for omp-io-kernel (Step 0 Kill-Test).
 *
 * Parses local OMP JSONL session logs and emits STRICTLY aggregate numeric metrics
 * (zero prompts, zero responses, zero file paths, zero session identifiers).
 *
 * Run with:
 *   bun run scripts/audit-session-telemetry.ts
 *   bun run scripts/audit-session-telemetry.ts --recent-days 30
 *   bun run scripts/audit-session-telemetry.ts --sessions-dir /path/to/sessions
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lintOutboundProse, type LintViolation } from "../src/linter";
import { PULSE_SENTINEL, KERNEL_TAG, RETRY_TAG } from "../src/protocol";

interface Args {
  sessionsDir: string;
  recentDays: number | null;
  minTurns: number;
  maxSessions: number | null;
}

function parseArgs(argv: string[]): Args {
  let sessionsDir =
    process.env.OMP_SESSIONS_DIR ?? path.join(os.homedir(), ".omp", "agent", "sessions");
  let recentDays: number | null = null;
  let minTurns = 4;
  let maxSessions: number | null = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sessions-dir" && argv[i + 1]) {
      sessionsDir = argv[++i]!;
    } else if (a === "--recent-days" && argv[i + 1]) {
      recentDays = Number(argv[++i]!);
    } else if (a === "--min-turns" && argv[i + 1]) {
      minTurns = Number(argv[++i]!);
    } else if (a === "--max-sessions" && argv[i + 1]) {
      maxSessions = Number(argv[++i]!);
    }
  }

  return { sessionsDir, recentDays, minTurns, maxSessions };
}

function collectJsonlFiles(root: string): Array<{ filePath: string; mtimeMs: number }> {
  const out: Array<{ filePath: string; mtimeMs: number }> = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          out.push({ filePath: full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore unreadable files
        }
      }
    }
  }
  return out;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

function summarize(values: number[]) {
  if (values.length === 0) {
    return { n: 0, mean: 0, p25: 0, p50: 0, p75: 0, p90: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    mean: Number((sum / sorted.length).toFixed(2)),
    p25: Number(quantile(sorted, 0.25).toFixed(2)),
    p50: Number(quantile(sorted, 0.5).toFixed(2)),
    p75: Number(quantile(sorted, 0.75).toFixed(2)),
    p90: Number(quantile(sorted, 0.9).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

function classifyProvider(raw: unknown): "anthropic" | "openai" | "other" {
  const s = String(raw ?? "").toLowerCase();
  if (s.includes("anthropic") || s.includes("claude")) return "anthropic";
  if (s.includes("openai") || s.includes("codex")) return "openai";
  return "other";
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text") {
      const t = (b as Record<string, unknown>).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n\n");
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const IDENT_RE = /\b(?:[a-z][a-z0-9]*(?:_[a-z0-9]+){2,}|[a-z][a-zA-Z0-9]{11,})\b/g;

function extractDistinctiveTokens(text: string, limit = 60): Set<string> {
  const out = new Set<string>();
  // Sample head + tail of long outputs to keep O(1) per toolResult
  const sample =
    text.length > 8000 ? `${text.slice(0, 4000)}\n${text.slice(-4000)}` : text;
  const matches = sample.match(IDENT_RE);
  if (!matches) return out;
  for (const m of matches) {
    if (m.length >= 12 && m.length <= 64) {
      out.add(m);
      if (out.size >= limit) break;
    }
  }
  return out;
}

const FP_META_ACTION_RE =
  /^(?:i have updated\b|i checked\b|here (?:is|are|'s) (?:the )?(?:exact |root |actual |full |direct |updated |fixed |complete )?(?:root cause|fix|diff|patch|result|output|change|error|issue|cause|answer|path|command|plan|status|config|file|table|code))/i;
const FP_UNQUOTED_CALL_RE = /\b[A-Za-z_][A-Za-z0-9_]*\([^()]{8,}\)/;
const FP_INDENTED_CODE_RE = /^(?: {4}|\t)\S/m;
const FP_PAREN_URL_RE = /\[[^\]]*\]\([^)\s]*\([^)\s]*\)[^)\s]*\)/;

function classifyLintFpClasses(markdown: string, violations: readonly LintViolation[]): string[] {
  const classes = new Set<string>();
  for (const v of violations) {
    if (v.code === "PREAMBLE_FILLER" && v.subtype === "meta_announcement") {
      if (
        /^i have updated\b/i.test(v.excerpt) ||
        /^i checked\b/i.test(v.excerpt) ||
        /^here (?:is|are|'s)\b/i.test(v.excerpt) ||
        FP_META_ACTION_RE.test(markdown.trimStart())
      ) {
        classes.add("FP_12_13_14_meta_action");
      }
    }
    if (v.code === "CENTER_EMBEDDING" && v.subtype === "mid_clause_parenthetical") {
      if (FP_UNQUOTED_CALL_RE.test(markdown) && markdown.includes(v.excerpt)) {
        // Check character directly preceding excerpt in markdown
        const idx = markdown.indexOf(v.excerpt);
        if (idx > 0 && /[A-Za-z0-9_]/.test(markdown[idx - 1] ?? "")) {
          classes.add("FP_7_unquoted_func_call");
        }
      }
      if (FP_PAREN_URL_RE.test(markdown)) {
        classes.add("FP_8_balanced_paren_url");
      }
    }
    if (FP_INDENTED_CODE_RE.test(markdown) && v.code === "CHOPPY_FLAT_BURST") {
      classes.add("FP_5_indented_code_block");
    }
  }
  return [...classes];
}

interface TurnRecord {
  provider: "anthropic" | "openai" | "other";
  toolOutputTokens: number;
  toolOutputTokensByName: Record<string, number>;
  apiCalls: number;
  readPaths: Set<string>;
  editedPathsBeforeRead: Set<string>;
  distinctiveToolTokens: Set<string>;
  assistantProse: string;
  allAssistantAndArgsText: string;
  totalOutputTokens: number;
}

interface ProviderBucket {
  sessionsTotal: number;
  sessionsDeep: number; // >= minTurns
  userTurnsPerDeepSession: number[];
  apiCallsPerUserTurn: number[];
  toolTokensPerUserTurn: number[];
  toolTokensByToolName: Record<string, number>;
  apiCallsTotal: number;
  warmApiCalls: number;
  warmCacheReadTokens: number;
  warmTotalInputTokens: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  costInputUsd: number;
  costCacheReadUsd: number;
  costCacheWriteUsd: number;
  costOutputUsd: number;
  costTotalUsd: number;
  // Idle-TTL gap metrics (Hunch 1)
  consecutiveCallPairs: number;
  idleGt5mCalls: number;
  idleGt5mHighCtx40kCalls: number;
  idleGt5mHighCtx20kCalls: number;
  idle5mTo30mHighCtx40kCalls: number;
  idle30mTo60mHighCtx40kCalls: number;
  idleGt60mCalls: number;
  idleGt60mHighCtx40kCalls: number;
  idleGt60mColdWrites: number;
  idleGt5mCacheWriteTokens: number;
  idleGt5mCacheWriteUsd: number;
  idle5mTo30mCacheWriteTokens: number;
  idle5mTo30mCacheWriteUsd: number;
  idle30mTo60mCacheWriteTokens: number;
  idle30mTo60mCacheWriteUsd: number;
  idleGt60mCacheWriteTokens: number;
  idleGt60mCacheWriteUsd: number;
  // Reuse upper bound (p_rr)
  foldEligibleTurns: number; // toolTokens >= 2500
  reusedLag0Turns: number;
  reusedLag1Turns: number;
  // Linter metrics
  proseRepliesChecked: number;
  proseRepliesFlagged: number;
  proseRepliesFlaggedOnlyByKnownFp: number;
  proseRepliesFlaggedNonFp: number;
  lintSubtypeCounts: Record<string, number>;
  lintFpClassCounts: Record<string, number>;
}

function createProviderBucket(): ProviderBucket {
  return {
    sessionsTotal: 0,
    sessionsDeep: 0,
    userTurnsPerDeepSession: [],
    apiCallsPerUserTurn: [],
    toolTokensPerUserTurn: [],
    toolTokensByToolName: {},
    apiCallsTotal: 0,
    warmApiCalls: 0,
    warmCacheReadTokens: 0,
    warmTotalInputTokens: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    costInputUsd: 0,
    costCacheReadUsd: 0,
    costCacheWriteUsd: 0,
    costOutputUsd: 0,
    costTotalUsd: 0,
    consecutiveCallPairs: 0,
    idleGt5mCalls: 0,
    idleGt5mHighCtx40kCalls: 0,
    idleGt5mHighCtx20kCalls: 0,
    idle5mTo30mHighCtx40kCalls: 0,
    idle30mTo60mHighCtx40kCalls: 0,
    idleGt60mCalls: 0,
    idleGt60mHighCtx40kCalls: 0,
    idleGt60mColdWrites: 0,
    idleGt5mCacheWriteTokens: 0,
    idleGt5mCacheWriteUsd: 0,
    idle5mTo30mCacheWriteTokens: 0,
    idle5mTo30mCacheWriteUsd: 0,
    idle30mTo60mCacheWriteTokens: 0,
    idle30mTo60mCacheWriteUsd: 0,
    idleGt60mCacheWriteTokens: 0,
    idleGt60mCacheWriteUsd: 0,
    foldEligibleTurns: 0,
    reusedLag0Turns: 0,
    reusedLag1Turns: 0,
    proseRepliesChecked: 0,
    proseRepliesFlagged: 0,
    proseRepliesFlaggedOnlyByKnownFp: 0,
    proseRepliesFlaggedNonFp: 0,
    lintSubtypeCounts: {},
    lintFpClassCounts: {},
  };
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function estimateFoldSavings(params: {
  medianM: number;
  meanCallsPerTurn: number;
  medianDeltaTools: number;
  pRr: number;
  staticZone1Tokens?: number;
  cFold?: number;
  deltaRe?: number;
  oCall?: number;
}): {
  breakEvenNRem: number;
  appendOnlyInputEq: number;
  forkFoldInputEq: number;
  netInputEqSavingsPct: number;
} {
  const S = params.staticZone1Tokens ?? 20_000;
  const M = Math.max(1, Math.round(params.medianM));
  const m = Math.max(1, Math.round(params.meanCallsPerTurn));
  const deltaTools = params.medianDeltaTools;
  const cFold = params.cFold ?? 600;
  const pRr = params.pRr;
  const deltaRe = params.deltaRe ?? Math.min(4_000, Math.max(1_000, deltaTools * 0.4));
  const oCall = params.oCall ?? 100;
  const r = 0.1;
  const w = 1.25;
  const rhoOut = 5.0;

  // Approximate append-only baseline across M turns (assuming OMP native pruning already reflected
  // in empirical deltaTools, and a single shake/compaction if context exceeds 120k)
  let appendOnlyInputEq = 0;
  let ctx = S;
  for (let k = 0; k < M; k++) {
    const stepTool = m > 1 ? deltaTools / (m - 1) : 0;
    for (let s = 0; s < m; s++) {
      const added = s === 0 ? 300 : stepTool;
      appendOnlyInputEq += r * ctx + w * added;
      ctx += added;
    }
    ctx += 300; // assistant reply
  }

  let forkFoldInputEq = 0;
  let trunk = S;
  for (let k = 0; k < M; k++) {
    let branchCtx = trunk;
    const stepTool = m > 1 ? deltaTools / (m - 1) : 0;
    for (let s = 0; s < m; s++) {
      const added = s === 0 ? 300 : stepTool;
      forkFoldInputEq += r * branchCtx + w * added;
      branchCtx += added;
    }
    if (deltaTools > 2500) {
      // Next turn writes folded commit (~cFold) against trunk + expected re-read tax
      forkFoldInputEq +=
        w * cFold + pRr * (w * deltaRe + r * trunk + rhoOut * oCall);
      trunk += cFold;
    } else {
      trunk = branchCtx + 300;
    }
  }

  const denom = r * Math.max(1, deltaTools - cFold);
  const avgTrunk = S + (M / 2) * cFold;
  const breakEvenNRem =
    deltaTools > cFold
      ? (w * cFold + pRr * (w * deltaRe + r * avgTrunk + rhoOut * oCall)) / denom
      : Infinity;

  const netInputEqSavingsPct =
    appendOnlyInputEq > 0
      ? ((appendOnlyInputEq - forkFoldInputEq) / appendOnlyInputEq) * 100
      : 0;

  return {
    breakEvenNRem: Number(breakEvenNRem.toFixed(2)),
    appendOnlyInputEq: Math.round(appendOnlyInputEq),
    forkFoldInputEq: Math.round(forkFoldInputEq),
    netInputEqSavingsPct: Number(netInputEqSavingsPct.toFixed(2)),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const nowMs = Date.now();
  const cutoffMs =
    args.recentDays !== null ? nowMs - args.recentDays * 24 * 60 * 60 * 1000 : null;

  let files = collectJsonlFiles(args.sessionsDir);
  if (cutoffMs !== null) {
    files = files.filter((f) => f.mtimeMs >= cutoffMs);
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (args.maxSessions !== null) {
    files = files.slice(0, args.maxSessions);
  }

  const buckets: Record<"anthropic" | "openai" | "other", ProviderBucket> = {
    anthropic: createProviderBucket(),
    openai: createProviderBucket(),
    other: createProviderBucket(),
  };

  // Lifecycle defect incidence counters
  const lifecycle = {
    sessionsScanned: files.length,
    sessionsWithCompaction: 0,
    totalCompactionEvents: 0,
    sessionsWithProviderSwitch: 0,
    totalProviderSwitches: 0,
    userMessagesTotal: 0,
    userMessagesBareString: 0,
    userMessagesMultiBlock: 0,
    userMessagesWithImage: 0,
    userMessagesMentioningSentinel: 0,
    assistantMessagesTotal: 0,
    assistantAbortedOrError: 0,
    assistantZeroTokens: 0,
    parseErrors: 0,
  };

  for (const file of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file.filePath, "utf8");
    } catch {
      continue;
    }

    const lines = raw.split("\n");
    const turns: TurnRecord[] = [];
    let currentTurn: TurnRecord | null = null;
    let currentTurnReadPaths = new Set<string>();
    const sessionProviders = new Set<"anthropic" | "openai" | "other">();
    let prevProvider: "anthropic" | "openai" | "other" | null = null;
    let sessionHadSwitch = false;
    let sessionHadCompaction = false;

    // Per-provider last call state inside this session for idle-TTL tracking
    const lastCallByProvider: Partial<
      Record<"anthropic" | "openai" | "other", { tsMs: number; ctxTokens: number }>
    > = {};

    for (const line of lines) {
      if (!line) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line);
      } catch {
        lifecycle.parseErrors++;
        continue;
      }

      if (entry.type === "compaction") {
        lifecycle.totalCompactionEvents++;
        sessionHadCompaction = true;
        // Compaction resets warm context tracking
        delete lastCallByProvider.anthropic;
        delete lastCallByProvider.openai;
        continue;
      }

      if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
        continue;
      }

      const msg = entry.message as Record<string, unknown>;
      const role = String(msg.role ?? "");

      if (role === "user") {
        lifecycle.userMessagesTotal++;
        if (typeof msg.content === "string") {
          lifecycle.userMessagesBareString++;
          if (
            msg.content.includes(PULSE_SENTINEL) ||
            msg.content.includes(`<${KERNEL_TAG}>`) ||
            msg.content.includes(`<${RETRY_TAG}>`)
          ) {
            lifecycle.userMessagesMentioningSentinel++;
          }
        } else if (Array.isArray(msg.content)) {
          if (msg.content.length > 1) lifecycle.userMessagesMultiBlock++;
          let hasImg = false;
          let hasSentinel = false;
          for (const b of msg.content) {
            if (!b || typeof b !== "object") continue;
            const rec = b as Record<string, unknown>;
            if (rec.type === "image") hasImg = true;
            if (
              rec.type === "text" &&
              typeof rec.text === "string" &&
              (rec.text.includes(PULSE_SENTINEL) ||
                rec.text.includes(`<${KERNEL_TAG}>`) ||
                rec.text.includes(`<${RETRY_TAG}>`))
            ) {
              hasSentinel = true;
            }
          }
          if (hasImg) lifecycle.userMessagesWithImage++;
          if (hasSentinel) lifecycle.userMessagesMentioningSentinel++;
        }

        if (currentTurn) turns.push(currentTurn);
        currentTurn = {
          provider: prevProvider ?? "other",
          toolOutputTokens: 0,
          toolOutputTokensByName: {},
          apiCalls: 0,
          readPaths: new Set<string>(),
          editedPathsBeforeRead: new Set<string>(),
          distinctiveToolTokens: new Set<string>(),
          assistantProse: "",
          allAssistantAndArgsText: "",
          totalOutputTokens: 0,
        };
        currentTurnReadPaths = new Set<string>();
        continue;
      }

      if (role === "toolResult") {
        if (!currentTurn) continue;
        const toolName = String(msg.toolName ?? "unknown").toLowerCase();
        const text = extractTextFromContent(msg.content);
        const toks = estimateTokens(text);
        currentTurn.toolOutputTokens += toks;
        currentTurn.toolOutputTokensByName[toolName] =
          (currentTurn.toolOutputTokensByName[toolName] ?? 0) + toks;
        for (const tok of extractDistinctiveTokens(text)) {
          if (currentTurn.distinctiveToolTokens.size < 120) {
            currentTurn.distinctiveToolTokens.add(tok);
          }
        }
        continue;
      }

      if (role === "assistant") {
        lifecycle.assistantMessagesTotal++;
        const provider = classifyProvider(msg.provider);
        sessionProviders.add(provider);
        const bucket = buckets[provider];

        if (prevProvider !== null && prevProvider !== provider) {
          lifecycle.totalProviderSwitches++;
          sessionHadSwitch = true;
        }
        prevProvider = provider;
        if (currentTurn) currentTurn.provider = provider;

        const stopReason = String(msg.stopReason ?? "");
        const usage = (msg.usage ?? {}) as Record<string, unknown>;
        const uInput = Number(usage.input ?? 0);
        const uRead = Number(usage.cacheRead ?? 0);
        const uWrite = Number(usage.cacheWrite ?? 0);
        const uOut = Number(usage.output ?? 0);
        const uReasoning = Number(usage.reasoningTokens ?? 0);
        const totalIn = uInput + uRead + uWrite;
        const totalTokens = Number(usage.totalTokens ?? totalIn + uOut);

        if (stopReason === "aborted" || stopReason === "error") {
          lifecycle.assistantAbortedOrError++;
        }
        if (totalTokens === 0) {
          lifecycle.assistantZeroTokens++;
        }

        const cost = (usage.cost ?? {}) as Record<string, unknown>;
        const cIn = Number(cost.input ?? 0);
        const cRead = Number(cost.cacheRead ?? 0);
        const cWrite = Number(cost.cacheWrite ?? 0);
        const cOut = Number(cost.output ?? 0);
        const cTot = Number(cost.total ?? cIn + cRead + cWrite + cOut);

        bucket.apiCallsTotal++;
        bucket.totalInputTokens += uInput;
        bucket.totalCacheReadTokens += uRead;
        bucket.totalCacheWriteTokens += uWrite;
        bucket.totalOutputTokens += uOut;
        bucket.totalReasoningTokens += uReasoning;
        bucket.costInputUsd += cIn;
        bucket.costCacheReadUsd += cRead;
        bucket.costCacheWriteUsd += cWrite;
        bucket.costOutputUsd += cOut;
        bucket.costTotalUsd += cTot;

        const tsMs = parseTimestampMs(msg.timestamp ?? entry.timestamp);
        const prevCall = lastCallByProvider[provider];
        if (prevCall && totalIn > 0) {
          bucket.warmApiCalls++;
          bucket.warmCacheReadTokens += uRead;
          bucket.warmTotalInputTokens += totalIn;
          if (tsMs !== null) {
            const dtMs = tsMs - prevCall.tsMs;
            if (dtMs >= 0) {
              bucket.consecutiveCallPairs++;
              if (dtMs > 300_000) {
                bucket.idleGt5mCalls++;
                bucket.idleGt5mCacheWriteTokens += uWrite;
                bucket.idleGt5mCacheWriteUsd += cWrite;
                if (prevCall.ctxTokens > 20_000) bucket.idleGt5mHighCtx20kCalls++;
                if (prevCall.ctxTokens > 40_000) {
                  bucket.idleGt5mHighCtx40kCalls++;
                  if (dtMs <= 1_800_000) {
                    bucket.idle5mTo30mHighCtx40kCalls++;
                    bucket.idle5mTo30mCacheWriteTokens += uWrite;
                    bucket.idle5mTo30mCacheWriteUsd += cWrite;
                  } else if (dtMs <= 3_600_000) {
                    bucket.idle30mTo60mHighCtx40kCalls++;
                    bucket.idle30mTo60mCacheWriteTokens += uWrite;
                    bucket.idle30mTo60mCacheWriteUsd += cWrite;
                  } else {
                    bucket.idleGt60mHighCtx40kCalls++;
                  }
                }
                if (dtMs > 3_600_000) {
                  bucket.idleGt60mCalls++;
                  bucket.idleGt60mCacheWriteTokens += uWrite;
                  bucket.idleGt60mCacheWriteUsd += cWrite;
                  if (uWrite > 10_000 && uWrite > uRead * 0.5) {
                    bucket.idleGt60mColdWrites++;
                  }
                }
              }
            }
          }
        }
        if (tsMs !== null && totalIn > 0 && stopReason !== "aborted" && stopReason !== "error") {
          lastCallByProvider[provider] = { tsMs, ctxTokens: totalIn };
        }

        // Inspect assistant blocks for tool calls + pure prose linting
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        let hasToolCalls = false;
        const proseParts: string[] = [];

        for (const b of blocks) {
          if (!b || typeof b !== "object") continue;
          const rec = b as Record<string, unknown>;
          const t = String(rec.type ?? "");
          if (t === "toolCall" || t === "tool_use" || t === "function_call") {
            hasToolCalls = true;
            const name = String(rec.name ?? "").toLowerCase();
            const argObj = (rec.arguments ?? {}) as Record<string, unknown>;
            const fileArg = String(
              argObj.path ?? argObj.file_path ?? argObj.file ?? argObj.target ?? "",
            );
            if (currentTurn) {
              if (fileArg) {
                if (name === "read" || name === "view_file") {
                  currentTurn.readPaths.add(fileArg);
                  currentTurnReadPaths.add(fileArg);
                } else if (
                  (name === "edit" || name === "write" || name === "patch") &&
                  !currentTurnReadPaths.has(fileArg)
                ) {
                  currentTurn.editedPathsBeforeRead.add(fileArg);
                }
              }
              const argJson = JSON.stringify(argObj);
              if (currentTurn.allAssistantAndArgsText.length < 16000) {
                currentTurn.allAssistantAndArgsText += `\n${argJson.slice(0, 2000)}`;
              }
            }
          } else if (t === "text" && typeof rec.text === "string") {
            proseParts.push(rec.text);
          }
        }

        const prose = proseParts.join("\n\n");
        if (currentTurn) {
          currentTurn.apiCalls++;
          currentTurn.totalOutputTokens += uOut;
          if (!hasToolCalls && prose.trim().length > 0) {
            currentTurn.assistantProse = prose;
          }
          if (currentTurn.allAssistantAndArgsText.length < 16000 && prose.length > 0) {
            currentTurn.allAssistantAndArgsText += `\n${prose.slice(0, 2000)}`;
          }
        }

        // Linter TP vs FP audit on completed non-tool prose replies
        if (
          !hasToolCalls &&
          prose.trim().length > 0 &&
          stopReason !== "aborted" &&
          stopReason !== "error"
        ) {
          bucket.proseRepliesChecked++;
          const lint = lintOutboundProse(prose);
          if (!lint.passed) {
            bucket.proseRepliesFlagged++;
            const fpClasses = classifyLintFpClasses(prose, lint.violations);
            for (const c of fpClasses) {
              bucket.lintFpClassCounts[c] = (bucket.lintFpClassCounts[c] ?? 0) + 1;
            }
            for (const v of lint.violations) {
              const key = `${v.code}:${v.subtype}`;
              bucket.lintSubtypeCounts[key] = (bucket.lintSubtypeCounts[key] ?? 0) + 1;
            }
            // Check whether EVERY violation in this reply maps to one of the 4 verified FP classes
            const nonFpViolations = lint.violations.filter((v) => {
              const vFp = classifyLintFpClasses(prose, [v]);
              return vFp.length === 0;
            });
            if (nonFpViolations.length === 0) {
              bucket.proseRepliesFlaggedOnlyByKnownFp++;
            } else {
              bucket.proseRepliesFlaggedNonFp++;
            }
          }
        }
      }
    }

    if (currentTurn) turns.push(currentTurn);
    if (sessionHadCompaction) lifecycle.sessionsWithCompaction++;
    if (sessionHadSwitch) lifecycle.sessionsWithProviderSwitch++;

    for (const p of sessionProviders) {
      buckets[p].sessionsTotal++;
    }

    // Group turns by provider inside this session to evaluate deep-session M, Δ_tools, and p_rr
    for (const prov of ["anthropic", "openai"] as const) {
      const pTurns = turns.filter((t) => t.provider === prov && t.apiCalls > 0);
      if (pTurns.length < args.minTurns) continue;
      const bucket = buckets[prov];
      bucket.sessionsDeep++;
      bucket.userTurnsPerDeepSession.push(pTurns.length);

      for (let k = 0; k < pTurns.length; k++) {
        const tk = pTurns[k]!;
        bucket.apiCallsPerUserTurn.push(tk.apiCalls);
        bucket.toolTokensPerUserTurn.push(tk.toolOutputTokens);
        for (const [toolName, toks] of Object.entries(tk.toolOutputTokensByName)) {
          bucket.toolTokensByToolName[toolName] =
            (bucket.toolTokensByToolName[toolName] ?? 0) + toks;
        }

        // Cross-turn reuse upper bound p_rr on fold-eligible turns (>= 2,500 tool tokens)
        if (tk.toolOutputTokens >= 2500 && k < pTurns.length - 1) {
          bucket.foldEligibleTurns++;
          // Filter out tokens already present in Asst_k (those survive folding!)
          const foldedOnlyTokens: string[] = [];
          for (const tok of tk.distinctiveToolTokens) {
            if (!tk.assistantProse.includes(tok)) {
              foldedOnlyTokens.push(tok);
            }
          }

          let reusedLag0 = false;
          let reusedLag1 = false;

          for (let j = k + 1; j < pTurns.length; j++) {
            const tj = pTurns[j]!;
            let hit = false;

            // Path edit without fresh read in turn j
            for (const pth of tj.editedPathsBeforeRead) {
              if (tk.readPaths.has(pth)) {
                hit = true;
                break;
              }
            }

            // >= 2 distinctive tool-only tokens quoted/used in turn j without appearing in Asst_k
            if (!hit && foldedOnlyTokens.length > 0 && tj.allAssistantAndArgsText.length > 0) {
              let tokenHits = 0;
              for (const tok of foldedOnlyTokens) {
                if (tj.allAssistantAndArgsText.includes(tok)) {
                  tokenHits++;
                  if (tokenHits >= 2) {
                    hit = true;
                    break;
                  }
                }
              }
            }

            if (hit) {
              reusedLag0 = true;
              if (j >= k + 2) reusedLag1 = true;
            }
          }

          if (reusedLag0) bucket.reusedLag0Turns++;
          if (reusedLag1) bucket.reusedLag1Turns++;
        }
      }
    }
  }

  const formatBucket = (b: ProviderBucket) => {
    const turnDepth = summarize(b.userTurnsPerDeepSession);
    const callsPerTurn = summarize(b.apiCallsPerUserTurn);
    const toolToks = summarize(b.toolTokensPerUserTurn);
    const pRrLag0 =
      b.foldEligibleTurns > 0 ? b.reusedLag0Turns / b.foldEligibleTurns : 0;
    const pRrLag1 =
      b.foldEligibleTurns > 0 ? b.reusedLag1Turns / b.foldEligibleTurns : 0;

    const foldModelLag0 = estimateFoldSavings({
      medianM: turnDepth.p50,
      meanCallsPerTurn: callsPerTurn.mean,
      medianDeltaTools: toolToks.p50,
      pRr: pRrLag0,
    });
    const foldModelLag1 = estimateFoldSavings({
      medianM: turnDepth.p50,
      meanCallsPerTurn: callsPerTurn.mean,
      medianDeltaTools: toolToks.p50,
      pRr: pRrLag1,
    });
    const foldModelMeanDeltaLag1 = estimateFoldSavings({
      medianM: turnDepth.p50,
      meanCallsPerTurn: callsPerTurn.mean,
      medianDeltaTools: toolToks.mean,
      pRr: pRrLag1,
    });

    const topTools = Object.entries(b.toolTokensByToolName)
      .sort((a, b2) => b2[1] - a[1])
      .slice(0, 10);
    const totalToolToksAll = Object.values(b.toolTokensByToolName).reduce(
      (s, v) => s + v,
      0,
    );

    const idleGt5mShareOfHighCtx40k =
      b.consecutiveCallPairs > 0
        ? b.idleGt5mHighCtx40kCalls / b.consecutiveCallPairs
        : 0;
    const idleGt5mWriteShareOfAllWrite =
      b.totalCacheWriteTokens > 0
        ? b.idleGt5mCacheWriteTokens / b.totalCacheWriteTokens
        : 0;
    const idleGt5mWriteUsdShareOfTotal =
      b.costTotalUsd > 0 ? b.idleGt5mCacheWriteUsd / b.costTotalUsd : 0;
    const idle5mTo30mWriteUsdShareOfTotal =
      b.costTotalUsd > 0 ? b.idle5mTo30mCacheWriteUsd / b.costTotalUsd : 0;

    return {
      sessionsTotal: b.sessionsTotal,
      sessionsDeep: b.sessionsDeep,
      turnDepthM: turnDepth,
      apiCallsPerTurnM: callsPerTurn,
      toolTokensPerTurnDeltaTools: toolToks,
      toolTokenShareByTool: Object.fromEntries(
        topTools.map(([k, v]) => [
          k,
          {
            tokens: v,
            pct: totalToolToksAll > 0 ? Number(((v / totalToolToksAll) * 100).toFixed(1)) : 0,
          },
        ]),
      ),
      cacheAndCost: {
        apiCallsTotal: b.apiCallsTotal,
        warmApiCalls: b.warmApiCalls,
        warmCacheHitRatio:
          b.warmTotalInputTokens > 0
            ? Number((b.warmCacheReadTokens / b.warmTotalInputTokens).toFixed(4))
            : 0,
        totalOutputTokens: b.totalOutputTokens,
        totalReasoningTokens: b.totalReasoningTokens,
        meanOutputTokensPerCall:
          b.apiCallsTotal > 0 ? Number((b.totalOutputTokens / b.apiCallsTotal).toFixed(1)) : 0,
        costUsd: {
          input: Number(b.costInputUsd.toFixed(2)),
          cacheRead: Number(b.costCacheReadUsd.toFixed(2)),
          cacheWrite: Number(b.costCacheWriteUsd.toFixed(2)),
          output: Number(b.costOutputUsd.toFixed(2)),
          total: Number(b.costTotalUsd.toFixed(2)),
          outputSharePct:
            b.costTotalUsd > 0
              ? Number(((b.costOutputUsd / b.costTotalUsd) * 100).toFixed(1))
              : 0,
          cacheWriteSharePct:
            b.costTotalUsd > 0
              ? Number(((b.costCacheWriteUsd / b.costTotalUsd) * 100).toFixed(1))
              : 0,
          cacheReadSharePct:
            b.costTotalUsd > 0
              ? Number(((b.costCacheReadUsd / b.costTotalUsd) * 100).toFixed(1))
              : 0,
        },
      },
      idleTtlCliff: {
        consecutiveCallPairs: b.consecutiveCallPairs,
        idleGt5mCalls: b.idleGt5mCalls,
        idleGt5mPct:
          b.consecutiveCallPairs > 0
            ? Number(((b.idleGt5mCalls / b.consecutiveCallPairs) * 100).toFixed(2))
            : 0,
        idleGt5mHighCtx20kCalls: b.idleGt5mHighCtx20kCalls,
        idleGt5mHighCtx40kCalls: b.idleGt5mHighCtx40kCalls,
        idleGt5mHighCtx40kPct: Number((idleGt5mShareOfHighCtx40k * 100).toFixed(2)),
        idle5mTo30mHighCtx40kCalls: b.idle5mTo30mHighCtx40kCalls,
        idle30mTo60mHighCtx40kCalls: b.idle30mTo60mHighCtx40kCalls,
        idleGt60mCalls: b.idleGt60mCalls,
        idleGt60mHighCtx40kCalls: b.idleGt60mHighCtx40kCalls,
        idleGt60mColdWrites: b.idleGt60mColdWrites,
        idleGt5mCacheWriteTokens: b.idleGt5mCacheWriteTokens,
        idleGt5mCacheWriteUsd: Number(b.idleGt5mCacheWriteUsd.toFixed(2)),
        idle5mTo30mCacheWriteUsd: Number(b.idle5mTo30mCacheWriteUsd.toFixed(2)),
        idle30mTo60mCacheWriteUsd: Number(b.idle30mTo60mCacheWriteUsd.toFixed(2)),
        idleGt60mCacheWriteTokens: b.idleGt60mCacheWriteTokens,
        idleGt60mCacheWriteUsd: Number(b.idleGt60mCacheWriteUsd.toFixed(2)),
        idleGt60mShareOfAllCacheWritePct:
          b.totalCacheWriteTokens > 0
            ? Number(((b.idleGt60mCacheWriteTokens / b.totalCacheWriteTokens) * 100).toFixed(2))
            : 0,
        idleGt60mCacheWriteShareOfTotalUsdPct:
          b.costTotalUsd > 0
            ? Number(((b.idleGt60mCacheWriteUsd / b.costTotalUsd) * 100).toFixed(2))
            : 0,
        idleGt5mShareOfAllCacheWritePct: Number((idleGt5mWriteShareOfAllWrite * 100).toFixed(2)),
        idleGt5mCacheWriteShareOfTotalUsdPct: Number((idleGt5mWriteUsdShareOfTotal * 100).toFixed(2)),
        idle5mTo30mCacheWriteShareOfTotalUsdPct: Number(
          (idle5mTo30mWriteUsdShareOfTotal * 100).toFixed(2),
        ),
      },
      crossTurnReuse: {
        foldEligibleTurns: b.foldEligibleTurns,
        pRrLag0: Number(pRrLag0.toFixed(4)),
        pRrLag1: Number(pRrLag1.toFixed(4)),
        breakEvenModelMedianDeltaLag0: foldModelLag0,
        breakEvenModelMedianDeltaLag1: foldModelLag1,
        breakEvenModelMeanDeltaLag1: foldModelMeanDeltaLag1,
      },
      linterAudit: {
        proseRepliesChecked: b.proseRepliesChecked,
        proseRepliesFlagged: b.proseRepliesFlagged,
        rawFlagRatePct:
          b.proseRepliesChecked > 0
            ? Number(((b.proseRepliesFlagged / b.proseRepliesChecked) * 100).toFixed(2))
            : 0,
        flaggedOnlyByKnownFp: b.proseRepliesFlaggedOnlyByKnownFp,
        flaggedNonFp: b.proseRepliesFlaggedNonFp,
        knownFpShareOfFlaggedPct:
          b.proseRepliesFlagged > 0
            ? Number(
                ((b.proseRepliesFlaggedOnlyByKnownFp / b.proseRepliesFlagged) * 100).toFixed(2),
              )
            : 0,
        lintFpClassCounts: b.lintFpClassCounts,
        topSubtypes: Object.fromEntries(
          Object.entries(b.lintSubtypeCounts)
            .sort((x, y) => y[1] - x[1])
            .slice(0, 10),
        ),
      },
    };
  };

  const anth = formatBucket(buckets.anthropic);
  const oai = formatBucket(buckets.openai);

  // Automated Step 0 PASS/KILL gate evaluation matching Frontier Judge thresholds
  const sf1PassContinuous =
    anth.toolTokensPerTurnDeltaTools.p50 >= 6000 &&
    anth.turnDepthM.p50 >= 6 &&
    anth.crossTurnReuse.pRrLag1 <= 0.35 &&
    anth.crossTurnReuse.breakEvenModelMedianDeltaLag1.netInputEqSavingsPct >= 20;

  const sf1KillContinuous =
    anth.toolTokensPerTurnDeltaTools.p50 < 4000 ||
    anth.crossTurnReuse.pRrLag1 > 0.45 ||
    anth.crossTurnReuse.breakEvenModelMedianDeltaLag1.netInputEqSavingsPct < 15;

  const sf1IdleFoldPass =
    anth.idleTtlCliff.idleGt5mHighCtx40kPct >= 25 ||
    anth.idleTtlCliff.idleGt5mCacheWriteShareOfTotalUsdPct >= 15 ||
    anth.idleTtlCliff.idleGt5mShareOfAllCacheWritePct >= 30;

  const report = {
    config: {
      recentDays: args.recentDays,
      minTurns: args.minTurns,
      maxSessions: args.maxSessions,
    },
    lifecycle,
    providers: {
      anthropic: anth,
      openai: oai,
    },
    gates: {
      SF1_continuous_fork_and_fold: sf1PassContinuous
        ? "PASS"
        : sf1KillContinuous
          ? "KILL"
          : "BORDERLINE_TEST_CANARY",
      SF1_idle_gt5m_fold_hunch1: sf1IdleFoldPass ? "PASS" : "KILL",
      thresholdsUsed: {
        continuousPass: "median Δ_tools >= 6000 AND median M >= 6 AND p_rr(lag1) <= 0.35 AND netInputEqSavingsPct >= 20%",
        continuousKill: "median Δ_tools < 4000 OR p_rr(lag1) > 0.45 OR netInputEqSavingsPct < 15%",
        idleFoldPass: "idle>5m@40k >= 25% of turns OR idle>5m cacheWrite >= 15% of total USD OR >= 30% of all cacheWrite tokens",
      },
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

main();
