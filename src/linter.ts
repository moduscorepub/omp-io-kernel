/**
 * Merged zero-dependency deterministic Markdown prose linter.
 *
 * Combines the O(n) single-pass Markdown line scanner, ICU Intl.Segmenter,
 * O(n) parenthesis depth stack, and subject-reset detector (Doc 6) with
 * abbreviation merging, causal-glue exemptions, and targeted K_retry generation (Doc 7),
 * while fixing nested fence toggling, paragraph-scoped stacked-interruption suppression,
 * and leading-heading streaming bypasses.
 */
import { detectClaudeIsm, type DeSlopCode } from "../core/de-slop";
import { formatRetryTail } from "./protocol";

export type LintCode =
  | "PREAMBLE_FILLER"
  | "CENTER_EMBEDDING"
  | "CHOPPY_FLAT_BURST"
  | DeSlopCode;

export interface LintViolation {
  code: LintCode;
  subtype: string;
  paragraphIndex: number;
  excerpt: string;
  detail: string;
  fixDirective: string;
}

export interface LintResult {
  passed: boolean;
  /** Alias for Doc 6 callers expecting `ok`. */
  ok: boolean;
  durationMs: number;
  violations: LintViolation[];
  /** Compact nudge for a harness retry loop; null when passed === true. */
  retryHint: string | null;
}

export interface LinterConfig {
  /** Max words for a sentence to count as "short" in a consecutive choppy run. */
  shortSentenceMaxWords: number;
  /** Consecutive short sentences (without causal glue) that trip CHOPPY_FLAT_BURST. */
  choppyRunLength: number;
  /** Flag a whole paragraph if sentence count >= min, avg words <= max, and zero causal glue. */
  fragMinSentences: number;
  fragMaxAvgWords: number;
  /** Flag when this many consecutive sentences reuse the same leading pronoun/opener. */
  maxConsecutiveSubjectResets: number;
  /** Min words inside a mid-clause (...) or —...— span to count as center-embedding. */
  minEmbeddedWords: number;
  /** Min words continuing the main clause after the interruption (right-branching exemption). */
  minTrailingWords: number;
  /** Max separate mid-clause interruptions allowed inside a single sentence. */
  maxMidClauseInterruptions: number;
}

export const DEFAULT_LINTER_CONFIG: LinterConfig = {
  shortSentenceMaxWords: 11,
  choppyRunLength: 3,
  fragMinSentences: 4,
  fragMaxAvgWords: 10.5,
  maxConsecutiveSubjectResets: 3,
  minEmbeddedWords: 4,
  minTrailingWords: 2,
  maxMidClauseInterruptions: 1,
};

export type StreamingPrefixVerdict =
  | { state: "pending"; violation: null }
  | { state: "clean"; violation: null }
  | { state: "violation"; violation: LintViolation };

// Reuse a single ICU Intl.Segmenter instance at module load.
const SENTENCE_SEGMENTER = new Intl.Segmenter("en", { granularity: "sentence" });

