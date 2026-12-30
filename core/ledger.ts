/**
 * Transport-agnostic Machine State Ledger & Duplicate-Failure Loop Guard.
 *
 * Tracks across a turn and across compactions:
 * - literal_user_goal
 * - dirty_files (mutated via file-editing tools)
 * - tool call counts (recon vs mutating vs verification)
 * - normalized (tool_name, args) hashes for duplicate-failure detection
 * - pending command tracking (crucial for Factory Droid where failed Execute calls
 *   do NOT trigger PostToolUse — an unclosed pending hash seen twice indicates failure!)
 * - ruled_out_approaches & last_verification
 * - hard bounce budget (max 2 automatic bounces per user turn, max 1 per gate)
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type BounceGate = "recon" | "unverified_edit" | "verifier" | "de_slop";

export interface VerificationRecord {
  command: string;
  exitCode: number;
  passed: boolean;
  summary: string;
  timestampMs: number;
}

export interface FailedCallRecord {
  hash: string;
  toolName: string;
  normalizedSignature: string;
  failCount: number;
  lastErrorSnippet: string;
}

export interface PendingCommandRecord {
  hash: string;
  toolName: string;
  normalizedSignature: string;
  startedAtMs: number;
}

export interface LedgerSnapshot {
  literalUserGoal: string;
  repoScopedTurn: boolean;
  dirtyFiles: string[];
  toolCallsThisTurn: number;
  reconCallsThisTurn: number;
  mutatingCallsThisTurn: number;
  verificationPassedSinceLastEdit: boolean;
  lastVerification: VerificationRecord | null;
  failedCalls: Record<string, FailedCallRecord>;
  pendingCommands: Record<string, PendingCommandRecord>;
  ruledOutApproaches: string[];
  bouncesThisTurn: number;
  gateBounceCounts: Record<BounceGate, number>;
  needsPostCompactionAnchor: boolean;
  consecutiveFailuresThisTurn: number;
}

export const MAX_BOUNCES_PER_TURN = 2;
export const MAX_BOUNCES_PER_GATE = 1;

const MUTATING_TOOL_RE = /^(?:edit|write|patch|create|delete|rm|mv|apply_?patch|multiedit|notebookedit)$/i;
const RECON_TOOL_RE = /^(?:read|view|grep|rg|find|glob|ls|search|codegraph|list_dir|read_file)$/i;
const SHELL_TOOL_RE = /^(?:bash|execute|shell|run_command|terminal)$/i;

const VERIFY_CMD_RE =
  /\b(?:bun\s+test|bun\s+run\s+(?:test|typecheck|build|lint|check)|npm\s+(?:test|run\s+(?:test|build|lint|typecheck|check))|pnpm\s+(?:test|build|typecheck)|yarn\s+(?:test|build)|pytest|vitest|jest|mocha|tsc\b|go\s+test|cargo\s+(?:test|check|build)|swift\s+(?:test|build)|xcodebuild|python3?\s+-m\s+(?:pytest|unittest)|ruff\s+check|mypy\b|eslint\b|oxlint\b|make\s+(?:test|check|build)|node\s+--test)\b/i;

const READONLY_SHELL_RE =
  /^\s*(?:git\s+(?:status|diff|log|show|branch|rev-parse)|rg\b|grep\b|find\b|fd\b|ls\b|cat\b|head\b|tail\b|sed\s+-n|wc\b|stat\b|file\b|which\b)/i;

const SHELL_MUTATION_RE =
  /(?:>>?|tee\b|sed\s+-i|perl\s+-pi|rm\s+|mv\s+|cp\s+|touch\s+|mkdir\s+|git\s+(?:apply|checkout|restore|reset|commit))/i;

function isMutatingShellCommand(cmd: string): boolean {
  // Strip harmless fd redirections (`2>&1`, `1>&2`, `>/dev/null`, `2>/dev/null`) before checking `>`
  const sanitized = cmd
    .replace(/\d*>&\d+/g, " ")
    .replace(/\d*>>?\s*\/dev\/null\b/g, " ");
  return SHELL_MUTATION_RE.test(sanitized);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

/**
 * Normalizes a tool invocation into a canonical signature + short SHA-256 hash
 * so identical or whitespace-drifted retries collide cleanly.
 */
export function hashToolInvocation(
  toolName: string,
  input: unknown,
): { hash: string; normalizedSignature: string } {
  const name = toolName.trim().toLowerCase();
  let normalized: string;
  if (SHELL_TOOL_RE.test(name) && input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const rawCmd = String(rec.command ?? rec.cmd ?? rec.CommandLine ?? "");
    // Collapse whitespace & strip harmless trailing pipes like `| head -n 50`
    const normCmd = rawCmd
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\s*\|\s*(?:head|tail|cat)\b.*$/, "");
    normalized = `${name}:${normCmd}`;
  } else {
    normalized = `${name}:${stableStringify(input ?? {})}`;
  }
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return { hash, normalizedSignature: normalized.slice(0, 220) };
}

