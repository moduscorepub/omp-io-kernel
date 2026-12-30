import { describe, expect, test } from "bun:test";
import { INBOUND_DIRECT_PULSE, OUTBOUND_PULSE } from "../src/protocol";
import {
  CacheTelemetryProbe,
  formatTelemetryLine,
  mergeAnthropicStreamUsage,
  normalizeUsage,
} from "../src/telemetry";
import { patchAnthropicPayload, patchOpenAIPayload } from "../src/wire-projection";

describe("telemetry: multi-provider normalization (Seam #2) & prefix mutation detection (Seam #3)", () => {
  test("Seam #2: exact cache math across Anthropic, OpenAI Responses, OpenAI Chat, and OMP Usage (zero double-counting)", () => {
    // Anthropic exclusive buckets
    const anth = normalizeUsage("anthropic", {
      usage: {
        cache_read_input_tokens: 14210,
        cache_creation_input_tokens: 1890,
        input_tokens: 82,
      },
    });
    expect(anth.total_input_tokens).toBe(16182);
    expect(anth.uncached_input_tokens).toBe(82);
    expect(anth.cache_hit_ratio).toBeCloseTo(14210 / 16182, 6);

    // OpenAI Responses inclusive total (previously double-counted in Doc 4!)
    const oaiResp = normalizeUsage("openai", {
      usage: {
        input_tokens: 20000,
        input_tokens_details: { cached_tokens: 18000 },
      },
    });
    expect(oaiResp.total_input_tokens).toBe(20000);
    expect(oaiResp.cache_read_input_tokens).toBe(18000);
    expect(oaiResp.cache_creation_input_tokens).toBeNull();
    expect(oaiResp.uncached_input_tokens).toBe(2000);
    expect(oaiResp.cache_hit_ratio).toBeCloseTo(0.9, 6);

    // OpenAI Chat with explicit cache_write_tokens
    const oaiChat = normalizeUsage("openai", {
      usage: {
        prompt_tokens: 20000,
        prompt_tokens_details: { cached_tokens: 15000, cache_write_tokens: 3000 },
      },
    });
    expect(oaiChat.total_input_tokens).toBe(20000);
    expect(oaiChat.cache_creation_input_tokens).toBe(3000);
    expect(oaiChat.uncached_input_tokens).toBe(2000);
    expect(oaiChat.cache_hit_ratio).toBeCloseTo(0.75, 6);

    // OMP normalized AssistantMessage.usage
    const ompUsage = normalizeUsage("openai", {
      input: 200,
      output: 120,
      cacheRead: 18000,
      cacheWrite: 1800,
      totalTokens: 20120,
    });
    expect(ompUsage.total_input_tokens).toBe(20000);
    expect(ompUsage.uncached_input_tokens).toBe(200);
    expect(ompUsage.cache_hit_ratio).toBeCloseTo(0.9, 6);

    // Anthropic SSE stream merge
    const merged = mergeAnthropicStreamUsage(
      { input_tokens: 100, cache_read_input_tokens: 12000, cache_creation_input_tokens: 500 },
      { output_tokens: 340 },
    );
    const mergedNorm = normalizeUsage("anthropic", { usage: merged });
    expect(mergedNorm.cache_read_input_tokens).toBe(12000);
    expect(mergedNorm.cache_creation_input_tokens).toBe(500);
    expect(mergedNorm.total_input_tokens).toBe(12600);
  });

  test("Seam #3: OpenAI tool-return ephemeral developer nudges do NOT trigger false PREFIX_MUTATION", async () => {
    const probe = new CacheTelemetryProbe();

    // Turn 1: user prompt (bare string normalized to array)
    const req1 = patchOpenAIPayload(
      {
        instructions: "static-kernel",
        tools: [{ name: "read" }],
        input: [{ role: "user", content: "check auth.ts" }],
      },
      INBOUND_DIRECT_PULSE,
    );
    const t1 = await probe.wrap("openai", req1, async () => ({
      usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 0 } },
    }));
    expect(t1.telemetry.status).toBe("COLD_OR_EPOCH_RESET");

    // Step 2: tool return -> patchOpenAIPayload pushes trailing ephemeral developer item
    const req2 = patchOpenAIPayload(
      {
        instructions: "static-kernel",
        tools: [{ name: "read" }],
        input: [
          { role: "user", content: "check auth.ts" },
          { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      },
      OUTBOUND_PULSE,
    );
    const t2 = await probe.wrap("openai", req2, async () => ({
      usage: { input_tokens: 5600, input_tokens_details: { cached_tokens: 4864 } },
    }));
    expect(t2.telemetry.diff).toBeNull();
    expect(t2.telemetry.status).toBe("OK_CACHE_HIT");

    // Turn 3: next user message -> prior ephemeral developer item is gone, prefix must STILL match cleanly!
    const req3 = patchOpenAIPayload(
      {
        instructions: "static-kernel",
        tools: [{ name: "read" }],
        input: [
          { role: "user", content: "check auth.ts" },
          { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
          { role: "assistant", content: [{ type: "output_text", text: "Auth is intact." }] },
          { role: "user", content: "now run tests" },
        ],
      },
      INBOUND_DIRECT_PULSE,
    );
    const t3 = await probe.wrap("openai", req3, async () => ({
      usage: { input_tokens: 6100, input_tokens_details: { cached_tokens: 5504 } },
    }));
    expect(t3.telemetry.diff).toBeNull();
    expect(t3.telemetry.status).toBe("OK_CACHE_HIT");
  });

  test("Anthropic multi-turn with bare-string normalization hits cache, while system clock mutation pinpoints exact byte", async () => {
    const probe = new CacheTelemetryProbe();

    const r1 = patchAnthropicPayload(
      {
        system: [{ type: "text", text: "cwd=/app\nclock=15:42:08", cache_control: { type: "ephemeral", ttl: "1h" } }],
        tools: [{ name: "read" }],
        messages: [{ role: "user", content: "inspect retry.ts" }],
      },
      INBOUND_DIRECT_PULSE,
    );
    await probe.wrap("anthropic", r1, async () => ({
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 14210, input_tokens: 241 },
    }));

    const r2 = patchAnthropicPayload(
      {
        system: [{ type: "text", text: "cwd=/app\nclock=15:42:08", cache_control: { type: "ephemeral", ttl: "1h" } }],
        tools: [{ name: "read" }],
        messages: [
          { role: "user", content: "inspect retry.ts" },
          { role: "assistant", content: [{ type: "text", text: "Done." }] },
          { role: "user", content: "patch it" },
        ],
      },
      INBOUND_DIRECT_PULSE,
    );
    const res2 = await probe.wrap("anthropic", r2, async () => ({
      usage: { cache_read_input_tokens: 14210, cache_creation_input_tokens: 1890, input_tokens: 82 },
    }));
    expect(res2.telemetry.status).toBe("OK_CACHE_HIT");
    expect(res2.telemetry.diff).toBeNull();

    // Introduce accidental clock mutation in system prompt -> must pinpoint exact byte in `system`
    const r3Mutated = patchAnthropicPayload(
      {
        system: [{ type: "text", text: "cwd=/app\nclock=15:42:19", cache_control: { type: "ephemeral", ttl: "1h" } }],
        tools: [{ name: "read" }],
        messages: [
          { role: "user", content: "inspect retry.ts" },
          { role: "assistant", content: [{ type: "text", text: "Done." }] },
          { role: "user", content: "patch it" },
          { role: "assistant", content: [{ type: "text", text: "Patched." }] },
          { role: "user", content: "verify" },
        ],
      },
      INBOUND_DIRECT_PULSE,
    );
    const res3 = await probe.wrap("anthropic", r3Mutated, async () => ({
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 18402, input_tokens: 84 },
    }));
    expect(res3.telemetry.status).toBe("PREFIX_MUTATION");
    expect(res3.telemetry.diff?.segment).toBe("system");
    expect(res3.telemetry.diff?.expectedSnippet).toContain("15:42:08");
    expect(res3.telemetry.diff?.actualSnippet).toContain("15:42:19");
    expect(formatTelemetryLine(res3.telemetry)).toContain("MUTATION @ byte");

    // Compaction epoch reset clears mutation baseline cleanly
    probe.markCompactionEpoch();
    const res4 = await probe.wrap("anthropic", r1, async () => ({
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 5000, input_tokens: 100 },
    }));
    expect(res4.telemetry.epoch).toBe(1);
    expect(res4.telemetry.status).toBe("COLD_OR_EPOCH_RESET");
  });

  test("Real-wire nuances: ignores volatile Anthropic x-anthropic-billing-header and OpenAI previous_response_id deltas while still catching real static drift", async () => {
    // 1. Anthropic billing header `cc_prev_req` changes every turn without mutating cached prefix
    const anthProbe = new CacheTelemetryProbe();
    await anthProbe.wrap(
      "anthropic",
      {
        system: [
          { type: "text", text: "x-anthropic-billing-header: cc_entrypoint=cli; cc_prompt_id=aaa" },
          { type: "text", text: "Real static system prompt" },
        ],
        tools: [{ name: "read" }],
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      },
      async () => ({
        usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, input_tokens: 100 },
      }),
    );

    const anthTurn2 = await anthProbe.wrap(
      "anthropic",
      {
        system: [
          { type: "text", text: "x-anthropic-billing-header: cc_entrypoint=cli; cc_prev_req=req_123; cc_prompt_id=bbb" },
          { type: "text", text: "Real static system prompt" },
        ],
        tools: [{ name: "read" }],
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: [{ type: "text", text: "next" }] },
        ],
      },
      async () => ({
        usage: { cache_read_input_tokens: 20000, cache_creation_input_tokens: 200, input_tokens: 50 },
      }),
    );
    expect(anthTurn2.telemetry.diff).toBeNull();
    expect(anthTurn2.telemetry.status).toBe("OK_CACHE_HIT");

    // 2. OpenAI Responses `previous_response_id` delta chain matches static prefix and catches static drift
    const oaiProbe = new CacheTelemetryProbe();
    await oaiProbe.wrap(
      "openai",
      {
        instructions: "Static Codex prompt",
        tools: [{ name: "read" }],
        input: [{ role: "user", content: [{ type: "input_text", text: "read pkg" }] }],
      },
      async () => ({ usage: { input_tokens: 13000, input_tokens_details: { cached_tokens: 0 } } }),
    );

    const oaiDelta = await oaiProbe.wrap(
      "openai",
      {
        previous_response_id: "resp_abc123",
        instructions: "Static Codex prompt",
        tools: [{ name: "read" }],
        input: [{ type: "function_call_output", call_id: "c1", output: "{}" }],
      },
      async () => ({ usage: { input_tokens: 13500, input_tokens_details: { cached_tokens: 13100 } } }),
    );
    expect(oaiDelta.telemetry.diff).toBeNull();
    expect(oaiDelta.telemetry.status).toBe("OK_CACHE_HIT");

    // Static instructions mutation during a chained delta MUST still fire PREFIX_MUTATION
    const oaiDrifted = await oaiProbe.wrap(
      "openai",
      {
        previous_response_id: "resp_def456",
        instructions: "Static Codex prompt DRIFTED",
        tools: [{ name: "read" }],
        input: [{ type: "function_call_output", call_id: "c2", output: "{}" }],
      },
      async () => ({ usage: { input_tokens: 13600, input_tokens_details: { cached_tokens: 0 } } }),
    );
    expect(oaiDrifted.telemetry.status).toBe("PREFIX_MUTATION");
    expect(oaiDrifted.telemetry.diff?.segment).toBe("system");
  });

  test("FL4: ignores static cache_control consolidation, preserves full-frame baseline across OpenAI delta chains, auto-resets on provider switch, and discards aborted pending turns", async () => {
    // 1. Static cache_control moving between tools/system must NOT trigger false PREFIX_MUTATION
    const bpProbe = new CacheTelemetryProbe();
    await bpProbe.wrap(
      "anthropic",
      {
        system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
        tools: [{ name: "read", cache_control: { type: "ephemeral", ttl: "1h" } }],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
      async () => ({ usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 10000, input_tokens: 50 } }),
    );
    const bpConsolidated = await bpProbe.wrap(
      "anthropic",
      {
        system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
        tools: [{ name: "read" }], // consolidated breakpoint removed from tools
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: [{ type: "text", text: "next" }] },
        ],
      },
      async () => ({ usage: { cache_read_input_tokens: 10000, cache_creation_input_tokens: 200, input_tokens: 20 } }),
    );
    expect(bpConsolidated.telemetry.diff).toBeNull();
    expect(bpConsolidated.telemetry.status).toBe("OK_CACHE_HIT");

    // 2. OpenAI delta turn preserves prevFullFrame so full resend after chain expiry still detects message drift
    const oaiChainProbe = new CacheTelemetryProbe();
    await oaiChainProbe.wrap(
      "openai",
      {
        instructions: "sys",
        tools: [{ name: "read" }],
        input: [{ role: "user", content: [{ type: "input_text", text: "turn 1 original" }] }],
      },
      async () => ({ usage: { input_tokens: 10000, input_tokens_details: { cached_tokens: 0 } } }),
    );
    await oaiChainProbe.wrap(
      "openai",
      {
        previous_response_id: "resp_1",
        instructions: "sys",
        tools: [{ name: "read" }],
        input: [{ type: "function_call_output", call_id: "c1", output: "ok" }],
      },
      async () => ({ usage: { input_tokens: 10500, input_tokens_details: { cached_tokens: 10000 } } }),
    );
    // Full resend where turn 1 text mutated -> MUST be caught against preserved prevFullFrame
    const resendDrifted = await oaiChainProbe.wrap(
      "openai",
      {
        instructions: "sys",
        tools: [{ name: "read" }],
        input: [
          { role: "user", content: [{ type: "input_text", text: "turn 1 MUTATED" }] },
          { role: "user", content: [{ type: "input_text", text: "turn 2" }] },
        ],
      },
      async () => ({ usage: { input_tokens: 10800, input_tokens_details: { cached_tokens: 0 } } }),
    );
    expect(resendDrifted.telemetry.status).toBe("PREFIX_MUTATION");
    expect(resendDrifted.telemetry.diff?.segment).toBe("messages[0]");

    // 3. Auto-reset epoch on provider switch + discardPending keeps baseline clean
    const switchProbe = new CacheTelemetryProbe();
    switchProbe.observeRequest("anthropic", {
      system: [{ type: "text", text: "sys" }],
      messages: [{ role: "user", content: [{ type: "text", text: "a" }] }],
    });
    switchProbe.recordUsage("anthropic", {
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 5000,
      input_tokens: 50,
    });
    // Aborted turn observed then discarded
    switchProbe.observeRequest("anthropic", {
      system: [{ type: "text", text: "CORRUPT_ABORTED" }],
      messages: [{ role: "user", content: [{ type: "text", text: "a" }] }],
    });
    switchProbe.discardPending();
    expect(switchProbe.recordUsage("anthropic", { input_tokens: 0 })).toBeNull();

    // Switch provider to OpenAI -> epoch advances cleanly instead of firing PREFIX_MUTATION
    const switchedObs = switchProbe.observeRequest("openai", {
      instructions: "different codex prompt",
      input: [{ role: "user", content: [{ type: "input_text", text: "b" }] }],
    });
    expect(switchedObs.wasColdOrReset).toBe(true);
    expect(switchedObs.diff).toBeNull();
    expect(switchProbe.getEpoch()).toBe(1);
  });
});
