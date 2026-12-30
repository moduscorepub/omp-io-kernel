/**
 * Stage A — Zero-Turn Workspace Prefetcher (<150 ms read-only snapshot).
 *
 * Captures git branch, short status, diff stat, last 3 commit subjects, and
 * top recently modified workspace files before Token 1 so Claude has live repo
 * ground truth instead of asking lazy "which file did you mean?" questions.
 *
 * Strictly zero external runtime dependencies and strictly read-only.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface WorkspaceSnapshot {
  cwd: string;
  isGitRepo: boolean;
  branch: string | null;
  statusShort: string[];
  diffStat: string[];
  recentCommits: string[];
  recentFiles: string[];
  totalFiles?: number;
  packageScripts?: string | null;
  durationMs: number;
}

export interface PrefetchOptions {
  /** Max total wall-clock budget in milliseconds (default: 140 ms). */
  timeoutMs?: number;
  /** Max status lines to retain (default: 15). */
  maxStatusLines?: number;
  /** Max recent files to list when git status is clean (default: 8). */
  maxRecentFiles?: number;
}

const NON_REPO_GREETING_RE =
  /^(?:hi|hello|hey|thanks|thank you|thx|ok|okay|cool|sounds good|bye|good morning|good night)[!.\s]*$/i;

const REPO_SIGNAL_RE =
  /\b(?:fix|bug|broken|fail(?:s|ed|ing)?|error|crash(?:es|ed|ing)?|test(?:s|ing)?|build|typecheck|lint|refactor|clean ?up|rename|move|add|remove|delete|update|patch|wire|check|inspect|find|where|why|how does|what does|diff|commit|branch|pr|config|parser|client|server|route|hook|script|file|func(?:tion)?|class|module|repo|code|timeout|retry|cache|auth|api|json|ts|tsx|js|py|go|rs|swift|sh|yml|yaml|md)\b|[./\\][\w.-]+\.[a-z]{1,5}\b/i;

/**
 * Decides whether a user prompt is terse or workspace/code-scoped enough to benefit
 * from a zero-turn workspace snapshot. Pure greetings and long pasted prose docs skip.
 */
export function isRepoScopedPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length === 0 || NON_REPO_GREETING_RE.test(trimmed)) return false;
  if (REPO_SIGNAL_RE.test(trimmed)) return true;
  // Very terse non-greeting prompts (<= 12 words) inside a workspace almost always refer to repo context
  const words = trimmed.split(/\s+/).filter(Boolean);
  return words.length <= 12;
}

function runGit(cwd: string, args: string[], timeoutMs: number): string | null {
  if (timeoutMs <= 5) return null;
  try {
    return execFileSync("git", args, {
      cwd,
      timeout: Math.max(20, Math.floor(timeoutMs)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 128 * 1024,
    }).trimEnd();
  } catch {
    return null;
  }
}

function listTopRecentFiles(
  cwd: string,
  maxFiles: number,
  deadlineMs: number,
): { files: string[]; totalFiles: number; truncated: boolean } {
  const results: Array<{ rel: string; mtimeMs: number }> = [];
  let truncated = false;
  const skipDirs = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    "target",
    ".next",
    ".venv",
    "__pycache__",
    ".codegraph",
    "evals",
  ]);

  const walk = (dir: string, depth: number) => {
    if (depth > 3 || performance.now() > deadlineMs) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (performance.now() > deadlineMs) {
        truncated = true;
        return;
      }
      if (e.name.startsWith(".") && e.name !== ".env.example") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skipDirs.has(e.name)) walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          results.push({ rel: path.relative(cwd, full), mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };

  walk(cwd, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    files: results.slice(0, maxFiles).map((r) => r.rel),
    totalFiles: results.length,
    truncated: truncated || results.length > maxFiles,
  };
}

