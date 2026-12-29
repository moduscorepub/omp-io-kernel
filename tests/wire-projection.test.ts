import { describe, expect, test } from "bun:test";
import {
  INBOUND_DIRECT_PULSE,
  OUTBOUND_PULSE,
  PULSE_SENTINEL,
} from "../src/protocol";
import {
  detectPhase,
  detectSupportedProvider,
  patchAnthropicPayload,
  patchOpenAIPayload,
  patchProviderPayload,
  selectPulseText,
  shouldBypassPayload,
} from "../src/wire-projection";

function countAllAnthropicBreakpoints(payload: Record<string, any>): number {
  let count = 0;
  for (const t of payload.tools ?? []) if (t?.cache_control) count++;
  for (const s of payload.system ?? []) if (s?.cache_control) count++;
  for (const m of payload.messages ?? []) {
    if (Array.isArray(m.content)) {
      for (const b of m.content) if (b?.cache_control) count++;
    }
  }
  return count;
}

describe("wire-projection: Anthropic + OpenAI only & Seam #2, #4, #5, #6 fixes", () => {
  test("Seam #2: Gemini/Google/Antigravity providers and payloads are completely excluded", () => {
    expect(detectSupportedProvider("gemini", { contents: [] })).toBeNull();
    expect(detectSupportedProvider("google-vertex", { contents: [] })).toBeNull();
    expect(detectSupportedProvider("antigravity-cli", { messages: [] })).toBeNull();
    expect(detectSupportedProvider(undefined, { contents: [{ parts: [{ text: "hi" }] }] })).toBeNull();
    expect(
      patchProviderPayload({
        providerHint: "google-generative-ai",
        payload: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
        pulseText: INBOUND_DIRECT_PULSE,
      }),
    ).toBeUndefined();

    expect(detectSupportedProvider("anthropic", {})).toBe("anthropic");
    expect(detectSupportedProvider("openai-codex", {})).toBe("openai");
    expect(detectSupportedProvider("openai", {})).toBe("openai");
  });

  test("Seam #5: user_turn injects joint INBOUND_DIRECT_PULSE covering §1–§1B and §2–§3", () => {
    const userPhase = detectPhase([{ role: "user", content: "explain why cache missed" }]);
    expect(userPhase).toBe("user_turn");
    const pulse = selectPulseText(userPhase)!;
    expect(pulse).toBe(INBOUND_DIRECT_PULSE);
    expect(pulse).toContain("§1–§1B");
    expect(pulse).toContain("§2–§3");

    const toolPhase = detectPhase([
      { role: "user", content: "check auth" },
      { role: "toolResult", content: [{ type: "text", text: "ok" }] },
    ]);
    expect(toolPhase).toBe("tool_return");
    expect(selectPulseText(toolPhase)).toBe(OUTBOUND_PULSE);
  });

  test("Seam #4: Anthropic bare-string user content normalizes identically on Turn T and Turn T+1", () => {
    const turn1 = patchAnthropicPayload(
      {
        model: "claude-opus-5-6",
        cache_control: { type: "ephemeral" }, // top-level auto cache must be removed
        system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
        messages: [{ role: "user", content: "fix retry.ts" }],
      },
      INBOUND_DIRECT_PULSE,
    );

    const turn2 = patchAnthropicPayload(
      {
        model: "claude-opus-5-6",
        system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
        messages: [
          { role: "user", content: "fix retry.ts" }, // bare string again from history!
          { role: "assistant", content: [{ type: "text", text: "Fixed retry.ts." }] },
          { role: "user", content: "now test it" },
        ],
      },
      INBOUND_DIRECT_PULSE,
    );

    expect("cache_control" in turn1).toBe(false);
    // Strip sliding cache_control from turn1 msg[0][0] and pulse from turn1 msg[0][1] -> matches turn2 msg[0] exactly
    const t1Stable = { ...(turn1.messages[0] as any).content[0] };
    delete t1Stable.cache_control;
    expect((turn2.messages[0] as any).content).toEqual([t1Stable]);

    // Zone 4 pulse sits strictly AFTER BP_STABLE with NO cache_control
    const t2LastBlocks = (turn2.messages[2] as any).content;
    expect(t2LastBlocks[0].cache_control).toEqual({ type: "ephemeral" });
    expect(t2LastBlocks[1].cache_control).toBeUndefined();
    expect(t2LastBlocks[1].text).toContain(PULSE_SENTINEL);
  });

  test("Seam #6: Anthropic enforces 4-BP ceiling, consolidates Anchor 1, skips thinking blocks, and keeps 1h before 5m", () => {
    const payload = patchAnthropicPayload(
      {
        model: "claude-opus-5-6",
        tools: [
          { name: "read", input_schema: {} },
          { name: "edit", input_schema: {}, cache_control: { type: "ephemeral", ttl: "1h" } },
        ],
        system: [{ type: "text", text: "static", cache_control: { type: "ephemeral", ttl: "1h" } }],
        messages: [
          { role: "user", content: [{ type: "text", text: "epoch seed" }] },
          { role: "assistant", content: [{ type: "text", text: "ack" }] },
          { role: "user", content: [{ type: "text", text: "mid turn", cache_control: { type: "ephemeral" } }] },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "signed", signature: "sig_123" },
              { type: "text", text: "working", cache_control: { type: "ephemeral", ttl: "1h" } }, // out-of-order 1h after 5m!
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "t1", content: "ok" },
              { type: "thinking", thinking: "never cache_control here" },
            ],
          },
        ],
      },
      OUTBOUND_PULSE,
      { seedMessageIndex: 1, midTurnAnchorIndex: 2 },
    );

    // Must not exceed Anthropic's 4-breakpoint limit
    expect(countAllAnthropicBreakpoints(payload)).toBeLessThanOrEqual(4);

    // Static Anchor 1 consolidated to 1 slot so Anchor 2 (idx 1) + mid-turn (idx 2) + Anchor 3 (idx 4) all fit!
    expect((payload.tools[1] as any).cache_control).toBeUndefined();
    expect((payload.system[0] as any).cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect((payload.messages[1] as any).content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect((payload.messages[2] as any).content[0].cache_control).toEqual({ type: "ephemeral" });

    // Anchor 3 placed on tool_result (index 0), NOT on thinking block (index 1)
    const lastBlocks = (payload.messages[4] as any).content;
    expect(lastBlocks[0].cache_control).toEqual({ type: "ephemeral" });
    expect(lastBlocks[1].cache_control).toBeUndefined();
    expect(lastBlocks[2].text).toBe(OUTBOUND_PULSE);
    expect(lastBlocks[2].cache_control).toBeUndefined();

    // Verify strict TTL monotonicity (no 1h ever appears after a 5m breakpoint)
    let seen5m = false;
    const allBlocks = [
      ...(payload.tools as any[]),
      ...(payload.system as any[]),
      ...(payload.messages as any[]).flatMap((m) => (Array.isArray(m.content) ? m.content : [])),
    ];
    for (const b of allBlocks) {
      if (!b?.cache_control) continue;
      if (b.cache_control.ttl === "1h") {
        expect(seen5m).toBe(false);
      } else {
        seen5m = true;
      }
    }
  });

  test("OpenAI Responses & Chat Completions normalize user arrays and tag trailing developer tool nudges", () => {
    const respUser = patchOpenAIPayload(
      {
        model: "gpt-5.6-sol",
        input: [{ role: "user", content: "wire heartbeats" }],
      },
      INBOUND_DIRECT_PULSE,
    );
    expect((respUser.input as any)[0].content).toEqual([
      { type: "input_text", text: "wire heartbeats" },
      { type: "input_text", text: INBOUND_DIRECT_PULSE },
    ]);

    const respTool = patchOpenAIPayload(
      {
        model: "gpt-5.6-sol",
        input: [
          { role: "user", content: "wire heartbeats" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      },
      OUTBOUND_PULSE,
    );
    expect((respTool.input as any)[0].content).toEqual([{ type: "input_text", text: "wire heartbeats" }]);
    expect((respTool.input as any)[2]).toEqual({
      role: "developer",
      content: [{ type: "input_text", text: OUTBOUND_PULSE }],
    });

    const chatTool = patchOpenAIPayload(
      {
        model: "gpt-5.6-terra",
        messages: [
          { role: "user", content: "check tests" },
          { role: "tool", tool_call_id: "c1", content: "passed" },
        ],
      },
      OUTBOUND_PULSE,
    );
    expect((chatTool.messages as any)[0].content).toEqual([{ type: "text", text: "check tests" }]);
    expect((chatTool.messages as any)[2]).toEqual({ role: "developer", content: OUTBOUND_PULSE });
  });

  test("shouldBypassPayload skips JSON-schema utility calls and tiny smol classifiers", () => {
    expect(shouldBypassPayload({ response_format: { type: "json_schema" } }, "gpt-5.6-sol")).toBe(true);
    expect(shouldBypassPayload({ text: { format: { type: "json_schema" } } }, "gpt-5.6-sol")).toBe(true);
    expect(shouldBypassPayload({ max_tokens: 128 }, "claude-haiku-4")).toBe(true);
    expect(shouldBypassPayload({ max_output_tokens: 256 }, "gpt-5-mini")).toBe(true);
    expect(shouldBypassPayload({ max_tokens: 4096 }, "claude-opus-5-6")).toBe(false);
  });
});
