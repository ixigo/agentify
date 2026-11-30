import { recordValueEvent, estimateContextTokens } from "./value-telemetry.js";

// Shared switchboard for the token-saving interventions. Every feature checks
// isTokenSavingEnabled() before acting and reports what it did through
// recordTokenSavings(), so `agentify value` can total the estimated savings
// and eval ablations can toggle each feature in isolation.

export const TOKEN_SAVING_FEATURES = [
  "compactOutput",
  "rereadGuard",
  "searchRedirect",
  "injectionGate",
  "precompactHandoff",
  "delegateResultCap",
];

// Off unless explicitly enabled (they need the opt-in Read|Grep hook).
const OPT_IN_FEATURES = new Set(["rereadGuard", "searchRedirect"]);

function parseEnvOverride(raw) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  const lowered = value.toLowerCase();
  if (["off", "0", "false", "none"].includes(lowered)) return { all: false };
  if (["on", "1", "true", "all"].includes(lowered)) return { all: true };
  return { only: new Set(value.split(",").map((item) => item.trim()).filter(Boolean)) };
}

export function isTokenSavingEnabled(config, feature, env = process.env) {
  const override = parseEnvOverride(env.AGENTIFY_TOKEN_SAVINGS);
  if (override?.all === false) return false;
  if (override?.only) return override.only.has(feature);
  if (override?.all === true) return true;
  const settings = config?.tokenSavings || {};
  if (feature === "delegateResultCap") {
    return Number(settings.delegateResultMaxChars ?? 4000) > 0;
  }
  if (OPT_IN_FEATURES.has(feature)) {
    return settings[feature] === true;
  }
  return settings[feature] !== false;
}

// tokens_before / tokens_after are ~4 chars/token estimates unless the caller
// passes measured values; `estimated` is always recorded so reports never
// present an estimate as a measurement.
export async function recordTokenSavings(root, { feature, sid = null, before = "", after = "", tokensBefore, tokensAfter, estimated = true, detail = undefined }) {
  const tb = Number.isFinite(tokensBefore) ? tokensBefore : estimateContextTokens(before);
  const ta = Number.isFinite(tokensAfter) ? tokensAfter : estimateContextTokens(after);
  try {
    return await recordValueEvent(root, {
      type: "token_savings",
      feature,
      sid,
      tokens_before: tb,
      tokens_after: ta,
      tokens_saved: Math.max(0, tb - ta),
      estimated,
      ...(detail === undefined ? {} : { detail }),
    });
  } catch {
    // Savings telemetry is best-effort and must never break the hook path.
    return null;
  }
}
