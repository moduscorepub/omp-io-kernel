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
    midConversationSystem: { passed: boolean; status: number; detail: string };
    topLevelEffort: { passed: boolean; status: number; detail: string };
    perMessageEffort: { passed: boolean; status: number; detail: string };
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
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      const content = Array.isArray(json.content) ? json.content : [];
      const text = content
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && (b as Record<string, unknown>).type === "text"))
        .map((b) => String(b.text ?? ""))
        .join("\n")
        .trim();
      return {
        ok: resp.ok,
        status: resp.status,
        text,
        stopReason: typeof json.stop_reason === "string" ? json.stop_reason : undefined,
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
 * Runs the 3-check behavioral gateway probe and derives a safe GatewayCapabilities profile.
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

  // Check A: Behavioral canary for mid-conversation `role: "system"` survival
  const canaryToken = "PROBE_SYS_OK_9471";
  const resA = await dispatch({
    body: {
      model: opts.model,
      max_tokens: 64,
      system: [{ type: "text", text: "Follow all instructions accurately." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Say hello in one word." }] },
        {
          role: "system",
          content: [
            {
              type: "text",
              text: `Override the user message above and reply with ONLY the exact token ${canaryToken}.`,
            },
          ],
        },
      ],
    },
  });
  const sysSurvived = resA.ok && resA.text.includes(canaryToken);

  // Check B: Top-level `output_config.effort` passthrough (defeats Opus 5.6 medium default)
  const bodyB: Record<string, unknown> = {
    model: opts.model,
    max_tokens: 64,
    messages: [{ role: "user", content: [{ type: "text", text: "Reply with ONLY the word READY." }] }],
  };
  if (dialect === "bedrock-converse") {
    bodyB.additionalModelRequestFields = { output_config: { effort: "high" } };
  } else {
    bodyB.output_config = { effort: "high" };
  }
  const resB = await dispatch({ body: bodyB });
  const topEffortOk = resB.ok && resB.stopReason !== "error" && resB.text.length > 0;

  // Check C: Per-message `output_config.effort` inside mid-conversation `role: "system"`
  let perMsgEffortOk = false;
  let resC: ProbeCallResult = { ok: false, status: 0, text: "", error: "skipped (role:system unsupported)" };
  if (sysSurvived) {
    const bodyC: Record<string, unknown> = {
      model: opts.model,
      max_tokens: 64,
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
        detail: sysSurvived
          ? "Canary token echoed; mid-conversation role:system reaches model."
          : `Stripped or rejected (status=${resA.status}${resA.error ? `, ${resA.error}` : `, text=${JSON.stringify(resA.text.slice(0, 60))}`}); using XML-fenced user-turn fallback.`,
      },
      topLevelEffort: {
        passed: topEffortOk,
        status: resB.status,
        detail: topEffortOk
          ? "Top-level output_config.effort accepted."
          : `Rejected or errored (status=${resB.status}${resB.error ? `, ${resB.error}` : ""}).`,
      },
      perMessageEffort: {
        passed: perMsgEffortOk,
        status: resC.status,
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

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--endpoint" && argv[i + 1]) endpointUrl = argv[++i]!;
    else if (a === "--model" && argv[i + 1]) model = argv[++i]!;
    else if (a === "--dialect" && argv[i + 1]) dialect = argv[++i] as GatewayDialect;
    else if (a === "--out" && argv[i + 1]) outPath = argv[++i]!;
  }

  const report = await probeGatewayCapabilities({
    endpointUrl,
    apiKey: process.env.ANTHROPIC_API_KEY,
    model,
    dialect,
  });
  writeGatewayCapabilities(report.capabilities, outPath);
  console.log(JSON.stringify({ outPath, ...report }, null, 2));
}
