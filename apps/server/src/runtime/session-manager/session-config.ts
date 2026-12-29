import { AcpEngineError, type AcpSessionClient } from "@anyprojects/acp-adapters";
import { resolvedModel } from "../model-catalog.js";
import type { EngineCaps } from "./contracts.js";
import type { SessionHandle } from "./types.js";

// ACP の null は「設定を送らない」。強度だけを指定した場合は既存モデルを維持し、
// 明示済みの強度、または両方を既定に戻す場合だけ新しいセッションを使う。
export function resetsRuntimeOverrides(
  session: Pick<SessionHandle, "model" | "effort">,
  model: string | null,
  effort: string | null,
) {
  return effort === null && (session.effort !== null || (model === null && session.model !== null));
}

export async function applyInitialSessionConfig(
  client: Pick<AcpSessionClient, "resolveFallbackModelIfUnselected" | "setModelAndEffort">,
  mode: EngineCaps["modelSwitch"],
  desiredModel: string | null,
  effort: string | null,
  timeoutMs: number,
  previousModel: string | null = null,
) {
  if (mode === "spawn-arg") return { model: desiredModel, effort, automaticDefault: null };
  const model =
    mode === "runtime" ? (desiredModel ?? client.resolveFallbackModelIfUnselected()) : null;
  if (mode !== "runtime" || (!model && !effort))
    return { model: previousModel, effort: null, automaticDefault: null };
  const result = await client
    .setModelAndEffort({ model, effort, timeoutMs })
    .catch(() => ({ applied: false, requiresRespawn: false }));
  const applied = resolveAppliedRuntimeConfig(result, model, effort, null, null);
  return {
    ...applied,
    model: applied.model ?? previousModel,
    automaticDefault: desiredModel === null ? resolvedModel(applied.model) : null,
  };
}

export function resolveAppliedRuntimeConfig(
  switchRes: {
    readonly applied: boolean;
    readonly requiresRespawn: boolean;
    readonly appliedModel?: boolean;
    readonly appliedEffort?: boolean;
  },
  desiredModel: string | null,
  desiredEffort: string | null,
  fallbackModel: string | null,
  fallbackEffort: string | null,
): { readonly model: string | null; readonly effort: string | null } {
  const canInferFromApplied = switchRes.applied && !switchRes.requiresRespawn;
  const modelApplied =
    desiredModel === null
      ? false
      : switchRes.appliedModel === true ||
        (canInferFromApplied && switchRes.appliedModel !== false);
  const effortApplied =
    desiredEffort === null
      ? false
      : switchRes.appliedEffort === true ||
        (canInferFromApplied && switchRes.appliedEffort !== false);
  return {
    model: modelApplied ? desiredModel : fallbackModel,
    effort: effortApplied ? desiredEffort : fallbackEffort,
  };
}

export function binaryStartupFailure(error: unknown, initializing: boolean, stderr?: string) {
  if (
    !(error instanceof Error) ||
    /AuthExpired|QuotaExceeded|TurnCancelled|AbortError|TimeoutError/i.test(error.name)
  )
    return false;
  const detail =
    error instanceof AcpEngineError
      ? [error.message, stderr ?? error.stderr, JSON.stringify(error.rpcData)].join("\n")
      : error.message;
  if (
    /auth|log[ -]?(?:in|ged in)|sign[ -]?(?:in|ed in)|credentials|quota|rate.?limit|\b(?:401|403|429)\b|network|api[ _-]?(error|key)|fetch failed|socket hang up|connection (?:refused|reset)|\bHTTP(S)?\b|cancel|abort|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|EHOST|ENET|TLS|certificate/i.test(
      detail,
    )
  )
    return false;
  if (
    /OUTDATED_CLI|is too old to read MCP|CLAUDE_CODE_EXECUTABLE.*is too old|unknown option '--initialize-fields|minimum CLI version|spawn\b.*\b(?:ENOENT|EACCES)\b/i.test(
      detail,
    )
  )
    return true;
  // Claude のネイティブ CLI は JS アダプターの initialize 後、session/new で起動する。
  if (
    /Transport closed before it connected|Query closed before (?:initialize was sent|response received)|^Stream closed$/im.test(
      detail,
    )
  )
    return true;
  if (
    /ACP subprocess exited unexpectedly|(?:claude(?: code| cli)?|codex|native)(?: process)? (?:crashed|exited (?:unexpectedly|with (?:code [1-9]\d*|signal))|terminated by signal)|(?:ACP|JSON-RPC|protocol|stdio) (?:connection |stream )?(?:closed|disconnected|ended)|invalid (?:ACP initialize|JSON-RPC)|unsupported protocol version|oversized stdout line/i.test(
      detail,
    )
  )
    return true;
  return (
    initializing &&
    error instanceof AcpEngineError &&
    (error.rpcCode === -32601 || error.rpcCode === -32600 || error.rpcCode === -32700)
  );
}
