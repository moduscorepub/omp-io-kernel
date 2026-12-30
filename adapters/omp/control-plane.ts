/**
 * Anthropic 2026 Control Plane & Enterprise Gateway Adapter (`adapters/omp/control-plane.ts`).
 *
 * Manages:
 * - Gateway capability profiles (`gateway-caps.json`) produced by `probe-gateway.ts`.
 * - Mid-conversation `role: "system"` steering with automatic XML-fenced user-turn fallback
 *   when an enterprise gateway silently strips `role: "system"` messages.
 * - Adaptive per-message `output_config.effort` (direct API `mid-conversation-output-config-2026-07-01`
 *   or Bedrock `per-message-effort-2026-07-01`) vs fixed session-level `output_config.effort`
 *   (defeating Opus 5.6's silent `medium` default without mutating top-level effort mid-session).
 * - Opus 5.6 / Sonnet 5.6 history immutability guard & `stop_reason` resilience
 *   (`"schema_enforcement_failed"`, `"refusal"`, `"aborted"`, `"error"`).
 *
 * Zero external runtime dependencies.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type GatewayDialect =
  | "direct"
  | "bedrock-invoke"
  | "bedrock-converse"
  | "gateway-fallback";

export interface GatewayCapabilities {
  schemaVersion: 1;
  probedAt: string;
  endpoint: string;
  dialect: GatewayDialect;
  /** True only when behavioral canary proved mid-conversation `role: "system"` survives the gateway. */
  supportsMidConversationSystem: boolean;
  /** True when top-level `output_config.effort` is accepted without 400/error. */
  supportsTopLevelEffort: boolean;
  /** True only when per-message `output_config.effort` inside a mid-conversation system message is accepted. */
  supportsPerMessageEffort: boolean;
  /** Fixed session-level effort used whenever per-message effort is unavailable (never mutated mid-session). */
  fixedSessionEffort: EffortLevel;
  /** Beta flag name for per-message effort when enabled. */
  perMessageEffortBeta: string;
}

export const DEFAULT_GATEWAY_CAPS: GatewayCapabilities = {
  schemaVersion: 1,
  probedAt: "unprobed-safe-default",
  endpoint: "default",
  dialect: "gateway-fallback",
  // Fail-safe defaults: never emit mid-turn role:"system" or per-message effort until probed or enabled!
  supportsMidConversationSystem: false,
  supportsTopLevelEffort: false,
  supportsPerMessageEffort: false,
  fixedSessionEffort: "high",
  perMessageEffortBeta: "mid-conversation-output-config-2026-07-01",
};

export const DEFAULT_GATEWAY_CAPS_PATH = path.join(
  process.env.OMP_AGENT_DIR || path.join(os.homedir(), ".omp", "agent"),
  "io-kernel-gateway-caps.json",
);

export function loadGatewayCapabilities(
  capsPath: string = process.env.OMP_IO_KERNEL_GATEWAY_CAPS ?? DEFAULT_GATEWAY_CAPS_PATH,
): GatewayCapabilities {
  try {
    if (capsPath && fs.existsSync(capsPath)) {
      const parsed = JSON.parse(fs.readFileSync(capsPath, "utf8")) as Partial<GatewayCapabilities>;
      return {
        ...DEFAULT_GATEWAY_CAPS,
        ...parsed,
        schemaVersion: 1,
      };
    }
  } catch {
    // Fall back safely on missing/corrupt file
  }
  return { ...DEFAULT_GATEWAY_CAPS };
}

/**
 * Opus 5.6 and Sonnet 5.6 keep thinking always-on and enforce byte-level immutability
 * on prior assistant history (HTTP 400 "bound to a different conversation" if edited).
 */
export function isImmutableHistoryModel(modelId: string | undefined | null): boolean {
  const m = (modelId ?? "").toLowerCase();
  if (!m) return true; // Fail safe: assume immutable when unknown
  return /(?:opus|sonnet|fable|mythos)[-_.]?5(?:[-_.]?[56])?/.test(m) || m.includes("claude-5");
}

/**
 * Returns true if an assistant message contains thinking / redacted_thinking blocks
 * that must never be edited or deleted in committed conversation history.
 */
export function messageHasThinkingBlocks(message: Record<string, unknown> | undefined | null): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b) => {
    if (!b || typeof b !== "object") return false;
    const t = (b as Record<string, unknown>).type;
    return t === "thinking" || t === "redacted_thinking";
  });
}

export type StopReasonClass =
  | "ok"
  | "aborted"
  | "error"
  | "refusal"
  | "schema_enforcement_failed";

/**
 * Classifies Anthropic / Bedrock / OMP stop reasons so strict-output failures
 * (`schema_enforcement_failed`), `refusal`, `aborted`, and `error` never crash
 * or stall the extension or trigger runaway bounce loops.
 */
