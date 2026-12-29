import { describe, expect, test } from "bun:test";
import { runLintedTurn, type StreamEvent } from "../src/stream-gate";

async function* streamChunks(
  events: StreamEvent[],
  signal?: AbortSignal,
): AsyncIterable<StreamEvent> {
  for (const ev of events) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    yield ev;
  }
}

describe("stream-gate: Seam #9 fixes and runtime invariants", () => {
  test("Tool-call bypass flushes preamble text immediately without retrying", async () => {
    const emitted: StreamEvent[] = [];
    let calls = 0;

    const outcome = await runLintedTurn({
      invokeModel: ({ signal }) => {
        calls++;
        return streamChunks(
          [
            { type: "thinking", delta: "Checking DELTA and BOUNDARIES..." },
            { type: "text", delta: "Got it. Checking src/auth.ts." },
            { type: "tool_use_start", id: "call_1", name: "read_file" },
            { type: "tool_use_delta", id: "call_1", partialJson: '{"path":"src/auth.ts"}' },
            { type: "done" },
          ],
          signal,
        );
      },
      emit: (e) => emitted.push(e),
    });

    expect(calls).toBe(1);
    expect(outcome.hadToolCalls).toBe(true);
    expect(outcome.retried).toBe(false);
    expect(emitted.some((e) => e.type === "thinking")).toBe(true);
    expect(emitted.some((e) => e.type === "tool_use_start")).toBe(true);
    expect(emitted[emitted.length - 1]?.type).toBe("done");
  });

  test("Seam #9 regression: leading '# Summary\\n' does NOT bypass line-2 preamble early-abort", async () => {
    const emitted: StreamEvent[] = [];
    const seenRetryTails: Array<string | undefined> = [];
    let abortedFirstAttempt = false;

    const outcome = await runLintedTurn({
      structuralMode: "next-turn-nudge",
      invokeModel: ({ ephemeralRetryTail, signal }) => {
        seenRetryTails.push(ephemeralRetryTail);
        signal.addEventListener("abort", () => {
          abortedFirstAttempt = true;
        });

        if (seenRetryTails.length === 1) {
          return streamChunks(
            [
              { type: "text", delta: "# Summary\n" },
              { type: "text", delta: "\nUnderstood. " },
              { type: "text", delta: "I have finished the refactor and will now list 500 tokens..." },
              { type: "done" },
            ],
            signal,
          );
        }

        return streamChunks(
          [
            { type: "text", delta: "# Summary\n\n" },
            {
              type: "text",
              delta:
                "Production auth is intact: test_token_refresh failed because its mock clock froze inside the 60s window.",
            },
            { type: "done" },
          ],
          signal,
        );
      },
      emit: (e) => emitted.push(e),
    });

    expect(abortedFirstAttempt).toBe(true);
    expect(outcome.retried).toBe(true);
    expect(outcome.attempts).toBe(2);
    expect(seenRetryTails[0]).toBeUndefined();
    expect(seenRetryTails[1]).toContain("PREAMBLE_FILLER");

    const printed = emitted
      .filter((e): e is Extract<StreamEvent, { type: "text" }> => e.type === "text")
      .map((e) => e.delta)
      .join("");
    expect(printed).not.toContain("Understood.");
    expect(printed).toContain("Production auth is intact:");
  });

  test("next-turn-nudge streams clean prefix live and queues pendingNextTurnNudge on structural drift", async () => {
    const emitted: StreamEvent[] = [];

    const outcome = await runLintedTurn({
      structuralMode: "next-turn-nudge",
      invokeModel: ({ signal }) =>
        streamChunks(
          [
            {
              type: "text",
              delta:
                "Below are 60 text-only ideas I wrote directly without other agents—in no meaningful order so you can combine them freely—while leaving the design choice to you and scrapping my plan to start with Run.",
            },
            { type: "done" },
          ],
          signal,
        ),
      emit: (e) => emitted.push(e),
    });

    expect(outcome.retried).toBe(false);
    expect(outcome.attempts).toBe(1);
    expect(outcome.violations.some((v) => v.code === "CENTER_EMBEDDING")).toBe(true);
    expect(outcome.pendingNextTurnNudge).toContain("CENTER_EMBEDDING");
    expect(emitted.some((e) => e.type === "text")).toBe(true);
  });

  test("buffered-retry holds non-tool prose and retries cleanly in-place on structural violation", async () => {
    const emitted: StreamEvent[] = [];
    let attempt = 0;

    const outcome = await runLintedTurn({
      structuralMode: "buffered-retry",
      invokeModel: ({ signal }) => {
        attempt++;
        if (attempt === 1) {
          return streamChunks(
            [
              {
                type: "text",
                delta: "Below are 60 text-only ideas I wrote directly without other agents",
              },
              {
                type: "text",
                delta: "—in no meaningful order so you can combine them freely—",
              },
              {
                type: "text",
                delta: "while leaving the design choice to you and scrapping my plan to start with Run.",
              },
              { type: "done" },
            ],
            signal,
          );
        }
        return streamChunks(
          [
            {
              type: "text",
              delta:
                "I'm leaving the design choice to you and scrapping my plan to start with Run: below are 60 text-only ideas I wrote directly without other agents, in no meaningful order so you can combine them freely.",
            },
            { type: "done" },
          ],
          signal,
        );
      },
      emit: (e) => emitted.push(e),
    });

    expect(outcome.retried).toBe(true);
    expect(outcome.attempts).toBe(2);
    expect(outcome.violations).toHaveLength(0);
    expect(outcome.pendingNextTurnNudge).toBeUndefined();

    const printed = emitted
      .filter((e): e is Extract<StreamEvent, { type: "text" }> => e.type === "text")
      .map((e) => e.delta)
      .join("");
    expect(printed).toStartWith("I'm leaving the design choice to you");
    expect(printed).not.toContain("—in no meaningful order");
  });

  test("Respects maxRetries cap and rethrows genuine non-abort provider errors", async () => {
    const emitted: StreamEvent[] = [];
    let calls = 0;

    const capped = await runLintedTurn({
      maxRetries: 1,
      invokeModel: ({ signal }) => {
        calls++;
        return streamChunks(
          [{ type: "text", delta: "Understood. Persistent preamble." }, { type: "done" }],
          signal,
        );
      },
      emit: (e) => emitted.push(e),
    });

    expect(calls).toBe(2);
    expect(capped.retried).toBe(true);
    expect(capped.attempts).toBe(2);

    await expect(
      runLintedTurn({
        invokeModel: async function* () {
          throw new Error("HTTP 503 upstream overloaded");
        },
        emit: () => {},
      }),
    ).rejects.toThrow("HTTP 503 upstream overloaded");
  });
});
