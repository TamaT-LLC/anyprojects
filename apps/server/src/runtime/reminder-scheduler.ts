import { CHAT_SCOPE, isHidden, type Thread } from "@anyprojects/contracts";
import { ulid } from "ulid";
import type { CommandQueue } from "./command-queue.js";

export const DEFAULT_REMINDER_POLL_INTERVAL_MS = 10_000;
export const MAX_REMINDER_POLL_INTERVAL_MS = 2_147_483_647;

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
 * - Evaluates due reminded threads (`remindAt !== null` & not currently active) against `Date.now()`
 *   immediately on startup (catching reminders missed while the host slept or the daemon was restarted)
 *   and whenever an active turn finishes cleanly/fails/interrupts.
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
  private unsubscribeQueue: (() => void) | null = null;
  private evaluating = false;
  private rerunRequested = false;
  private closed = false;

  constructor(options: ReminderSchedulerOptions) {
    this.commandQueue = options.commandQueue;
    const rawInterval = options.pollIntervalMs;
    this.pollIntervalMs =
      rawInterval !== undefined && Number.isFinite(rawInterval)
        ? Math.min(MAX_REMINDER_POLL_INTERVAL_MS, Math.max(10, Math.floor(rawInterval)))
        : DEFAULT_REMINDER_POLL_INTERVAL_MS;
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
    this.unsubscribeQueue = this.commandQueue.onCommitted((result) => {
      if (this.closed) {
        return;
      }
      let shouldEvaluate = false;
      for (const event of result.events) {
        if (
          event.eventType === "TurnCompleted" ||
          event.eventType === "TurnFailed" ||
          event.eventType === "TurnInterrupted"
        ) {
          const th = result.state.threads[event.payload.threadId];
          if (th && th.remindAt !== null && th.status !== "archived") {
            shouldEvaluate = true;
            break;
          }
        }
      }
      if (shouldEvaluate) {
        void this.evaluateDueReminders().catch(() => undefined);
      }
    });
    void this.evaluateDueReminders().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.evaluateDueReminders().catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  /**
   * Scans all non-active threads with `remindAt <= now` and fires `TriggerDueReminder`.
   */
  async evaluateDueReminders(): Promise<readonly string[]> {
    if (this.closed) {
      return [];
    }
    if (this.evaluating) {
      this.rerunRequested = true;
      return [];
    }
    this.evaluating = true;
    const triggeredIds: string[] = [];
    try {
      const currentNow = this.now();
      const state = this.commandQueue.getState();
      const remindedIds = this.commandQueue.getRemindedThreadIds();
      const dueThreads: Thread[] = [];
      for (const tid of remindedIds) {
        const thread = state.threads[tid];
        if (
          thread &&
          !isHidden(thread) &&
          !isHidden(state.projects[thread.projectId]) &&
          thread.remindAt !== null &&
          thread.remindAt <= currentNow &&
          thread.status !== "archived" &&
          thread.status !== "running" &&
          thread.status !== "awaiting_permission" &&
          thread.status !== "queued" &&
          !this.commandQueue.hasActiveTurnForThread(thread.id)
        ) {
          dueThreads.push(thread);
        }
      }
      if (dueThreads.length > 1) {
        dueThreads.sort((a, b) => (a.remindAt ?? 0) - (b.remindAt ?? 0));
      }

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
              ...(thread.remindAt !== null ? { expectedRemindAt: thread.remindAt } : {}),
            },
          });
          const triggeredEvent = res.duplicate
            ? undefined
            : res.events.find((e) => e.eventType === "ReminderTriggered");
          if (triggeredEvent) {
            triggeredIds.push(thread.id);
            const committedThread = res.state.threads[thread.id];
            this.onReminderTriggered?.({
              projectId: thread.projectId,
              threadId: thread.id,
              title: committedThread?.title ?? thread.title,
              remindNote: triggeredEvent.payload.note ?? null,
              triggeredAt: triggeredEvent.payload.triggeredAt,
            });
            if (this.closed) {
              break;
            }
          }
        } catch {
          // Thread may have been woken/cancelled/resumed concurrently
        }
      }

      if (!this.closed) {
        let defaultProjectId: string | undefined;
        for (const key in state.engineCircuits) {
          if (this.closed) {
            break;
          }
          const circuit = state.engineCircuits[key as keyof typeof state.engineCircuits];
          if (
            circuit &&
            circuit.state === "open" &&
            circuit.cooldownUntil !== null &&
            currentNow >= circuit.cooldownUntil
          ) {
            if (defaultProjectId === undefined) {
              defaultProjectId = CHAT_SCOPE;
              for (const projectId in state.projects) {
                const project = state.projects[projectId];
                if (project && !isHidden(project)) {
                  defaultProjectId = project.id;
                  break;
                }
              }
            }
            try {
              await this.commandQueue.enqueue({
                source: "runtime",
                command: {
                  type: "ResetCircuitBreaker",
                  projectId: defaultProjectId,
                  engine: circuit.engine,
                  state: "half_open",
                  expectedOpenedAt: circuit.openedAt,
                  expectedConsecutiveQuotaErrors: circuit.consecutiveQuotaErrors,
                },
              });
            } catch {
              // Circuit may have transitioned concurrently
            }
          }
        }
      }
      return triggeredIds;
    } finally {
      this.evaluating = false;
      if (this.rerunRequested && !this.closed) {
        this.rerunRequested = false;
        void this.evaluateDueReminders().catch(() => undefined);
      }
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rerunRequested = false;
    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
