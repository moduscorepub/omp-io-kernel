import { describe, expect, test } from "bun:test";
import {
  createIoKernelExtension,
  type OmpExtensionAPI,
  type OmpExtensionContext,
} from "../src/omp-extension";
import {
  COMPACTION_TAG,
  INBOUND_DIRECT_PULSE,
  OUTBOUND_PULSE,
  PULSE_SENTINEL,
  RETRY_TAG,
  STATIC_KERNEL_MARKER,
} from "../src/protocol";
import type { TurnTelemetryEvent } from "../src/telemetry";
import type { LintResult } from "../src/linter";

function createTestOmpHarness(opts: Parameters<typeof createIoKernelExtension>[0] = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: OmpExtensionContext) => any>>();
  const commands = new Map<string, (args: string, ctx: OmpExtensionContext) => any>();
  const warnings: string[] = [];
  const notifications: string[] = [];
  const statuses = new Map<string, string | undefined>();
  const persistedEntries: Array<{ type: string; customType: string; data: any }> = [];
  const telemetryEvents: TurnTelemetryEvent[] = [];
  const lintResults: LintResult[] = [];

  const sentMessages: Array<{ message: any; options: any }> = [];

  const api: OmpExtensionAPI = {
    logger: {
      warn: (msg) => warnings.push(msg),
      info: () => {},
      debug: () => {},
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name, def) {
      commands.set(name, def.handler);
    },
    appendEntry(customType, data) {
      persistedEntries.push({ type: "custom", customType, data });
    },
    sendMessage(message, opts2) {
      sentMessages.push({ message, options: opts2 });
    },
  };

  createIoKernelExtension({
    ...opts,
    onTelemetry: (e) => telemetryEvents.push(e),
    onLint: (r) => lintResults.push(r),
  })(api);

  const makeCtx = (provider: string, modelId: string): OmpExtensionContext => ({
    model: { provider, id: modelId },
    hasUI: true,
    ui: {
      notify: (msg) => notifications.push(msg),
      setStatus: (key, text) => statuses.set(key, text),
    },
    sessionManager: {
      getBranch: () => persistedEntries,
    },
  });

  const emit = async (event: string, payload: any, ctx: OmpExtensionContext) => {
    let result: any;
    for (const h of handlers.get(event) ?? []) {
      const next = await h(payload, ctx);
      if (next !== undefined) result = next;
    }
    return result;
  };

  return {
    emit,
    runCommand: (name: string, args: string, ctx: OmpExtensionContext) =>
      commands.get(name)?.(args, ctx),
    makeCtx,
    warnings,
    notifications,
    statuses,
    telemetryEvents,
    lintResults,
    sentMessages,
  };
}

