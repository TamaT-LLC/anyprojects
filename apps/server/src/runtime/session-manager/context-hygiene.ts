import type { SharedContextPromptSummary } from "../../db/main-db.js";
import { contextHygiene, type Thread, type TrustLevel, type TurnTriggerKind } from "./contracts.js";

export function buildContextHygieneHint(
  thread: Pick<Thread, "role" | "readOnly" | "projectId">,
  currentTurn: { triggerKind: TurnTriggerKind; trustLevel: TrustLevel } | undefined,
  sharedContext: SharedContextPromptSummary,
  lastHintVersion: number | null,
  inboxSummaryLines: readonly string[],
  effectiveTrust: TrustLevel,
  threads: readonly Pick<Thread, "projectId" | "role" | "status">[],
) {
  const hygiene = contextHygiene(sharedContext.entries);
  return hygiene.recommended &&
    thread.role === "coordinator" &&
    !thread.readOnly &&
    currentTurn?.triggerKind === "user" &&
    currentTurn.trustLevel === "trusted" &&
    lastHintVersion !== sharedContext.version &&
    !sharedContext.hasPendingCuration &&
    !inboxSummaryLines.length &&
    effectiveTrust === "trusted" &&
    !threads.some(
      (t) =>
        t.projectId === thread.projectId &&
        t.role === "worker" &&
        ["running", "blocked", "needs_input", "awaiting_permission"].includes(t.status),
    )
    ? `[Context Hygiene Hint] Shared Context has ${hygiene.count} active decisions (${hygiene.chars} chars; architecture sections: ${sharedContext.architectureSections}). When convenient after answering the user, consider calling read_shared_context and curate_shared_context to distill durable invariants into architecture and retire shipped task specs.`
    : null;
}

export function uncachedTurnTokens(
  rows: readonly {
    uncachedInputTokens?: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
  }[],
) {
  return rows.reduce(
    (sum, row) =>
      sum +
      (row.uncachedInputTokens ?? Math.max(0, (row.inputTokens ?? 0) - (row.cachedTokens ?? 0))) +
      (row.outputTokens ?? 0),
    0,
  );
}
