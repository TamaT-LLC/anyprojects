import type { TimelineItem, ToolCallItem } from "@anyprojects/contracts";

/**
 * Keep message IDs stable and never subscribe to streaming text. A tool that
 * needs attention, a turn boundary or an unloaded item always splits the group.
 */
export function groupCompletedSteps(
  ids: readonly string[],
  items: Readonly<Record<string, TimelineItem>>,
) {
  const visible: string[] = [];
  const groups = new Map<string, ToolCallItem[]>();
  let first: ToolCallItem | undefined;
  for (const id of ids) {
    const item = items[id];
    if (item?.kind !== "toolCall" || item.status !== "completed") {
      first = undefined;
      visible.push(id);
      continue;
    }
    if (!first || first.threadId !== item.threadId || first.turnId !== item.turnId) {
      first = item;
      visible.push(id);
      continue;
    }
    const group = groups.get(first.id);
    if (group) group.push(item);
    else groups.set(first.id, [first, item]);
  }
  return { visible, groups };
}
