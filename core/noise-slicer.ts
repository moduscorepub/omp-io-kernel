/**
 * Deterministic Tool-Ingress Noise Slicer (Anti-Context-Rot).
 *
 * Large raw test/build logs rapidly dilute Claude's attention and trigger generic prose.
 * When stdout/stderr exceeds configured char/line limits, this module deterministically
 * preserves exit code, head lines, regex-extracted error/stack/file:line frames, and
 * tail lines, while spilling the full verbatim log to `/tmp/omp-out-<id>.log` with
 * a 1-line path pointer so the model can grep/sed on demand.
 *
 * Zero external runtime dependencies.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface NoiseSlicerConfig {
  /** Max chars kept verbatim before slicing (default: 6_000). */
  maxChars: number;
  /** Max lines kept verbatim before slicing (default: 140). */
  maxLines: number;
  /** Leading lines preserved (default: 20). */
  headLines: number;
  /** Trailing lines preserved (default: 35). */
  tailLines: number;
  /** Max extracted error/stack/file:line lines from the middle (default: 30). */
  maxErrorLines: number;
  /** Directory for full spilled logs (default: os.tmpdir()). */
  spillDir: string;
}

export const DEFAULT_NOISE_SLICER_CONFIG: NoiseSlicerConfig = {
  maxChars: 6_000,
  maxLines: 140,
  headLines: 20,
  tailLines: 35,
  maxErrorLines: 30,
  spillDir: fs.existsSync("/tmp") ? "/tmp" : os.tmpdir(),
};

export interface NoiseSliceResult {
  sliced: boolean;
  text: string;
  originalChars: number;
  originalLines: number;
  spillPath: string | null;
  extractedErrorLines: number;
}

const ERROR_FRAME_RE =
  /(?:\b(?:ERROR|FAIL(?:ED|URE)?|FATAL|PANIC|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Traceback|Exception|ENOENT|EACCES|EPERM|ECONNREFUSED|exit code [1-9]\d*|error TS\d+|✗|✘)\b|\(fail\)|^\s*(?:Expected|Received):|^\s+at\s+\S+:\d+:\d+|^\s*File "[^"]+", line \d+|\b[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|swift|c|cpp|h|java):\d+(?::\d+)?)/i;

/**
 * Slices noisy tool output deterministically and spills full content to disk.
 * Never truncates outputs under both `maxChars` and `maxLines`.
 */
export function sliceToolOutput(
  rawText: string,
  meta: {
    toolName?: string;
    exitCode?: number | null;
    callId?: string;
    config?: Partial<NoiseSlicerConfig>;
  } = {},
): NoiseSliceResult {
  const cfg: NoiseSlicerConfig = { ...DEFAULT_NOISE_SLICER_CONFIG, ...(meta.config ?? {}) };
  const lines = rawText.split(/\r?\n/);

  if (rawText.length <= cfg.maxChars && lines.length <= cfg.maxLines) {
    return {
      sliced: false,
      text: rawText,
      originalChars: rawText.length,
      originalLines: lines.length,
      spillPath: null,
      extractedErrorLines: 0,
    };
  }

  const hash = crypto
    .createHash("sha256")
    .update(rawText.slice(0, 2048))
    .update(String(rawText.length))
    .update(meta.callId ?? String(Date.now()))
    .digest("hex")
    .slice(0, 10);
  const safeId = (meta.callId ?? hash).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 18) || hash;
  const spillPath = path.join(cfg.spillDir, `omp-out-${safeId}-${hash.slice(0, 6)}.log`);

  let wroteSpill = false;
  try {
    fs.mkdirSync(cfg.spillDir, { recursive: true });
    fs.writeFileSync(spillPath, rawText, "utf8");
    wroteSpill = true;
  } catch {
    wroteSpill = false;
  }

  const headEnd = Math.min(cfg.headLines, lines.length);
  const tailStart = Math.max(headEnd, lines.length - cfg.tailLines);

  const head = lines.slice(0, headEnd);
  const tail = lines.slice(tailStart);

  // Extract error / stack / file:line frames strictly from the omitted middle region
  const extracted: string[] = [];
  const seen = new Set<string>();
  for (let i = headEnd; i < tailStart && extracted.length < cfg.maxErrorLines; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (ERROR_FRAME_RE.test(line)) {
      seen.add(trimmed);
      extracted.push(`L${i + 1}: ${line.slice(0, 240)}`);
    }
  }

  const exitPart =
    meta.exitCode !== undefined && meta.exitCode !== null ? ` exit=${meta.exitCode}` : "";
  const toolPart = meta.toolName ? ` tool=${meta.toolName}` : "";
  const spillLine = wroteSpill
    ? `full log spilled to ${spillPath} (grep/sed on demand)`
    : "full log spill unavailable";

  const sections: string[] = [
    `[NOISE-SLICED${toolPart}${exitPart}: ${lines.length} lines / ${rawText.length} chars -> trimmed; ${spillLine}]`,
    "--- HEAD ---",
    ...head.map((l) => l.slice(0, 300)),
  ];

  if (extracted.length > 0) {
    sections.push(`--- EXTRACTED ERROR/STACK FRAMES (${extracted.length}) ---`);
    sections.push(...extracted);
  }

  if (tail.length > 0) {
    sections.push("--- TAIL ---");
    sections.push(...tail.map((l) => l.slice(0, 300)));
  }

  const finalText = sections.join("\n");
  return {
    sliced: true,
    text: finalText,
    originalChars: rawText.length,
    originalLines: lines.length,
    spillPath: wroteSpill ? spillPath : null,
    extractedErrorLines: extracted.length,
  };
}
