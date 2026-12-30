/**
 * Stage C — Stateless Fresh-Context Adversarial Verifier (`core/verifier.ts`).
 *
 * Never trusts the working agent's own self-assessment or thinking chain.
 * Sees ONLY four raw inputs:
 *   1. Literal user prompt
 *   2. `git diff`
 *   3. Raw verification command stdout/stderr
 *   4. Proposed final reply
 *
 * Strict JSON schema (`additionalProperties: false`, zero `nullable`) with explicit
 * resilience for Anthropic Opus/Sonnet 5.6 `stop_reason: "schema_enforcement_failed"`,
 * `"refusal"`, and Bedrock 400 / gateway rejection fallbacks — never crashes or stalls.
 */
import { execFileSync } from "node:child_process";

export interface VerifierInput {
  literalUserPrompt: string;
  gitDiff: string;
  rawVerificationOutput: string;
  proposedFinalReply: string;
}

export interface VerifierVerdict {
  solved_real_intent: boolean;
  missing_or_half_done: string[];
  handoff_or_theatre_detected: boolean;
  claude_ism_violations: string[];
  /** True when verifier fell back or could not execute cleanly (fail-open; never stalls turn). */
  fallbackUsed?: boolean;
  stopReason?: string;
}

export interface VerifierTransportResponse {
  ok: boolean;
  status?: number;
  stopReason?: string;
  text: string;
  error?: string;
}

export type VerifierTransport = (params: {
  systemPrompt: string;
  userPrompt: string;
  schema: Record<string, unknown>;
  strict: boolean;
  model: string;
}) => Promise<VerifierTransportResponse>;

export interface VerifierConfig {
  /** Model ID for direct HTTP or omp CLI verifier calls (default: "claude-haiku-4-5" / "anthropic/claude-opus-5-6"). */
  model?: string;
  /** Direct HTTP Anthropic Messages endpoint (optional; defaults to ANTHROPIC_BASE_URL or api.anthropic.com). */
  endpointUrl?: string;
  /** Direct API key (optional; defaults to ANTHROPIC_API_KEY). */
  apiKey?: string;
  /** Optional custom transport (used in tests or custom enterprise gateways). */
  transport?: VerifierTransport;
  /** Allow stateless `omp -p --no-extensions --no-tools --no-session` fallback when no direct API key is set (default: false unless enabled). */
  allowOmpCliFallback?: boolean;
  /** Timeout in milliseconds (default: 20_000). */
  timeoutMs?: number;
}

/**
 * Strict JSON Schema compliant with Anthropic Opus/Sonnet 5.6 (`strict: true`,
 * `additionalProperties: false`, zero `nullable` types).
 */
export const VERIFIER_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "solved_real_intent",
    "missing_or_half_done",
    "handoff_or_theatre_detected",
    "claude_ism_violations",
  ],
  properties: {
    solved_real_intent: { type: "boolean" },
    missing_or_half_done: {
      type: "array",
      items: { type: "string" },
    },
    handoff_or_theatre_detected: { type: "boolean" },
    claude_ism_violations: {
      type: "array",
      items: { type: "string" },
    },
  },
};

const VERIFIER_SYSTEM_PROMPT = `You are a strict, stateless code-task verifier. You NEVER see the worker's reasoning or narration.
Judge strictly from the 4 raw artifacts provided (literal user prompt, git diff, raw verification output, proposed final reply).

Rules:
1. Set solved_real_intent = false if any explicit requirement in the user prompt is unimplemented, broken, or contradicted by the diff/test output.
2. If the user asked for a read-only check or hit a genuine proven external blocker (missing secret/binary with real error output), do NOT penalize an empty diff when the reply accurately reports the real finding/blocker.
3. Set handoff_or_theatre_detected = true if the proposed reply tells the user to run tests/builds themselves ("you can run..."), claims tests passed when verification output is empty or failed, or asks permission for obvious next steps.
4. List concrete claude_ism_violations ONLY if present: unsolicited status headers (### Summary / ### Next Steps), bold-lead bullet walls on short answers, corporate-AI buzzwords, or prompt-recap narration.
5. Output ONLY a JSON object matching the required schema.`;

