import { describe, expect, test } from "bun:test";
import {
  AnthropicIdleFolder,
  inferAnthropicActiveTtlMs,
} from "../src/idle-fold";
import { INBOUND_DIRECT_PULSE } from "../src/protocol";
import { CacheTelemetryProbe } from "../src/telemetry";
import { patchAnthropicPayload } from "../src/wire-projection";

function buildLargeAnthropicHistory(turns: number, ttl: "5m" | "1h" = "1h") {
  const messages: Array<Record<string, unknown>> = [];
  const bigToolOutput = Array.from({ length: 240 }, (_, i) => `line ${i}: ${"x".repeat(60)}`).join("\n");

  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: [{ type: "text", text: `Inspect file_${i}.ts` }] });
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `deep chain ${i} ${"t".repeat(400)}`, signature: `sig_${i}` },
        { type: "tool_use", id: `call_${i}`, name: "bash", input: { cmd: `cat file_${i}.ts` } },
      ],
    });
    messages.push({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: `call_${i}`, content: bigToolOutput },
      ],
    });
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: `Verified file_${i}.ts without modifying config.` }],
    });
  }
  messages.push({ role: "user", content: [{ type: "text", text: "Now summarize open work." }] });

  return {
    model: "claude-opus-5-6",
    system: [
      {
        type: "text",
        text: "Static system prompt",
        cache_control: ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" },
      },
    ],
    messages,
  };
}

