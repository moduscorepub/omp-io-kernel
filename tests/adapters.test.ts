import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
import { installDevinAdapter } from "../adapters/devin/generate";
import { installDroidAdapter } from "../adapters/droid/generate";
import { handleDroidHookEvent } from "../adapters/droid/hook-runner";
import {
  DEFAULT_GATEWAY_CAPS,
  applyAnthropicControlPlane,
  classifyStopReason,
  isImmutableHistoryModel,
} from "../adapters/omp/control-plane";
import { probeGatewayCapabilities } from "../adapters/omp/probe-gateway";
import { DEVIN_AGENTS_MAX_BYTES, STATIC_KERNEL_MARKER } from "../core/contract";
import {
  createIoKernelExtension,
  type OmpExtensionAPI,
  type OmpExtensionContext,
} from "../src/omp-extension";

function createHarness(opts: Parameters<typeof createIoKernelExtension>[0] = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: OmpExtensionContext) => any>>();
  const sentMessages: Array<{ message: any; options: any }> = [];
  const api: OmpExtensionAPI = {
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    on(event, h) {
      const list = handlers.get(event) ?? [];
      list.push(h);
      handlers.set(event, list);
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  };
  createIoKernelExtension(opts)(api);
  const emit = async (event: string, payload: any, ctx: OmpExtensionContext) => {
    let result: any;
    for (const h of handlers.get(event) ?? []) {
      const next = await h(payload, ctx);
      if (next !== undefined) result = next;
    }
    return result;
  };
  return { emit, sentMessages };
}

