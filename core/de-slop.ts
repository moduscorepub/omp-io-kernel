/**
 * Deterministic Claude-ism & Premature-Handoff Detector (`core/de-slop.ts`).
 *
 * Targets the 5 real Anthropic failure modes (outside code fences):
 * 1. Unsolicited status-report headers (`### Summary`, `### What Changed`, `### Next Steps`, etc.)
 * 2. Premature handoff & permission-seeking closers (`you can now run`, `would you like me to`, `let me know if`)
 * 3. Performative narration openers (`I understand you want`, `Let's break this down`, `I will now`, `Before I dive in`)
 * 4. Corporate-AI jargon clusters (`cohesive`, `holistic`, `architectural alignment`, `streamline`, `orchestrate`, `leverage`)
 * 5. Bold-lead bullet walls on short/routine replies (`>= 3` `- **Label:**` bullets in <= 220 prose words)
 *
 * Also provides `looksLikeClarifyingQuestion()` for the Recon-Before-Asking gate and
 * `scoreAntiClaudeIsm()` (0..10) for Meta-Harness Pareto evaluation.
 */

export type DeSlopCode =
  | "UNSOLICITED_REPORT_HEADER"
  | "HANDOFF_OR_PERMISSION_CLOSER"
  | "PERFORMATIVE_NARRATION"
  | "CORPORATE_AI_JARGON"
  | "BOLD_BULLET_WALL";

export interface DeSlopViolation {
  code: DeSlopCode;
  excerpt: string;
  detail: string;
  fixDirective: string;
}

export interface DeSlopResult {
  passed: boolean;
  score: number; // 0..10 (10 = completely clean)
  violations: DeSlopViolation[];
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})\s*$/;

const REPORT_HEADER_RE =
  /^\s{0,3}#{1,4}\s+(?:summary|what changed|changes made|key changes|key considerations|next steps|overview|conclusion|verification|root cause summary|implementation summary|wrap[- ]?up|still open|caveats|notes)\b.*$/i;

const PSEUDO_HEADER_RE =
  /^\s*(?:\*\*(?:summary|what changed|changes made|key changes|key considerations|next steps|still open|caveats|things to (?:watch|note)|notes|overview|verification|takeaways)[:.]?\*\*|(?:some |two |a few )?(?:things to (?:watch|note|keep in mind)|behaviou?rs to know about|caveats to note|key takeaways)\s*:)\s*$/i;

