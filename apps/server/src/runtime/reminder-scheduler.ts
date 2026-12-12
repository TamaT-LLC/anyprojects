import { ulid } from "ulid";
import type { CommandQueue } from "./command-queue.js";

export const DEFAULT_REMINDER_POLL_INTERVAL_MS = 10_000;

export interface ReminderTriggeredNotice {
  readonly projectId: string;
  readonly threadId: string;
  readonly title: string;
  readonly remindNote: string | null;
  readonly triggeredAt: number;
}

export interface ReminderSchedulerOptions {
  readonly commandQueue: CommandQueue;
  /** Wall-clock evaluation cadence in milliseconds (default: 10,000ms). */
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly nextId?: () => string;
  /** Optional hook invoked whenever a due reminder wakes (e.g., OS notification bridge). */
  readonly onReminderTriggered?: (notice: ReminderTriggeredNotice) => void;
}

/**
 * Wall-clock Reminder Scheduler (docs/01 §2.4):
 * - Evaluates due `status === "reminded"` threads against `Date.now()` immediately on startup
 *   (catching reminders missed while the host slept or the daemon was restarted).
 * - Periodically re-evaluates against wall-clock time on an unref'd interval cleaned up on shutdown.
 * - Dispatches `TriggerDueReminder` through the single serialized `CommandQueue`.
 */
export class ReminderScheduler {
  private readonly commandQueue: CommandQueue;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly onReminderTriggered: ((notice: ReminderTriggeredNotice) => void) | undefined;

  private timer: ReturnType<typeof setInterval> | null = null;
  private evaluating = false;
  private closed = false;

  constructor(options: ReminderSchedulerOptions) {
    this.commandQueue = options.commandQueue;
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_REMINDER_POLL_INTERVAL_MS);
    this.now = options.now ?? (() => Date.now());
    this.nextId = options.nextId ?? (() => ulid());
    this.onReminderTriggered = options.onReminderTriggered;
  }

  /**
   * Starts periodic wall-clock polling and immediately evaluates any already-due reminders.
   */
  start(): void {
    if (this.closed || this.timer !== null) {
      return;
    }
    void this.evaluateDueReminders().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.evaluateDueReminders().catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  /**
   * Scans all `reminded` threads against current wall-clock time and fires `TriggerDueReminder`
   * for every thread whose `remindAt <= now`.
   */
  async evaluateDueReminders(): Promise<readonly string[]> {
    if (this.closed || this.evaluating) {
      return [];
    }
    this.evaluating = true;
    const triggeredIds: string[] = [];
    try {
      const currentNow = this.now();
      const state = this.commandQueue.getState();
      const dueThreads = Object.values(state.threads)
        .filter(
          (thread) =>
            thread.status === "reminded" &&
            thread.remindAt !== null &&
            thread.remindAt <= currentNow,
        )
        .sort((a, b) => (a.remindAt ?? 0) - (b.remindAt ?? 0));

      for (const thread of dueThreads) {
        if (this.closed) {
          break;
        }
        try {
          const res = await this.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "TriggerDueReminder",
              projectId: thread.projectId,
              threadId: thread.id,
              inboxItemId: this.nextId(),
              triggeredAt: currentNow,
              ...(thread.remindAt !== null ? { expectedRemindAt: thread.remindAt } : {}),
            },
          });
          if (!res.duplicate && res.events.some((e) => e.eventType === "ReminderTriggered")) {
            triggeredIds.push(thread.id);
            this.onReminderTriggered?.({
              projectId: thread.projectId,
              threadId: thread.id,
              title: thread.title,
              remindNote: thread.remindNote ?? null,
              triggeredAt: currentNow,
            });
          }
        } catch {
          // Thread may have been woken/cancelled concurrently
        }
      }
      return triggeredIds;
    } finally {
      this.evaluating = false;
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