export function extractCommandString(toolName: string, input: unknown): string {
  if (!SHELL_TOOL_RE.test(toolName) || !input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  return String(rec.command ?? rec.cmd ?? rec.CommandLine ?? "").trim();
}

export function extractMutatedPaths(toolName: string, input: unknown): string[] {
  if (!MUTATING_TOOL_RE.test(toolName) || !input || typeof input !== "object") return [];
  const rec = input as Record<string, unknown>;
  const candidates = [rec.path, rec.file_path, rec.filePath, rec.target, rec.file, rec.Path];
  const out: string[] = [];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0 && !out.includes(c.trim())) {
      out.push(c.trim());
    }
  }
  // OMP 19.4.8 native `edit` tool passes `{ input: "[src/foo.ts#AB12]\nPUT ..." }`
  if (typeof rec.input === "string" && rec.input.includes("[")) {
    const headerRe = /^\[([^#\r\n\]]+?)(?:#[0-9A-Fa-f]+)?\]\s*$/gm;
    let m: RegExpExecArray | null;
    while ((m = headerRe.exec(rec.input)) !== null) {
      const p = (m[1] ?? "").trim();
      if (p.length > 0 && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

export function isShellToolName(toolName: string): boolean {
  return SHELL_TOOL_RE.test(toolName.trim());
}

export function isVerificationCommand(cmd: string): boolean {
  return VERIFY_CMD_RE.test(cmd);
}

export function createEmptyLedger(): LedgerSnapshot {
  return {
    literalUserGoal: "",
    repoScopedTurn: false,
    dirtyFiles: [],
    toolCallsThisTurn: 0,
    reconCallsThisTurn: 0,
    mutatingCallsThisTurn: 0,
    verificationPassedSinceLastEdit: false,
    lastVerification: null,
    failedCalls: {},
    pendingCommands: {},
    ruledOutApproaches: [],
    bouncesThisTurn: 0,
    gateBounceCounts: {
      recon: 0,
      unverified_edit: 0,
      verifier: 0,
      de_slop: 0,
    },
    needsPostCompactionAnchor: false,
    consecutiveFailuresThisTurn: 0,
  };
}

export class SessionLedger {
  private state: LedgerSnapshot;

  constructor(initial?: Partial<LedgerSnapshot>) {
    this.state = {
      ...createEmptyLedger(),
      ...(initial ?? {}),
      gateBounceCounts: {
        ...createEmptyLedger().gateBounceCounts,
        ...(initial?.gateBounceCounts ?? {}),
      },
    };
  }

  public snapshot(): LedgerSnapshot {
    return {
      ...this.state,
      dirtyFiles: [...this.state.dirtyFiles],
      failedCalls: { ...this.state.failedCalls },
      pendingCommands: { ...this.state.pendingCommands },
      ruledOutApproaches: [...this.state.ruledOutApproaches],
      gateBounceCounts: { ...this.state.gateBounceCounts },
    };
  }

  public resetSession(): void {
    this.state = createEmptyLedger();
  }

  public beginUserTurn(prompt: string, repoScoped: boolean): void {
    this.state.literalUserGoal = prompt.trim().slice(0, 600);
    this.state.repoScopedTurn = repoScoped;
    this.state.toolCallsThisTurn = 0;
    this.state.reconCallsThisTurn = 0;
    this.state.mutatingCallsThisTurn = 0;
    this.state.bouncesThisTurn = 0;
    this.state.gateBounceCounts = {
      recon: 0,
      unverified_edit: 0,
      verifier: 0,
      de_slop: 0,
    };
    this.state.consecutiveFailuresThisTurn = 0;
    // Clear per-turn pending commands on a brand new user turn
    this.state.pendingCommands = {};
  }

  public markCompacted(): void {
    this.state.needsPostCompactionAnchor = true;
  }

  public consumePostCompactionAnchor(): void {
    this.state.needsPostCompactionAnchor = false;
  }

  /**
   * Checks whether `toolName + input` repeats a previously failed command (or an
   * uncompleted pending Execute command in runtimes like Factory Droid that omit
   * PostToolUse on failed Execute calls).
   *
   * Returns a pivot directive when the call should be blocked, else null.
   */
  public checkDuplicateFailure(
    toolName: string,
    input: unknown,
    opts: { treatPendingAsFailure?: boolean } = {},
  ): { block: boolean; reason: string; hash: string } | null {
    const { hash, normalizedSignature } = hashToolInvocation(toolName, input);

    // Never block pure read/recon calls on files (a user may re-read after editing)
    if (RECON_TOOL_RE.test(toolName)) return null;

    const existing = this.state.failedCalls[hash];
    if (existing && existing.failCount >= 1) {
      // Allow re-running a verification command AFTER a new file edit occurred!
      const cmd = extractCommandString(toolName, input);
      if (cmd && isVerificationCommand(cmd) && this.state.mutatingCallsThisTurn > 0 && !this.state.verificationPassedSinceLastEdit) {
        return null;
      }
      return {
        block: true,
        hash,
        reason: `Duplicate failing command blocked (${normalizedSignature}). Last error: ${existing.lastErrorSnippet || "non-zero exit"}. Diagnose the root cause from another file or change arguments instead of repeating the identical failing command.`,
      };
    }

    // Droid-specific safeguard: if an identical shell command is STILL pending from an earlier
    // PreToolUse (meaning PostToolUse never fired because Execute exited non-zero), promote it to failed!
    if (opts.treatPendingAsFailure && SHELL_TOOL_RE.test(toolName)) {
      const pending = this.state.pendingCommands[hash];
      if (pending) {
        const cmd = extractCommandString(toolName, input);
        if (cmd && isVerificationCommand(cmd) && this.state.mutatingCallsThisTurn > 0 && !this.state.verificationPassedSinceLastEdit) {
          return null;
        }
        this.recordFailureByHash(hash, toolName, normalizedSignature, "prior Execute did not succeed");
        return {
          block: true,
          hash,
          reason: `Duplicate failing Execute call blocked (${normalizedSignature}). Prior run did not pass PostToolUse; inspect the error or edit code before retrying.`,
        };
      }
    }

    return null;
  }

  /**
   * Records tool start (called from `tool_call` / `PreToolUse`).
   */
  public recordToolStart(toolName: string, input: unknown, nowMs: number = Date.now()): void {
    this.state.toolCallsThisTurn++;
    const cmd = extractCommandString(toolName, input);

    if (RECON_TOOL_RE.test(toolName) || (cmd && READONLY_SHELL_RE.test(cmd))) {
      this.state.reconCallsThisTurn++;
    }

    const mutated = extractMutatedPaths(toolName, input);
    if (MUTATING_TOOL_RE.test(toolName) || (cmd && isMutatingShellCommand(cmd))) {
      this.state.mutatingCallsThisTurn++;
      this.state.verificationPassedSinceLastEdit = false;
      // Editing code invalidates prior verification failures so re-running the test suite is allowed!
      for (const [k, rec] of Object.entries(this.state.failedCalls)) {
        if (rec.toolName && SHELL_TOOL_RE.test(rec.toolName) && isVerificationCommand(rec.normalizedSignature)) {
          delete this.state.failedCalls[k];
        }
      }
      for (const p of mutated) {
        if (!this.state.dirtyFiles.includes(p)) {
          this.state.dirtyFiles.push(p);
        }
      }
    }

    if (SHELL_TOOL_RE.test(toolName)) {
      const { hash, normalizedSignature } = hashToolInvocation(toolName, input);
      this.state.pendingCommands[hash] = {
        hash,
        toolName: toolName.toLowerCase(),
        normalizedSignature,
        startedAtMs: nowMs,
      };
    }
  }

  /**
   * Records tool completion (called from `tool_result` / `PostToolUse`).
   */
  public recordToolResult(params: {
    toolName: string;
    input: unknown;
    isError: boolean;
    exitCode?: number | null;
    outputText?: string;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const { hash, normalizedSignature } = hashToolInvocation(params.toolName, params.input);
    delete this.state.pendingCommands[hash];

    const cmd = extractCommandString(params.toolName, params.input);
    const outputText = params.outputText ?? "";
    let exitCode =
      params.exitCode !== undefined && params.exitCode !== null
        ? params.exitCode
        : params.isError
          ? 1
          : 0;
    // Detect verification failures masked by trailing `; echo "exit=$?"`
    const maskedVerifyFailure =
      exitCode === 0 &&
      Boolean(cmd) &&
      isVerificationCommand(cmd) &&
      (/\b[1-9]\d*\s+fail(?:ed|s|ures?)?\b/i.test(outputText) ||
        /\bexit(?:\s+code)?[=:\s]+[1-9]\d*\b/i.test(outputText));
    if (maskedVerifyFailure) {
      exitCode = 1;
    }
    const failed = params.isError || exitCode !== 0;

    if (failed) {
      this.state.consecutiveFailuresThisTurn++;
      const snippet = extractFirstErrorLine(params.outputText ?? "");
      this.recordFailureByHash(hash, params.toolName, normalizedSignature, snippet);
      if (cmd && isVerificationCommand(cmd)) {
        this.state.verificationPassedSinceLastEdit = false;
        this.state.lastVerification = {
          command: cmd.slice(0, 140),
          exitCode,
          passed: false,
          summary: snippet || `exit ${exitCode}`,
          timestampMs: nowMs,
        };
      }
    } else {
      this.state.consecutiveFailuresThisTurn = 0;
      delete this.state.failedCalls[hash];
      if (cmd && isVerificationCommand(cmd)) {
        this.state.verificationPassedSinceLastEdit = true;
        this.state.lastVerification = {
          command: cmd.slice(0, 140),
          exitCode: 0,
          passed: true,
          summary: extractPassSummary(params.outputText ?? "") || "exit 0",
          timestampMs: nowMs,
        };
      }
    }
  }

  private recordFailureByHash(
    hash: string,
    toolName: string,
    normalizedSignature: string,
    snippet: string,
  ): void {
    const prev = this.state.failedCalls[hash];
    this.state.failedCalls[hash] = {
      hash,
      toolName: toolName.toLowerCase(),
      normalizedSignature,
      failCount: (prev?.failCount ?? 0) + 1,
      lastErrorSnippet: snippet.slice(0, 180),
    };
    const ruledOut = `${normalizedSignature.slice(0, 100)} (${snippet.slice(0, 60) || "failed"})`;
    if (!this.state.ruledOutApproaches.includes(ruledOut)) {
      this.state.ruledOutApproaches.push(ruledOut);
      if (this.state.ruledOutApproaches.length > 6) {
        this.state.ruledOutApproaches.shift();
      }
    }
  }

  public canBounce(gate: BounceGate): boolean {
    if (this.state.bouncesThisTurn >= MAX_BOUNCES_PER_TURN) return false;
    if (this.state.gateBounceCounts[gate] >= MAX_BOUNCES_PER_GATE) return false;
    return true;
  }

  public recordBounce(gate: BounceGate): void {
    this.state.bouncesThisTurn++;
    this.state.gateBounceCounts[gate]++;
  }

  public shouldInjectGoalAnchor(toolThreshold = 5): boolean {
    if (!this.state.literalUserGoal) return false;
    return this.state.needsPostCompactionAnchor || this.state.toolCallsThisTurn > toolThreshold;
  }

  /**
   * Compact 2–3 line recency goal anchor injected outside Zone 1 cache
   * after compaction or on long (>5 tool call) chains.
   */
  public serializeGoalAnchor(): string {
    const lines = ["<goal-anchor>"];
    lines.push(`goal: ${this.state.literalUserGoal.replace(/\s+/g, " ").slice(0, 260)}`);
    if (this.state.dirtyFiles.length > 0) {
      lines.push(`dirty_files: ${this.state.dirtyFiles.slice(0, 10).join(", ")}`);
    }
    if (this.state.lastVerification) {
      const v = this.state.lastVerification;
      lines.push(
        `last_verification: \`${v.command}\` -> exit ${v.exitCode} (${v.passed ? "PASS" : "FAIL"}: ${v.summary})`,
      );
    }
    if (this.state.ruledOutApproaches.length > 0) {
      lines.push(`ruled_out: ${this.state.ruledOutApproaches.slice(-3).join(" ; ")}`);
    }
    lines.push("</goal-anchor>");
    return lines.join("\n");
  }
}

function extractFirstErrorLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/\b(?:error|fail|failed|exception|traceback|assertion|panic|cannot find|not found|command not found|exit code)\b/i.test(trimmed)) {
      return trimmed.slice(0, 160);
    }
  }
  const nonEmpty = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (nonEmpty[nonEmpty.length - 1] ?? "").slice(0, 160);
}

function extractPassSummary(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (/\b(?:pass|passed|ok|succeeded|0 fail|0 errors)\b/i.test(l)) {
      return l.slice(0, 120);
    }
  }
  return (lines[lines.length - 1] ?? "exit 0").slice(0, 120);
}

export function loadLedgerFromFile(filePath: string): SessionLedger {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<LedgerSnapshot>;
      return new SessionLedger(parsed);
    }
  } catch {
    // start fresh on corrupt state file
  }
  return new SessionLedger();
}

export function saveLedgerToFile(filePath: string, ledger: SessionLedger): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger.snapshot(), null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // best-effort persistence
  }
}
