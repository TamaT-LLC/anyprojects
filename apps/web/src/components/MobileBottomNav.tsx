import { Folder, type IconNode, Inbox, ListChecks, MessageSquare, Server } from "lucide";
import { createMemo, createSelector, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";

export type MobileNavTab = "chat" | "projects" | "inbox" | "work" | "hosts";

export interface MobileNavItem {
  readonly id: MobileNavTab;
  readonly label: string;
  readonly badgeCount?: number | undefined;
  readonly disabled?: boolean | undefined;
}

export interface MobileBottomNavProps {
  otherUnread?: boolean;
  selectedUnread?: boolean;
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

const MOBILE_TAB_LABELS: Readonly<Record<MobileNavTab, string>> = {
  get chat() {
    return tr("Chat");
  },
  get projects() {
    return tr("Projects");
  },
  get inbox() {
    return tr("Inbox");
  },
  get work() {
    return tr("Work");
  },
  get hosts() {
    return tr("Hosts");
  },
};

const BASE_MOBILE_TABS: readonly MobileNavTab[] = ["chat", "projects", "inbox", "work"];
const MOBILE_TABS_WITH_HOSTS: readonly MobileNavTab[] = [
  "chat",
  "projects",
  "inbox",
  "work",
  "hosts",
];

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
    {
      id: "chat",
      get label() {
        return tr("Chat");
      },
    },
    {
      id: "projects",
      get label() {
        return tr("Projects");
      },
    },
    {
      id: "inbox",
      get label() {
        return tr("Inbox");
      },
      ...(normalizedAttention > 0 ? { badgeCount: normalizedAttention } : {}),
    },
    {
      id: "work",
      get label() {
        return tr("Work");
      },
      ...(input.workDisabled ? { disabled: true } : {}),
    },
  ];
  if (input.showHostsTab) {
    items.push({
      id: "hosts",
      get label() {
        return tr("Hosts");
      },
    });
  }
  return items;
}

/**
 * Compact mobile bottom navigation bar (`<nav>`, never `<aside>`).
 */
export function MobileBottomNav(props: MobileBottomNavProps) {
  const tabIds = createMemo(() =>
    props.showHostsTab === true ? MOBILE_TABS_WITH_HOSTS : BASE_MOBILE_TABS,
  );
  const isCurrentTab = createSelector(() => props.activeTab);
  const normalizedAttention = createMemo(() =>
    Number.isFinite(props.attentionCount) && props.attentionCount > 0
      ? Math.floor(props.attentionCount)
      : 0,
  );

  return (
    <nav
      aria-label={tr("Mobile workspace navigation")}
      class="ap-mobile-nav"
      style={{ "--nav-index": Math.max(0, tabIds().indexOf(props.activeTab)) }}
    >
      <For each={tabIds()}>
        {(tabId) => {
          const label = () => MOBILE_TAB_LABELS[tabId];
          const badgeCount = () => (tabId === "inbox" ? normalizedAttention() : 0);
          const isDisabled = () => tabId === "work" && props.workDisabled === true;
          const ariaLabel = () =>
            badgeCount() > 0
              ? tr("{name} ({count} pending)", { name: label(), count: badgeCount() })
              : label();
          return (
            <button
              type="button"
              class="ap-mobile-nav-tab"
              data-mobile-tab={tabId}
              disabled={isDisabled()}
              aria-current={isCurrentTab(tabId) ? "page" : undefined}
              aria-label={ariaLabel()}
              onClick={() => props.onSelectTab(tabId)}
            >
              <Icon name={MOBILE_TAB_ICONS[tabId]} size={18} />
              <span>{label()}</span>
              <Show
                when={
                  tabId === "projects"
                    ? props.otherUnread
                    : tabId === "chat" && !isCurrentTab(tabId) && props.selectedUnread
                }
              >
                <span
                  data-unread-dot="true"
                  aria-hidden="true"
                  class="absolute top-1 right-1 h-2 w-2 shrink-0 rounded-full bg-(--accent-fg)"
                />
              </Show>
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