const WORD_RE = /\b[A-Za-z0-9]+(?:['’_-][A-Za-z0-9]+)*\b/g;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const SKIP_LINE_RE =
  /^\s*(?:#{1,6}(?:\s|$)|>|\|(?:[^|]*\|)+|(?:[-*_]\s*){3,}$|[-*+]\s+|\d+[.)]\s+)/;
const INDENTED_CODE_LINE_RE = /^(?: {4}|\t)/;
const INLINE_CODE_RE = /(`+)([^\n]*?)\1/g;
const INLINE_EMPHASIS_MULTI_RE = /(\*\*|__|~~)/g;
const INLINE_EMPHASIS_SINGLE_RE = /(?<!\w)[*_]|[*_](?!\w)/g;
const DASH_SPLIT_RE = /(?:—|\s--\s)/;
const ABBREV_END_RE = /\b(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|fig|no|approx)\.$/i;
const CAUSAL_GLUE_RE =
  /\b(?:so|because|since|therefore|thus|meaning|leaving|which\s+(?:lets|allows|means|prevents|ensures)|so\s+that)\b/i;

const TRACKED_SUBJECTS = new Set([
  "i",
  "we",
  "you",
  "it",
  "this",
  "that",
  "there",
  "here",
  "the",
]);

const PREAMBLE_PATTERNS: ReadonlyArray<{ subtype: string; re: RegExp }> = [
  {
    subtype: "acknowledgment_filler",
    re: /^(?:(?:understood|got it|copy that|roger|noted|acknowledged|sure|certainly|absolutely|of course|definitely|great|awesome|perfect|sounds good|no problem|makes sense|fair enough|good catch|good point)(?:[\s,!.:—-]+|$)|(?:i(?:'d| would) be )?(?:happy|glad) to (?:help|do that)\b|(?:i understand (?:that )?you\b))/i,
  },
  {
    subtype: "apology_filler",
    re: /^(?:sorry|apologies|my apologies|i apologize|excuse me)(?:[\s,!.:—-]+|$)/i,
  },
  {
    subtype: "meta_announcement",
    re: /^(?:here(?:\s+(?:is|are)|'s) (?:a |the )?(?:summary|list|breakdown|overview|quick summary|\d+\b)|below (?:is|are) (?:a |the )?(?:summary|list|breakdown)\b|good news\b|bad news\b|note that\b|please note\b|as requested\b|as you asked\b|let me (?:help|explain|walk you through|break down|break)\b|i have (?:finished|completed)\b|i've (?:finished|completed)\b|i looked at\b|i checked\b(?!(?:(?!\.\s|[!?]).)*\band\s+(?:confirmed|verified|found|fixed|patched|updated)\b))/i,
  },
];

/**
 * Replaces Markdown links/images (`[label](url)` / `![alt](url)`) with their label text
 * while properly balancing nested parentheses inside URLs (e.g., Wikipedia links like
 * `[Foo](https://example.com/Foo_(bar)_baz)`).
 */
function stripMarkdownLinks(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = i;
    if (text[i] === "!" && text[i + 1] === "[") {
      i++;
    }
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        let depth = 0;
        let j = closeBracket + 1;
        while (j < text.length) {
          const ch = text[j];
          if (ch === "\\" && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (ch === "(") depth++;
          else if (ch === ")") {
            depth--;
            if (depth === 0) break;
          }
          j++;
        }
        if (depth === 0 && j < text.length) {
          out += text.slice(i + 1, closeBracket);
          i = j + 1;
          continue;
        }
      }
    }
    out += text[start];
    i = start + 1;
  }
  return out;
}

/**
 * Single-pass O(n) Markdown prose extractor.
 *
 * Fixes Doc 6's fence toggle bug by tracking exact opening fence char (` or ~)
 * and fence length, ignoring nested or mismatched fences until a matching closing
 * fence of >= opening length arrives. Replaces inline code with `CODE_TOK` and
 * Markdown links with their label text while preserving snake_case identifiers.
 */
export function extractProseParagraphs(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const paragraphs: string[] = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    const joined = stripMarkdownLinks(buffer.join(" "))
      .replace(INLINE_CODE_RE, "CODE_TOK")
      .replace(INLINE_EMPHASIS_MULTI_RE, "")
      .replace(INLINE_EMPHASIS_SINGLE_RE, "")
      .replace(/\s+/g, " ")
      .trim();
    if (joined.length > 0) paragraphs.push(joined);
    buffer = [];
  };

  let inIndentedCode = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (activeFence !== null) {
      const closeMatch = line.match(FENCE_CLOSE_RE);
      if (closeMatch) {
        const marker = closeMatch[1] ?? "";
        if (marker[0] === activeFence.char && marker.length >= activeFence.len) {
          activeFence = null;
        }
      }
      continue;
    }

    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      const marker = openMatch[1] ?? "";
      const info = openMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      // CommonMark rule: backtick fence info strings cannot contain backticks
      if (char === "~" || !info.includes("`")) {
        flush();
        inIndentedCode = false;
        activeFence = { char, len: marker.length };
        continue;
      }
    }

    if (line.trim() === "") {
      flush();
      continue;
    }

    // Skip CommonMark 4-space / tab indented code blocks (starting outside a prose paragraph)
    if (buffer.length === 0 && INDENTED_CODE_LINE_RE.test(line)) {
      inIndentedCode = true;
      continue;
    }
    if (inIndentedCode && INDENTED_CODE_LINE_RE.test(line)) {
      continue;
    }
    inIndentedCode = false;

    if (SKIP_LINE_RE.test(line)) {
      flush();
      continue;
    }

    buffer.push(line.trim());
  }

  flush();
  return paragraphs;
}