describe("omp-extension: full OMP 19.4.8 lifecycle integration", () => {
  test("Anthropic multi-turn lifecycle: static kernel injection, zero drift, prose lint -> next-turn K_retry, tool bypass, compaction reset", async () => {
    const h = createTestOmpHarness();
    const ctx = h.makeCtx("anthropic", "claude-opus-5-6");

    await h.emit("session_start", { type: "session_start" }, ctx);

    // 1. before_agent_start injects STATIC_IO_KERNEL once idempotently
    const sys1 = await h.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "fix retry", systemPrompt: ["Base OMP prompt"] },
      ctx,
    );
    expect(sys1.systemPrompt).toHaveLength(2);
    expect(sys1.systemPrompt[1]).toContain(STATIC_KERNEL_MARKER);

    const sys2 = await h.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "next", systemPrompt: sys1.systemPrompt },
      ctx,
    );
    expect(sys2).toBeUndefined(); // idempotent!

    // 2. Turn 1: User turn -> INBOUND_DIRECT_PULSE -> bad prose triggers next-turn K_retry
    await h.emit(
      "context",
      { type: "context", messages: [{ role: "user", content: "fix retry.ts" }] },
      ctx,
    );
    const req1 = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: sys1.systemPrompt.join("\n"), cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: [{ role: "user", content: "fix retry.ts" }],
        },
      },
      ctx,
    );
    expect(req1.messages[0].content[1].text).toBe(INBOUND_DIRECT_PULSE);

    // Real OMP after_provider_response carries HTTP metadata (NOT usage)
    await h.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {}, requestId: "req_1" },
      ctx,
    );

    // Real OMP message_end carries AssistantMessage.usage + assistant content
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-6",
          content: [{ type: "text", text: "Understood. I will check retry.ts right away." }],
          usage: { input: 200, output: 30, cacheRead: 0, cacheWrite: 12000, totalTokens: 12230 },
        },
      },
      ctx,
    );
    expect(h.telemetryEvents).toHaveLength(1);
    expect(h.telemetryEvents[0]?.status).toBe("COLD_OR_EPOCH_RESET");
    expect(h.lintResults).toHaveLength(1);
    expect(h.lintResults[0]?.passed).toBe(false);

    // 3. Turn 2: Tool return receives OUTBOUND_PULSE + queued K_retry, with ZERO prefix mutation
    await h.emit(
      "context",
      {
        type: "context",
        messages: [
          { role: "user", content: "fix retry.ts" },
          { role: "assistant", content: [{ type: "text", text: "Understood. I will check retry.ts right away." }] },
          { role: "toolResult", content: [{ type: "text", text: "retry.ts contents" }] },
        ],
      },
      ctx,
    );
    const req2 = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: sys1.systemPrompt.join("\n"), cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: [
            { role: "user", content: "fix retry.ts" },
            { role: "assistant", content: [{ type: "text", text: "Understood. I will check retry.ts right away." }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "retry.ts contents" }] },
          ],
        },
      },
      ctx,
    );
    const tail2 = req2.messages[2].content[1].text as string;
    expect(tail2).toContain(OUTBOUND_PULSE);
    expect(tail2).toContain(`<${RETRY_TAG}>`);

    // Assistant emits a toolCall alongside narration -> tool-call bypass must NOT lint!
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-6",
          content: [
            { type: "text", text: "Got it. Editing retry.ts." },
            { type: "toolCall", id: "t2", name: "edit", arguments: {} },
          ],
          usage: { input: 80, output: 45, cacheRead: 12000, cacheWrite: 600, totalTokens: 12725 },
        },
      },
      ctx,
    );
    expect(h.telemetryEvents).toHaveLength(2);
    expect(h.telemetryEvents[1]?.status).toBe("OK_CACHE_HIT");
    expect(h.telemetryEvents[1]?.diff).toBeNull();
    expect(h.lintResults).toHaveLength(1); // skipped because of toolCall!

    // 4. session.compacting returns Strip-to-Zero 5-slot prompt & session_compact resets epoch
    const compactDirective = await h.emit(
      "session.compacting",
      { type: "session.compacting", sessionId: "s1", messages: [] },
      ctx,
    );
    expect(compactDirective.prompt).toContain(`<${COMPACTION_TAG}>`);
    await h.emit("session_compact", { type: "session_compact" }, ctx);

    await h.runCommand("io-kernel", "status", ctx);
    expect(h.notifications[0]).toContain("epoch=2");
    expect(h.notifications[0]).toContain("http=200 req=req_1");
  });

  test("OpenAI Codex defaults to cache-safe retry-only pulses, injects Zone 4 on lint drift, and supports always mode", async () => {
    // 1. Default retry-only mode: keeps input 100% untouched on clean turns (zero implicit prefix invalidation),
    //    then injects Zone 4 + K_retry strictly when outbound lint detects a violation.
    const hRetry = createTestOmpHarness();
    const oaiCtx = hRetry.makeCtx("openai-codex", "gpt-5.6-luna");

    await hRetry.emit("session_start", { type: "session_start" }, oaiCtx);
    await hRetry.emit(
      "context",
      { type: "context", messages: [{ role: "user", content: "audit routes" }] },
      oaiCtx,
    );
    const cleanRes = await hRetry.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "gpt-5.6-luna",
          instructions: "sys",
          input: [{ role: "user", content: "audit routes" }],
        },
      },
      oaiCtx,
    );
    expect(cleanRes).toBeUndefined(); // input left 100% append-only!

    // Assistant emits preamble filler -> queues K_retry for next turn
    await hRetry.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-5.6-luna",
          content: [{ type: "text", text: "Understood. I will audit routes now." }],
          usage: { input: 6000, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 6020 },
        },
      },
      oaiCtx,
    );
    expect(hRetry.lintResults[0]?.passed).toBe(false);

    // Next turn MUST inject Zone 4 + K_retry to self-correct drift
    await hRetry.emit(
      "context",
      {
        type: "context",
        messages: [
          { role: "user", content: "audit routes" },
          { role: "user", content: "next" },
        ],
      },
      oaiCtx,
    );
    const correctedRes = await hRetry.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "gpt-5.6-luna",
          instructions: "sys",
          input: [
            { role: "user", content: "audit routes" },
            { role: "user", content: "next" },
          ],
        },
      },
      oaiCtx,
    );
    expect(correctedRes.input[1].content[1].text).toContain(`<${RETRY_TAG}>`);

    // 2. Explicit openaiPulseMode: "always" still patches every turn cleanly with zero prefix drift
    const h = createTestOmpHarness({ openaiPulseMode: "always" });
    await h.emit("session_start", { type: "session_start" }, oaiCtx);

    await h.emit(
      "context",
      { type: "context", messages: [{ role: "user", content: "audit routes" }] },
      oaiCtx,
    );
    const r1 = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "gpt-5.6-luna",
          instructions: "sys",
          input: [{ role: "user", content: "audit routes" }],
        },
      },
      oaiCtx,
    );
    expect(r1.input[0].content[1].text).toContain(PULSE_SENTINEL);
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-5.6-luna",
          content: [{ type: "toolCall", id: "c1", name: "grep", arguments: {} }],
          usage: { input: 6000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 6050 },
        },
      },
      oaiCtx,
    );

    // Tool return pushes ephemeral developer item -> zero prefix mutation!
    await h.emit(
      "context",
      {
        type: "context",
        messages: [
          { role: "user", content: "audit routes" },
          { role: "toolResult", content: [{ type: "text", text: "4 matches" }] },
        ],
      },
      oaiCtx,
    );
    const r2 = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "gpt-5.6-luna",
          instructions: "sys",
          input: [
            { role: "user", content: "audit routes" },
            { type: "function_call_output", call_id: "c1", output: "4 matches" },
          ],
        },
      },
      oaiCtx,
    );
    expect(r2.input[2].role).toBe("developer");
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-5.6-luna",
          content: [
            {
              type: "text",
              text: "Leaving `build/` untouched, I found 4 tracked callers via `git grep`; untracked files stay unchecked.",
            },
          ],
          usage: { input: 500, output: 40, cacheRead: 5800, cacheWrite: 0, totalTokens: 6340 },
        },
      },
      oaiCtx,
    );

    expect(h.telemetryEvents[1]?.status).toBe("OK_CACHE_HIT");
    expect(h.telemetryEvents[1]?.diff).toBeNull();
    expect(h.telemetryEvents[1]?.usage.cache_hit_ratio).toBeCloseTo(5800 / 6300, 6);
    expect(h.lintResults[0]?.passed).toBe(true);
    expect(h.warnings).toHaveLength(0);

    // Unsupported provider (Gemini / Antigravity) passes through untouched
    const geminiCtx = h.makeCtx("gemini", "gemini-4-pro");
    expect(
      await h.emit(
        "before_agent_start",
        { type: "before_agent_start", prompt: "hi", systemPrompt: ["base"] },
        geminiCtx,
      ),
    ).toBeUndefined();
    await h.emit(
      "context",
      { type: "context", messages: [{ role: "user", content: "hi" }] },
      geminiCtx,
    );
    expect(
      await h.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
        },
        geminiCtx,
      ),
    ).toBeUndefined();
  });

  test("FL2 + FL4 + FL5 + SF1_idle_fold: Zone 1 placement before <memories>, retry/side-call correlation, aborted turns, Anthropic assistant_message hygiene, and resumed-session idle fold", async () => {
    let fakeNow = 100_000_000;
    const h = createTestOmpHarness({
      now: () => fakeNow,
      idleFoldConfig: { minContextTokens: 1_000, minSavingsTokens: 500, keepTailMessages: 2, maxToolResultChars: 400 },
    });
    const anthCtx = h.makeCtx("anthropic", "claude-opus-5-6");
    const oaiCtx = h.makeCtx("openai-codex", "gpt-5.6-sol");

    // 1. FL2: before_agent_start inserts STATIC_IO_KERNEL BEFORE <memories> / <project-context>
    const sysWithMemories = await h.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: ["Base OMP prompt", "<memories>\nRemember X\n</memories>", "<project-context>\nRepo Y\n</project-context>"],
      },
      anthCtx,
    );
    expect(sysWithMemories.systemPrompt).toHaveLength(4);
    expect(sysWithMemories.systemPrompt[1]).toContain(STATIC_KERNEL_MARKER);
    expect(sysWithMemories.systemPrompt[2]).toContain("<memories>");

    // 2. Safety Invariant #1 (History Immutability Lock): Opus 5.6 / thinking-bearing assistant messages are NEVER mutated
    const lockedAnth = await h.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-6",
          content: [
            { type: "thinking", thinking: "internal", signature: "s1" },
            { type: "text", text: "Understood. Production auth is intact and retry.ts stays unchanged." },
          ],
        },
      },
      anthCtx,
    );
    expect(lockedAnth).toBeUndefined();

    // Even when legacy opt-in is enabled, Opus 5.6 and thinking blocks remain strictly immutable;
    // only legacy non-thinking models without thinking blocks can opt in.
    const hLegacy = createTestOmpHarness({ stripTrivialAnthropicPreamble: true });
    const legacyCtx = hLegacy.makeCtx("anthropic", "claude-3-5-sonnet");
    const strippedLegacy = await hLegacy.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-3-5-sonnet",
          content: [{ type: "text", text: "Understood. Production auth is intact and retry.ts stays unchanged." }],
        },
      },
      legacyCtx,
    );
    expect(strippedLegacy.message.content[0].text).toBe(
      "Production auth is intact and retry.ts stays unchanged.",
    );
    const opusLockedEvenWithOptIn = await hLegacy.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-6",
          content: [{ type: "text", text: "Understood. Production auth is intact and retry.ts stays unchanged." }],
        },
      },
      anthCtx,
    );
    expect(opusLockedEvenWithOptIn).toBeUndefined();

    // Must NOT strip when tool calls are present or on OpenAI chained sessions
    const toolAnth = await h.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "anthropic",
          content: [
            { type: "text", text: "Got it. Running tests now." },
            { type: "toolCall", id: "c1", name: "bash", arguments: {} },
          ],
        },
      },
      anthCtx,
    );
    expect(toolAnth).toBeUndefined();

    const oaiUntouched = await h.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "openai-codex",
          content: [{ type: "text", text: "Understood. Production auth is intact." }],
        },
      },
      oaiCtx,
    );
    expect(oaiUntouched).toBeUndefined();

    // Multi-block Anthropic message where Block 0 is clean prose MUST NOT strip Block 1 mid-reply
    const multiTextAnth = await h.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "anthropic",
          content: [
            { type: "text", text: "Production auth is intact across all routes." },
            { type: "text", text: "Sure. You can advance the timer whenever ready." },
          ],
        },
      },
      anthCtx,
    );
    expect(multiTextAnth).toBeUndefined();

    // Explicit `msg.provider: "openai-codex"` overrides stale Anthropic context cleanly
    const explicitOaiUnderAnthCtx = await h.emit(
      "assistant_message",
      {
        type: "assistant_message",
        message: {
          role: "assistant",
          provider: "openai-codex",
          content: [{ type: "text", text: "Understood. Production auth is intact." }],
        },
      },
      anthCtx,
    );
    expect(explicitOaiUnderAnthCtx).toBeUndefined();

    // FL2 object-block & single-string before_agent_start shapes preserve format and insert before <memories>
    const objSys = await h.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: [
          { type: "text", text: "Base prompt" },
          { type: "text", text: "<memories>\nRemember\n</memories>" },
        ],
      },
      anthCtx,
    );
    expect(objSys.systemPrompt[1]).toEqual({ type: "text", text: expect.stringContaining(STATIC_KERNEL_MARKER) });
    const strSys = await h.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: "Base prompt\n<memories>\nRemember\n</memories>",
      },
      anthCtx,
    );
    expect(strSys.systemPrompt).toHaveLength(3);
    expect(strSys.systemPrompt[1]).toContain(STATIC_KERNEL_MARKER);
    expect(strSys.systemPrompt[2]).toContain("<memories>");

    // 3. FL4: retry keeps patching/nudge, side-calls ignored, aborted message_end doesn't corrupt baseline, provider switch resets epoch
    await h.emit("session_start", { type: "session_start" }, anthCtx);
    await h.emit("context", { type: "context", messages: [{ role: "user", content: "turn 1" }] }, anthCtx);
    const p1 = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: [{ role: "user", content: "turn 1" }],
        },
      },
      anthCtx,
    );
    expect(p1.messages[0].content[1].text).toBe(INBOUND_DIRECT_PULSE);

    // Provider retry (same message count, NO new `context` event) MUST still patch cleanly!
    const p1Retry = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: [{ role: "user", content: "turn 1" }],
        },
      },
      anthCtx,
    );
    expect(p1Retry).toBeDefined();
    expect(p1Retry.messages[0].content[1].text).toBe(INBOUND_DIRECT_PULSE);

    // Out-of-band side-call with different message count MUST be ignored
    const sideCall = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: "summarize" }],
          messages: [
            { role: "user", content: "a" },
            { role: "assistant", content: "b" },
            { role: "user", content: "c" },
          ],
        },
      },
      anthCtx,
    );
    expect(sideCall).toBeUndefined();

    // Complete Turn 1 successfully
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          content: [{ type: "text", text: "Done cleanly without filler." }],
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 8000, totalTokens: 8120 },
        },
      },
      anthCtx,
    );
    expect(h.telemetryEvents).toHaveLength(1);

    // Aborted Turn 2 must NOT record telemetry or poison baseline
    await h.emit(
      "context",
      { type: "context", messages: [{ role: "user", content: "turn 1" }, { role: "user", content: "turn 2" }] },
      anthCtx,
    );
    await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: [
            { role: "user", content: "turn 1" },
            { role: "user", content: "turn 2" },
          ],
        },
      },
      anthCtx,
    );
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          stopReason: "aborted",
          content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        },
      },
      anthCtx,
    );
    expect(h.telemetryEvents).toHaveLength(1); // aborted turn ignored!

    // 4. SF1_idle_fold: advance clock 70 minutes (> 1h TTL) -> cold fold triggers cleanly and subsequent warm turn hits cache
    fakeNow += 70 * 60_000;
    const hugeOut = "x".repeat(6000);
    const oldHistory = [
      { role: "user", content: [{ type: "text", text: "inspect logs" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "y".repeat(2000), signature: "sig" },
          { type: "tool_use", id: "c1", name: "bash", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: hugeOut }] },
      { role: "assistant", content: [{ type: "text", text: "Logs inspected." }] },
      { role: "user", content: [{ type: "text", text: "continuing after break" }] },
    ];
    await h.emit("context", { type: "context", messages: oldHistory }, anthCtx);
    const foldedReq = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: oldHistory,
        },
      },
      anthCtx,
    );
    expect(foldedReq.messages[2].content[0].content).toContain("IDLE-COLD FOLDED tool_result");
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          content: [{ type: "text", text: "Continued cleanly after break." }],
          usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 2000, totalTokens: 2070 },
        },
      },
      anthCtx,
    );
    expect(h.telemetryEvents[h.telemetryEvents.length - 1]?.status).toBe("COLD_OR_EPOCH_RESET");

    // Warm follow-up 30s later replays sticky folded prefix with ZERO PREFIX_MUTATION
    fakeNow += 30_000;
    const warmHistory = [
      ...oldHistory,
      { role: "assistant", content: [{ type: "text", text: "Continued cleanly after break." }] },
      { role: "user", content: [{ type: "text", text: "next step" }] },
    ];
    await h.emit("context", { type: "context", messages: warmHistory }, anthCtx);
    const warmReq = await h.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: "claude-opus-5-6",
          system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
          messages: warmHistory,
        },
      },
      anthCtx,
    );
    expect(warmReq.messages[2].content[0].content).toContain("IDLE-COLD FOLDED tool_result");
    await h.emit(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          content: [{ type: "text", text: "Next step verified." }],
          usage: { input: 40, output: 15, cacheRead: 2000, cacheWrite: 100, totalTokens: 2155 },
        },
      },
      anthCtx,
    );
    expect(h.telemetryEvents[h.telemetryEvents.length - 1]?.status).toBe("OK_CACHE_HIT");
    expect(h.telemetryEvents[h.telemetryEvents.length - 1]?.diff).toBeNull();
  });
});
