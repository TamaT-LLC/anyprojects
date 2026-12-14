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
  let currentGroup: ToolCallItem[] | undefined;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i] as string;
    const item = items[id];
    if (item?.kind !== "toolCall" || item.status !== "completed") {
      first = undefined;
      currentGroup = undefined;
      visible.push(id);
      continue;
    }
    if (!first || first.threadId !== item.threadId || first.turnId !== item.turnId) {
      first = item;
      currentGroup = undefined;
      visible.push(id);
      continue;
    }
    if (currentGroup) {
      currentGroup.push(item);
    } else {
      currentGroup = [first, item];
      groups.set(first.id, currentGroup);
    }
  }
  return { visible, groups };
}