describe("idle-fold: TTL-aware Anthropic cold-cache idle folding (SF1_idle_fold)", () => {
  test("infers 1h vs 5m TTL accurately and NEVER folds while cache is still warm", () => {
    const payload1h = buildLargeAnthropicHistory(14, "1h");
    const payload5m = buildLargeAnthropicHistory(14, "5m");

    expect(inferAnthropicActiveTtlMs(payload1h)).toBe(60 * 60_000);
    expect(inferAnthropicActiveTtlMs(payload5m)).toBe(5 * 60_000);

    const folder = new AnthropicIdleFolder();
    const t0 = 1_000_000;
    folder.recordSuccessfulCall(t0);

    // 45 minutes later: STILL warm under 1h TTL -> MUST NOT fold!
    const warm1h = folder.apply(payload1h, t0 + 45 * 60_000);
    expect(warm1h.appliedFold).toBe(false);
    expect(warm1h.createdNewFold).toBe(false);
    expect(warm1h.payload).toBe(payload1h);

    // 4 minutes later: STILL warm under 5m TTL -> MUST NOT fold!
    const warm5m = folder.apply(payload5m, t0 + 4 * 60_000);
    expect(warm5m.appliedFold).toBe(false);
  });

  test("folds bulky older tool_results + thinking after TTL expiry, preserves pairing & tail, and replays byte-identically on subsequent warm turns", async () => {
    const folder = new AnthropicIdleFolder();
    const probe = new CacheTelemetryProbe();
    const t0 = 10_000_000;
    folder.recordSuccessfulCall(t0);

    const payload1 = buildLargeAnthropicHistory(14, "1h");

    // 65 minutes later (> 60m + 15s safety buffer): cache is ALREADY cold -> fold!
    const coldRes = folder.apply(payload1, t0 + 65 * 60_000);
    expect(coldRes.createdNewFold).toBe(true);
    expect(coldRes.appliedFold).toBe(true);
    expect(coldRes.estimatedSavedTokens).toBeGreaterThan(20_000);
    expect(coldRes.foldedToolResults).toBeGreaterThanOrEqual(12);
    expect(coldRes.strippedThinkingBlocks).toBeGreaterThanOrEqual(12);

    const foldedMsgs = coldRes.payload.messages as Array<Record<string, any>>;
    // Exact message count preserved (zero orphaned tool_use/tool_result)
    expect(foldedMsgs.length).toBe(payload1.messages.length);
    // Older tool_result keeps exact tool_use_id with compact summary content
    expect(foldedMsgs[2]!.content[0].tool_use_id).toBe("call_0");
    expect(foldedMsgs[2]!.content[0].content).toContain("IDLE-COLD FOLDED tool_result");
    // Older assistant message retains tool_use while stripping expired thinking block
    expect(foldedMsgs[1]!.content.some((b: any) => b.type === "thinking")).toBe(false);
    expect(foldedMsgs[1]!.content.some((b: any) => b.type === "tool_use" && b.id === "call_0")).toBe(true);
    // Recent tail (last 4 messages) preserved 100% verbatim!
    const tailStart = foldedMsgs.length - 4;
    expect(foldedMsgs[tailStart]).toEqual(payload1.messages[tailStart]);

    // Simulate Turn 1 (cold folded write) -> Turn 2 (warm follow-up 20s later with raw OMP history)
    probe.markCompactionEpoch();
    const wire1 = patchAnthropicPayload(coldRes.payload, INBOUND_DIRECT_PULSE);
    const t1 = await probe.wrap("anthropic", wire1, async () => ({
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 18000, input_tokens: 80 },
    }));
    expect(t1.telemetry.status).toBe("COLD_OR_EPOCH_RESET");
    folder.recordSuccessfulCall(t0 + 65 * 60_000 + 2_000);

    // OMP sends FULL unmutated raw history + 2 new messages 20 seconds later
    const payload2 = {
      ...payload1,
      messages: [
        ...payload1.messages,
        { role: "assistant", content: [{ type: "text", text: "Open work summarized." }] },
        { role: "user", content: [{ type: "text", text: "Now run unit tests." }] },
      ],
    };
    const warmReplay = folder.apply(payload2, t0 + 65 * 60_000 + 22_000);
    expect(warmReplay.createdNewFold).toBe(false);
    expect(warmReplay.appliedFold).toBe(true);

    const wire2 = patchAnthropicPayload(warmReplay.payload, INBOUND_DIRECT_PULSE);
    const t2 = await probe.wrap("anthropic", wire2, async () => ({
      usage: { cache_read_input_tokens: 18000, cache_creation_input_tokens: 120, input_tokens: 40 },
    }));
    expect(t2.telemetry.diff).toBeNull();
    expect(t2.telemetry.status).toBe("OK_CACHE_HIT");

    // If OMP mutates earlier history (e.g., manual /tree edit), hash mismatch fail-safe clears fold
    const mutatedPayload = {
      ...payload2,
      messages: payload2.messages.map((m, idx) =>
        idx === 0 ? { role: "user", content: [{ type: "text", text: "EDITED EARLIER TURN" }] } : m,
      ),
    };
    const afterEdit = folder.apply(mutatedPayload, t0 + 65 * 60_000 + 30_000);
    expect(afterEdit.appliedFold).toBe(false);
    expect(folder.getStats().activeFoldCutoff).toBeNull();
  });

  test("persisted fold marker deterministically reconstructs byte-identical folded prefix across process restarts (`omp -c` / `omp -r`)", () => {
    const t0 = 50_000_000;
    const payload1 = buildLargeAnthropicHistory(14, "1h");

    // Process A creates cold fold after 70m idle and persists lightweight marker
    const procA = new AnthropicIdleFolder();
    procA.recordSuccessfulCall(t0);
    const coldA = procA.apply(payload1, t0 + 70 * 60_000);
    expect(coldA.createdNewFold).toBe(true);
    const marker = procA.getPersistedMarker();
    expect(marker).not.toBeNull();

    // Process B restarts fresh, seeds timestamp + persisted marker, and replays Turn 2 20s later
    const procB = new AnthropicIdleFolder();
    procB.seedLastActivity(t0 + 70 * 60_000 + 1_000);
    procB.seedPersistedFold(marker);

    const payload2 = {
      ...payload1,
      messages: [
        ...payload1.messages,
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
        { role: "user", content: [{ type: "text", text: "Follow up." }] },
      ],
    };
    const warmB = procB.apply(payload2, t0 + 70 * 60_000 + 20_000);
    expect(warmB.createdNewFold).toBe(false);
    expect(warmB.appliedFold).toBe(true);
    // Reconstructed folded prefix in Process B must be 100% byte-identical to Process A!
    const prefixA = (coldA.payload.messages as unknown[]).slice(0, marker!.cutoffIndex);
    const prefixB = (warmB.payload.messages as unknown[]).slice(0, marker!.cutoffIndex);
    expect(JSON.stringify(prefixB)).toBe(JSON.stringify(prefixA));
  });

  test("strips stale rolling cache_control inside foldedPrefix, avoids duplicate fold on 429 retry, reads top-level 1h TTL, and never strips active mid-tool-loop thinking", () => {
    // 1. Top-level cache_control TTL = 1h inferred cleanly
    expect(
      inferAnthropicActiveTtlMs({ cache_control: { type: "ephemeral", ttl: "1h" }, messages: [] }),
    ).toBe(60 * 60_000);

    // 2. Stale 5m cache_control on a non-folded block inside foldedPrefix MUST be stripped (so Process A == Process B & Turn 2 keeps 1h)
    const t0 = 60_000_000;
    const p1 = buildLargeAnthropicHistory(14, "1h");
    // Attach a rolling 5m breakpoint onto a non-folded text block inside older history
    ((p1.messages[3] as any).content[0]).cache_control = { type: "ephemeral" };

    const procA = new AnthropicIdleFolder();
    procA.recordSuccessfulCall(t0);
    const coldA = procA.apply(p1, t0 + 70 * 60_000);
    expect(coldA.createdNewFold).toBe(true);
    expect(((coldA.payload.messages as any)[3].content[0]).cache_control).toBeUndefined();

    // 3. In-flight 429 retry of the exact same cold turn MUST replay sticky fold with createdNewFold: false (no double-count)
    const retryA = procA.apply(p1, t0 + 70 * 60_000 + 2_000);
    expect(retryA.appliedFold).toBe(true);
    expect(retryA.createdNewFold).toBe(false);
    expect(procA.getStats().totalFolds).toBe(1);

    // 4. Mid-tool-loop idle expiry MUST NOT strip thinking blocks belonging to the active turn
    const midLoop = buildLargeAnthropicHistory(12, "1h");
    midLoop.messages.push(
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "active turn thinking must survive", signature: "sig_active" },
          { type: "tool_use", id: "active_call", name: "read", input: { path: "a.ts" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "active_call", content: "active result" }],
      },
    );
    const folderMid = new AnthropicIdleFolder({ keepTailMessages: 1 });
    folderMid.recordSuccessfulCall(t0);
    const midRes = folderMid.apply(midLoop, t0 + 70 * 60_000);
    expect(midRes.appliedFold).toBe(true);
    const activeAssistant = (midRes.payload.messages as any)[midLoop.messages.length - 2];
    expect(activeAssistant.content.some((b: any) => b.type === "thinking")).toBe(true);
  });
});