const HANDOFF_CLOSER_PATTERNS: ReadonlyArray<RegExp> = [
  /\byou can (?:now )?(?:run|verify|test|execute|check|commit|push)\b[^.!?\n]{0,80}/i,
  /\bwould you like me to\b[^.!?\n]{0,80}/i,
  /\blet me know if you(?:'d like| want| need)\b[^.!?\n]{0,80}/i,
  /\bfeel free to (?:let me know|reach out|ask|run)\b[^.!?\n]{0,80}/i,
  /\bif you(?:'d like| want),? i can\b[^.!?\n]{0,80}/i,
  /\bnext steps\s*:/i,
];

const NARRATION_OPENER_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*(?:i understand (?:that )?you(?:'d like| want| are asking)|let'?s break (?:this |our plan )?down|let me walk you through|i will now|i'll start by|first,?\s+i(?:'ll| will)\s+(?:inspect|check|look|read|investigate)|here(?:'s| is) my plan\b|before i dive in\b|great question\b|good question\b)/i,
];

const STRONG_JARGON_RE =
  /\b(?:architectural alignment|ingestion surface|holistic (?:approach|alignment|solution|view)|cohesive (?:alignment|architecture|solution|experience)|actionable insights|end-to-end alignment|delve into|comprehensive overview)\b/gi;

const BUZZWORD_RE =
  /\b(?:cohesive|holistic|streamline(?:d|s|ing)?|orchestrat(?:e|ed|es|ing)|leverag(?:e|ed|es|ing)|seamless(?:ly)?|synerg(?:y|istic)|paradigm|robustness|elevate|empower)\b/gi;

const BOLD_BULLET_RE =
  /^\s*(?:[-*+]|\d+[.)])\s+\*\*[^*\n]{2,60}[:—-]?\*\*(?:\s*[:—-]|\s+\S)/;

const CLARIFYING_QUESTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bcould you clarify\b/i,
  /\bcan you clarify\b/i,
  /\bwhich (?:file|module|repo|branch|test|endpoint|function|class|package|service)\b/i,
  /\bdo you want me to\b/i,
  /\bshould i (?:also |edit|update|modify|change|fix|run)\b/i,
  /\bcan you (?:share|provide|tell me|point me to|specify)\b/i,
  /\bwhat (?:file|behavior|format|error|version)\b/i,
  /\bbefore i (?:dive in|start|proceed|make changes|edit)\b/i,
];

function stripFencedCodeLines(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const visible: string[] = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;

  for (const line of lines) {
    if (activeFence !== null) {
      const close = line.match(FENCE_CLOSE_RE);
      if (close) {
        const marker = close[1] ?? "";
        if (marker[0] === activeFence.char && marker.length >= activeFence.len) {
          activeFence = null;
        }
      }
      continue;
    }
    const open = line.match(FENCE_OPEN_RE);
    if (open) {
      const marker = open[1] ?? "";
      const info = open[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (char === "~" || !info.includes("`")) {
        activeFence = { char, len: marker.length };
        continue;
      }
    }
    visible.push(line);
  }
  return visible;
}

function stripInlineCode(text: string): string {
  return text.replace(/(`+)([^\n]*?)\1/g, "CODE_TOK");
}

function wordCount(text: string): number {
  const m = text.match(/\b[A-Za-z0-9]+(?:['’_-][A-Za-z0-9]+)*\b/g);
  return m ? m.length : 0;
}

/**
 * Runs deterministic Claude-ism & premature-handoff checks across non-code-fenced reply lines.
 */
export function detectClaudeIsm(
  markdown: string,
  opts: { allowHeadersOverWords?: number; boldBulletWallMaxWords?: number } = {},
): DeSlopResult {
  const allowHeadersOverWords = opts.allowHeadersOverWords ?? 320;
  const boldBulletWallMaxWords = opts.boldBulletWallMaxWords ?? 240;

  const visibleLines = stripFencedCodeLines(markdown);
  const fullVisible = visibleLines.join("\n").trim();
  const proseNoCode = stripInlineCode(fullVisible);
  const totalWords = wordCount(proseNoCode);
  const violations: DeSlopViolation[] = [];

  if (totalWords === 0) {
    return { passed: true, score: 10, violations: [] };
  }

  // 1. Unsolicited status-report headers & bold/colon pseudo-headers on routine replies
  if (totalWords <= allowHeadersOverWords) {
    const headers = visibleLines.filter((l) => REPORT_HEADER_RE.test(l) || PSEUDO_HEADER_RE.test(l));
    if (headers.length > 0) {
      violations.push({
        code: "UNSOLICITED_REPORT_HEADER",
        excerpt: headers[0]!.trim().slice(0, 80),
        detail: `Unsolicited status-report or caveat header (${headers.length}) on a ${totalWords}-word reply.`,
        fixDirective:
          "Remove unsolicited status-report or caveat headers (Summary, What Changed, Still open, Things to watch) and reply in plain direct prose.",
      });
    }
  }

  // 2. Premature handoff or permission-seeking closer
  for (const re of HANDOFF_CLOSER_PATTERNS) {
    const m = proseNoCode.match(re);
    if (m) {
      violations.push({
        code: "HANDOFF_OR_PERMISSION_CLOSER",
        excerpt: m[0].trim().slice(0, 90),
        detail: `Premature handoff or permission-seeking closer detected: "${m[0].trim()}".`,
        fixDirective:
          "Remove handoff or permission-seeking closers; run verification yourself or state the concrete result/blocker directly.",
      });
      break;
    }
  }

  // 3. Performative narration opener
  const firstNonEmptyLine = visibleLines.find((l) => l.trim().length > 0 && !/^\s*#/.test(l)) ?? "";
  for (const re of NARRATION_OPENER_PATTERNS) {
    const m = stripInlineCode(firstNonEmptyLine).match(re);
    if (m) {
      violations.push({
        code: "PERFORMATIVE_NARRATION",
        excerpt: m[0].trim().slice(0, 90),
        detail: `Performative narration opener detected: "${m[0].trim()}".`,
        fixDirective:
          "Delete prompt recaps, plan announcements, and narration openers; lead directly with the concrete change or finding.",
      });
      break;
    }
  }

  // 4. Corporate-AI jargon clusters
  const strongMatches = proseNoCode.match(STRONG_JARGON_RE) ?? [];
  const buzzMatches = proseNoCode.match(BUZZWORD_RE) ?? [];
  const uniqueBuzz = [...new Set(buzzMatches.map((w) => w.toLowerCase()))];
  if (strongMatches.length >= 1 || uniqueBuzz.length >= 2) {
    const samples = [...new Set([...strongMatches, ...uniqueBuzz])].slice(0, 4);
    violations.push({
      code: "CORPORATE_AI_JARGON",
      excerpt: samples.join(", "),
      detail: `Corporate-AI filler vocabulary (${samples.join(", ")}) obscures concrete artifacts.`,
      fixDirective:
        "Replace abstract corporate-AI jargon with concrete file:line paths, symbol names, commands, and observed values.",
    });
  }

  // 5. Bold-lead bullet wall on short/routine answers (>= 2 bold-lead items in <= 240 words)
  const boldBullets = visibleLines.filter((l) => BOLD_BULLET_RE.test(l));
  if (boldBullets.length >= 2 && totalWords <= boldBulletWallMaxWords) {
    violations.push({
      code: "BOLD_BULLET_WALL",
      excerpt: boldBullets[0]!.trim().slice(0, 80),
      detail: `${boldBullets.length} bold-lead bullets on a short (${totalWords}-word) reply.`,
      fixDirective:
        "Collapse the bold-lead bullets into 1–3 plain prose sentences naming exact files, symbols, and results.",
    });
  }

  // Compute deterministic 0..10 Anti-Claude-ism score
  let penalty = 0;
  for (const v of violations) {
    switch (v.code) {
      case "HANDOFF_OR_PERMISSION_CLOSER":
        penalty += 3.0;
        break;
      case "UNSOLICITED_REPORT_HEADER":
        penalty += 2.5;
        break;
      case "PERFORMATIVE_NARRATION":
        penalty += 2.0;
        break;
      case "CORPORATE_AI_JARGON":
        penalty += 2.0;
        break;
      case "BOLD_BULLET_WALL":
        penalty += 1.5;
        break;
    }
  }
  const score = Number(Math.max(0, 10 - penalty).toFixed(1));

  return {
    passed: violations.length === 0,
    score,
    violations,
  };
}

/**
 * Returns true when an assistant reply asks the user clarifying questions
 * (used by the Recon-Before-Asking gate when `toolCallsThisTurn === 0`).
 */
export function looksLikeClarifyingQuestion(markdown: string): boolean {
  const visible = stripInlineCode(stripFencedCodeLines(markdown).join("\n")).trim();
  if (!visible) return false;
  const questionMarks = (visible.match(/\?/g) ?? []).length;
  if (questionMarks === 0) return false;

  for (const re of CLARIFYING_QUESTION_PATTERNS) {
    if (re.test(visible)) return true;
  }
  // Short zero-tool reply ending in a question mark is almost always a clarifying question
  return questionMarks >= 1 && wordCount(visible) <= 120 && /\?\s*$/.test(visible);
}
