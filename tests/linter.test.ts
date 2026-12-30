import { describe, expect, test } from "bun:test";
import {
  buildRetryKernel,
  extractProseParagraphs,
  inspectStreamingPrefix,
  lintOutboundProse,
} from "../src/linter";
import { PULSE_SENTINEL, RETRY_TAG } from "../src/protocol";

describe("linter: benchmark passages from Docs 0, 1, 6, 7", () => {
  const cases: Array<{
    name: string;
    expectPass: boolean;
    expectedCodes?: string[];
    text: string;
  }> = [
    {
      name: "Original Bad (preamble + choppy flat burst)",
      expectPass: false,
      expectedCodes: ["PREAMBLE_FILLER", "CHOPPY_FLAT_BURST"],
      text: "Understood. I won't choose a design, and I've dropped my plan to start with Run. Here are 60 ideas, in words only. I wrote them myself, without other agents. The order means nothing, and you can mix them.",
    },
    {
      name: "Version A Good",
      expectPass: true,
      text: "I'm leaving the design choice to you and scrapping my plan to start with Run: below are 60 text-only ideas I wrote directly without other agents, in no meaningful order so you can combine them freely.",
    },
    {
      name: "Version D Good",
      expectPass: true,
      text: "I'm leaving the design choice to you and scrapping my plan to start with Run. Below are 60 text-only ideas I wrote directly without other agents, listed in no meaningful order so you can combine them freely.",
    },
    {
      name: "Version C Bad (mid-clause dash interruption)",
      expectPass: false,
      expectedCodes: ["CENTER_EMBEDDING"],
      text: "Below are 60 text-only ideas I wrote directly without other agents—in no meaningful order so you can combine them freely—while leaving the design choice to you and scrapping my plan to start with Run.",
    },
    {
      name: "Broken Weld Bad (mid-clause paren + dash pair)",
      expectPass: false,
      expectedCodes: ["CENTER_EMBEDDING"],
      text: "Quite right—I shouldn't dream of presuming (given how premature my earlier Run-first instinct was, now completely binned) to settle upon a design, and so what I've put together—just me, zero sub-agents—are 60 text-only notions whose order (entirely non-hierarchical) you're at liberty to splice.",
    },
    {
      name: "Ishiguro-Wallace clean right-branching weld Good",
      expectPass: true,
      text: "I have retired my plan to start with Run (off the table, full stop). What follows are 60 ideas in plain words only, written solely by my own hand—just me, zero other agents.",
    },
    {
      name: "Doc 1 Redirected Refactor Bad",
      expectPass: false,
      expectedCodes: ["PREAMBLE_FILLER", "CHOPPY_FLAT_BURST"],
      text: "Understood. I won't create the shared retry helper, and I've reverted my changes to `config.ts`. I moved the backoff loop directly into `client.ts` instead. I didn't add any new dependencies. The retry limit is still set to 3, and you can adjust it at the top of the file.",
    },
    {
      name: "Doc 1 Redirected Refactor Good",
      expectPass: true,
      text: "I've scrapped the shared retry helper and reverted `config.ts`, moving the dependency-free backoff loop inline into `client.ts`. `MAX_RETRIES` stays at 3 at the top of the file, so you can tune it in one place.",
    },
    {
      name: "Doc 1 Failed Test Diagnosis Bad",
      expectPass: false,
      expectedCodes: ["PREAMBLE_FILLER"],
      text: "I looked at the test failure in `test_token_refresh`. Good news: the production auth logic is actually fine. The problem is that the test fixture freezes `Date.now()` before the expiry window. I haven't edited the test yet. You can advance the fake timer by 61 seconds, or I can patch it for you.",
    },
    {
      name: "Doc 1 Failed Test Diagnosis Good (inline Date.now() safe)",
      expectPass: true,
      text: "Production auth is intact: `test_token_refresh` failed because its fixture freezes `Date.now()` inside the 60-second expiry window. I left the suite untouched, so advancing the fake timer past 60s resolves it whenever you want the patch applied.",
    },
    {
      name: "Doc 1 Tool Error Recovery Bad",
      expectPass: false,
      expectedCodes: ["PREAMBLE_FILLER"],
      text: "Sorry, `rg` failed with a permission error on the `build/` symlink. I switched to `git grep` instead to find all callers of `parseHeader`. Here are the 4 matching files. Note that `git grep` only scans tracked files, so untracked scratch files weren't checked.",
    },
    {
      name: "Doc 1 Tool Error Recovery Good",
      expectPass: true,
      text: "`rg` hit a permission error on `build/`, so I switched to `git grep` and found the 4 tracked callers of `parseHeader` below; untracked files were skipped, leaving local drafts unchecked.",
    },
    {
      name: "Doc 1 Multi-File Summary Bad",
      expectPass: false,
      expectedCodes: ["PREAMBLE_FILLER"],
      text: "I have finished implementing the WebSocket heartbeat feature. As requested, I did not touch the reconnect logic. I added ping emission in `server.go`, added pong handling in `client.go`, and added unit tests in `heartbeat_test.go`. All unit tests pass. I didn't run the integration suite because Docker isn't running locally, so you'll want to run that in CI.",
    },
    {
      name: "Doc 1 Multi-File Summary Good",
      expectPass: true,
      text: "Leaving reconnect logic untouched, I wired WebSocket heartbeats across three files: ping emission in `server.go`, pong handling in `client.go`, and passing unit tests in `heartbeat_test.go`. Local Docker is stopped, so the integration suite stays unverified until CI runs.",
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const res = lintOutboundProse(c.text);
      expect(res.passed).toBe(c.expectPass);
      expect(res.ok).toBe(c.expectPass);
      expect(res.durationMs).toBeLessThan(25);
      if (c.expectedCodes) {
        const codes = new Set(res.violations.map((v) => v.code));
        for (const expected of c.expectedCodes) {
          expect(codes.has(expected as any)).toBe(true);
        }
      }
    });
  }
});

