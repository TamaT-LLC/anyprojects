import type { ThreadStatus } from "@anyprojects/contracts";
import { t as tr } from "../i18n/index.js";

export function chatMoveBlockedReason(status: ThreadStatus | undefined) {
  if (status === "running" || status === "queued")
    return tr("Wait for this chat to finish before moving it.");
  if (status === "awaiting_permission")
    return tr("Resolve pending requests before moving this chat.");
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
