/**
 * Factory Droid Hook Runner (`adapters/droid/hook-runner.ts`).
 *
 * Invoked directly by consolidated `.factory/hooks.json` events:
 *   bun run /path/to/omp-io-kernel/adapters/droid/hook-runner.ts <event>
 *
 * Supported events:
 *   - user-prompt-submit : Runs <150ms core/prefetch and prints plain stdout context; resets turn ledger.
 *   - pre-tool-use       : Duplicate-failure Execute guard (exit code 2 / block on repeated failure).
 *                          IMPORTANT: Factory Droid does NOT fire PostToolUse for failed Execute calls,
 *                          so PreToolUse tracks pending command hashes (`treatPendingAsFailure: true`)!
 *   - post-tool-use      : Marks Execute command as passed in ledger, records file mutations, slices noisy output.
 *   - stop               : Runs Recon-Before-Asking, Unverified-Edit/Handoff, and De-Slop barriers (max 2 bounces;
 *                          never blocks user-aborted turns).
 *   - pre-compact        : Emits core/ledger `<goal-anchor>` on plain stdout as compaction instructions.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildOutputRewriteBounceDirective,
  buildReconBounceDirective,
  buildUnverifiedEditBounceDirective,
} from "../../core/contract";
import { detectClaudeIsm, looksLikeClarifyingQuestion } from "../../core/de-slop";
import {
  isShellToolName,
  loadLedgerFromFile,
  saveLedgerToFile,
} from "../../core/ledger";
import { sliceToolOutput } from "../../core/noise-slicer";
import {
  formatWorkspaceSnapshot,
  isRepoScopedPrompt,
  prefetchWorkspace,
} from "../../core/prefetch";

export interface DroidHookPayload {
  session_id?: string;
  cwd?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  tool_output?: string;
  exit_code?: number;
  stop_hook_active?: boolean;
  stop_reason?: string;
  aborted?: boolean;
  last_assistant_message?: string;
  assistant_response?: string;
}

export interface DroidHookResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

function getLedgerPath(sessionId: string | undefined, ledgerDir?: string): string {
  const safe = (sessionId ?? "default").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "default";
  return path.join(ledgerDir ?? os.tmpdir(), `omp-droid-ledger-${safe}.json`);
}

function extractOutputText(payload: DroidHookPayload): string {
  if (typeof payload.tool_output === "string") return payload.tool_output;
  if (typeof payload.tool_response === "string") return payload.tool_response;
  if (payload.tool_response && typeof payload.tool_response === "object") {
    const rec = payload.tool_response as Record<string, unknown>;
    if (typeof rec.stdout === "string" || typeof rec.stderr === "string") {
      return [rec.stdout ?? "", rec.stderr ?? ""].filter(Boolean).join("\n");
    }
    if (typeof rec.output === "string") return rec.output;
  }
  return "";
}

/**
 * Pure event dispatcher for Factory Droid hooks (testable directly without spawning a subprocess).
 */