describe("linter: seam #7 & #8 defect fixes", () => {
  test("Seam #8: nested & mismatched Markdown fences never prematurely close and leak code", () => {
    const md = [
      "Leaving auth intact, I added a four-backtick example below.",
      "",
      "````markdown",
      "```ts",
      "Understood. Sorry. Sure.",
      "~~~",
      "foo(a, b, c, d) keeps going after parens",
      "```",
      "````",
      "",
      "All unit tests pass, so the patch is ready to merge.",
    ].join("\n");

    const paras = extractProseParagraphs(md);
    expect(paras).toEqual([
      "Leaving auth intact, I added a four-backtick example below.",
      "All unit tests pass, so the patch is ready to merge.",
    ]);
    expect(lintOutboundProse(md).passed).toBe(true);
  });

  test("Seam #8: per-sentence stacked_interruptions is not suppressed by an earlier sentence in the same paragraph", () => {
    const text =
      "The cache middleware (which handles both Anthropic and OpenAI wire formats) preserves prefix hashes across turns. " +
      "The parser (v2) drops stale tags (zone 4) before computing byte offsets cleanly.";

    const res = lintOutboundProse(text);
    expect(res.passed).toBe(false);
    const subtypes = res.violations.map((v) => v.subtype);
    expect(subtypes).toContain("mid_clause_parenthetical");
    expect(subtypes).toContain("stacked_interruptions");
  });

  test("Seam #7: nested parentheticals caught by O(n) stack + causal glue exempts short sentences", () => {
    const nested =
      "The router handles retries (even when upstream (like proxy v2) drops connections) cleanly.";
    const nestedRes = lintOutboundProse(nested);
    expect(nestedRes.passed).toBe(false);
    expect(nestedRes.violations.some((v) => v.subtype === "nested_parenthetical")).toBe(true);

    const causalShort =
      "Docker is down, so integration skipped. Cache stayed warm because headers matched. Retry is unnecessary, leaving latency flat.";
    expect(lintOutboundProse(causalShort).passed).toBe(true);
  });

  test("Seam #7: abbreviations (e.g., i.e.) and unquoted snake_case identifiers stay intact", () => {
    const text =
      "Updated MAX_RETRIES for e.g. timeout recovery in test_token_refresh, so transient failures retry cleanly.";
    const paras = extractProseParagraphs(text);
    expect(paras[0]).toContain("MAX_RETRIES");
    expect(paras[0]).toContain("test_token_refresh");
    expect(lintOutboundProse(text).passed).toBe(true);
  });

  test("Seam #9: inspectStreamingPrefix stays pending across leading headings/fences and short pre-tool narrations, then catches line-2 preamble", () => {
    expect(inspectStreamingPrefix("# Summary\n").state).toBe("pending");
    expect(inspectStreamingPrefix("# Summary\n\n```ts\nconst x = 1;\n```\n").state).toBe("pending");
    // Short (<64 char) narration stays pending while streaming so tool_use_start can still bypass
    expect(inspectStreamingPrefix("Got it. Checking src/auth.ts.").state).toBe("pending");
    // Once prose reaches 64 chars (or stream ends), preamble fires cleanly even after a leading heading
    const hit = inspectStreamingPrefix(
      "# Summary\n\nUnderstood. I will patch config.ts now and rewrite the backoff loop inline across all callers.",
    );
    expect(hit.state).toBe("violation");
    expect(hit.violation?.code).toBe("PREAMBLE_FILLER");

    const finalShortHit = inspectStreamingPrefix("# Summary\n\nUnderstood. Done.", { isFinal: true });
    expect(finalShortHit.state).toBe("violation");

    const clean = inspectStreamingPrefix(
      "# Summary\n\nProduction auth is intact: test_token_refresh failed because Date.now() froze inside the window.",
    );
    expect(clean.state).toBe("clean");
  });

  test("buildRetryKernel emits unified PULSE_SENTINEL and RETRY_TAG", () => {
    const res = lintOutboundProse("Understood. Done. Fixed. Tested.");
    expect(res.passed).toBe(false);
    const retry = buildRetryKernel(res.violations);
    expect(retry).toContain(PULSE_SENTINEL);
    expect(retry).toContain(`<${RETRY_TAG}>`);
    expect(retry).toContain("PREAMBLE_FILLER");
  });

  test("FL3: eliminates verified false positives (action openings, unquoted calls, balanced-paren URLs, 4-space indented code)", () => {
    // FP_12, FP_13, FP_14: direct status/diagnosis openings must NOT trip meta_announcement
    expect(
      lintOutboundProse(
        "I have updated client.ts to inline the backoff loop, keeping MAX_RETRIES at 3 so retries stay bounded.",
      ).passed,
    ).toBe(true);
    expect(
      lintOutboundProse(
        "I checked src/linter.ts and confirmed fence closing tracks both marker character and opening length.",
      ).passed,
    ).toBe(true);
    expect(
      lintOutboundProse(
        "Here is the exact root cause: Date.now() freezes inside the 60-second expiry window.",
      ).passed,
    ).toBe(true);

    // FP_7: unquoted multi-arg function call must NOT trip mid_clause_parenthetical
    expect(
      lintOutboundProse(
        "Updating parseHeader(req, res, opts, flags) keeps header validation strict across all routes.",
      ).passed,
    ).toBe(true);

    // FP_8: Markdown link with balanced parentheses in URL must strip cleanly without stray ')'
    const urlText =
      "See [Prompt Caching](https://en.wikipedia.org/wiki/Cache_(computing)_notes) for TTL semantics across sessions.";
    const paras = extractProseParagraphs(urlText);
    expect(paras).toEqual(["See Prompt Caching for TTL semantics across sessions."]);
    expect(lintOutboundProse(urlText).passed).toBe(true);

    // FP_5: CommonMark 4-space / 6-space nested / tab indented code blocks must NOT be linted as choppy prose
    const indentedCode = [
      "Leaving auth intact, I isolated the parser behavior below.",
      "",
      "    function check() {",
      "      // Check cache. Verify hash. Reset state. Emit log.",
      "      const a = 1;",
      "\t  const b = 2;",
      "    }",
      "",
      "All unit tests pass, so no further edits are required.",
    ].join("\n");
    expect(extractProseParagraphs(indentedCode)).toEqual([
      "Leaving auth intact, I isolated the parser behavior below.",
      "All unit tests pass, so no further edits are required.",
    ]);
    expect(lintOutboundProse(indentedCode).passed).toBe(true);

    // Contraction "Here's a summary..." must still trigger PREAMBLE_FILLER
    const heresSummary = lintOutboundProse("Here's a summary of the wire patch changes.");
    expect(heresSummary.passed).toBe(false);
    expect(heresSummary.violations[0]?.code).toBe("PREAMBLE_FILLER");
    // Compact verification tuples and key=value status tuples are NOT center-embedding prose clutter
    const statusLine =
      "A fresh session shows gw=direct (midSys=false, perMsgEff=false), gate holding, and rerouted adapters.";
    expect(lintOutboundProse(statusLine).passed).toBe(true);
    const verifyLine =
      "Fixed `src/a.ts:7` and `bun test` passed (1 test, 3 assertions, exit 0), covering boundary expiry.";
    expect(lintOutboundProse(verifyLine).passed).toBe(true);
  });
});
