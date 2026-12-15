import { Folder, type IconNode, Inbox, ListChecks, MessageSquare, Server } from "lucide";
import { createMemo, For, Show } from "solid-js";
import { Icon } from "./Icon.js";

export type MobileNavTab = "chat" | "projects" | "inbox" | "work" | "hosts";

export interface MobileNavItem {
  readonly id: MobileNavTab;
  readonly label: string;
  readonly badgeCount?: number | undefined;
  readonly disabled?: boolean | undefined;
}

export interface MobileBottomNavProps {
  readonly activeTab: MobileNavTab;
  readonly attentionCount: number;
  readonly showHostsTab?: boolean | undefined;
  readonly workDisabled?: boolean | undefined;
  readonly onSelectTab: (tab: MobileNavTab) => void;
}

const MOBILE_TAB_ICONS: Readonly<Record<MobileNavTab, IconNode>> = {
  chat: MessageSquare,
  projects: Folder,
  inbox: Inbox,
  work: ListChecks,
  hosts: Server,
};

/**
 * Formats a pending attention count for compact mobile bottom-tab badges.
 */
export function formatAttentionBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) {
    return "0";
  }
  const normalized = Math.floor(count);
  return normalized > 99 ? "99+" : String(normalized);
}

/**
 * Computes the ordered mobile bottom navigation tabs based on attention state and shell mode.
 */
export function buildMobileNavItems(input: {
  readonly attentionCount: number;
  readonly showHostsTab: boolean;
  readonly workDisabled?: boolean;
}): readonly MobileNavItem[] {
  const normalizedAttention =
    Number.isFinite(input.attentionCount) && input.attentionCount > 0
      ? Math.floor(input.attentionCount)
      : 0;
  const items: MobileNavItem[] = [
    { id: "chat", label: "Chat" },
    { id: "projects", label: "Projects" },
    {
      id: "inbox",
      label: "Inbox",
      ...(normalizedAttention > 0 ? { badgeCount: normalizedAttention } : {}),
    },
    { id: "work", label: "Work", ...(input.workDisabled ? { disabled: true } : {}) },
  ];
  if (input.showHostsTab) {
    items.push({ id: "hosts", label: "Hosts" });
  }
  return items;
}

/**
 * Compact mobile bottom navigation bar (`<nav>`, never `<aside>`).
 */
export function MobileBottomNav(props: MobileBottomNavProps) {
  const items = createMemo(() =>
    buildMobileNavItems({
      attentionCount: props.attentionCount,
      showHostsTab: props.showHostsTab === true,
      workDisabled: props.workDisabled === true,
    }),
  );

  return (
    <nav aria-label="Mobile workspace navigation" class="ap-mobile-nav">
      <For each={items()}>
        {(item) => {
          const isCurrent = () => props.activeTab === item.id;
          const badgeCount = () => item.badgeCount ?? 0;
          const ariaLabel = () =>
            badgeCount() > 0 ? `${item.label} (${badgeCount()} pending)` : item.label;
          return (
            <button
              type="button"
              class="ap-mobile-nav-tab"
              data-mobile-tab={item.id}
              disabled={item.disabled === true}
              aria-current={isCurrent() ? "page" : undefined}
              aria-label={ariaLabel()}
              onClick={() => props.onSelectTab(item.id)}
            >
              <Icon name={MOBILE_TAB_ICONS[item.id]} size={18} />
              <span>{item.label}</span>
              <Show when={badgeCount() > 0}>
                <span class="ap-mobile-nav-badge" data-attention-badge="true">
                  {formatAttentionBadgeCount(badgeCount())}
                </span>
              </Show>
            </button>
          );
        }}
      </For>
    </nav>
  );
}
