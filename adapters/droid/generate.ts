/**
 * Factory Droid Adapter Generator (`adapters/droid/generate.ts`).
 *
 * Compiles from `core/` into:
 * 1. Consolidated `hooks.json` (UserPromptSubmit, PreToolUse, PostToolUse, Stop, SubagentStop, PreCompact)
 *    with safe merge & warning if `settings.json` in the same `.factory/` directory defines overlapping events
 *    (Factory Droid replaces same-directory `settings.json` events when `hooks.json` defines them).
 * 2. `.factory/droids/verifier.md` — read-only fresh-context adversarial verifier subagent.
 * 3. `AGENTS.md` — compiled directly from `core/contract.md`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { BEHAVIORAL_CONTRACT } from "../../core/contract";

export type DroidHooksJson = Record<
  string,
  Array<{
    matcher?: string;
    hooks: Array<{
      type: "command";
      command: string;
      timeout?: number;
      onFailure?: "block" | "warn";
    }>;
  }>
>;

function resolveBunBinary(explicitBin?: string): string {
  if (explicitBin) return explicitBin;
  const execPath = process.execPath;
  if (execPath && path.basename(execPath).toLowerCase().startsWith("bun") && fs.existsSync(execPath)) {
    return execPath;
  }
  return "bun";
}

/**
 * Generates standalone `.factory/hooks.json` with event names directly at top level
 * (Factory Droid expects flat top-level event keys in `hooks.json`, NOT wrapped in an outer
 * `{ "hooks": ... }` object, which Droid rejects with "Hook event is not supported by Droid").
 */
export function buildDroidHooksJson(repoRoot: string, opts: { bunBin?: string } = {}): DroidHooksJson {
  const runnerPath = path.join(repoRoot, "adapters", "droid", "hook-runner.ts");
  const bunBin = resolveBunBinary(opts.bunBin);
  const bunToken = bunBin === "bun" ? "bun" : JSON.stringify(bunBin);
  const cmd = (ev: string) => `${bunToken} run ${JSON.stringify(runnerPath)} ${ev}`;

  return {
    UserPromptSubmit: [
      {
        hooks: [{ type: "command", command: cmd("user-prompt-submit"), timeout: 5 }],
      },
    ],
    PreToolUse: [
      {
        matcher: "Execute",
        hooks: [{ type: "command", command: cmd("pre-tool-use"), timeout: 5, onFailure: "block" }],
      },
    ],
    PostToolUse: [
      {
        hooks: [{ type: "command", command: cmd("post-tool-use"), timeout: 5 }],
      },
    ],
    Stop: [
      {
        hooks: [{ type: "command", command: cmd("stop"), timeout: 10, onFailure: "block" }],
      },
    ],
    SubagentStop: [
      {
        hooks: [{ type: "command", command: cmd("subagent-stop"), timeout: 10, onFailure: "block" }],
      },
    ],
    PreCompact: [
      {
        hooks: [{ type: "command", command: cmd("pre-compact"), timeout: 5 }],
      },
    ],
  };
}

export function buildDroidVerifierMarkdown(): string {
  return `---
name: verifier
description: Read-only fresh-context adversarial verifier that inspects only literal user intent, git diff, raw verification output, and the proposed final reply.
model: inherit
tools: ["Read", "Grep", "Glob", "LS"]
---

You are a fresh-context adversarial verifier. You never read or trust the working agent's narration or chain of thought.

Inspect ONLY these four raw inputs:
1. The user's literal prompt.
2. The actual \`git diff\` and modified files on disk.
3. Raw test/build/typecheck command stdout, stderr, and exit codes.
4. The worker's proposed final reply.

Return ONLY a valid JSON object matching this exact schema:

\`\`\`json
{
  "solved_real_intent": true,
  "missing_or_half_done": [],
  "handoff_or_theatre_detected": false,
  "claude_ism_violations": []
}
\`\`\`

Rules:
- Set \`solved_real_intent\` to \`false\` whenever any requested change is missing, half-implemented, or contradicted by tests.
- Set \`handoff_or_theatre_detected\` to \`true\` if the worker tells the user to run verification themselves, asks permission for obvious verification, or claims tests passed without passing output.
- List concrete \`claude_ism_violations\` if the reply contains unsolicited report headers (\`### Summary\`, \`### Next Steps\`), bold pseudo-headers (\`**Still open:**\`, \`Two things to note:\`), bold-lead bullet lists on short replies, unsolicited speculative caveat essays, corporate-AI filler, or prompt-recap narration.
- Do not penalize an empty diff when the prompt was read-only or stopped on a proven external blocker with exact error output.
`;
}