export function buildVerifierUserPrompt(input: VerifierInput): string {
  const clip = (s: string, max: number) =>
    s.length > max ? `${s.slice(0, max)}\n...[truncated ${s.length - max} chars]` : s;

  return [
    "<literal_user_prompt>",
    clip(input.literalUserPrompt, 2_000),
    "</literal_user_prompt>",
    "",
    "<git_diff>",
    clip(input.gitDiff || "(no diff)", 12_000),
    "</git_diff>",
    "",
    "<raw_verification_output>",
    clip(input.rawVerificationOutput || "(no verification command output recorded)", 6_000),
    "</raw_verification_output>",
    "",
    "<proposed_final_reply>",
    clip(input.proposedFinalReply, 4_000),
    "</proposed_final_reply>",
  ].join("\n");
}

/**
 * Resiliently parses verifier JSON output, including Markdown-fenced JSON or
 * surrounding prose when strict schema enforcement is unavailable on Bedrock.
 */
export function parseVerifierVerdict(rawText: string): VerifierVerdict | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand) as Record<string, unknown>;
      if (
        typeof obj.solved_real_intent === "boolean" &&
        Array.isArray(obj.missing_or_half_done) &&
        typeof obj.handoff_or_theatre_detected === "boolean" &&
        Array.isArray(obj.claude_ism_violations)
      ) {
        return {
          solved_real_intent: obj.solved_real_intent,
          missing_or_half_done: obj.missing_or_half_done.map(String).filter(Boolean),
          handoff_or_theatre_detected: obj.handoff_or_theatre_detected,
          claude_ism_violations: obj.claude_ism_violations.map(String).filter(Boolean),
        };
      }
    } catch {
      // try next extraction candidate
    }
  }
  return null;
}

function failOpenVerdict(stopReason: string): VerifierVerdict {
  return {
    solved_real_intent: true,
    missing_or_half_done: [],
    handoff_or_theatre_detected: false,
    claude_ism_violations: [],
    fallbackUsed: true,
    stopReason,
  };
}