function readPackageScriptsSummary(cwd: string): string | null {
  const pkgPath = path.join(cwd, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!parsed.scripts || typeof parsed.scripts !== "object") return "none";
    const entries = Object.entries(parsed.scripts)
      .filter(([, v]) => typeof v === "string")
      .slice(0, 6)
      .map(([k, v]) => `${k}=${JSON.stringify(String(v).slice(0, 40))}`);
    return entries.length > 0 ? entries.join(", ") : "none";
  } catch {
    return null;
  }
}

/**
 * Collects a compact, read-only workspace snapshot within a strict <150 ms budget.
 * Returns null if `cwd` does not exist.
 */
export function prefetchWorkspace(
  cwd: string,
  opts: PrefetchOptions = {},
): WorkspaceSnapshot | null {
  const t0 = performance.now();
  const timeoutMs = opts.timeoutMs ?? 140;
  const maxStatusLines = opts.maxStatusLines ?? 15;
  const maxRecentFiles = opts.maxRecentFiles ?? 8;
  const deadline = t0 + timeoutMs;

  if (!cwd || !fs.existsSync(cwd)) return null;

  const rem = () => Math.max(0, deadline - performance.now());
  const branchRaw = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], Math.min(40, rem()));
  const branch = branchRaw ? branchRaw.trim() : null;
  const isGitRepo = branch !== null;

  let statusShort: string[] = [];
  let diffStat: string[] = [];
  let recentCommits: string[] = [];

  if (isGitRepo) {
    const rawStatus = runGit(cwd, ["status", "--short", "--untracked-files=normal"], Math.min(45, rem()));
    if (rawStatus) {
      statusShort = rawStatus
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0)
        .slice(0, maxStatusLines);
    }

    if (statusShort.length > 0) {
      const rawDiff = runGit(cwd, ["diff", "--stat", "--no-color"], Math.min(35, rem()));
      if (rawDiff) {
        diffStat = rawDiff
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 10);
      }
    }

    const rawLog = runGit(cwd, ["log", "-n", "3", "--format=%h %s"], Math.min(35, rem()));
    if (rawLog) {
      recentCommits = rawLog.split(/\r?\n/).filter(Boolean).slice(0, 3);
    }
  }

  const scanned = listTopRecentFiles(cwd, maxRecentFiles, deadline);
  const packageScripts = performance.now() < deadline ? readPackageScriptsSummary(cwd) : null;
  const durationMs = Number((performance.now() - t0).toFixed(2));

  return {
    cwd,
    isGitRepo,
    branch,
    statusShort,
    diffStat,
    recentCommits,
    recentFiles: scanned.files,
    totalFiles: scanned.truncated ? undefined : scanned.totalFiles,
    packageScripts,
    durationMs,
  };
}

/**
 * Formats a WorkspaceSnapshot into a compact XML block (~60-200 tokens)
 * intended strictly for post-Zone-1 wire injection (never mutating Zone 1 cache).
 */
export function formatWorkspaceSnapshot(snap: WorkspaceSnapshot): string {
  const lines: string[] = ["<workspace-snapshot>"];
  if (snap.isGitRepo && snap.branch) {
    lines.push(`branch: ${snap.branch}`);
  }
  if (snap.statusShort.length > 0) {
    lines.push(`status: ${snap.statusShort.join(" | ")}`);
  } else if (snap.isGitRepo) {
    lines.push("status: clean");
  }
  if (snap.diffStat.length > 0) {
    lines.push(`diff_stat: ${snap.diffStat[snap.diffStat.length - 1]}`);
  }
  if (snap.recentCommits.length > 0) {
    lines.push(`recent_commits: ${snap.recentCommits.join(" ; ")}`);
  }
  if (snap.recentFiles.length > 0) {
    const label =
      snap.totalFiles !== undefined && snap.totalFiles === snap.recentFiles.length
        ? `files (complete, ${snap.totalFiles})`
        : "recent_files";
    lines.push(`${label}: ${snap.recentFiles.join(", ")}`);
  }
  if (snap.packageScripts !== undefined && snap.packageScripts !== null) {
    lines.push(`package_scripts: ${snap.packageScripts}`);
  }
  lines.push("</workspace-snapshot>");
  return lines.join("\n");
}
