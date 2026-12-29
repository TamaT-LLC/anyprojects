import { getGithubPrOneShotWatch, isHidden } from "@anyprojects/contracts";
import type { CommandQueue } from "./command-queue.js";

/** 起動時はアクティブな全 Project、MCP では呼び出した Coordinator の Project に限定する。 */
export async function pruneStoppedPrWatches(queue: CommandQueue, projectId?: string) {
  let deletedCount = 0;
  for (const sub of Object.values(queue.getState().subscriptions)) {
    const project = queue.getState().projects[sub.projectId];
    if (
      !project ||
      isHidden(project) ||
      (projectId !== undefined && sub.projectId !== projectId) ||
      sub.enabled
    )
      continue;
    try {
      if (getGithubPrOneShotWatch(sub.config) === null) continue;
      const result = await queue.enqueue({
        source: "external",
        command: {
          type: "DeleteSubscription",
          projectId: sub.projectId,
          subscriptionId: sub.id,
          onlyStoppedPrWatch: true,
        },
      });
      if (result.events.some((event) => event.eventType === "SubscriptionDeleted")) deletedCount++;
    } catch {
      // 一覧取得後に Project が非表示になるなど、個別の拒否で起動や後続の整理を止めない。
    }
  }
  return deletedCount;
}