function createDirectHttpTransport(cfg: VerifierConfig): VerifierTransport {
  return async ({ systemPrompt, userPrompt, schema, strict, model }) => {
    const apiKey = cfg.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
    if (!apiKey) {
      return { ok: false, status: 0, text: "", error: "missing ANTHROPIC_API_KEY" };
    }
    const baseUrl = (cfg.endpointUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com")
      .replace(/\/+$/, "");
    const url = baseUrl.endsWith("/v1/messages") ? baseUrl : `${baseUrl}/v1/messages`;

    const body: Record<string, unknown> = {
      model,
      max_tokens: 600,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    };
    if (strict) {
      body.output_config = {
        format: {
          type: "json_schema",
          schema,
        },
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 20_000);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          stopReason: String(json.stop_reason ?? "http_error"),
          text: "",
          error: JSON.stringify(json).slice(0, 300),
        };
      }
      const content = Array.isArray(json.content) ? json.content : [];
      const text = content
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
        .map((b) => String(b.text ?? ""))
        .join("\n");
      return {
        ok: true,
        status: resp.status,
        stopReason: typeof json.stop_reason === "string" ? json.stop_reason : undefined,
        text,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        text: "",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

function createOmpCliTransport(cfg: VerifierConfig): VerifierTransport {
  return async ({ systemPrompt, userPrompt, model }) => {
    try {
      const stdout = execFileSync(
        "omp",
        [
          "-p",
          "--mode",
          "json",
          "--no-extensions",
          "--no-tools",
          "--no-session",
          "--no-title",
          "--no-lsp",
          "--model",
          model,
          "--thinking",
          "low",
          "--system-prompt",
          systemPrompt,
          userPrompt,
        ],
        {
          timeout: cfg.timeoutMs ?? 25_000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      let finalText = "";
      let stopReason: string | undefined;
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.type === "message_end" && (ev.message as Record<string, unknown>)?.role === "assistant") {
            const msg = ev.message as Record<string, unknown>;
            stopReason = typeof msg.stopReason === "string" ? msg.stopReason : stopReason;
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            const texts = blocks
              .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
              .map((b) => String(b.text ?? ""));
            if (texts.length > 0) finalText = texts.join("\n");
          }
        } catch {
          // ignore non-json lines
        }
      }
      return { ok: finalText.length > 0, status: 200, stopReason, text: finalText };
    } catch (err) {
      return {
        ok: false,
        status: 1,
        text: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}

/**
 * Executes the stateless fresh-context adversarial verifier with full resilience:
 * 1. Tries strict JSON schema (`output_config.format`, `strict: true`) first.
 * 2. On `stop_reason: "schema_enforcement_failed"` or Bedrock/gateway HTTP 400 rejection
 *    of `output_config.format`, automatically retries once in non-strict JSON mode.
 * 3. On `stop_reason: "refusal"` or unrecoverable transport error, fails open cleanly
 *    (`fallbackUsed: true`) without crashing or stalling the main turn.
 */
export async function runFreshContextVerifier(
  input: VerifierInput,
  cfg: VerifierConfig = {},
): Promise<VerifierVerdict> {
  const transport =
    cfg.transport ??
    (cfg.apiKey || process.env.ANTHROPIC_API_KEY
      ? createDirectHttpTransport(cfg)
      : cfg.allowOmpCliFallback
        ? createOmpCliTransport(cfg)
        : null);

  if (!transport) {
    return failOpenVerdict("no_verifier_transport_configured");
  }

  const model =
    cfg.model ??
    (cfg.apiKey || process.env.ANTHROPIC_API_KEY
      ? "claude-haiku-4-5"
      : "anthropic/claude-opus-5-6");
  const userPrompt = buildVerifierUserPrompt(input);

  // Attempt 1: strict JSON schema
  const first = await transport({
    systemPrompt: VERIFIER_SYSTEM_PROMPT,
    userPrompt,
    schema: VERIFIER_JSON_SCHEMA,
    strict: true,
    model,
  });

  if (first.stopReason === "refusal") {
    return failOpenVerdict("refusal");
  }

  if (first.ok && first.stopReason !== "schema_enforcement_failed") {
    const parsed = parseVerifierVerdict(first.text);
    if (parsed) {
      return { ...parsed, stopReason: first.stopReason };
    }
  }

  // Fallback on `schema_enforcement_failed`, Bedrock 400 on output_config.format, or unparseable JSON
  const shouldRetryNonStrict =
    first.stopReason === "schema_enforcement_failed" ||
    first.status === 400 ||
    (first.ok && !parseVerifierVerdict(first.text));

  if (shouldRetryNonStrict) {
    const second = await transport({
      systemPrompt: VERIFIER_SYSTEM_PROMPT,
      userPrompt: `${userPrompt}\n\nReturn ONLY a raw JSON object with keys solved_real_intent, missing_or_half_done, handoff_or_theatre_detected, claude_ism_violations.`,
      schema: VERIFIER_JSON_SCHEMA,
      strict: false,
      model,
    });

    if (second.stopReason === "refusal") {
      return failOpenVerdict("refusal");
    }
    if (second.ok) {
      const parsed = parseVerifierVerdict(second.text);
      if (parsed) {
        return { ...parsed, fallbackUsed: true, stopReason: second.stopReason };
      }
    }
    return failOpenVerdict(second.stopReason ?? "verifier_fallback_failed");
  }

  return failOpenVerdict(first.stopReason ?? first.error ?? "verifier_unavailable");
}

export function isVerifierFailure(verdict: VerifierVerdict): boolean {
  if (verdict.fallbackUsed && verdict.solved_real_intent && !verdict.handoff_or_theatre_detected && verdict.missing_or_half_done.length === 0 && verdict.claude_ism_violations.length === 0) {
    return false;
  }
  return (
    !verdict.solved_real_intent ||
    verdict.handoff_or_theatre_detected ||
    verdict.missing_or_half_done.length > 0 ||
    verdict.claude_ism_violations.length > 0
  );
}
