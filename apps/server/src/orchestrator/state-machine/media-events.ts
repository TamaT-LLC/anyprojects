import { CHAT_SCOPE, type DomainEvent, type MediaArtifact } from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import type { DecisionContext } from "./types.js";

export function emitMediaArtifactsRecorded(
  ctx: DecisionContext,
  projectId: string | null,
  repoId: string | null,
  threadId: string,
  artifacts: readonly MediaArtifact[],
  createdAt: number,
  events: DomainEvent[],
): void {
  const eventProjectId = projectId === null ? CHAT_SCOPE : projectId;
  const payloadProjectId = eventProjectId === CHAT_SCOPE ? null : eventProjectId;
  const normalizedArtifacts: MediaArtifact[] = artifacts.map((artifact) => {
    if (artifact.threadId !== threadId) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `MediaArtifact ${artifact.id} threadId ${artifact.threadId} does not match ${threadId}`,
      );
    }
    return artifact.projectId === payloadProjectId
      ? artifact
      : { ...artifact, projectId: payloadProjectId };
  });
  events.push({
    eventId: ctx.nextId(),
    projectId: eventProjectId,
    repoId,
    aggregateKind: "media",
    aggregateId: threadId,
    eventType: "MediaArtifactsRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt,
    payload: {
      projectId: payloadProjectId,
      threadId,
      artifacts: normalizedArtifacts,
    },
  });
}
