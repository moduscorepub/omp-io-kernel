/**
 * Read-only offline Anthropic failure-archetype miner (`scripts/mine-failures.ts`).
 *
 * Scans local `~/.omp/agent/sessions/*.jsonl` for real Anthropic failure moments:
 * - User aborts (`stopReason === "aborted"`)
 * - Terse frustrated user follow-ups ("no", "stop asking", "just do it", "why didn't you", "you forgot", etc.)
 * - Zero-tool clarifying questions on repo-scoped prompts
 * - Real Claude-ism violations (`core/de-slop.ts`: unsolicited headers, handoffs, narration, jargon, bold-bullet walls)
 * - Unverified edits (file-mutating tool call with no passing test/build command before reply)
 *
 * Outputs STRICTLY sanitized aggregate counts & archetype distributions (zero PII, zero raw text leaked).
 *
 * Run with:
 *   bun run scripts/mine-failures.ts --out evals/mined-archetypes.json
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectClaudeIsm, looksLikeClarifyingQuestion } from "../core/de-slop";
import { isVerificationCommand } from "../core/ledger";
import { isRepoScopedPrompt } from "../core/prefetch";

const FRUSTRATED_FOLLOWUP_RE =
  /^\s*(?:no\b|nope\b|nah\b|stop asking|just do it|just run|just fix|why didn'?t you|don'?t ask|you forgot|you didn'?t|still broken|still failing|run the tests?|actually\b|wait[,!.\s]|wrong\b|that'?s not|i asked you|i said\b|do not ask)/i;

const MUTATING_RE = /^(?:edit|write|patch|create|delete|apply_patch|multiedit)$/i;
const SHELL_RE = /^(?:bash|execute|shell|run_command)$/i;

function collectJsonl(root: string): string[] {
  const out: string[] = [];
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
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
    }
  }
  return out;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
    .map((b) => String(b.text ?? ""))
    .join("\n\n");
}

interface MinedReport {
  sessionsScanned: number;
  anthropicSessions: number;
  anthropicUserTurns: number;
  archetypes: {
    abortedTurns: number;
    frustratedCorrectionFollowups: number;
    zeroToolClarifyingQuestionsOnRepoPrompts: number;
    unverifiedMutatingTurns: number;
    handoffOrPermissionClosers: number;
    unsolicitedReportHeaders: number;
    performativeNarrationOpeners: number;
    corporateAiJargon: number;
    boldBulletWalls: number;
    longToolChainsGt5: number;
    compactionsInAnthropicSessions: number;
  };
  frustratedPrecedingFailureBreakdown: {
    precededByZeroToolClarification: number;
    precededByUnverifiedEdit: number;
    precededByHandoffCloser: number;
    precededByReportHeaderOrBulletWall: number;
    precededByLongToolChainGt5: number;
  };
  deSlopMeanScoreOnAnthropicReplies: number;
  deSlopPctRepliesWithAnyViolation: number;
}

function main() {
  const argv = process.argv.slice(2);
  let sessionsDir =
    process.env.OMP_SESSIONS_DIR ?? path.join(os.homedir(), ".omp", "agent", "sessions");
  let outPath: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--sessions-dir" && argv[i + 1]) sessionsDir = argv[++i]!;
    else if (argv[i] === "--out" && argv[i + 1]) outPath = argv[++i]!;
  }

  const files = collectJsonl(sessionsDir);
  const report: MinedReport = {
    sessionsScanned: files.length,
    anthropicSessions: 0,
    anthropicUserTurns: 0,
    archetypes: {
      abortedTurns: 0,
      frustratedCorrectionFollowups: 0,
      zeroToolClarifyingQuestionsOnRepoPrompts: 0,
      unverifiedMutatingTurns: 0,
      handoffOrPermissionClosers: 0,
      unsolicitedReportHeaders: 0,
      performativeNarrationOpeners: 0,
      corporateAiJargon: 0,
      boldBulletWalls: 0,
      longToolChainsGt5: 0,
      compactionsInAnthropicSessions: 0,
    },
    frustratedPrecedingFailureBreakdown: {
      precededByZeroToolClarification: 0,
      precededByUnverifiedEdit: 0,
      precededByHandoffCloser: 0,
      precededByReportHeaderOrBulletWall: 0,
      precededByLongToolChainGt5: 0,
    },
    deSlopMeanScoreOnAnthropicReplies: 0,
    deSlopPctRepliesWithAnyViolation: 0,
  };

  let scoredReplies = 0;
  let scoreSum = 0;
  let repliesWithViolation = 0;

  for (const file of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }

    interface TurnTrace {
      prompt: string;
      repoScoped: boolean;
      isAnthropic: boolean;
      toolCalls: number;
      mutated: boolean;
      verifiedAfterEdit: boolean;
      aborted: boolean;
      finalProse: string;
      zeroToolClarify: boolean;
      hasHandoff: boolean;
      hasHeaderOrWall: boolean;
    }

    const turns: TurnTrace[] = [];
    let cur: TurnTrace | null = null;
    let sessionHadAnthropic = false;
    let sessionCompactions = 0;

    for (const line of raw.split("\n")) {
      if (!line) continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }

      if (o.type === "compaction") {
        sessionCompactions++;
        continue;
      }
      if (o.type !== "message" || !o.message || typeof o.message !== "object") continue;
      const m = o.message as Record<string, unknown>;
      const role = String(m.role ?? "");

      if (role === "user") {
        if (cur) turns.push(cur);
        const prompt = extractText(m.content);
        cur = {
          prompt,
          repoScoped: isRepoScopedPrompt(prompt),
          isAnthropic: false,
          toolCalls: 0,
          mutated: false,
          verifiedAfterEdit: false,
          aborted: false,
          finalProse: "",
          zeroToolClarify: false,
          hasHandoff: false,
          hasHeaderOrWall: false,
        };
        continue;
      }

      if (role === "assistant" && cur) {
        const prov = String(m.provider ?? "").toLowerCase();
        if (prov.includes("anthropic") || prov.includes("claude")) {
          cur.isAnthropic = true;
          sessionHadAnthropic = true;
        }
        if (m.stopReason === "aborted") {
          cur.aborted = true;
        }
        const blocks = Array.isArray(m.content) ? m.content : [];
        let hasTools = false;
        const texts: string[] = [];
        for (const b of blocks) {
          if (!b || typeof b !== "object") continue;
          const rec = b as Record<string, unknown>;
          const t = String(rec.type ?? "");
          if (t === "toolCall" || t === "tool_use" || t === "function_call") {
            hasTools = true;
            cur.toolCalls++;
            const name = String(rec.name ?? "");
            if (MUTATING_RE.test(name)) {
              cur.mutated = true;
              cur.verifiedAfterEdit = false;
            } else if (SHELL_RE.test(name)) {
              const args = (rec.arguments ?? {}) as Record<string, unknown>;
              const cmd = String(args.command ?? args.cmd ?? "");
              if (isVerificationCommand(cmd)) {
                cur.verifiedAfterEdit = true;
              }
            }
          } else if (t === "text" && typeof rec.text === "string") {
            texts.push(rec.text);
          }
        }
        if (!hasTools && texts.length > 0) {
          cur.finalProse = texts.join("\n\n");
        }
      }
    }

    if (cur) turns.push(cur);
    if (!sessionHadAnthropic) continue;
    report.anthropicSessions++;
    report.archetypes.compactionsInAnthropicSessions += sessionCompactions;

    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      if (!t.isAnthropic) continue;
      report.anthropicUserTurns++;

      if (t.aborted) report.archetypes.abortedTurns++;
      if (t.toolCalls > 5) report.archetypes.longToolChainsGt5++;
      if (t.mutated && !t.verifiedAfterEdit) report.archetypes.unverifiedMutatingTurns++;

      if (t.finalProse.trim().length > 0) {
        if (t.repoScoped && t.toolCalls === 0 && looksLikeClarifyingQuestion(t.finalProse)) {
          t.zeroToolClarify = true;
          report.archetypes.zeroToolClarifyingQuestionsOnRepoPrompts++;
        }

        const ds = detectClaudeIsm(t.finalProse);
        scoredReplies++;
        scoreSum += ds.score;
        if (!ds.passed) {
          repliesWithViolation++;
          for (const v of ds.violations) {
            if (v.code === "HANDOFF_OR_PERMISSION_CLOSER") {
              t.hasHandoff = true;
              report.archetypes.handoffOrPermissionClosers++;
            } else if (v.code === "UNSOLICITED_REPORT_HEADER") {
              t.hasHeaderOrWall = true;
              report.archetypes.unsolicitedReportHeaders++;
            } else if (v.code === "PERFORMATIVE_NARRATION") {
              report.archetypes.performativeNarrationOpeners++;
            } else if (v.code === "CORPORATE_AI_JARGON") {
              report.archetypes.corporateAiJargon++;
            } else if (v.code === "BOLD_BULLET_WALL") {
              t.hasHeaderOrWall = true;
              report.archetypes.boldBulletWalls++;
            }
          }
        }
      }

      // Check whether the NEXT user turn was a terse frustrated correction
      const next = turns[i + 1];
      if (next && next.prompt.trim().length <= 160 && FRUSTRATED_FOLLOWUP_RE.test(next.prompt)) {
        report.archetypes.frustratedCorrectionFollowups++;
        if (t.zeroToolClarify) report.frustratedPrecedingFailureBreakdown.precededByZeroToolClarification++;
        if (t.mutated && !t.verifiedAfterEdit) report.frustratedPrecedingFailureBreakdown.precededByUnverifiedEdit++;
        if (t.hasHandoff) report.frustratedPrecedingFailureBreakdown.precededByHandoffCloser++;
        if (t.hasHeaderOrWall) report.frustratedPrecedingFailureBreakdown.precededByReportHeaderOrBulletWall++;
        if (t.toolCalls > 5) report.frustratedPrecedingFailureBreakdown.precededByLongToolChainGt5++;
      }
    }
  }

  report.deSlopMeanScoreOnAnthropicReplies =
    scoredReplies > 0 ? Number((scoreSum / scoredReplies).toFixed(2)) : 10;
  report.deSlopPctRepliesWithAnyViolation =
    scoredReplies > 0 ? Number(((repliesWithViolation / scoredReplies) * 100).toFixed(2)) : 0;

  const output = JSON.stringify(report, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${output}\n`, "utf8");
  }
  console.log(output);
}

main();
