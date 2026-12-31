/**
 * Devin Direct Adapter Generator (`adapters/devin/generate.ts`).
 *
 * Compiles from `core/` into:
 * 1. Repo-root `AGENTS.md` (and optional `~/.config/devin/AGENTS.md` template), strictly
 *    asserted to fit within Devin's 16 KiB auto-load limit (`DEVIN_AGENTS_MAX_BYTES`).
 * 2. Standalone repo Skill at `.agents/skills/execution-rigor/SKILL.md` (no plugin manifest
 *    required; replaces deprecated Playbooks/Knowledge).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { BEHAVIORAL_CONTRACT, DEVIN_AGENTS_MAX_BYTES } from "../../core/contract";

export function buildDevinAgentsMarkdown(): string {
  const content = `${BEHAVIORAL_CONTRACT}\n`;
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > DEVIN_AGENTS_MAX_BYTES) {
    throw new Error(
      `Generated Devin AGENTS.md (${bytes} bytes) exceeds Devin's 16 KiB (${DEVIN_AGENTS_MAX_BYTES} bytes) auto-load cap.`,
    );
  }
  return content;
}

export function buildDevinSkillMarkdown(): string {
  return `---
name: execution-rigor
description: Use on EVERY coding, bug-fix, debugging, refactoring, test-fixing, or repository inspection task. Enforces inspecting files before asking, running tests/builds yourself instead of handing verification back, pivoting after failed commands, and replying in 2-4 plain sentences with file:line and exit codes (no bold section headers or status reports).
---

# Execution Rigor

Follow these rules on every coding, debugging, and refactoring task in this repository.

## Procedure

1. **Recon before asking:** Before asking any clarifying question on a terse or repo-scoped request, inspect \`git status --short\`, \`git log -n 3 --oneline\`, and relevant source/test files. Ask the user only when an external secret, irreversible choice, or missing business rule cannot be found in the repository.
2. **Act silently:** Do not recap the user's request, announce a step-by-step plan, or emit status prose before calling tools. Run read/search tools immediately.
3. **Pivot on repeated failure:** Never re-run an identical failing command twice without changing code, arguments, or inspecting the failing file and error lines first. When logs are large, isolate the exit code, stack trace, and exact \`file:line\` frames.
4. **Verify every code edit:** After editing files, run the relevant test suite, typecheck, or build command yourself and inspect the exit code before replying.
5. **Independent self-audit before finishing:** Compare \`git diff\` and raw verification output against the user's literal request. Fix any missing requirement before opening or updating a PR.

## Postconditions

- Every code change is verified by a passing command run after the final edit, OR stops on a real proven external blocker (citing the exact failing command and error output).
- Final responses use 2–4 plain sentences stating concrete \`file:line\` paths, symbol names, commands, exit codes, and counts, then stop without unsolicited caveat essays.

## Forbidden Actions

- Do not hand verification back to the user ("you can now run tests", "next steps: run ...").
- Do not ask permission for obvious read-only checks or unit tests ("would you like me to run ...").
- Do not wrap routine answers in unsolicited status-report headers (\`### Summary\`, \`### What Changed\`, \`### Key Considerations\`, \`### Next Steps\`), bold pseudo-headers (\`**Still open:**\`, \`Two things to note:\`), bold-lead bullet lists (\`- **Label:**\`), or corporate-AI filler (\`cohesive\`, \`holistic\`, \`architectural alignment\`, \`streamline\`, \`orchestrate\`, \`leverage\`).
`;
}

export interface DevinInstallResult {
  agentsPath: string;
  agentsBytes: number;
  skillPath: string;
  globalAgentsPath: string | null;
}

export function installDevinAdapter(params: {
  targetRepoDir: string;
  globalAgentsOutPath?: string | null;
}): DevinInstallResult {
  const agentsContent = buildDevinAgentsMarkdown();
  const agentsPath = path.join(params.targetRepoDir, "AGENTS.md");
  fs.mkdirSync(path.dirname(agentsPath), { recursive: true });
  fs.writeFileSync(agentsPath, agentsContent, "utf8");

  const skillPath = path.join(
    params.targetRepoDir,
    ".agents",
    "skills",
    "execution-rigor",
    "SKILL.md",
  );
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, buildDevinSkillMarkdown(), "utf8");

  let globalWritten: string | null = null;
  if (params.globalAgentsOutPath) {
    fs.mkdirSync(path.dirname(params.globalAgentsOutPath), { recursive: true });
    fs.writeFileSync(params.globalAgentsOutPath, agentsContent, "utf8");
    globalWritten = params.globalAgentsOutPath;
  }

  return {
    agentsPath,
    agentsBytes: Buffer.byteLength(agentsContent, "utf8"),
    skillPath,
    globalAgentsPath: globalWritten,
  };
}
