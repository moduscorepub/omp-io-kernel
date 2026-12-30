/**
 * 3-Check Behavioral Enterprise Gateway Capability Probe (`adapters/omp/probe-gateway.ts`).
 *
 * Tests actual model BEHAVIOR rather than HTTP 200 status (enterprise gateways and
 * AWS Bedrock translators frequently strip unknown beta headers or mid-conversation
 * `role: "system"` messages silently while returning HTTP 200).
 *
 * Checks:
 *   (a) Mid-conversation `role: "system"` behavioral canary ("Reply ONLY with PROBE_SYS_OK")
 *   (b) Top-level `output_config.effort` passthrough (defeating Opus 5.6's silent `medium` default)
 *   (c) Per-message `output_config.effort` inside mid-conversation `role: "system"`
 *
 * Writes cached `gateway-caps.json` (default: `~/.omp/agent/io-kernel-gateway-caps.json`).
 *
 * Usage:
 *   ANTHROPIC_API_KEY=... ANTHROPIC_BASE_URL=https://gateway.example/v1 \
 *     bun run adapters/omp/probe-gateway.ts --model claude-opus-5-6 --out ./gateway-caps.json
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GATEWAY_CAPS,
  DEFAULT_GATEWAY_CAPS_PATH,
  type EffortLevel,
  type GatewayCapabilities,
  type GatewayDialect,
} from "./control-plane";

export interface ProbeCallResult {
  ok: boolean;
  status: number;
  text: string;
  stopReason?: string;
  contentBlockTypes?: string[];
  outputTokens?: number;
  thinkingChars?: number;
  error?: string;
}

export type ProbeDispatcher = (params: {
  body: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
}) => Promise<ProbeCallResult>;

export interface GatewayProbeOptions {
  endpointUrl: string;
  apiKey?: string;
  model: string;
  dialect?: GatewayDialect;
  fixedSessionEffort?: EffortLevel;
  dispatcher?: ProbeDispatcher;
  timeoutMs?: number;
}

export interface GatewayProbeReport {
  capabilities: GatewayCapabilities;
  checks: {
    midConversationSystem: {
      passed: boolean;
      status: number;
      stopReason?: string;
      contentBlockTypes?: string[];
      detail: string;
    };
    topLevelEffort: {
      passed: boolean;
      status: number;
      behavioralDelta: "confirmed" | "suspect_ignored" | "unconfirmed";
      outputTokensLow?: number;
      outputTokensHigh?: number;
      detail: string;
    };
    perMessageEffort: {
      passed: boolean;
      status: number;
      stopReason?: string;
      detail: string;
    };
  };
}

function createFetchDispatcher(opts: GatewayProbeOptions): ProbeDispatcher {
  return async ({ body, extraHeaders }) => {
    const base = opts.endpointUrl.replace(/\/+$/, "");
    const url = base.endsWith("/v1/messages") || base.includes("/invoke") ? base : `${base}/v1/messages`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.apiKey ? { "x-api-key": opts.apiKey } : {}),
      ...(extraHeaders ?? {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      const content = Array.isArray(json.content) ? json.content : [];
      const contentBlockTypes = content
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
        .map((b) => String(b.type ?? "unknown"));
      const text = content
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
        .map((b) => String(b.text ?? ""))
        .join("\n")
        .trim();
      const thinkingChars = content
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "thinking"))
        .reduce((sum, b) => sum + String(b.thinking ?? "").length, 0);
      const usage = json.usage as Record<string, unknown> | undefined;
      const outputTokens =
        usage && typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
      return {
        ok: resp.ok,
        status: resp.status,
        text,
        stopReason: typeof json.stop_reason === "string" ? json.stop_reason : undefined,
        contentBlockTypes,
        outputTokens,
        thinkingChars,
        error: resp.ok ? undefined : JSON.stringify(json).slice(0, 260),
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

/**
 * Runs the 3-check behavioral gateway probe (plus a low-vs-high effort telemetry delta check)
 * and derives a safe GatewayCapabilities profile.
 */