export function handleDroidHookEvent(
  eventName: string,
  payload: DroidHookPayload,
  opts: { ledgerDir?: string; spillDir?: string } = {},
): DroidHookResult {
  const ledgerPath = getLedgerPath(payload.session_id, opts.ledgerDir);
  const ledger = loadLedgerFromFile(ledgerPath);
  const cwd = payload.cwd ?? process.cwd();

  if (eventName === "user-prompt-submit") {
    const prompt = String(payload.prompt ?? "");
    const repoScoped = isRepoScopedPrompt(prompt);
    ledger.beginUserTurn(prompt, repoScoped);
    saveLedgerToFile(ledgerPath, ledger);

    if (!repoScoped) return { exitCode: 0 };
    const snap = prefetchWorkspace(cwd);
    if (!snap) return { exitCode: 0 };
    return {
      exitCode: 0,
      stdout: `${formatWorkspaceSnapshot(snap)}\n`,
    };
  }

  if (eventName === "pre-tool-use") {
    const toolName = String(payload.tool_name ?? "");
    const toolInput = payload.tool_input ?? {};

    // CRITICAL DROID INVARIANT: Failed Execute calls never fire PostToolUse, so an identical
    // pending hash from an earlier Execute call in this turn means the previous attempt failed!
    const dup = ledger.checkDuplicateFailure(toolName, toolInput, {
      treatPendingAsFailure: true,
    });
    if (dup?.block) {
      saveLedgerToFile(ledgerPath, ledger);
      return {
        exitCode: 2,
        stderr: `${dup.reason}\n`,
      };
    }

    ledger.recordToolStart(toolName, toolInput);
    saveLedgerToFile(ledgerPath, ledger);
    return { exitCode: 0 };
  }

  if (eventName === "post-tool-use") {
    const toolName = String(payload.tool_name ?? "");
    const toolInput = payload.tool_input ?? {};
    const rawOut = extractOutputText(payload);
    const exitCode = typeof payload.exit_code === "number" ? payload.exit_code : 0;

    // Factory Droid's PreToolUse hook is scoped to `matcher: "Execute"`, so non-shell tools
    // (Read, Grep, Glob, Edit, Write, Create, MultiEdit) reach PostToolUse without PreToolUse.
    // Record their tool start here so `toolCallsThisTurn`, `mutatingCallsThisTurn`, and
    // `dirtyFiles` stay 100% accurate for the Stop gates!
    if (!isShellToolName(toolName)) {
      ledger.recordToolStart(toolName, toolInput);
    }

    ledger.recordToolResult({
      toolName,
      input: toolInput,
      isError: exitCode !== 0,
      exitCode,
      outputText: rawOut,
    });
    saveLedgerToFile(ledgerPath, ledger);

    const sliced = sliceToolOutput(rawOut, {
      toolName,
      exitCode,
      config: opts.spillDir ? { spillDir: opts.spillDir } : undefined,
    });
    if (sliced.sliced && sliced.spillPath) {
      return {
        exitCode: 0,
        stdout: `${sliced.text}\n`,
      };
    }
    return { exitCode: 0 };
  }

  if (eventName === "stop" || eventName === "subagent-stop") {
    // Never interfere with user-aborted, errored, or refused turns, and never loop
    // if Droid signals `stop_hook_active: true` without a fresh bounce budget.
    const stopReason = String(payload.stop_reason ?? "").toLowerCase();
    if (
      payload.aborted ||
      stopReason === "aborted" ||
      stopReason === "error" ||
      stopReason === "refusal" ||
      stopReason === "schema_enforcement_failed"
    ) {
      return { exitCode: 0 };
    }

    const reply = String(payload.last_assistant_message ?? payload.assistant_response ?? "").trim();
    const snap = ledger.snapshot();
    if (payload.stop_hook_active && (snap.bouncesThisTurn >= 1 || !payload.session_id)) {
      return { exitCode: 0 };
    }

    // Also inspect pending Execute commands: if any verification command stayed pending
    // (because Droid omitted PostToolUse on non-zero exit), verification did NOT pass!
    const hasUnverifiedEdits =
      snap.mutatingCallsThisTurn > 0 && !snap.verificationPassedSinceLastEdit;

    // 1. Recon-before-asking gate
    if (
      reply.length > 0 &&
      snap.repoScopedTurn &&
      snap.toolCallsThisTurn === 0 &&
      looksLikeClarifyingQuestion(reply) &&
      ledger.canBounce("recon")
    ) {
      ledger.recordBounce("recon");
      saveLedgerToFile(ledgerPath, ledger);
      return {
        exitCode: 2,
        stderr: `${buildReconBounceDirective(snap.literalUserGoal)}\n`,
      };
    }

    // 2. Unverified-edit / premature-handoff gate
    const deSlop = reply.length > 0 ? detectClaudeIsm(reply) : { passed: true, score: 10, violations: [] };
    const handoffs = deSlop.violations
      .filter((v) => v.code === "HANDOFF_OR_PERMISSION_CLOSER")
      .map((v) => v.excerpt);

    if ((hasUnverifiedEdits || handoffs.length > 0) && ledger.canBounce("unverified_edit")) {
      ledger.recordBounce("unverified_edit");
      saveLedgerToFile(ledgerPath, ledger);
      return {
        exitCode: 2,
        stderr: `${buildUnverifiedEditBounceDirective({ dirtyFiles: snap.dirtyFiles, handoffMatches: handoffs })}\n`,
      };
    }

    // 3. De-slop rewrite bounce (strictly bounded)
    if (reply.length > 0 && !deSlop.passed && ledger.canBounce("de_slop")) {
      ledger.recordBounce("de_slop");
      saveLedgerToFile(ledgerPath, ledger);
      return {
        exitCode: 2,
        stderr: `${buildOutputRewriteBounceDirective(deSlop.violations.map((v) => `${v.code}: ${v.detail}`))}\n`,
      };
    }

    return { exitCode: 0 };
  }

  if (eventName === "pre-compact") {
    ledger.markCompacted();
    saveLedgerToFile(ledgerPath, ledger);
    const anchor = ledger.serializeGoalAnchor();
    return {
      exitCode: 0,
      stdout: `Preserve the active session state below verbatim across compaction:\n${anchor}\n`,
    };
  }

  return { exitCode: 0 };
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const eventName = process.argv[2] ?? "";
  let rawInput = "";
  try {
    rawInput = fs.readFileSync(0, "utf8");
  } catch {
    rawInput = "";
  }
  let payload: DroidHookPayload = {};
  if (rawInput.trim()) {
    try {
      payload = JSON.parse(rawInput) as DroidHookPayload;
    } catch {
      payload = {};
    }
  }
  const result = handleDroidHookEvent(eventName, payload);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
