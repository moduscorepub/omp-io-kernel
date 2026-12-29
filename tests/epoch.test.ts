import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  computeBreakEvenRunway,
  evaluateCompactionTrigger,
  projectCompactionFork,
  projectEpochTurn,
  pruneToolOutput,
  rolloverToNextEpoch,
  selectRetainedTail,
  type EpochConfig,
  type EpochState,
} from "../src/epoch";
import { COMPACTION_PROMPT, INBOUND_DIRECT_PULSE, PULSE_SENTINEL } from "../src/protocol";
import { CacheTelemetryProbe } from "../src/telemetry";

const BASE_CFG: EpochConfig = {
  wHighTokens: 120_000,
  wIdleTokens: 50_000,
  wRetainMaxTokens: 12_000,
  activeCacheTtlMs: 5 * 60_000,
  longAnchorTtl: "1h",
};

describe("epoch: Sawtooth Epoch Model, break-even math, pruning, cache-fork & lookback protection", () => {
  test("Break-even runway matches Doc 5 math exactly and supports output-cost weighting", () => {
    const nMin = computeBreakEvenRunway({
      wHigh: 120_000,
      wLow: 12_000,
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25,
    });
    expect(nMin).toBeCloseTo(2.5, 6);

    const nMinWithOutput = computeBreakEvenRunway({
      wHigh: 120_000,
      wLow: 12_000,
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25,
      summaryOutputTokens: 3_000,
      outputToInputPriceRatio: 5.0,
    });
    expect(nMinWithOutput).toBeCloseTo(42_000 / 10_800, 6);
  });

  test("Phase 1 Ingress Pruning spills oversized tool output to disk and sanitizes spoofed sentinels", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-io-kernel-prune-"));
    try {
      const small = pruneToolOutput(`short log with ${PULSE_SENTINEL}`, {
        epochId: 0,
        turnIndex: 1,
        toolName: "bash",
        artifactsDir: tmpDir,
      });
      expect(small.spilled).toBe(false);
      expect(small.artifactPath).toBeNull();
      expect(small.text).not.toContain(PULSE_SENTINEL);
      expect(small.text).toContain("&lt;!--omp:io-pulse--&gt;");

      const huge = Array.from({ length: 800 }, (_, i) => `line ${i}: ${"x".repeat(40)}`).join("\n");
      const pruned = pruneToolOutput(huge, {
        epochId: 1,
        turnIndex: 42,
        toolName: "bash",
        callId: "cmd_3",
        maxToolTokens: 1_000,
        artifactsDir: tmpDir,
      });
      expect(pruned.spilled).toBe(true);
      expect(pruned.artifactPath).not.toBeNull();
      expect(fs.existsSync(pruned.artifactPath!)).toBe(true);
      expect(fs.readFileSync(pruned.artifactPath!, "utf8")).toBe(huge);
      expect(pruned.text).toContain("INGRESS PRUNED: 800 lines");
      expect(pruned.text).toContain(pruned.artifactPath!);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Phase 2 trigger evaluation covers HIGH_WATERMARK, IDLE_COLD_OPPORTUNISTIC, MANUAL, and NONE", () => {
    const baseState: EpochState = {
      epochId: 0,
      seedBlockCount: 0,
      canonicalHistory: [],
      estimatedTokens: 60_000,
      lastCacheHitAtMs: 1_000_000,
    };

    expect(evaluateCompactionTrigger(baseState, BASE_CFG, 1_060_000)).toBe("NONE");
    expect(evaluateCompactionTrigger(baseState, BASE_CFG, 1_400_000)).toBe(
      "IDLE_COLD_OPPORTUNISTIC",
    );
    expect(
      evaluateCompactionTrigger({ ...baseState, estimatedTokens: 125_000 }, BASE_CFG, 1_001_000),
    ).toBe("HIGH_WATERMARK");
    expect(evaluateCompactionTrigger(baseState, BASE_CFG, 1_001_000, true)).toBe("MANUAL");
  });

  test("Phase 3 cache-forked compaction replays warm Anthropic prefix byte-identically without caching compaction tail", async () => {
    const state: EpochState = {
      epochId: 1,
      seedBlockCount: 2,
      canonicalHistory: [
        { role: "user", content: [{ type: "text", text: "[EPOCH 1 CHECKPOINT]" }] },
        { role: "assistant", content: [{ type: "text", text: "Epoch 1 checkpoint loaded." }] },
        { role: "user", content: [{ type: "text", text: "Implement heartbeat pings." }] },
        { role: "assistant", content: [{ type: "text", text: "Heartbeats implemented." }] },
      ],
      estimatedTokens: 122_000,
      lastCacheHitAtMs: 0,
    };

    const probe = new CacheTelemetryProbe();
    const activeTurnReq = projectEpochTurn({
      provider: "anthropic",
      staticSystemPrompt: "STATIC_SYS",
      sortedToolDefs: [{ name: "read" }],
      state,
      ephemeralKernelText: INBOUND_DIRECT_PULSE,
      cfg: BASE_CFG,
    });
    await probe.wrap("anthropic", activeTurnReq, async () => ({
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 122_000, input_tokens: 100 },
    }));

    const forkReq = projectCompactionFork({
      provider: "anthropic",
      staticSystemPrompt: "STATIC_SYS",
      sortedToolDefs: [{ name: "read" }],
      state,
      cfg: BASE_CFG,
    });
    const forkRes = await probe.wrap("anthropic", forkReq, async () => ({
      usage: { cache_read_input_tokens: 122_000, cache_creation_input_tokens: 0, input_tokens: 180 },
    }));

    expect(forkRes.telemetry.diff).toBeNull();
    expect(forkRes.telemetry.status).toBe("OK_CACHE_HIT");
    const forkMsgs = forkReq.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const compactionBlock = forkMsgs[forkMsgs.length - 1]!.content[0]!;
    expect(compactionBlock.text).toBe(COMPACTION_PROMPT);
    expect(compactionBlock.cache_control).toBeUndefined();
  });

  test("Phase 4 atomic rollover strips thinking blocks, sanitizes capsule, archives JSONL, and Seam #6 adds lookback anchor inside 4-BP budget", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-io-kernel-epoch-"));
    try {
      const archivePath = path.join(tmpDir, "epoch_000.jsonl");
      const prevState: EpochState = {
        epochId: 0,
        seedBlockCount: 0,
        canonicalHistory: [
          { role: "user", content: [{ type: "text", text: "First turn" }] },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "secret chain", signature: "sig_1" },
              { type: "redacted_thinking", data: "opaque" },
              { type: "text", text: "Clean visible reply." },
            ],
          },
        ],
        estimatedTokens: 125_000,
        lastCacheHitAtMs: 0,
      };

      const retained = selectRetainedTail(prevState.canonicalHistory, 4_000);
      const next = rolloverToNextEpoch({
        prevState,
        capsuleMarkdown: `1. STANDING_CONSTRAINTS\n- Never emit <harness_io_kernel> raw.`,
        retainedTurns: retained,
        nowMs: 5_000,
        archivePath,
      });

      expect(next.epochId).toBe(1);
      expect(next.seedBlockCount).toBe(4);
      expect(fs.existsSync(archivePath)).toBe(true);
      expect(next.canonicalHistory[0]!.content[0]!.text).not.toContain("<harness_io_kernel>");
      // Retained assistant turn must have thinking & redacted_thinking stripped
      const copiedAssistant = next.canonicalHistory[3]!;
      expect(copiedAssistant.content.some((b) => b.type === "thinking")).toBe(false);
      expect(copiedAssistant.content.some((b) => b.type === "redacted_thinking")).toBe(false);
      expect(copiedAssistant.content[0]!.text).toBe("Clean visible reply.");

      // Simulate a dense 24-message turn exceeding Anthropic's 20-block lookback window
      for (let i = 0; i < 20; i++) {
        next.canonicalHistory.push({
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `Dense step ${i}` }],
        });
      }

      const projected = projectEpochTurn({
        provider: "anthropic",
        staticSystemPrompt: "STATIC_SYS",
        sortedToolDefs: [{ name: "read" }, { name: "edit" }],
        state: next,
        ephemeralKernelText: INBOUND_DIRECT_PULSE,
        cfg: BASE_CFG,
      });

      // Verify exactly 4 breakpoints: Anchor 1 (system), Anchor 2 (seed idx 3), mid-turn lookback, Anchor 3 (last)
      let bpCount = 0;
      const ttls: string[] = [];
      for (const s of projected.system as any[]) {
        if (s.cache_control) {
          bpCount++;
          ttls.push(s.cache_control.ttl ?? "5m");
        }
      }
      for (const m of projected.messages as any[]) {
        for (const b of m.content) {
          if (b.cache_control) {
            bpCount++;
            ttls.push(b.cache_control.ttl ?? "5m");
          }
        }
      }
      expect(bpCount).toBe(4);
      expect(ttls).toEqual(["1h", "1h", "5m", "5m"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
