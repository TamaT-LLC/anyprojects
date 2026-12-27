import type {
  DesktopHostEvent,
  DesktopNotificationEvent,
  DesktopNotificationKind,
  UiLocale,
} from "@anyprojects/contracts";
import { classifyAttentionTier } from "@anyprojects/contracts";

/**
 * Routes daemon `DesktopNotificationEvent`s to OS-native notifications. Events can arrive twice
 * (live push + catch-up `notifications.poll` after a reconnect), so delivery is deduplicated by
 * `event.id` with a bounded memory.
 */

export const DEFAULT_NOTIFICATION_DEDUP_CAPACITY = 512;

export type NotificationUrgency = "low" | "normal" | "critical";

type DisplayKind = DesktopNotificationKind | "question";

export interface NativeNotificationSpec {
  readonly id: string;
  readonly kind: DisplayKind;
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
  readonly hostId: string;
  readonly eventId: string;
  readonly kind: DisplayKind;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

interface KindPresentation {
  readonly heading: string | null;
  readonly urgency: NotificationUrgency;
  readonly silent: boolean;
}

const KIND_PRESENTATION: Readonly<Record<DisplayKind, KindPresentation>> = {
  untrusted_approval: {
    heading: "Untrusted Approval Required",
    urgency: "critical",
    silent: false,
  },
  question: { heading: "Answer Required", urgency: "normal", silent: false },
  permission_requested: { heading: "Permission Requested", urgency: "normal", silent: false },
  worker_failed: { heading: "Worker Failed", urgency: "low", silent: true },
  quota_failover: { heading: "Quota Failover Suggested", urgency: "normal", silent: false },
  reminder_triggered: { heading: "Reminder Due", urgency: "normal", silent: false },
  conflict_detected: { heading: "Conflict Detected", urgency: "low", silent: true },
  worker_finished: { heading: null, urgency: "low", silent: true },
  drain_ready: { heading: "Ready to Install Update", urgency: "normal", silent: false },
  decision_requested: { heading: "Decision Required", urgency: "normal", silent: false },
  verification_ready: { heading: "Verification Complete", urgency: "low", silent: true },
};

const japaneseHeadings: Record<DisplayKind, string> = {
  untrusted_approval: "未信頼の操作に承認が必要です",
  question: "質問への回答が必要です",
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
  const tier = classifyAttentionTier(event);
  const presentation =
    tier === "briefing"
      ? { ...KIND_PRESENTATION[event.kind], urgency: "low" as const, silent: true }
      : tier === "deliverable"
        ? { ...KIND_PRESENTATION[event.kind], urgency: "normal" as const, silent: false }
        : KIND_PRESENTATION[event.kind];
  const heading = locale === "ja" ? japaneseHeadings[event.kind] : presentation.heading;
  const useHeading = heading !== null && heading !== event.title;
  const urgency: NotificationUrgency =
    tier !== "briefing" &&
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
  readonly localHostLabel?: () => string | undefined;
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
  private readonly remoteSeen = new Map<string, BoundedIdSet>();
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
      hostId: "local",
      eventId: event.id,
      kind: event.kind,
      projectId: event.projectId,
      threadId: event.threadId ?? null,
    };
    const spec = buildNativeNotificationSpec(event, this.options.locale?.());
    const label = this.options.localHostLabel?.();
    this.options.host.show(
      label ? { ...spec, subtitle: [label, spec.subtitle].filter(Boolean).join(" · ") } : spec,
      {
        onClick: () => this.options.onNavigate(target),
      },
    );
    return "shown";
  }

  forgetHost(id: string): void {
    this.remoteSeen.delete(id);
  }

  routeHostEvent(
    event: DesktopHostEvent,
    { hostName, showHost }: { hostName: string; showHost: boolean },
  ): NotificationRouteOutcome {
    const { hostId, eventId, projectId, threadId } = event;
    let seen = this.remoteSeen.get(hostId);
    if (!seen) {
      seen = new BoundedIdSet(this.options.dedupCapacity ?? DEFAULT_NOTIFICATION_DEDUP_CAPACITY);
      this.remoteSeen.set(hostId, seen);
    }
    if (!seen.add(eventId)) return "duplicate";
    const kind: DisplayKind =
      event.kind === "approval"
        ? event.untrusted
          ? "untrusted_approval"
          : "permission_requested"
        : event.kind === "completed"
          ? "worker_finished"
          : event.kind === "failed"
            ? "worker_failed"
            : "question";
    if (this.options.isKindEnabled?.(kind === "question" ? "decision_requested" : kind) === false)
      return "disabled";
    if (!this.options.host.isSupported()) return "unsupported";
    const presentation = KIND_PRESENTATION[kind];
    const title =
      this.options.locale?.() === "ja"
        ? japaneseHeadings[kind]
        : (presentation.heading ?? "Worker Finished");
    this.options.host.show(
      {
        id: `${hostId}:${eventId}`,
        kind,
        title,
        subtitle: showHost ? `${hostName} · ${event.projectName}` : event.projectName,
        body: event.threadTitle,
        urgency: presentation.urgency,
        silent: presentation.silent,
      },
      { onClick: () => this.options.onNavigate({ hostId, eventId, kind, projectId, threadId }) },
    );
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