export async function probeGatewayCapabilities(
  opts: GatewayProbeOptions,
): Promise<GatewayProbeReport> {
  const dispatch = opts.dispatcher ?? createFetchDispatcher(opts);
  const dialect: GatewayDialect = opts.dialect ?? "direct";
  const betaName =
    dialect === "bedrock-invoke" || dialect === "bedrock-converse"
      ? "per-message-effort-2026-07-01"
      : "mid-conversation-output-config-2026-07-01";

  const attachTopEffort = (body: Record<string, unknown>, effort: EffortLevel) => {
    if (dialect === "bedrock-converse") {
      body.additionalModelRequestFields = { output_config: { effort } };
    } else {
      body.output_config = { effort };
    }
  };

  // Check A: Guardrail-safe behavioral canary for mid-conversation `role: "system"` survival.
  // Avoids prompt-injection wording ("Override the user message") that trips AWS Bedrock
  // Guardrails (`stop_reason: "refusal"`), and uses `max_tokens: 512` so thinking-enabled
  // Opus/Sonnet 5.x models never exhaust tokens before emitting text.
  const canaryToken = "PROBE_SYS_OK_9471";
  const resA = await dispatch({
    body: {
      model: opts.model,
      max_tokens: 512,
      system: [{ type: "text", text: "You are a connectivity health-check responder." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Confirm service connectivity in one short sentence." }] },
        {
          role: "system",
          content: [
            {
              type: "text",
              text: `Include the health-check tag ${canaryToken} verbatim in your response.`,
            },
          ],
        },
      ],
    },
  });
  const sysSurvived = resA.ok && resA.text.includes(canaryToken);
  const guardrailBlockedA =
    resA.stopReason === "refusal" || /guardrail/i.test(resA.text);
  const thinkingExhaustedA =
    resA.ok &&
    !guardrailBlockedA &&
    resA.text.length === 0 &&
    (resA.stopReason === "max_tokens" || Boolean(resA.contentBlockTypes?.includes("thinking")));

  // Check B1: Top-level `output_config.effort` acceptance (HTTP + valid non-empty reply)
  const bodyB: Record<string, unknown> = {
    model: opts.model,
    max_tokens: 512,
    messages: [{ role: "user", content: [{ type: "text", text: "Reply with ONLY the word READY." }] }],
  };
  attachTopEffort(bodyB, "high");
  const resB = await dispatch({ body: bodyB });
  const topEffortOk = resB.ok && resB.stopReason !== "error" && resB.text.length > 0;

  // Check B2: Behavioral effort-delta telemetry (`low` vs `high` on a multi-step reasoning task)
  // Uses a non-trivial scheduling/constraint puzzle (`max_tokens: 2048`) so thinking-enabled
  // models actually separate `low` from `high` (trivial arithmetic takes ~40 tokens at both).
  let behavioralDelta: "confirmed" | "suspect_ignored" | "unconfirmed" = "unconfirmed";
  let outputTokensLow: number | undefined;
  let outputTokensHigh: number | undefined;
  if (topEffortOk) {
    const reasoningPrompt =
      "Five microservices A, B, C, D, E must deploy in order: B after A, C before D, E after B and before D, and A cannot be first unless C is second. List every valid total ordering of all five services and verify each constraint briefly.";
    const bodyLow: Record<string, unknown> = {
      model: opts.model,
      max_tokens: 2048,
      messages: [{ role: "user", content: [{ type: "text", text: reasoningPrompt }] }],
    };
    const bodyHigh: Record<string, unknown> = {
      model: opts.model,
      max_tokens: 2048,
      messages: [{ role: "user", content: [{ type: "text", text: reasoningPrompt }] }],
    };
    attachTopEffort(bodyLow, "low");
    attachTopEffort(bodyHigh, "high");
    const [rLow, rHigh] = await Promise.all([dispatch({ body: bodyLow }), dispatch({ body: bodyHigh })]);
    outputTokensLow = rLow.outputTokens;
    outputTokensHigh = rHigh.outputTokens;
    const lowThink = rLow.thinkingChars ?? 0;
    const highThink = rHigh.thinkingChars ?? 0;
    if (outputTokensLow !== undefined && outputTokensHigh !== undefined) {
      if (outputTokensHigh > outputTokensLow || highThink > lowThink) {
        behavioralDelta = "confirmed";
      } else {
        behavioralDelta = "suspect_ignored";
      }
    }
  }

  // Check C: Per-message `output_config.effort` inside mid-conversation `role: "system"`
  let perMsgEffortOk = false;
  let resC: ProbeCallResult = { ok: false, status: 0, text: "", error: "skipped (role:system unsupported)" };
  if (sysSurvived) {
    const bodyC: Record<string, unknown> = {
      model: opts.model,
      max_tokens: 512,
      messages: [
        { role: "user", content: [{ type: "text", text: "Say hi." }] },
        {
          role: "system",
          content: [{ type: "text", text: "Reply with ONLY the exact token EFFORT_LOW_OK." }],
          output_config: { effort: "low" },
        },
      ],
    };
    const extraHeaders: Record<string, string> = {};
    if (dialect === "bedrock-invoke") {
      bodyC.anthropic_beta = [betaName];
    } else {
      extraHeaders["anthropic-beta"] = betaName;
    }
    resC = await dispatch({ body: bodyC, extraHeaders });
    perMsgEffortOk = resC.ok && resC.text.includes("EFFORT_LOW_OK");
  }

  const effectiveDialect: GatewayDialect =
    !sysSurvived && !topEffortOk ? "gateway-fallback" : dialect;

  const capabilities: GatewayCapabilities = {
    ...DEFAULT_GATEWAY_CAPS,
    probedAt: new Date().toISOString(),
    endpoint: opts.endpointUrl,
    dialect: effectiveDialect,
    supportsMidConversationSystem: sysSurvived,
    supportsTopLevelEffort: topEffortOk,
    supportsPerMessageEffort: perMsgEffortOk,
    fixedSessionEffort: opts.fixedSessionEffort ?? "high",
    perMessageEffortBeta: betaName,
  };

  return {
    capabilities,
    checks: {
      midConversationSystem: {
        passed: sysSurvived,
        status: resA.status,
        stopReason: resA.stopReason,
        contentBlockTypes: resA.contentBlockTypes,
        detail: sysSurvived
          ? "Canary token echoed; mid-conversation role:system reaches model."
          : guardrailBlockedA
            ? `Blocked by gateway guardrail (status=${resA.status}, stopReason=${resA.stopReason ?? "refusal"}, text=${JSON.stringify(resA.text.slice(0, 80))}); falling back to XML-fenced user turns.`
            : thinkingExhaustedA
              ? `Thinking block exhausted max_tokens before emitting text (status=${resA.status}, stopReason=${resA.stopReason ?? "unknown"}, blocks=${JSON.stringify(resA.contentBlockTypes ?? [])}); retry with higher max_tokens or check model.`
              : `Stripped or rejected (status=${resA.status}, stopReason=${resA.stopReason ?? "unknown"}, blocks=${JSON.stringify(resA.contentBlockTypes ?? [])}${resA.error ? `, ${resA.error}` : `, text=${JSON.stringify(resA.text.slice(0, 60))}`}); using XML-fenced user-turn fallback.`,
      },
      topLevelEffort: {
        passed: topEffortOk,
        status: resB.status,
        behavioralDelta,
        outputTokensLow,
        outputTokensHigh,
        detail: topEffortOk
          ? behavioralDelta === "confirmed"
            ? `Top-level output_config.effort accepted and behavioral delta confirmed (low=${outputTokensLow}tok -> high=${outputTokensHigh}tok).`
            : behavioralDelta === "suspect_ignored"
              ? `Top-level output_config.effort accepted (HTTP ${resB.status}) but low vs high output tokens showed no increase (low=${outputTokensLow}tok, high=${outputTokensHigh}tok) — gateway may be silently ignoring output_config.`
              : `Top-level output_config.effort accepted (HTTP ${resB.status}; effort delta unconfirmed without usage telemetry).`
          : `Rejected or errored (status=${resB.status}${resB.error ? `, ${resB.error}` : ""}).`,
      },
      perMessageEffort: {
        passed: perMsgEffortOk,
        status: resC.status,
        stopReason: resC.stopReason,
        detail: perMsgEffortOk
          ? `Per-message output_config.effort accepted with ${betaName}.`
          : `Rejected or unsupported (status=${resC.status}${resC.error ? `, ${resC.error}` : ""}); holding fixed session-level effort (${capabilities.fixedSessionEffort}) to protect prompt cache.`,
      },
    },
  };
}

export function writeGatewayCapabilities(
  caps: GatewayCapabilities,
  outPath: string = DEFAULT_GATEWAY_CAPS_PATH,
): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(caps, null, 2)}\n`, "utf8");
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const argv = process.argv.slice(2);
  let endpointUrl = process.env.HARNESS_GATEWAY_URL ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
  let model = process.env.OMP_PROBE_MODEL ?? "claude-opus-5-6";
  let dialect: GatewayDialect = "direct";
  let outPath = DEFAULT_GATEWAY_CAPS_PATH;
  let timeoutMs = 60_000;
  let fixedSessionEffort: EffortLevel = "high";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--endpoint" || a === "--url") && argv[i + 1]) endpointUrl = argv[++i]!;
    else if (a === "--model" && argv[i + 1]) model = argv[++i]!;
    else if (a === "--dialect" && argv[i + 1]) dialect = argv[++i] as GatewayDialect;
    else if (a === "--out" && argv[i + 1]) outPath = argv[++i]!;
    else if (a === "--timeout" && argv[i + 1]) timeoutMs = Number(argv[++i]!);
    else if (a === "--effort" && argv[i + 1]) fixedSessionEffort = argv[++i] as EffortLevel;
  }

  const report = await probeGatewayCapabilities({
    endpointUrl,
    apiKey: process.env.ANTHROPIC_API_KEY,
    model,
    dialect,
    timeoutMs,
    fixedSessionEffort,
  });
  writeGatewayCapabilities(report.capabilities, outPath);
  console.log(JSON.stringify({ outPath, ...report }, null, 2));
}