describe("adapters/: omp control plane, Opus 5.6 safety invariants, droid, and devin", () => {
  test("Safety Invariant #1 (History Immutability Lock): 200 adversarial Opus/Sonnet 5.6 & thinking-bearing assistant messages are NEVER mutated", async () => {
    const h = createHarness({ stripTrivialAnthropicPreamble: true });
    const models = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-3-5-sonnet"];

    for (let i = 0; i < 200; i++) {
      const model = models[i % models.length]!;
      const hasThinking = i % 2 === 0 || isImmutableHistoryModel(model);
      const original = {
        role: "assistant",
        provider: "anthropic",
        model,
        content: [
          ...(hasThinking
            ? [{ type: i % 4 === 0 ? "redacted_thinking" : "thinking", thinking: `chain_${i}`, signature: `sig_${i}` }]
            : []),
          { type: "text", text: `Understood. Fixed src/mod_${i}.ts cleanly and verified tests.` },
        ],
      };
      const snapshot = JSON.stringify(original);
      const res = await h.emit(
        "assistant_message",
        { type: "assistant_message", message: original },
        { model: { provider: "anthropic", id: model } },
      );
      if (hasThinking || isImmutableHistoryModel(model)) {
        expect(res).toBeUndefined();
      }
      expect(JSON.stringify(original)).toBe(snapshot);
    }
  });

  test("Safety Invariant #2 (Strict-Output & Bedrock Resilience): schema_enforcement_failed, refusal, and Bedrock 400 never crash, stall, or bounce", async () => {
    const h = createHarness();
    const ctx: OmpExtensionContext = {
      cwd: path.resolve(THIS_DIR, ".."),
      model: { provider: "anthropic", id: "claude-opus-5-6" },
    };

    for (const stopCase of [
      { stopReason: "schema_enforcement_failed" },
      { stop_reason: "refusal" },
      { stopReason: "error", errorStatus: 400, errorMessage: "Bedrock ValidationException" },
    ]) {
      expect(classifyStopReason(stopCase)).not.toBe("ok");
      await h.emit("before_agent_start", { prompt: "fix parser.ts", systemPrompt: ["base"] }, ctx);
      await h.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "anthropic",
            content: [{ type: "text", text: "Which file did you mean?" }],
            ...stopCase,
          },
        },
        ctx,
      );
      await h.emit(
        "agent_end",
        {
          type: "agent_end",
          messages: [
            {
              role: "assistant",
              provider: "anthropic",
              content: [{ type: "text", text: "Which file did you mean?" }],
              ...stopCase,
            },
          ],
        },
        ctx,
      );
    }
    expect(h.sentMessages).toHaveLength(0);
  });

  test("adapters/omp/probe-gateway.ts detects silent role:system stripping and Bedrock per-message effort rejection", async () => {
    // Case 1: Gateway strips role:system silently (returns HTTP 200 "Hello!" instead of canary token)
    const strippedReport = await probeGatewayCapabilities({
      endpointUrl: "https://gateway.invalid/v1",
      model: "claude-opus-5-6",
      dialect: "bedrock-invoke",
      dispatcher: async ({ body }) => {
        const msgs = body.messages as Array<{ role: string }>;
        if (msgs.some((m) => m.role === "system")) {
          return { ok: true, status: 200, text: "Hello!" }; // silent strip!
        }
        return { ok: true, status: 200, text: "READY" };
      },
    });
    expect(strippedReport.capabilities.supportsMidConversationSystem).toBe(false);
    expect(strippedReport.capabilities.supportsTopLevelEffort).toBe(true);
    expect(strippedReport.capabilities.supportsPerMessageEffort).toBe(false);

    // Fixed session-level effort applied without mutating mid-session
    const applied = applyAnthropicControlPlane({
      payload: { model: "claude-opus-5-6", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      caps: strippedReport.capabilities,
      steeringText: "<goal-anchor>goal: x</goal-anchor>",
      phaseEffort: "low",
    });
    expect(applied.usedMidConversationSystem).toBe(false);
    expect((applied.payload.output_config as any).effort).toBe("high");

    // Case 2: Direct API passes all 3 checks + confirms behavioral low-vs-high effort delta
    const directReport = await probeGatewayCapabilities({
      endpointUrl: "https://api.anthropic.com",
      model: "claude-opus-5-6",
      dialect: "direct",
      dispatcher: async ({ body }) => {
        expect(Number(body.max_tokens)).toBeGreaterThanOrEqual(512);
        const raw = JSON.stringify(body);
        if (raw.includes("PROBE_SYS_OK_9471")) return { ok: true, status: 200, text: "PROBE_SYS_OK_9471", contentBlockTypes: ["text"] };
        if (raw.includes("EFFORT_LOW_OK")) return { ok: true, status: 200, text: "EFFORT_LOW_OK", contentBlockTypes: ["text"] };
        const effort = (body.output_config as { effort?: string } | undefined)?.effort;
        if (raw.includes("microservices")) {
          return effort === "high"
            ? { ok: true, status: 200, text: "valid orderings", outputTokens: 920, thinkingChars: 1640, contentBlockTypes: ["thinking", "text"] }
            : { ok: true, status: 200, text: "valid orderings", outputTokens: 410, thinkingChars: 120, contentBlockTypes: ["thinking", "text"] };
        }
        return { ok: true, status: 200, text: "READY", contentBlockTypes: ["text"] };
      },
    });
    expect(directReport.capabilities.supportsMidConversationSystem).toBe(true);
    expect(directReport.capabilities.supportsPerMessageEffort).toBe(true);
    expect(directReport.checks.topLevelEffort.behavioralDelta).toBe("confirmed");
    expect(DEFAULT_GATEWAY_CAPS.supportsMidConversationSystem).toBe(false);

    // Case 3: Guardrail refusal on Check A + silently ignored top-level effort flagged honestly
    const suspectReport = await probeGatewayCapabilities({
      endpointUrl: "https://gateway.invalid/v1",
      model: "claude-opus-5-5",
      dialect: "direct",
      dispatcher: async ({ body }) => {
        const raw = JSON.stringify(body);
        if (raw.includes("PROBE_SYS_OK_9471")) {
          return { ok: true, status: 200, text: "WARNING: The input has been blocked by the guardrail.", stopReason: "refusal", contentBlockTypes: ["text"] };
        }
        if (raw.includes("microservices")) {
          return { ok: true, status: 200, text: "valid orderings", outputTokens: 410, thinkingChars: 0, contentBlockTypes: ["text"] };
        }
        return { ok: true, status: 200, text: "READY", contentBlockTypes: ["text"] };
      },
    });
    expect(suspectReport.capabilities.supportsMidConversationSystem).toBe(false);
    expect(suspectReport.checks.midConversationSystem.detail).toContain("Blocked by gateway guardrail");
    expect(suspectReport.checks.topLevelEffort.behavioralDelta).toBe("suspect_ignored");
    expect(suspectReport.checks.topLevelEffort.detail).toContain("silently ignoring output_config");
  });

  test("adapters/omp 4-stage runtime: prefetch, duplicate-failure block, noise-slicer, recon/unverified-edit/verifier bounces capped at 2", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-4stage-test-"));
    try {
      const h = createHarness({
        noiseSlicerConfig: { maxChars: 200, maxLines: 10, headLines: 2, tailLines: 2, spillDir: tmpDir },
        verifierConfig: {
          enabled: true,
          transport: async () => ({
            ok: true,
            status: 200,
            stopReason: "end_turn",
            text: JSON.stringify({
              solved_real_intent: false,
              missing_or_half_done: ["Missing null check in parser.ts"],
              handoff_or_theatre_detected: false,
              claude_ism_violations: [],
            }),
          }),
        },
      });
      const ctx: OmpExtensionContext = {
        cwd: path.resolve(THIS_DIR, ".."),
        model: { provider: "anthropic", id: "claude-opus-5-6" },
      };

      // Stage A: Repo-scoped prompt triggers prefetch + recon-before-asking bounce
      await h.emit("before_agent_start", { prompt: "fix parser crash", systemPrompt: ["base"] }, ctx);
      await h.emit("context", { messages: [{ role: "user", content: "fix parser crash" }] }, ctx);
      const req1 = await h.emit(
        "before_provider_request",
        {
          payload: {
            model: "claude-opus-5-6",
            system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
            messages: [{ role: "user", content: "fix parser crash" }],
          },
        },
        ctx,
      );
      expect(req1.messages[0].content[1].text).toContain("<workspace-snapshot>");

      // Lazy clarifying question with 0 tools -> Recon bounce #1
      await h.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              provider: "anthropic",
              content: [{ type: "text", text: "Could you clarify which parser file you mean?" }],
            },
          ],
        },
        ctx,
      );
      expect(h.sentMessages).toHaveLength(1);
      expect(h.sentMessages[0]!.options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
      expect(h.sentMessages[0]!.message.content).toContain("without inspecting the workspace");

      // Stage B: Duplicate failing command blocked + noisy output sliced
      const failCmd = { command: "bun test broken.test.ts" };
      expect(await h.emit("tool_call", { toolName: "bash", input: failCmd }, ctx)).toBeUndefined();
      const noisyOut = Array.from({ length: 40 }, (_, i) =>
        i === 15 ? "AssertionError: boom at src/parser.ts:44:5" : `line ${i} padding text`,
      ).join("\n");
      const slicedRes = await h.emit(
        "tool_result",
        {
          toolName: "bash",
          toolCallId: "tc_1",
          input: failCmd,
          isError: true,
          details: { exitCode: 1 },
          content: [{ type: "text", text: noisyOut }],
        },
        ctx,
      );
      expect(slicedRes.content[0].text).toContain("NOISE-SLICED");
      expect(slicedRes.content[0].text).toContain("src/parser.ts:44:5");

      // Identical retry MUST be blocked!
      const dupBlock = await h.emit("tool_call", { toolName: "bash", input: failCmd }, ctx);
      expect(dupBlock?.block).toBe(true);

      // Edit without verification -> bounce #2 (hits global cap of 2!)
      await h.emit("tool_call", { toolName: "edit", input: { path: "src/parser.ts" } }, ctx);
      await h.emit(
        "tool_result",
        { toolName: "edit", input: { path: "src/parser.ts" }, isError: false, content: [{ type: "text", text: "ok" }] },
        ctx,
      );
      await h.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              provider: "anthropic",
              content: [{ type: "text", text: "Updated src/parser.ts. You can now run bun test." }],
            },
          ],
        },
        ctx,
      );
      expect(h.sentMessages).toHaveLength(2);

      // Attempt #3 MUST be suppressed by hard bounce cap (max 2 per user turn)
      await h.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              provider: "anthropic",
              content: [{ type: "text", text: "### Summary\nLet me know if you'd like me to test!" }],
            },
          ],
        },
        ctx,
      );
      expect(h.sentMessages).toHaveLength(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("adapters/droid: generates consolidated hooks.json with settings.json overlap warning and handles Droid's omitted PostToolUse on failed Execute", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-droid-test-"));
    try {
      const factoryDir = path.join(tmpDir, ".factory");
      fs.mkdirSync(factoryDir, { recursive: true });
      // Existing settings.json with overlapping Stop hook must trigger warning
      fs.writeFileSync(
        path.join(factoryDir, "settings.json"),
        JSON.stringify({ hooks: { Stop: [] } }),
        "utf8",
      );

      const repoRoot = path.resolve(THIS_DIR, "..");
      const res = installDroidAdapter({
        repoRoot,
        factoryDir,
        agentsOutPath: path.join(tmpDir, "AGENTS.md"),
      });
      expect(fs.existsSync(res.hooksPath)).toBe(true);
      expect(fs.existsSync(res.verifierPath)).toBe(true);
      expect(fs.existsSync(res.agentsPath!)).toBe(true);
      expect(res.settingsOverlapWarnings.some((w) => w.includes('"Stop"'))).toBe(true);
      expect(fs.readFileSync(res.agentsPath!, "utf8")).toContain(STATIC_KERNEL_MARKER);

      // End-to-end hook-runner simulation for Droid's failed Execute (PostToolUse NEVER fires)
      const sessionId = "droid_s1";
      const submitRes = handleDroidHookEvent(
        "user-prompt-submit",
        { session_id: sessionId, cwd: repoRoot, prompt: "fix parser.ts" },
        { ledgerDir: tmpDir, spillDir: tmpDir },
      );
      expect(submitRes.exitCode).toBe(0);
      expect(submitRes.stdout).toContain("<workspace-snapshot>");

      // First Execute call starts (and suppose it fails -> PostToolUse does NOT fire in Droid!)
      const pre1 = handleDroidHookEvent(
        "pre-tool-use",
        { session_id: sessionId, tool_name: "Execute", tool_input: { command: "bun test parser.test.ts" } },
        { ledgerDir: tmpDir },
      );
      expect(pre1.exitCode).toBe(0);

      // Second identical Execute call without PostToolUse MUST block with exit code 2!
      const pre2 = handleDroidHookEvent(
        "pre-tool-use",
        { session_id: sessionId, tool_name: "Execute", tool_input: { command: "bun test parser.test.ts" } },
        { ledgerDir: tmpDir },
      );
      expect(pre2.exitCode).toBe(2);
      expect(pre2.stderr).toContain("Duplicate failing Execute call blocked");

      // User-aborted turn on Stop MUST pass with exit code 0 (never interfere)
      const abortedStop = handleDroidHookEvent(
        "stop",
        { session_id: sessionId, aborted: true, last_assistant_message: "Which file?" },
        { ledgerDir: tmpDir },
      );
      expect(abortedStop.exitCode).toBe(0);

      // PreCompact emits plain stdout goal anchor
      const preCompact = handleDroidHookEvent(
        "pre-compact",
        { session_id: sessionId },
        { ledgerDir: tmpDir },
      );
      expect(preCompact.exitCode).toBe(0);
      expect(preCompact.stdout).toContain("<goal-anchor>");

      // Regression: PostToolUse-only tools (Read/Edit never hit PreToolUse because matcher="Execute")
      // 1) Read updates toolCallsThisTurn so Stop does NOT false-fire Recon gate
      const sRead = "droid_post_read";
      handleDroidHookEvent("user-prompt-submit", { session_id: sRead, cwd: repoRoot, prompt: "check auth.ts" }, { ledgerDir: tmpDir });
      handleDroidHookEvent("post-tool-use", { session_id: sRead, tool_name: "Read", tool_input: { file_path: "src/auth.ts" }, tool_output: "export const x = 1;" }, { ledgerDir: tmpDir });
      const stopAfterRead = handleDroidHookEvent("stop", { session_id: sRead, last_assistant_message: "Which branch should I deploy?" }, { ledgerDir: tmpDir });
      expect(stopAfterRead.exitCode).toBe(0);

      // 2) Edit via PostToolUse records dirtyFiles & mutatingCalls -> Stop DOES fire Unverified-Edit (exit 2),
      //    and subsequent stop_hook_active: true exits 0 cleanly without looping
      const sEdit = "droid_post_edit";
      handleDroidHookEvent("user-prompt-submit", { session_id: sEdit, cwd: repoRoot, prompt: "fix parser.ts" }, { ledgerDir: tmpDir });
      handleDroidHookEvent("post-tool-use", { session_id: sEdit, tool_name: "Edit", tool_input: { file_path: "src/parser.ts" }, tool_output: "updated" }, { ledgerDir: tmpDir });
      const stopUnverified = handleDroidHookEvent("stop", { session_id: sEdit, last_assistant_message: "Updated src/parser.ts." }, { ledgerDir: tmpDir });
      expect(stopUnverified.exitCode).toBe(2);
      expect(stopUnverified.stderr).toContain("src/parser.ts");
      const stopLoopGuard = handleDroidHookEvent("stop", { session_id: sEdit, stop_hook_active: true, last_assistant_message: "Updated src/parser.ts." }, { ledgerDir: tmpDir });
      expect(stopLoopGuard.exitCode).toBe(0);

      // 3) hooks.json uses flat top-level event keys (no outer "hooks" wrapper, which Droid rejects)
      //    and resolves absolute bun binary path so non-login shells never fail exit 127
      const hooksJson = JSON.parse(fs.readFileSync(res.hooksPath, "utf8"));
      expect("hooks" in hooksJson).toBe(false);
      expect(Array.isArray(hooksJson.UserPromptSubmit)).toBe(true);
      expect(Array.isArray(hooksJson.Stop)).toBe(true);
      const stopCmd: string = hooksJson.Stop[0].hooks[0].command;
      expect(stopCmd).toContain("hook-runner.ts");
      if (path.basename(process.execPath).toLowerCase().startsWith("bun")) {
        expect(stopCmd).toContain(process.execPath);
      }

      // 4) Re-installing over a legacy nested `{ "hooks": { ... } }` file auto-migrates cleanly to flat keys
      fs.writeFileSync(
        res.hooksPath,
        JSON.stringify({ hooks: { CustomEvent: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }),
        "utf8",
      );
      installDroidAdapter({ repoRoot, factoryDir, agentsOutPath: null });
      const migrated = JSON.parse(fs.readFileSync(res.hooksPath, "utf8"));
      expect("hooks" in migrated).toBe(false);
      expect(Array.isArray(migrated.CustomEvent)).toBe(true);
      expect(Array.isArray(migrated.Stop)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("adapters/devin: generates AGENTS.md strictly under 16 KiB + standalone .agents/skills/execution-rigor/SKILL.md", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-devin-test-"));
    try {
      const globalAgents = path.join(tmpDir, "global", "AGENTS.md");
      const res = installDevinAdapter({
        targetRepoDir: tmpDir,
        globalAgentsOutPath: globalAgents,
      });
      expect(res.agentsBytes).toBeLessThan(DEVIN_AGENTS_MAX_BYTES);
      expect(fs.existsSync(res.agentsPath)).toBe(true);
      expect(fs.existsSync(res.skillPath)).toBe(true);
      expect(fs.existsSync(globalAgents)).toBe(true);
      expect(res.skillPath).toEndWith(path.join(".agents", "skills", "execution-rigor", "SKILL.md"));
      const skill = fs.readFileSync(res.skillPath, "utf8");
      expect(skill).toContain("name: execution-rigor");
      expect(skill).toContain("Forbidden Actions");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