export function countWords(text: string): number {
  const m = text.match(WORD_RE);
  return m ? m.length : 0;
}

/**
 * Splits a prose paragraph into sentences using ICU Intl.Segmenter while
 * merging false splits after common abbreviations (e.g., i.e., etc., vs., dr.).
 */
export function segmentSentences(paragraph: string): string[] {
  const raw: string[] = [];
  for (const seg of SENTENCE_SEGMENTER.segment(paragraph)) {
    const trimmed = seg.segment.trim();
    if (trimmed.length > 0) raw.push(trimmed);
  }

  const merged: string[] = [];
  for (const seg of raw) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && ABBREV_END_RE.test(prev)) {
      merged[merged.length - 1] = `${prev} ${seg}`;
    } else {
      merged.push(seg);
    }
  }
  return merged;
}

function getLeadingSubject(sentence: string): string | null {
  const m = sentence.match(/^\s*["'“‘(\[]*([A-Za-z]+)(?:['’][A-Za-z]+)?/);
  if (!m) return null;
  const root = (m[1] ?? "").toLowerCase();
  return TRACKED_SUBJECTS.has(root) ? root : null;
}

function matchPreamble(firstParagraph: string): LintViolation | null {
  const prefix = firstParagraph.slice(0, 140);
  for (const { subtype, re } of PREAMBLE_PATTERNS) {
    const match = prefix.match(re);
    if (match) {
      return {
        code: "PREAMBLE_FILLER",
        subtype,
        paragraphIndex: 0,
        excerpt: match[0].trim(),
        detail: `Opening matches ${subtype}; lead directly with the state reset or deliverable.`,
        fixDirective:
          "Delete the opening acknowledgment, apology, or meta-filler; start directly on the state reset, root cause, or core answer.",
      };
    }
  }
  return null;
}

/**
 * Prefix-only check for non-streaming / direct preamble inspection.
 */
export function checkPreamblePrefix(rawPrefix: string): LintViolation | null {
  const paragraphs = extractProseParagraphs(rawPrefix);
  const first = paragraphs[0];
  if (!first) return null;
  return matchPreamble(first);
}

/**
 * 3-state streaming prefix gate.
 *
 * Fixes Doc 7's `# Heading\n` bypass bug: while only headings, blank lines,
 * lists, or open code fences have streamed (`paragraphs.length === 0`), returns
 * `"pending"` instead of clearing the gate prematurely. Once narrative prose
 * begins, triggers immediately on a definite preamble match or commits `"clean"`
 * once real prose reaches `prefixWindowChars` or a sentence boundary.
 */
export function inspectStreamingPrefix(
  streamedSoFar: string,
  opts: { prefixWindowChars?: number; isFinal?: boolean } = {},
): StreamingPrefixVerdict {
  const prefixWindowChars = opts.prefixWindowChars ?? 64;
  const isFinal = opts.isFinal ?? false;
  const paragraphs = extractProseParagraphs(streamedSoFar);
  const first = paragraphs[0];

  if (!first) {
    return isFinal
      ? { state: "clean", violation: null }
      : { state: "pending", violation: null };
  }

  // Wait until extracted prose reaches prefixWindowChars (or a second prose paragraph
  // starts, or the stream finishes) so short pre-tool narrations like
  // "Got it. Checking src/auth.ts." stay buffered until `tool_use_start` arrives
  // instead of triggering a false abort.
  const ready = isFinal || first.length >= prefixWindowChars || paragraphs.length > 1;
  if (!ready) {
    return { state: "pending", violation: null };
  }

  const hit = matchPreamble(first);
  if (hit) {
    return { state: "violation", violation: hit };
  }
  return { state: "clean", violation: null };
}

function checkFragmentation(
  sentences: string[],
  paragraphIndex: number,
  cfg: LinterConfig,
  violations: LintViolation[],
): void {
  if (sentences.length < Math.min(cfg.choppyRunLength, cfg.maxConsecutiveSubjectResets)) {
    return;
  }

  const counts = sentences.map(countWords);
  let shortRun = 0;
  let subjectRun = 1;
  let prevSubject = getLeadingSubject(sentences[0] ?? "");
  let flaggedShortRun = false;
  let flaggedSubjectRun = false;

  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i] ?? "";
    const wordCount = counts[i] ?? 0;

    // 1. Consecutive short-sentence run lacking causal glue
    if (wordCount <= cfg.shortSentenceMaxWords && !CAUSAL_GLUE_RE.test(sentence)) {
      shortRun++;
      if (!flaggedShortRun && shortRun >= cfg.choppyRunLength) {
        flaggedShortRun = true;
        violations.push({
          code: "CHOPPY_FLAT_BURST",
          subtype: "short_sentence_run",
          paragraphIndex,
          excerpt: sentences.slice(i - shortRun + 1, i + 1).join(" "),
          detail: `${shortRun} consecutive sentences <= ${cfg.shortSentenceMaxWords} words without causal glue; merge into right-branching beats.`,
          fixDirective:
            "Merge choppy fragments into 1–2 right-branching sentences using tight pre-modifiers and explicit causal links ('so', 'because', 'leaving').",
        });
      }
    } else {
      shortRun = 0;
    }

    // 2. Repeated grammatical subject resets ("I ... . I ... . I ... .")
    if (i > 0) {
      const currSubject = getLeadingSubject(sentence);
      if (currSubject !== null && currSubject === prevSubject) {
        subjectRun++;
        if (!flaggedSubjectRun && subjectRun >= cfg.maxConsecutiveSubjectResets) {
          flaggedSubjectRun = true;
          violations.push({
            code: "CHOPPY_FLAT_BURST",
            subtype: "subject_reset_run",
            paragraphIndex,
            excerpt: sentences.slice(i - subjectRun + 1, i + 1).join(" "),
            detail: `${subjectRun} consecutive sentences restart with "${currSubject}"; anchor the subject once and pack modifiers.`,
            fixDirective: `Eliminate repeated "${currSubject}" sentence restarts by anchoring the subject once and packing modifiers tightly.`,
          });
        }
      } else {
        subjectRun = 1;
      }
      prevSubject = currSubject;
    }
  }

  // 3. Paragraph-wide low average sentence length lacking causal links
  if (!flaggedShortRun && sentences.length >= cfg.fragMinSentences) {
    const totalWords = counts.reduce((sum, c) => sum + c, 0);
    const avg = totalWords / sentences.length;
    const hasCausal = sentences.some((s) => CAUSAL_GLUE_RE.test(s));
    if (avg <= cfg.fragMaxAvgWords && !hasCausal) {
      violations.push({
        code: "CHOPPY_FLAT_BURST",
        subtype: "low_avg_sentence_length",
        paragraphIndex,
        excerpt: sentences.slice(0, 2).join(" "),
        detail: `${sentences.length} sentences averaging ${avg.toFixed(1)} words with no causal glue; consolidate into 1–2 beats.`,
        fixDirective:
          "Consolidate fragmented sentences into at most 2 logical beats (Reset/Cause -> Payload + Usage) with explicit causal glue.",
      });
    }
  }
}

