import { getGithubPrOneShotWatch } from "@anyprojects/contracts";
import type { CommandQueue } from "./command-queue.js";

/** 起動時は全 Project、MCP では呼び出した Coordinator の Project に限定する。 */
export async function pruneStoppedPrWatches(queue: CommandQueue, projectId?: string) {
  let deletedCount = 0;
  for (const sub of Object.values(queue.getState().subscriptions)) {
    if (
      (projectId !== undefined && sub.projectId !== projectId) ||
      sub.enabled ||
      getGithubPrOneShotWatch(sub.config) === null
    )
      continue;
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
  }
  return deletedCount;
}
