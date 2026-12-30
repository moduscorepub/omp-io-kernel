/**
 * Installer CLI for the Devin direct adapter (`scripts/install-devin.ts`).
 *
 * Usage:
 *   bun run scripts/install-devin.ts --project /path/to/repo [--global]
 *   bun run scripts/install-devin.ts --repo /path/to/repo [--with-global]
 */
import * as os from "node:os";
import * as path from "node:path";
import { installDevinAdapter } from "../adapters/devin/generate";

const argv = process.argv.slice(2);
let targetRepoDir = process.cwd();
let withGlobal = false;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if ((a === "--project" || a === "--repo") && argv[i + 1]) targetRepoDir = path.resolve(argv[++i]!);
  else if (a === "--global" || a === "--with-global") withGlobal = true;
}

const globalAgentsOutPath = withGlobal
  ? path.join(os.homedir(), ".config", "devin", "AGENTS.md")
  : null;

const res = installDevinAdapter({ targetRepoDir, globalAgentsOutPath });
console.log(JSON.stringify(res, null, 2));