/**
 * Checks a single sentence for nested parentheticals, mid-clause `(...)`,
 * paired em-dashes `—...—` / ` -- ... -- `, and stacked mid-clause interruptions.
 * Trailing right-branching appositives (< minTrailingWords after closing delimiter)
 * are explicitly allowed.
 *
 * Fixes Doc 6's bug where `stacked_interruptions` checked paragraph-wide issues
 * instead of per-sentence violations.
 */
function checkCenterEmbedding(
  sentence: string,
  paragraphIndex: number,
  cfg: LinterConfig,
  violations: LintViolation[],
): void {
  let midClauseCount = 0;
  let sentenceFlagged = false;

  // 1. O(n) parenthesis depth stack (ignoring unquoted identifier-attached calls like foo(a, b, c))
  let depth = 0;
  let maxDepth = 0;
  let topStart = -1;
  let isIdentifierCall = false;

  for (let i = 0; i < sentence.length; i++) {
    const ch = sentence[i];
    if (ch === "(") {
      if (depth === 0) {
        topStart = i;
        isIdentifierCall = i > 0 && /[A-Za-z0-9_$]/.test(sentence[i - 1] ?? "");
      }
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === ")" && depth > 0) {
      depth--;
      if (depth === 0 && topStart !== -1) {
        if (!isIdentifierCall) {
          const beforeWords = countWords(sentence.slice(0, topStart));
          const inside = sentence.slice(topStart + 1, i);
          const insideWords = countWords(inside);
          const afterWords = countWords(sentence.slice(i + 1));
          // Exempt compact verification tuples like "(2/2, exit 0)" or "(1 test, exit 0)"
          // AND compact technical key=value tuples like "(midSys=false, perMsgEff=false)"
          const trimmedInside = inside.trim();
          const isCompactMetricTuple =
            trimmedInside.length <= 48 &&
            (/^(?:\d+(?:\/\d+)?(?:\s+(?:tests?|pass(?:ed|ing)?|fail(?:ed)?|assertions?|files?|ms|s))?)(?:\s*,\s*(?:exit(?:\s+code)?\s+\d+|\d+\s+(?:pass|fail|assertions?)(?:ed)?|[\d.]+\s*(?:ms|s)))*$/i.test(
              trimmedInside,
            ) ||
              /^[A-Za-z_][\w.-]*=[\w./:+-]+(?:\s*,\s*[A-Za-z_][\w.-]*=[\w./:+-]+)*$/.test(
                trimmedInside,
              ));

          if (maxDepth > 1) {
            sentenceFlagged = true;
            violations.push({
              code: "CENTER_EMBEDDING",
              subtype: "nested_parenthetical",
              paragraphIndex,
              excerpt: sentence.slice(topStart, i + 1),
              detail: "Nested parenthetical detected; flatten into right-branching prose.",
              fixDirective:
                "Eliminate nested parentheticals and rewrite as strictly right-branching prose.",
            });
          } else if (!isCompactMetricTuple && beforeWords >= 2 && afterWords >= cfg.minTrailingWords) {
            midClauseCount++;
            if (insideWords >= cfg.minEmbeddedWords) {
              sentenceFlagged = true;
              violations.push({
                code: "CENTER_EMBEDDING",
                subtype: "mid_clause_parenthetical",
                paragraphIndex,
                excerpt: sentence.slice(topStart, i + 1),
                detail: `${insideWords}-word parenthetical interrupts the main clause; move to the right edge or split beats.`,
                fixDirective:
                  "Move the mid-sentence parenthetical to the right edge or split into a clean right-branching clause.",
              });
            }
          }
        }
        topStart = -1;
        maxDepth = 0;
        isIdentifierCall = false;
      }
    }
  }

  // 2. Paired em-dash / double-hyphen interruptions (>= 3 segments)
  const dashParts = sentence.split(DASH_SPLIT_RE);
  if (dashParts.length >= 3) {
    for (let i = 1; i < dashParts.length - 1; i++) {
      const beforeWords = countWords(dashParts.slice(0, i).join(" "));
      const middlePart = dashParts[i] ?? "";
      const insideWords = countWords(middlePart);
      const afterWords = countWords(dashParts.slice(i + 1).join(" "));

      if (beforeWords >= 2 && afterWords >= cfg.minTrailingWords) {
        midClauseCount++;
        if (insideWords >= cfg.minEmbeddedWords) {
          sentenceFlagged = true;
          violations.push({
            code: "CENTER_EMBEDDING",
            subtype: "mid_clause_dash_pair",
            paragraphIndex,
            excerpt: `—${middlePart.trim()}—`,
            detail: `${insideWords}-word dash interruption splits the main clause; branch strictly to the right.`,
            fixDirective:
              "Remove the mid-clause paired dash interruption and branch modifiers strictly to the right.",
          });
          break;
        }
      }
    }
  }

  // 3. Multiple short mid-clause interruptions stacked inside THIS sentence
  if (midClauseCount > cfg.maxMidClauseInterruptions && !sentenceFlagged) {
    violations.push({
      code: "CENTER_EMBEDDING",
      subtype: "stacked_interruptions",
      paragraphIndex,
      excerpt: sentence.slice(0, 90),
      detail: `${midClauseCount} separate mid-clause interruptions in one sentence; keep working-memory depth <= 1.`,
      fixDirective:
        "Remove stacked mid-clause interruptions so each sentence branches strictly to the right.",
    });
  }
}

