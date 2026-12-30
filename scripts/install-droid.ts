/**
 * Installer CLI for the Factory Droid adapter (`scripts/install-droid.ts`).
 *
 * Usage:
 *   bun run scripts/install-droid.ts --project /path/to/repo
 *   bun run scripts/install-droid.ts --user
 */
import * as os from "node:os";
import * as path from "node:path";
import { installDroidAdapter } from "../adapters/droid/generate";

const repoRoot = path.resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);

let mode: "user" | "project" = "user";
let projectDir = process.cwd();
let writeAgents = true;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--project" && argv[i + 1]) {
    mode = "project";
    projectDir = path.resolve(argv[++i]!);
  } else if (a === "--user") {
    mode = "user";
  } else if (a === "--no-agents") {
    writeAgents = false;
  }
}

const factoryDir =
  mode === "project" ? path.join(projectDir, ".factory") : path.join(os.homedir(), ".factory");
const agentsOutPath =
  !writeAgents
    ? null
    : mode === "project"
      ? path.join(projectDir, "AGENTS.md")
      : path.join(os.homedir(), ".factory", "AGENTS.md");

const res = installDroidAdapter({ repoRoot, factoryDir, agentsOutPath });
console.log(JSON.stringify(res, null, 2));
if (res.settingsOverlapWarnings.length > 0) {
  for (const w of res.settingsOverlapWarnings) {
    console.error(`[WARN] ${w}`);
  }
}
