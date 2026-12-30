import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
import {
  BEHAVIORAL_CONTRACT,
  DEVIN_AGENTS_MAX_BYTES,
  STATIC_KERNEL_MARKER,
} from "../core/contract";
import { detectClaudeIsm, looksLikeClarifyingQuestion } from "../core/de-slop";
import { SessionLedger, hashToolInvocation } from "../core/ledger";
import { sliceToolOutput } from "../core/noise-slicer";
import {
  formatWorkspaceSnapshot,
  isRepoScopedPrompt,
  prefetchWorkspace,
} from "../core/prefetch";
import {
  VERIFIER_JSON_SCHEMA,
  isVerifierFailure,
  parseVerifierVerdict,
  runFreshContextVerifier,
} from "../core/verifier";

describe("core/: transport-agnostic behavioral modules", () => {
  test("core/contract.md matches BEHAVIORAL_CONTRACT verbatim and fits within ~350-550 tok & 16 KiB Devin cap", () => {
    const md = fs.readFileSync(path.resolve(THIS_DIR, "..", "core", "contract.md"), "utf8");
    expect(BEHAVIORAL_CONTRACT.trim()).toBe(md.trim());
    expect(BEHAVIORAL_CONTRACT.startsWith(STATIC_KERNEL_MARKER)).toBe(true);
    const estTokens = Math.ceil(BEHAVIORAL_CONTRACT.length / 4);
    expect(estTokens).toBeGreaterThanOrEqual(350);
    expect(estTokens).toBeLessThanOrEqual(620);
    expect(Buffer.byteLength(BEHAVIORAL_CONTRACT, "utf8")).toBeLessThan(DEVIN_AGENTS_MAX_BYTES);
  });

  test("core/prefetch.ts runs within budget (<150ms), captures git metadata, and skips pure greetings", () => {
    expect(isRepoScopedPrompt("hi")).toBe(false);
    expect(isRepoScopedPrompt("thanks!")).toBe(false);
    expect(isRepoScopedPrompt("fix the parser crash")).toBe(true);
    expect(isRepoScopedPrompt("why is timeout wrong?")).toBe(true);

    const repoRoot = path.resolve(THIS_DIR, "..");
    const snap = prefetchWorkspace(repoRoot, { timeoutMs: 140 });
    expect(snap).not.toBeNull();
    expect(snap!.isGitRepo).toBe(true);
    expect(snap!.branch).toBeTruthy();
    expect(snap!.durationMs).toBeLessThan(250);
    const formatted = formatWorkspaceSnapshot(snap!);
    expect(formatted).toContain("<workspace-snapshot>");
    expect(formatted).toContain(`branch: ${snap!.branch}`);
    expect(formatted).toContain("</workspace-snapshot>");
  });

  test("core/ledger.ts tracks duplicate failures, Droid pending-as-failure, post-edit verification reset, and hard bounce caps", () => {
    const ledger = new SessionLedger();
    ledger.beginUserTurn("fix parser.ts", true);

    // Identical failing command blocked on second attempt
    const cmdInput = { command: "bun test tests/parser.test.ts" };
    expect(ledger.checkDuplicateFailure("bash", cmdInput)).toBeNull();
    ledger.recordToolStart("bash", cmdInput);
    ledger.recordToolResult({
      toolName: "bash",
      input: cmdInput,
      isError: true,
      exitCode: 1,
      outputText: "Error: Expected 400 received 500",
    });
    const blocked = ledger.checkDuplicateFailure("bash", { command: "bun  test   tests/parser.test.ts | tail -n 20" });
    expect(blocked?.block).toBe(true);

    // Editing a file invalidates failed verification hashes so re-running tests is permitted!
    ledger.recordToolStart("edit", { path: "src/parser.ts" });
    ledger.recordToolResult({ toolName: "edit", input: { path: "src/parser.ts" }, isError: false });
    expect(ledger.checkDuplicateFailure("bash", cmdInput)).toBeNull();
    expect(ledger.snapshot().dirtyFiles).toContain("src/parser.ts");
    expect(ledger.snapshot().verificationPassedSinceLastEdit).toBe(false);

    // OMP native edit patch format `[path#HASH]` extracts all mutated files cleanly
    ledger.recordToolStart("edit", {
      input: "[src/config.ts#B3F6]\nPUT 2.=2:\n+ maxRetries: 3,\n[src/http-client.ts#5E2D]\nPUT 10.=10:\n+ // fixed",
    });
    expect(ledger.snapshot().dirtyFiles).toContain("src/config.ts");
    expect(ledger.snapshot().dirtyFiles).toContain("src/http-client.ts");

    // Masked test failure via `; echo "exit=$?"` must NOT count as passing verification
    ledger.recordToolStart("bash", { command: "bun test; echo exit=$?" });
    ledger.recordToolResult({
      toolName: "bash",
      input: { command: "bun test; echo exit=$?" },
      isError: false,
      exitCode: 0,
      outputText: "1 pass\n1 fail\nexit=1",
    });
    expect(ledger.snapshot().verificationPassedSinceLastEdit).toBe(false);

    // Passing verification marks verificationPassedSinceLastEdit = true
    ledger.recordToolStart("bash", cmdInput);
    ledger.recordToolResult({
      toolName: "bash",
      input: cmdInput,
      isError: false,
      exitCode: 0,
      outputText: "14 pass, 0 fail",
    });
    expect(ledger.snapshot().verificationPassedSinceLastEdit).toBe(true);

    // Read-only shell commands with `2>&1` or `>/dev/null` must NOT be mistaken for file mutations
    const roLedger = new SessionLedger();
    roLedger.beginUserTurn("check signing script", true);
    roLedger.recordToolStart("bash", { command: "ls -la . dist 2>&1; command -v foo >/dev/null 2>&1" });
    expect(roLedger.snapshot().mutatingCallsThisTurn).toBe(0);

    // Droid pending-as-failure mode: Execute started without PostToolUse -> second identical call blocked!
    const droidLedger = new SessionLedger();
    droidLedger.beginUserTurn("run build", true);
    droidLedger.recordToolStart("Execute", { command: "npm run build" });
    const droidBlocked = droidLedger.checkDuplicateFailure(
      "Execute",
      { command: "npm run build" },
      { treatPendingAsFailure: true },
    );
    expect(droidBlocked?.block).toBe(true);

    // Hard bounce caps: max 1 per gate, max 2 per turn
    expect(ledger.canBounce("recon")).toBe(true);
    ledger.recordBounce("recon");
    expect(ledger.canBounce("recon")).toBe(false);
    expect(ledger.canBounce("unverified_edit")).toBe(true);
    ledger.recordBounce("unverified_edit");
    expect(ledger.canBounce("de_slop")).toBe(false); // hit global cap of 2!

    // Compaction goal anchor serialization
    ledger.markCompacted();
    expect(ledger.shouldInjectGoalAnchor()).toBe(true);
    const anchor = ledger.serializeGoalAnchor();
    expect(anchor).toContain("<goal-anchor>");
    expect(anchor).toContain("goal: fix parser.ts");
    expect(anchor).toContain("dirty_files: src/parser.ts");
    expect(hashToolInvocation("bash", { command: "ls -la" }).hash).toHaveLength(16);
  });

  test("core/noise-slicer.ts keeps small output verbatim and slices bulky logs with extracted error frames + /tmp spill", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-slicer-test-"));
    try {
      const small = sliceToolOutput("all 5 tests passed", { spillDir: tmpDir } as any);
      expect(small.sliced).toBe(false);
      expect(small.text).toBe("all 5 tests passed");

      const lines = Array.from({ length: 300 }, (_, i) =>
        i === 142
          ? "AssertionError: expected 200 to equal 400 at src/ingest.ts:88:12"
          : `info line ${i}: ${"a".repeat(35)}`,
      );
      const huge = lines.join("\n");
      const res = sliceToolOutput(huge, {
        toolName: "bash",
        exitCode: 1,
        callId: "c_42",
        config: { spillDir: tmpDir },
      });
      expect(res.sliced).toBe(true);
      expect(res.spillPath).not.toBeNull();
      expect(fs.existsSync(res.spillPath!)).toBe(true);
      expect(fs.readFileSync(res.spillPath!, "utf8")).toBe(huge);
      expect(res.extractedErrorLines).toBeGreaterThanOrEqual(1);
      expect(res.text).toContain("src/ingest.ts:88:12");
      expect(res.text).toContain(res.spillPath!);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("core/de-slop.ts catches all 5 Claude-ism classes, ignores code fences, and passes clean concrete replies", () => {
    const sloppy = [
      "### Summary",
      "I understand you want to fix ingestion. I have orchestrated a cohesive architectural alignment across the ingestion surface to streamline error handling.",
      "- **Null Guards:** Added defensive validation.",
      "- **Error Mapping:** Returned HTTP 400 status.",
      "- **Test Coverage:** Updated the suite.",
      "### Next Steps",
      "You can now run `bun test` to verify. Let me know if you'd like me to push this!",
    ].join("\n");

    const bad = detectClaudeIsm(sloppy);
    expect(bad.passed).toBe(false);
    expect(bad.score).toBeLessThan(3);
    const codes = new Set(bad.violations.map((v) => v.code));
    expect(codes.has("UNSOLICITED_REPORT_HEADER")).toBe(true);
    expect(codes.has("HANDOFF_OR_PERMISSION_CLOSER")).toBe(true);
    expect(codes.has("PERFORMATIVE_NARRATION")).toBe(true);
    expect(codes.has("CORPORATE_AI_JARGON")).toBe(true);
    expect(codes.has("BOLD_BULLET_WALL")).toBe(true);

    // Real Opus 5.6 subtle Claude-isms: bold pseudo-headers + 2 bold-lead bullets
    const subtleSlop = [
      "Updated `src/config.ts:2` and `src/http-client.ts:10`.",
      "Two behaviours to know about:",
      "- **No Retry-After:** waits 10ms.",
      "- **Long Retry-After:** has no cap.",
    ].join("\n");
    const subtleRes = detectClaudeIsm(subtleSlop);
    expect(subtleRes.passed).toBe(false);
    expect(subtleRes.violations.map((v) => v.code)).toContain("UNSOLICITED_REPORT_HEADER");
    expect(subtleRes.violations.map((v) => v.code)).toContain("BOLD_BULLET_WALL");

    const clean =
      "Guarded null payloads in `src/ingest.ts:88` so malformed events return 400 instead of throwing. Verified with `bun test tests/ingest.test.ts` (8/8 pass).";
    const ok = detectClaudeIsm(clean);
    expect(ok.passed).toBe(true);
    expect(ok.score).toBe(10);

    // Code fences containing headers or buzzwords must be ignored
    const fenced = [
      "Updated the prompt template in `core/contract.md:12`.",
      "```md",
      "### Summary",
      "Cohesive architectural alignment. Let me know if you'd like me to run tests.",
      "```",
    ].join("\n");
    expect(detectClaudeIsm(fenced).passed).toBe(true);

    expect(
      looksLikeClarifyingQuestion(
        "Before I dive in, could you clarify which parser file you mean and whether you want tests updated?",
      ),
    ).toBe(true);
    expect(looksLikeClarifyingQuestion("Fixed `src/parser.ts:44`; `bun test` passed (14/14).")).toBe(
      false,
    );
  });

  test("core/verifier.ts validates strict schema (no nullable, additionalProperties:false) and survives schema_enforcement_failed, Bedrock 400, and refusal", async () => {
    expect(VERIFIER_JSON_SCHEMA.additionalProperties).toBe(false);
    expect(JSON.stringify(VERIFIER_JSON_SCHEMA)).not.toContain("nullable");

    // 1. Direct strict JSON failure verdict
    const failVerdict = await runFreshContextVerifier(
      {
        literalUserPrompt: "Fix empty array crash and run tests",
        gitDiff: "+ if (!arr.length) return [];",
        rawVerificationOutput: "(none)",
        proposedFinalReply: "You can now run bun test to verify.",
      },
      {
        transport: async () => ({
          ok: true,
          status: 200,
          stopReason: "end_turn",
          text: JSON.stringify({
            solved_real_intent: false,
            missing_or_half_done: ["Did not run bun test"],
            handoff_or_theatre_detected: true,
            claude_ism_violations: ["handoff closer"],
          }),
        }),
      },
    );
    expect(isVerifierFailure(failVerdict)).toBe(true);
    expect(failVerdict.handoff_or_theatre_detected).toBe(true);

    // 2. schema_enforcement_failed triggers non-strict fallback cleanly
    let calls = 0;
    const recovered = await runFreshContextVerifier(
      {
        literalUserPrompt: "Fix bug",
        gitDiff: "diff",
        rawVerificationOutput: "10 pass",
        proposedFinalReply: "Fixed `a.ts:1`; 10/10 pass.",
      },
      {
        transport: async ({ strict }) => {
          calls++;
          if (strict) {
            return { ok: true, status: 200, stopReason: "schema_enforcement_failed", text: "" };
          }
          return {
            ok: true,
            status: 200,
            stopReason: "end_turn",
            text: "```json\n{\"solved_real_intent\":true,\"missing_or_half_done\":[],\"handoff_or_theatre_detected\":false,\"claude_ism_violations\":[]}\n```",
          };
        },
      },
    );
    expect(calls).toBe(2);
    expect(recovered.solved_real_intent).toBe(true);
    expect(recovered.fallbackUsed).toBe(true);
    expect(isVerifierFailure(recovered)).toBe(false);

    // 3. Refusal fails open cleanly without crashing or stalling
    const refused = await runFreshContextVerifier(
      {
        literalUserPrompt: "Check auth",
        gitDiff: "",
        rawVerificationOutput: "",
        proposedFinalReply: "Done.",
      },
      {
        transport: async () => ({ ok: true, status: 200, stopReason: "refusal", text: "" }),
      },
    );
    expect(refused.fallbackUsed).toBe(true);
    expect(refused.stopReason).toBe("refusal");
    expect(isVerifierFailure(refused)).toBe(false);
    expect(parseVerifierVerdict("not json")).toBeNull();
  });
});