/**
 * Full deterministic outbound prose pass across all narrative Markdown paragraphs.
 */
export function lintOutboundProse(
  markdown: string,
  config: Partial<LinterConfig> = {},
): LintResult {
  const start = performance.now();
  const cfg: LinterConfig = { ...DEFAULT_LINTER_CONFIG, ...config };
  const violations: LintViolation[] = [];
  const paragraphs = extractProseParagraphs(markdown);

  if (paragraphs.length > 0 && paragraphs[0] !== undefined) {
    const preambleHit = matchPreamble(paragraphs[0]);
    if (preambleHit) violations.push(preambleHit);
  }

  for (let p = 0; p < paragraphs.length; p++) {
    const paragraph = paragraphs[p];
    if (!paragraph) continue;
    const sentences = segmentSentences(paragraph);
    checkFragmentation(sentences, p, cfg, violations);
    for (const s of sentences) {
      checkCenterEmbedding(s, p, cfg, violations);
    }
  }

  // Retargeted Claude-ism & premature-handoff detectors from core/de-slop.ts
  const deSlop = detectClaudeIsm(markdown);
  for (const dv of deSlop.violations) {
    violations.push({
      code: dv.code,
      subtype: dv.code.toLowerCase(),
      paragraphIndex: 0,
      excerpt: dv.excerpt,
      detail: dv.detail,
      fixDirective: dv.fixDirective,
    });
  }

  const durationMs = performance.now() - start;
  const passed = violations.length === 0;
  const retryHint = passed
    ? null
    : `Prose lint failed (${[...new Set(violations.map((v) => v.code))].join(", ")}): ${violations
        .map((v) => v.detail)
        .slice(0, 2)
        .join(" ")}`;

  return { passed, ok: passed, durationMs, violations, retryHint };
}

/**
 * Builds a compact (~35–60 token) ephemeral K_retry tail targeting only unique
 * violated invariant codes.
 */
export function buildRetryKernel(violations: readonly LintViolation[]): string {
  const seen = new Set<string>();
  const unique: Array<{ code: string; fixDirective: string }> = [];
  for (const v of violations) {
    const key = `${v.code}:${v.subtype}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ code: v.code, fixDirective: v.fixDirective });
  }
  return formatRetryTail(unique);
}