export function classifyStopReason(msg: Record<string, unknown> | undefined | null): StopReasonClass {
  if (!msg) return "ok";
  const raw = String(msg.stopReason ?? msg.stop_reason ?? "").toLowerCase();
  if (raw === "schema_enforcement_failed") return "schema_enforcement_failed";
  if (raw === "refusal") return "refusal";
  if (raw === "aborted") return "aborted";
  if (raw === "error") return "error";

  // Check Bedrock / gateway embedded error fields
  if (typeof msg.errorStatus === "number" && msg.errorStatus >= 400) return "error";
  if (typeof msg.errorMessage === "string" && msg.errorMessage.length > 0) {
    if (/schema_enforcement_failed/i.test(msg.errorMessage)) return "schema_enforcement_failed";
    if (/\brefusal\b/i.test(msg.errorMessage)) return "refusal";
    return "error";
  }

  return "ok";
}

export interface ControlPlaneApplyParams {
  payload: Record<string, unknown>;
  caps: GatewayCapabilities;
  /** Optional ephemeral steering text (workspace snapshot, goal anchor, or escalation directive). */
  steeringText?: string;
  /** Desired phase effort ("high"/"xhigh" on recon/failure recovery, "low" on rewrite bounce). */
  phaseEffort?: EffortLevel;
}

/**
 * Formats steering text inside an XML-fenced user-turn suffix when an enterprise gateway
 * strips mid-conversation `role: "system"` messages.
 */
export function formatGatewaySafeSteering(steeringText: string): string {
  return `<harness_steering>\n${steeringText.trim()}\n</harness_steering>`;
}

/**
 * Applies Anthropic 2026 control-plane fields onto an already-patched Anthropic wire payload
 * WITHOUT breaking Zone 1 caching or violating Bedrock constraints:
 *
 * 1. Top-level `output_config.effort`: applied ONLY when `caps.supportsTopLevelEffort &&
 *    !caps.supportsPerMessageEffort`, held strictly constant at `caps.fixedSessionEffort`
 *    (never mutated mid-session, preventing prompt-cache invalidation).
 * 2. Mid-conversation `role: "system"`: appended strictly at the tail (AFTER `BP_STABLE`)
 *    ONLY when `caps.supportsMidConversationSystem === true`, attaching per-message
 *    `output_config.effort` only when `caps.supportsPerMessageEffort === true`.
 *    (When `supportsMidConversationSystem === false`, callers inject `formatGatewaySafeSteering`
 *    inside Zone 4 via `patchProviderPayload`, leaving `messages` schema strictly user/assistant.)
 */
export function applyAnthropicControlPlane(
  params: ControlPlaneApplyParams,
): { payload: Record<string, unknown>; usedMidConversationSystem: boolean; appliedEffort: EffortLevel | null } {
  const { caps, steeringText, phaseEffort } = params;
  const next: Record<string, unknown> = { ...params.payload };
  let appliedEffort: EffortLevel | null = null;
  let usedMidConversationSystem = false;

  // 1. Fixed session-level effort (defeats Opus 5.6 medium default without mid-session mutation)
  if (caps.supportsTopLevelEffort && !caps.supportsPerMessageEffort) {
    const existingOutputCfg =
      next.output_config && typeof next.output_config === "object"
        ? { ...(next.output_config as Record<string, unknown>) }
        : {};
    if (!existingOutputCfg.effort) {
      if (caps.dialect === "bedrock-converse") {
        const existingAdditional =
          next.additionalModelRequestFields && typeof next.additionalModelRequestFields === "object"
            ? { ...(next.additionalModelRequestFields as Record<string, unknown>) }
            : {};
        const additionalOut =
          existingAdditional.output_config && typeof existingAdditional.output_config === "object"
            ? { ...(existingAdditional.output_config as Record<string, unknown>) }
            : {};
        if (!additionalOut.effort) {
          additionalOut.effort = caps.fixedSessionEffort;
          existingAdditional.output_config = additionalOut;
          next.additionalModelRequestFields = existingAdditional;
          appliedEffort = caps.fixedSessionEffort;
        }
      } else {
        existingOutputCfg.effort = caps.fixedSessionEffort;
        next.output_config = existingOutputCfg;
        appliedEffort = caps.fixedSessionEffort;
      }
    }
  }

  // 2. Mid-conversation role:"system" (strictly after BP_STABLE so Zone 3 cache stays warm)
  if (
    caps.supportsMidConversationSystem &&
    Array.isArray(next.messages) &&
    (steeringText || (caps.supportsPerMessageEffort && phaseEffort))
  ) {
    const sysMsg: Record<string, unknown> = {
      role: "system",
      content: [
        {
          type: "text",
          text: steeringText?.trim() || "Apply active phase effort.",
        },
      ],
    };

    if (caps.supportsPerMessageEffort && phaseEffort) {
      sysMsg.output_config = { effort: phaseEffort };
      appliedEffort = phaseEffort;
      // For bedrock-invoke dialect, attach beta inside JSON body `anthropic_beta`
      if (caps.dialect === "bedrock-invoke" && caps.perMessageEffortBeta) {
        const betas = Array.isArray(next.anthropic_beta)
          ? [...(next.anthropic_beta as string[])]
          : [];
        if (!betas.includes(caps.perMessageEffortBeta)) {
          betas.push(caps.perMessageEffortBeta);
        }
        next.anthropic_beta = betas;
      }
    }

    next.messages = [...next.messages, sysMsg];
    usedMidConversationSystem = true;
  }

  return { payload: next, usedMidConversationSystem, appliedEffort };
}
