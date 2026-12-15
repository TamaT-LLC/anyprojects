import type { ThreadStatus } from "@anyprojects/contracts";

export function chatMoveBlockedReason(status: ThreadStatus | undefined) {
  if (status === "running" || status === "queued")
    return "Wait for this chat to finish before moving it.";
  if (status === "awaiting_permission") return "Resolve pending requests before moving this chat.";
  return undefined;
}

export interface MovableChat {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly revision?: number;
}

export function chatDraftKey(projectId: string) {
  return `@draft/${projectId}`;
}