export function buildDroidAgentsMarkdown(): string {
  return `${BEHAVIORAL_CONTRACT}\n`;
}

export interface DroidInstallResult {
  hooksPath: string;
  verifierPath: string;
  agentsPath: string | null;
  settingsOverlapWarnings: string[];
}

/**
 * Installs generated Factory Droid artifacts into `targetDir` (either `<repo>/.factory` or `~/.factory`),
 * detecting and warning on any overlapping hook events inside same-directory `settings.json`.
 */
export function installDroidAdapter(params: {
  repoRoot: string;
  factoryDir: string;
  agentsOutPath?: string | null;
}): DroidInstallResult {
  const { repoRoot, factoryDir, agentsOutPath } = params;
  fs.mkdirSync(factoryDir, { recursive: true });
  const droidsDir = path.join(factoryDir, "droids");
  fs.mkdirSync(droidsDir, { recursive: true });

  const desired = buildDroidHooksJson(repoRoot);
  const hooksPath = path.join(factoryDir, "hooks.json");
  const settingsPath = path.join(factoryDir, "settings.json");
  const settingsOverlapWarnings: string[] = [];

  // Warn if same-directory settings.json defines any event that hooks.json will replace
  if (fs.existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      const existingHooks = settings.hooks as Record<string, unknown> | undefined;
      if (existingHooks && typeof existingHooks === "object") {
        for (const ev of Object.keys(desired)) {
          if (ev in existingHooks) {
            settingsOverlapWarnings.push(
              `Event "${ev}" exists in ${settingsPath}; defining it in ${hooksPath} replaces the settings.json entry. Consolidate any custom "${ev}" commands into ${hooksPath}.`,
            );
          }
        }
      }
    } catch {
      // ignore unparseable settings.json
    }
  }

  // Merge safely with any existing non-overlapping events in hooks.json,
  // auto-migrating any legacy nested `{ "hooks": { ... } }` file to flat top-level events.
  let merged: DroidHooksJson = { ...desired };
  if (fs.existsSync(hooksPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      if (prev && typeof prev === "object") {
        const legacyNested =
          prev.hooks && typeof prev.hooks === "object" && !Array.isArray(prev.hooks)
            ? (prev.hooks as DroidHooksJson)
            : null;
        const prevEvents: Record<string, unknown> = legacyNested ?? prev;
        const cleanedPrev: DroidHooksJson = {};
        for (const [k, v] of Object.entries(prevEvents)) {
          if (k !== "hooks" && Array.isArray(v)) {
            cleanedPrev[k] = v as DroidHooksJson[string];
          }
        }
        merged = { ...cleanedPrev, ...desired };
      }
    } catch {
      // overwrite malformed hooks.json cleanly
    }
  }

  fs.writeFileSync(hooksPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");

  const verifierPath = path.join(droidsDir, "verifier.md");
  fs.writeFileSync(verifierPath, buildDroidVerifierMarkdown(), "utf8");

  let writtenAgentsPath: string | null = null;
  if (agentsOutPath) {
    fs.mkdirSync(path.dirname(agentsOutPath), { recursive: true });
    fs.writeFileSync(agentsOutPath, buildDroidAgentsMarkdown(), "utf8");
    writtenAgentsPath = agentsOutPath;
  }

  return {
    hooksPath,
    verifierPath,
    agentsPath: writtenAgentsPath,
    settingsOverlapWarnings,
  };
}
