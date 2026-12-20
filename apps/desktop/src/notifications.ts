import type {
  DesktopNotificationEvent,
  DesktopNotificationKind,
  UiLocale,
} from "@anyprojects/contracts";

/**
 * Routes daemon `DesktopNotificationEvent`s to OS-native notifications. Events can arrive twice
 * (live push + catch-up `notifications.poll` after a reconnect), so delivery is deduplicated by
 * `event.id` with a bounded memory.
 */

export const DEFAULT_NOTIFICATION_DEDUP_CAPACITY = 512;

export type NotificationUrgency = "low" | "normal" | "critical";

export interface NativeNotificationSpec {
  readonly id: string;
  readonly kind: DesktopNotificationKind;
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  readonly urgency: NotificationUrgency;
  readonly silent: boolean;
}

/** Electron `Notification` adapter (or a fake in tests). */
export interface NotificationHost {
  isSupported(): boolean;
  show(spec: NativeNotificationSpec, handlers: { readonly onClick: () => void }): void;
}

export interface NotificationNavigationTarget {
  readonly eventId: string;
  readonly kind: DesktopNotificationKind;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

interface KindPresentation {
  readonly heading: string | null;
  readonly urgency: NotificationUrgency;
  readonly silent: boolean;
}

const KIND_PRESENTATION: Readonly<Record<DesktopNotificationKind, KindPresentation>> = {
  untrusted_approval: {
    heading: "Untrusted Approval Required",
    urgency: "critical",
    silent: false,
  },
  permission_requested: { heading: "Permission Requested", urgency: "normal", silent: false },
  worker_failed: { heading: "Worker Failed", urgency: "normal", silent: false },
  quota_failover: { heading: "Quota Failover Suggested", urgency: "normal", silent: false },
  reminder_triggered: { heading: "Reminder Due", urgency: "normal", silent: false },
  conflict_detected: { heading: "Conflict Detected", urgency: "normal", silent: false },
  worker_finished: { heading: null, urgency: "low", silent: true },
  drain_ready: { heading: "Ready to Install Update", urgency: "normal", silent: false },
  decision_requested: { heading: "Decision Required", urgency: "normal", silent: false },
  verification_ready: { heading: "Verification Complete", urgency: "low", silent: true },
};

const japaneseHeadings: Record<DesktopNotificationKind, string> = {
  untrusted_approval: "未信頼の操作に承認が必要です",
  permission_requested: "承認が必要です",
  worker_failed: "Worker が失敗しました",
  quota_failover: "利用上限に伴う切り替えの提案",
  reminder_triggered: "リマインダー",
  conflict_detected: "競合を検出しました",
  worker_finished: "Worker が完了しました",
  drain_ready: "更新をインストールできます",
  decision_requested: "判断が必要です",
  verification_ready: "検証が完了しました",
};
/** Pure mapping from a daemon event to the native notification we show. */
export function buildNativeNotificationSpec(
  event: DesktopNotificationEvent,
  locale: UiLocale = "en",
): NativeNotificationSpec {
  const presentation = KIND_PRESENTATION[event.kind];
  const heading = locale === "ja" ? japaneseHeadings[event.kind] : presentation.heading;
  const useHeading = heading !== null && heading !== event.title;
  const urgency: NotificationUrgency =
    event.kind === "decision_requested" &&
    (event.riskLevel === "critical" || event.trustLevel === "untrusted")
      ? "critical"
      : presentation.urgency;
  return {
    id: event.id,
    kind: event.kind,
    title: useHeading && heading ? heading : event.title,
    ...(useHeading && presentation.heading !== event.title ? { subtitle: event.title } : {}),
    body: event.body,
    urgency,
    silent: presentation.silent,
  };
}

/** Insertion-ordered set that forgets the oldest ids beyond `capacity`. */
export class BoundedIdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`capacity must be a positive integer: ${capacity}`);
    }
  }

  get size(): number {
    return this.ids.size;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** Returns `false` when the id was already present. */
  add(id: string): boolean {
    if (this.ids.has(id)) {
      return false;
    }
    this.ids.add(id);
    while (this.ids.size > this.capacity) {
      const oldest = this.ids.values().next();
      if (oldest.done) {
        break;
      }
      this.ids.delete(oldest.value);
    }
    return true;
  }
}

export interface NotificationRouterOptions {
  readonly locale?: () => UiLocale;
  readonly host: NotificationHost;
  /** Focus the main window and navigate the renderer to the event's project/thread. */
  readonly onNavigate: (target: NotificationNavigationTarget) => void;
  readonly dedupCapacity?: number;
  /** Per-kind opt-out (user preferences); defaults to all enabled. */
  readonly isKindEnabled?: (kind: DesktopNotificationKind) => boolean;
}

export type NotificationRouteOutcome = "shown" | "duplicate" | "disabled" | "unsupported";

export class NotificationRouter {
  private readonly seen: BoundedIdSet;
  private cursor: string | null = null;

  constructor(private readonly options: NotificationRouterOptions) {
    this.seen = new BoundedIdSet(options.dedupCapacity ?? DEFAULT_NOTIFICATION_DEDUP_CAPACITY);
  }

  /** Id of the newest event routed so far; pass as `afterId` to `notifications.poll`. */
  get lastEventId(): string | null {
    return this.cursor;
  }

  route(event: DesktopNotificationEvent): NotificationRouteOutcome {
    if (!this.seen.add(event.id)) {
      return "duplicate";
    }
    this.cursor = event.id;
    if (this.options.isKindEnabled && !this.options.isKindEnabled(event.kind)) {
      return "disabled";
    }
    if (!this.options.host.isSupported()) {
      return "unsupported";
    }
    const target: NotificationNavigationTarget = {
      eventId: event.id,
      kind: event.kind,
      projectId: event.projectId,
      threadId: event.threadId ?? null,
    };
    this.options.host.show(buildNativeNotificationSpec(event, this.options.locale?.()), {
      onClick: () => this.options.onNavigate(target),
    });
    return "shown";
  }

  /**
   * Marks a backlog as already delivered without showing it (first connect after app launch, so
   * the user is not flooded with every retained event).
   */
  prime(events: readonly DesktopNotificationEvent[], cursor?: string | null): void {
    for (const event of events) {
      this.seen.add(event.id);
      this.cursor = event.id;
    }
    if (cursor) {
      this.cursor = cursor;
    }
  }

  /** Routes a catch-up batch (oldest first) and advances the cursor to `cursor` when given. */
  routeBatch(
    events: readonly DesktopNotificationEvent[],
    cursor?: string | null,
  ): NotificationRouteOutcome[] {
    const outcomes = events.map((event) => this.route(event));
    if (cursor) {
      this.cursor = cursor;
    }
    return outcomes;
  }
}
