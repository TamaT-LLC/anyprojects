import {
  type DaemonPhase,
  DEFAULT_SUBSCRIPTION_POLL_INTERVAL_SECONDS,
  type GithubPrWatchReason,
  getGithubPrOneShotWatch,
  parseGithubPrWatchRun,
  resolveSubscriptionConfigTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SubscriptionTriggerPayload,
} from "@anyprojects/contracts";
import { type CommandRunner, defaultExecFileRunner } from "../git/pr.js";
import { subscriptionConfigsEqual } from "../orchestrator/state-machine.js";
import {
  cronMatches,
  formatMinuteSlot,
  getZonedMinuteParts,
  type ParsedCron,
  parseCronExpression,
} from "./cron.js";
import {
  advanceStreamCursor,
  type ExternalEvent,
  fetchGithubCiFailures,
  fetchGithubPrStreams,
  type GhContext,
  initialStreamCursor,
  isEventNew,
  isRecord,
  parseStreamCursor,
  runGhJson,
  type StreamCursor,
  type StreamFetchResult,
  selectNewEvents,
} from "./github.js";
import {
  buildPrWatchEvent,
  evaluatePrWatch,
  fetchPrWatchSnapshot,
  type PrWatchSnapshot,
  parsePrWatchCursor,
} from "./github-pr-watch.js";
import {
  createSlackConnector,
  matchesSlackSubscription,
  parseSlackEnvelope,
  resolveSlackBotUserId,
  SLACK_APP_TOKEN_ENV,
  SLACK_BOT_TOKEN_ENV,
  SLACK_BOT_USER_ID_ENV,
  type SlackConnector,
  type SlackMessageEvent,
  type SlackSocket,
  slackEventToExternal,
} from "./slack.js";

export interface SubscriptionRunnerDeps {
  readonly getProjectStateDigest?: (projectId: string) => string | Promise<string>;
  readonly viewerLogin?: string;
  /** All subscriptions of all projects (including disabled ones); the runner filters `enabled`. */
  listSubscriptions(): readonly SubscriptionRecord[];
  getSubscription(subscriptionId: string): SubscriptionRecord | null;
  /** Dispatches `RecordSubscriptionTrigger`; `cursorStateJson` is the cursor after this event. */
  recordTrigger(input: {
    readonly prMerged?: true;
    readonly subscription: SubscriptionRecord;
    readonly trigger: SubscriptionTriggerPayload;
    readonly cursorStateJson: string | null;
  }): Promise<void>;
  /** Dispatches `RecordSubscriptionPollState` (errors, and clearing a previous error). */
  recordPollState(input: {
    readonly prMerged?: true;
    readonly subscription: SubscriptionRecord;
    readonly cursorStateJson?: string | null;
    readonly lastError: string | null;
  }): Promise<void>;
  isSafeMode(): boolean;
  getDaemonPhase(): DaemonPhase;
  readonly ghRunner?: CommandRunner;
  readonly slackConnector?: SlackConnector;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
}

export type SubscriptionRunnerErrorCode =
  | "not_found"
  | "disabled"
  | "safe_mode"
  | "daemon_draining"
  | "poll_failed";

export class SubscriptionRunnerError extends Error {
  constructor(
    readonly code: SubscriptionRunnerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SubscriptionRunnerError";
  }
}

export const DEFAULT_SUBSCRIPTION_TICK_INTERVAL_MS = 15_000;
export const SLACK_TOKEN_MISSING_ERROR = `${SLACK_APP_TOKEN_ENV} is not set`;
const SLACK_STREAM = "messages";
const CI_STREAM = "failure";
const SLACK_BACKOFF_BASE_MS = 1_000;
const SLACK_BACKOFF_MAX_MS = 60_000;
const MAX_SLACK_RETRY_QUEUE = 200;
const MAX_CRON_CACHE_SIZE = 512;

interface PendingSlackRetry {
  readonly subscriptionId: string;
  readonly acceptedConfig: SubscriptionConfig;
  readonly event: SlackMessageEvent;
  readonly external: ExternalEvent;
  readonly matchedBotUserId: string | null;
}

interface PollOutcome {
  readonly triggered: number;
  readonly error: string | null;
}

const EMPTY_OUTCOME: PollOutcome = { triggered: 0, error: null };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readStreams(subscription: SubscriptionRecord): Map<string, StreamCursor> {
  const streams = new Map<string, StreamCursor>();
  if (!subscription.cursorStateJson) {
    return streams;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(subscription.cursorStateJson);
  } catch {
    return streams;
  }
  if (isRecord(parsed) && isRecord(parsed.streams)) {
    for (const [name, value] of Object.entries(parsed.streams)) {
      streams.set(name, parseStreamCursor(value, subscription.createdAt));
    }
  }
  return streams;
}

function serializeStreams(streams: ReadonlyMap<string, StreamCursor>): string {
  return JSON.stringify({ streams: Object.fromEntries(streams) });
}

function readCronLastSlot(subscription: SubscriptionRecord): string | null {
  if (!subscription.cursorStateJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(subscription.cursorStateJson);
    return isRecord(parsed) && typeof parsed.lastSlot === "string" ? parsed.lastSlot : null;
  } catch {
    return null;
  }
}

function buildTrigger(
  subscription: SubscriptionRecord,
  event: Omit<ExternalEvent, "id" | "createdAtMs">,
): SubscriptionTriggerPayload {
  return {
    subscriptionId: subscription.id,
    source: subscription.config.source,
    ...(event.authorLogin ? { authorLogin: event.authorLogin } : {}),
    ...(event.headOid ? { headOid: event.headOid } : {}),
    ...(event.prNumber ? { prNumber: event.prNumber } : {}),
    ...(event.causeKey ? { causeKey: event.causeKey } : {}),
    dedupeKey: event.dedupeKey,
    summary: event.summary,
    body: event.body,
    ...(event.url ? { url: event.url } : {}),
    trustLevel: resolveSubscriptionConfigTrustLevel(subscription.config),
  };
}

function pollIntervalMs(subscription: SubscriptionRecord): number {
  const config = subscription.config;
  const seconds =
    config.source === "github_pr" || config.source === "github_ci"
      ? config.pollIntervalSeconds
      : undefined;
  const effective =
    seconds !== undefined && Number.isFinite(seconds) && seconds > 0
      ? seconds
      : DEFAULT_SUBSCRIPTION_POLL_INTERVAL_SECONDS;
  return effective * 1000;
}

function hasSubscriptionConfigChanged(
  initial: SubscriptionRecord,
  current: SubscriptionRecord,
): boolean {
  return (
    initial.source !== current.source || !subscriptionConfigsEqual(initial.config, current.config)
  );
}

/** True once a result obtained for `initial` no longer applies to `current`. */
function isSuperseded(initial: SubscriptionRecord, current: SubscriptionRecord): boolean {
  return (
    hasSubscriptionConfigChanged(initial, current) ||
    // Only one poll per watch runs at a time, so a different cursor means the watch was restarted.
    (getGithubPrOneShotWatch(initial.config) !== null &&
      initial.cursorStateJson !== current.cursorStateJson)
  );
}

function watchRunId(subscription: SubscriptionRecord): string | null {
  return getGithubPrOneShotWatch(subscription.config) !== null
    ? (parseGithubPrWatchRun(subscription.cursorStateJson)?.runId ?? null)
    : null;
}

interface SlackConnectionState {
  socket: SlackSocket | null;
  botUserId: string | null;
  connecting: Promise<void> | null;
  reconnectTimer: NodeJS.Timeout | null;
  attempt: number;
  generation: number;
  lastError: string | null;
}

/**
 * Evaluates `github_pr` / `github_ci` (polling via `gh`), `slack` (one shared Socket Mode
 * connection) and `cron` subscriptions, and reports each new external event through
 * `recordTrigger` exactly once (stable `dedupeKey`, cursor persisted per event). A one-shot PR
 * watch reports a single event and is disabled with it.
 *
 * Safe mode: never polls, connects or fires. Daemon phase other than `running`: never fires
 * (polls are skipped; Slack envelopes are still ACKed but dropped).
 */
export class SubscriptionRunner {
  private readonly deps: SubscriptionRunnerDeps;
  private readonly runner: CommandRunner;
  private readonly slackConnector: SlackConnector;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly inFlight = new Map<string, Promise<void>>();
  /** `runId` tells a restarted one-shot watch, which is due at once, from the run polled last. */
  private readonly lastPolled = new Map<
    string,
    { readonly at: number; readonly runId: string | null }
  >();
  private readonly configKeys = new Map<string, string>();
  private readonly cronCache = new Map<string, ParsedCron | Error>();
  private readonly slack: SlackConnectionState = {
    socket: null,
    botUserId: null,
    connecting: null,
    reconnectTimer: null,
    attempt: 0,
    generation: 0,
    lastError: null,
  };
  private readonly slackRetryQueue: PendingSlackRetry[] = [];
  private readonly slackRetryDroppedCounts = new Map<string, number>();
  private slackQueue: Promise<void> = Promise.resolve();
  private tickTimer: NodeJS.Timeout | null = null;
  private started = false;
  private abortController = new AbortController();
  private stopped = false;

  constructor(deps: SubscriptionRunnerDeps) {
    this.deps = deps;
    this.runner = deps.ghRunner ?? defaultExecFileRunner;
    this.env = deps.env ?? process.env;
    this.slackConnector = deps.slackConnector ?? createSlackConnector(this.env);
    this.now = deps.now ?? (() => Date.now());
    this.tickIntervalMs = deps.tickIntervalMs ?? DEFAULT_SUBSCRIPTION_TICK_INTERVAL_MS;
  }

  /** Cumulative Slack retry queue overflow drops keyed by subscription id (not cleared by `lastError`). */
  getSlackRetryDropCounts(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.slackRetryDroppedCounts);
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopped = false;
    if (this.abortController.signal.aborted) {
      this.abortController = new AbortController();
    }
    void this.tick().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    this.disarmTickTimer();
    this.abortController.abort();
    this.closeSlack();
    await Promise.allSettled([
      ...this.inFlight.values(),
      this.slackQueue,
      ...(this.slack.connecting ? [this.slack.connecting] : []),
    ]);
  }

  private armTickTimer(): void {
    if (!this.started || this.stopped || this.tickTimer !== null) {
      return;
    }
    this.tickTimer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.tickIntervalMs);
    this.tickTimer.unref();
  }

  private disarmTickTimer(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private syncTickTimer(enabledCount: number): void {
    if (this.started && !this.stopped && (enabledCount > 0 || this.slackRetryQueue.length > 0)) {
      this.armTickTimer();
    } else {
      this.disarmTickTimer();
    }
  }

  /** Re-reads subscriptions after CRUD: resets poll timers of changed configs, reconciles Slack. */
  refresh(): void {
    const present = new Set<string>();
    const enabled: SubscriptionRecord[] = [];
    for (const subscription of this.deps.listSubscriptions()) {
      present.add(subscription.id);
      if (subscription.enabled) {
        enabled.push(subscription);
      }
      const key = `${subscription.enabled}:${JSON.stringify(subscription.config)}`;
      if (this.configKeys.get(subscription.id) !== key) {
        this.configKeys.set(subscription.id, key);
        this.lastPolled.delete(subscription.id);
      }
    }
    for (const id of [...this.configKeys.keys()]) {
      if (!present.has(id)) {
        this.configKeys.delete(id);
        this.lastPolled.delete(id);
      }
    }
    this.syncTickTimer(enabled.length);
    void this.reconcileSlack(enabled);
    if (this.started && !this.stopped && (enabled.length > 0 || this.slackRetryQueue.length > 0)) {
      void this.tick().catch(() => undefined);
    }
  }

  /** One evaluation pass over every enabled subscription. */
  async tick(nowMs?: number): Promise<void> {
    if (this.stopped) {
      return;
    }
    const now = nowMs ?? this.now();
    const enabled = this.enabledSubscriptions();
    this.syncTickTimer(enabled.length);
    if (this.deps.isSafeMode()) {
      this.closeSlack();
      await this.slackQueue;
      return;
    }
    const work: Promise<unknown>[] = [this.reconcileSlack(enabled)];
    if (this.canFire() && this.slackRetryQueue.length > 0) {
      this.slackQueue = this.slackQueue.then(() => this.flushSlackRetries());
    }
    if (this.deps.getDaemonPhase() === "running") {
      for (const subscription of enabled) {
        if (this.inFlight.has(subscription.id)) {
          continue;
        }
        const job = this.scheduledJob(subscription, now);
        if (job) {
          work.push(this.launch(subscription.id, job));
        }
      }
    }
    await Promise.allSettled(work);
    await this.slackQueue;
  }

  private assertCanTriggerPoll(subscriptionId: string): SubscriptionRecord {
    if (this.stopped) {
      throw new SubscriptionRunnerError("daemon_draining", "subscription runner has stopped");
    }
    const subscription = this.deps.getSubscription(subscriptionId);
    if (!subscription) {
      throw new SubscriptionRunnerError("not_found", `subscription ${subscriptionId} not found`);
    }
    if (!subscription.enabled) {
      throw new SubscriptionRunnerError("disabled", `subscription ${subscriptionId} is disabled`);
    }
    if (this.deps.isSafeMode()) {
      throw new SubscriptionRunnerError("safe_mode", "subscriptions are paused in safe mode");
    }
    if (this.deps.getDaemonPhase() !== "running") {
      throw new SubscriptionRunnerError(
        "daemon_draining",
        "subscriptions are paused while the daemon is draining",
      );
    }
    return subscription;
  }

  async triggerPoll(subscriptionId: string): Promise<{ triggered: number }> {
    let subscription = this.assertCanTriggerPoll(subscriptionId);
    let outcome: PollOutcome;
    if (subscription.config.source === "slack") {
      await this.reconcileSlack();
      outcome = { triggered: 0, error: this.slack.lastError };
    } else {
      while (this.inFlight.has(subscriptionId)) {
        await this.inFlight.get(subscriptionId);
      }
      // Re-validate eligibility and read the latest subscription record after waiting.
      subscription = this.assertCanTriggerPoll(subscriptionId);
      if (subscription.config.source === "slack") {
        await this.reconcileSlack();
        outcome = { triggered: 0, error: this.slack.lastError };
      } else {
        const freshSubscription = subscription;
        const pollNow = this.now();
        if (freshSubscription.config.source !== "cron") {
          this.markPolled(freshSubscription, pollNow);
        }
        outcome = await this.launch(subscriptionId, () =>
          freshSubscription.config.source === "cron"
            ? this.runCronNow(freshSubscription, pollNow)
            : this.pollGithub(freshSubscription, pollNow),
        );
      }
    }
    if (outcome.error !== null) {
      throw new SubscriptionRunnerError("poll_failed", outcome.error);
    }
    return { triggered: outcome.triggered };
  }

  private enabledSubscriptions(): SubscriptionRecord[] {
    return this.deps.listSubscriptions().filter((subscription) => subscription.enabled);
  }

  private canFire(): boolean {
    return !this.stopped && !this.deps.isSafeMode() && this.deps.getDaemonPhase() === "running";
  }

  private scheduledJob(
    subscription: SubscriptionRecord,
    now: number,
  ): (() => Promise<PollOutcome>) | null {
    switch (subscription.config.source) {
      case "cron":
        return () => this.evaluateCron(subscription, now);
      case "github_pr":
      case "github_ci": {
        const polled = this.lastPolled.get(subscription.id);
        const last = polled?.runId === watchRunId(subscription) ? polled.at : undefined;
        const expiresAt = getGithubPrOneShotWatch(subscription.config)?.expiresAt;
        const justExpired =
          expiresAt !== undefined && last !== undefined && last < expiresAt && now >= expiresAt;
        if (last !== undefined && now - last < pollIntervalMs(subscription) && !justExpired) {
          return null;
        }
        this.markPolled(subscription, now);
        return () => this.pollGithub(subscription, now);
      }
      case "slack":
        return null;
    }
  }

  private markPolled(subscription: SubscriptionRecord, at: number): void {
    this.lastPolled.set(subscription.id, { at, runId: watchRunId(subscription) });
  }

  private launch(id: string, job: () => Promise<PollOutcome>): Promise<PollOutcome> {
    const run = job().catch((err: unknown) => ({ triggered: 0, error: errorMessage(err) }));
    const tracked = run.then(() => undefined);
    this.inFlight.set(id, tracked);
    void tracked.then(() => {
      if (this.inFlight.get(id) === tracked) {
        this.inFlight.delete(id);
      }
    });
    return run;
  }

  /** Persists `lastError` (and optionally a cursor) only when it differs from the stored record. */
  private async reportState(
    subscription: SubscriptionRecord,
    lastError: string | null,
    cursorStateJson?: string | null,
    prMerged = false,
  ): Promise<void> {
    const fresh = this.deps.getSubscription(subscription.id);
    if (fresh && isSuperseded(subscription, fresh)) {
      return;
    }
    const target = fresh ?? subscription;
    const cursorChanged =
      cursorStateJson !== undefined && cursorStateJson !== target.cursorStateJson;
    if (!prMerged && target.lastError === lastError && !cursorChanged) {
      return;
    }
    try {
      await this.deps.recordPollState({
        subscription: target,
        ...(prMerged ? { prMerged: true } : {}),
        ...(cursorChanged ? { cursorStateJson } : {}),
        lastError,
      });
    } catch {
      // Persisting poll state is best-effort; the next poll retries.
    }
  }

  private ghContext(): GhContext {
    return {
      runner: this.runner,
      cwd: process.cwd(),
      env: this.env,
      signal: this.abortController.signal,
    };
  }

  private async fetchStreams(
    subscription: SubscriptionRecord,
    cursors: ReadonlyMap<string, StreamCursor>,
  ): Promise<StreamFetchResult[]> {
    const config = subscription.config;
    if (config.source === "github_pr") {
      return fetchGithubPrStreams(this.ghContext(), config, cursors);
    }
    if (config.source !== "github_ci") {
      return [];
    }
    try {
      return [{ stream: CI_STREAM, ...(await fetchGithubCiFailures(this.ghContext(), config)) }];
    } catch (err) {
      return [{ stream: CI_STREAM, error: errorMessage(err) }];
    }
  }

  /** Polls a one-shot PR watch; recording its trigger also disables the subscription. */
  private async pollPrWatch(initial: SubscriptionRecord, now: number): Promise<PollOutcome> {
    const { config } = initial;
    const watch = getGithubPrOneShotWatch(config);
    if (config.source !== "github_pr" || watch === null) {
      const error = "invalid one-shot PR watch";
      await this.reportState(initial, error);
      return { triggered: 0, error };
    }
    let snapshot: PrWatchSnapshot | null = null;
    let error: string | null = null;
    try {
      snapshot = await fetchPrWatchSnapshot(this.ghContext(), config.repo, watch.prNumber);
    } catch (err) {
      error = errorMessage(err);
    }
    const subscription = this.deps.getSubscription(initial.id);
    if (!subscription?.enabled) {
      return EMPTY_OUTCOME;
    }
    if (isSuperseded(initial, subscription)) {
      if (!this.canFire()) {
        return EMPTY_OUTCOME;
      }
      // The watch was restarted during the request: take the new run's baseline without waiting.
      const restartedAt = this.now();
      this.markPolled(subscription, restartedAt);
      return this.pollPrWatch(subscription, restartedAt);
    }
    // Every stored watch has a run ID; the fallback only covers an unreadable cursor.
    const runId = watchRunId(subscription) ?? String(subscription.updatedAt);
    let cursor = parsePrWatchCursor(subscription.cursorStateJson);
    let reason: GithubPrWatchReason | null = now >= watch.expiresAt ? "expired" : null;
    if (snapshot) {
      ({ cursor, reason } = evaluatePrWatch(watch, cursor, snapshot, now));
    }
    const cursorStateJson = JSON.stringify({
      runId,
      ...cursor,
      ...(reason !== null ? { firedReason: reason } : {}),
    });
    if (reason === null) {
      await this.reportState(subscription, error, cursorStateJson, snapshot?.prState === "MERGED");
      return { triggered: 0, error };
    }
    if (!this.canFire()) {
      return EMPTY_OUTCOME;
    }
    const event = buildPrWatchEvent({
      repo: config.repo,
      prNumber: watch.prNumber,
      reason,
      runId,
      snapshot,
      baseline: cursor?.baseline ?? null,
    });
    return this.recordSingleTrigger(
      subscription,
      buildTrigger(subscription, {
        ...event,
        prNumber: watch.prNumber,
        ...(snapshot ? { headOid: snapshot.headOid } : {}),
        causeKey: `${snapshot?.failedChecks ? "failure" : "pr"}:${config.repo}#${watch.prNumber}`,
      }),
      cursorStateJson,
      snapshot?.prState === "MERGED",
    );
  }

  private async pollGithub(initial: SubscriptionRecord, now: number): Promise<PollOutcome> {
    if (initial.config.source === "github_pr" && initial.config.oneShot !== undefined) {
      return this.pollPrWatch(initial, now);
    }
    const initialStreams = readStreams(initial);
    if (initial.config.source === "github_pr") {
      for (const kind of initial.config.events) {
        if (!initialStreams.has(kind)) {
          initialStreams.set(kind, initialStreamCursor(initial.createdAt));
        }
      }
    }
    const results = await this.fetchStreams(initial, initialStreams);
    const subscription = this.deps.getSubscription(initial.id);
    if (!subscription?.enabled || hasSubscriptionConfigChanged(initial, subscription)) {
      return EMPTY_OUTCOME;
    }
    const streams = readStreams(subscription);
    const heads = new Map<string, { oid: string; time: number }>();
    try {
      const saved = JSON.parse(subscription.cursorStateJson ?? "{}")?.heads;
      if (subscription.config.source === "github_ci" && isRecord(saved))
        for (const [key, value] of Object.entries(saved))
          if (isRecord(value) && typeof value.oid === "string" && typeof value.time === "number")
            heads.set(key, { oid: value.oid, time: value.time });
    } catch {
      heads.clear();
    }
    const cursorJson = () =>
      JSON.stringify({
        streams: Object.fromEntries(streams),
        ...(heads.size ? { heads: Object.fromEntries(heads) } : {}),
      });
    const beforeHeads = cursorJson();
    for (const result of results) {
      if ("latestHead" in result && result.latestHead) {
        const { key, oid, time } = result.latestHead;
        if (time > (heads.get(key)?.time ?? -1)) heads.set(key, { oid, time });
      }
    }
    const candidates = results.flatMap((r) =>
      "error" in r
        ? []
        : selectNewEvents(
            streams.get(r.stream) ?? initialStreamCursor(subscription.createdAt),
            r.events,
          ),
    );
    let viewer = this.deps.viewerLogin;
    if (
      !viewer &&
      subscription.config.source === "github_pr" &&
      candidates.some((e) => e.authorLogin && /:((review|issue)_comment):/.test(e.dedupeKey))
    ) {
      const user = await runGhJson(this.ghContext(), ["api", "user"]).catch(() => null);
      if (isRecord(user) && typeof user.login === "string") viewer = user.login;
    }
    if (subscription.config.source === "github_ci")
      for (const event of candidates) {
        const key = event.causeKey,
          oid = event.headOid;
        if (!key || !oid) continue;
        const old = heads.get(key),
          time = event.headTime ?? event.createdAtMs;
        if (!old || time > old.time) heads.set(key, { oid, time });
      }
    const errors: string[] = [];
    let triggered = 0;
    for (const result of results) {
      if ("error" in result) {
        errors.push(`${result.stream}: ${result.error}`);
        continue;
      }
      let cursor = streams.get(result.stream) ?? initialStreamCursor(subscription.createdAt);
      for (const event of selectNewEvents(cursor, result.events)) {
        if (!this.canFire()) {
          return { triggered, error: null };
        }
        const current = this.deps.getSubscription(initial.id);
        if (!current?.enabled || hasSubscriptionConfigChanged(initial, current)) {
          return { triggered, error: null };
        }
        cursor = advanceStreamCursor(cursor, event);
        streams.set(result.stream, cursor);
        const head = event.causeKey ? heads.get(event.causeKey) : undefined;
        const comment =
          subscription.config.source === "github_pr" &&
          (result.stream === "review_comment" || result.stream === "issue_comment");
        if (
          (comment && viewer && event.authorLogin?.toLowerCase() === viewer.toLowerCase()) ||
          (subscription.config.source === "github_ci" &&
            event.causeKey &&
            event.headOid &&
            head &&
            head.oid !== event.headOid &&
            head.time > (event.headTime ?? event.createdAtMs))
        ) {
          await this.reportState(current, null, cursorJson());
          continue;
        }
        try {
          await this.deps.recordTrigger({
            subscription: current,
            trigger: buildTrigger(current, event),
            cursorStateJson: cursorJson(),
          });
          triggered += 1;
        } catch (err) {
          const latest = this.deps.getSubscription(initial.id);
          if (!latest?.enabled || hasSubscriptionConfigChanged(initial, latest)) {
            return { triggered, error: null };
          }
          const error = `recording trigger failed: ${errorMessage(err)}`;
          await this.reportState(latest, error);
          return { triggered, error };
        }
      }
    }
    const latest = this.deps.getSubscription(initial.id);
    if (!latest?.enabled || hasSubscriptionConfigChanged(initial, latest)) {
      return { triggered, error: null };
    }
    const error = errors.length > 0 ? errors.join("; ") : null;
    await this.reportState(
      latest,
      error,
      heads.size && beforeHeads !== cursorJson() ? cursorJson() : undefined,
    );
    return { triggered, error };
  }

  private parseCron(expression: string): ParsedCron {
    let parsed = this.cronCache.get(expression);
    if (parsed === undefined) {
      try {
        parsed = parseCronExpression(expression);
      } catch (err) {
        parsed = err instanceof Error ? err : new Error(String(err));
      }
      if (this.cronCache.size >= MAX_CRON_CACHE_SIZE) {
        const oldestKey = this.cronCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.cronCache.delete(oldestKey);
        }
      }
      this.cronCache.set(expression, parsed);
    }
    if (parsed instanceof Error) {
      throw parsed;
    }
    return parsed;
  }

  /** 手動実行は定期実行の lastSlot を更新しない。 */
  private async runCronNow(initial: SubscriptionRecord, now: number): Promise<PollOutcome> {
    const subscription = this.deps.getSubscription(initial.id);
    if (
      !subscription?.enabled ||
      subscription.config.source !== "cron" ||
      hasSubscriptionConfigChanged(initial, subscription)
    ) {
      return EMPTY_OUTCOME;
    }
    const config = subscription.config;
    try {
      this.parseCron(config.schedule);
      getZonedMinuteParts(now, config.timezone ?? null);
    } catch (err) {
      const error = `invalid cron subscription: ${errorMessage(err)}`;
      await this.reportState(subscription, error);
      return { triggered: 0, error };
    }
    if (!this.canFire()) return EMPTY_OUTCOME;
    return this.recordSingleTrigger(
      subscription,
      buildTrigger(subscription, {
        dedupeKey: `cron:${subscription.id}:manual:${now}`,
        summary: `Manual run "${subscription.name}" (${config.schedule})`,
        body: config.prompt,
      }),
      subscription.cursorStateJson,
    );
  }

  /** Fires once per matching wall-clock minute slot; missed slots are never caught up. */
  private async evaluateCron(initial: SubscriptionRecord, now: number): Promise<PollOutcome> {
    const subscription = this.deps.getSubscription(initial.id);
    if (
      !subscription?.enabled ||
      subscription.config.source !== "cron" ||
      hasSubscriptionConfigChanged(initial, subscription)
    ) {
      return EMPTY_OUTCOME;
    }
    const config = subscription.config;
    let parts: ReturnType<typeof getZonedMinuteParts>;
    let matches: boolean;
    try {
      parts = getZonedMinuteParts(now, config.timezone ?? null);
      matches = cronMatches(this.parseCron(config.schedule), parts);
    } catch (err) {
      const error = `invalid cron subscription: ${errorMessage(err)}`;
      await this.reportState(subscription, error);
      return { triggered: 0, error };
    }
    if (!matches) {
      if (subscription.lastError !== null) {
        await this.reportState(subscription, null);
      }
      return EMPTY_OUTCOME;
    }
    const slot = formatMinuteSlot(parts);
    if (readCronLastSlot(subscription) === slot || !this.canFire()) {
      if (subscription.lastError !== null) {
        await this.reportState(subscription, null);
      }
      return EMPTY_OUTCOME;
    }
    let lastDigest: string | undefined;
    if (config.onlyWhenChanged && this.deps.getProjectStateDigest) {
      lastDigest = await this.deps.getProjectStateDigest(subscription.projectId);
      let previous: unknown;
      try {
        previous = JSON.parse(subscription.cursorStateJson ?? "{}")?.lastDigest;
      } catch {
        previous = null;
      }
      if (previous === lastDigest) {
        await this.reportState(subscription, null, JSON.stringify({ lastSlot: slot, lastDigest }));
        return EMPTY_OUTCOME;
      }
    }
    return this.recordSingleTrigger(
      subscription,
      buildTrigger(subscription, {
        dedupeKey: `cron:${subscription.id}:${slot}`,
        summary: `Scheduled run "${subscription.name}" (${config.schedule}) at ${slot}`,
        body: config.prompt,
      }),
      JSON.stringify({ lastSlot: slot, lastDigest }),
    );
  }

  private async recordSingleTrigger(
    initial: SubscriptionRecord,
    trigger: SubscriptionTriggerPayload,
    cursorStateJson: string | null,
    prMerged = false,
  ): Promise<PollOutcome> {
    try {
      await this.deps.recordTrigger({
        subscription: initial,
        trigger,
        cursorStateJson,
        ...(prMerged ? { prMerged: true } : {}),
      });
    } catch (err) {
      const latest = this.deps.getSubscription(initial.id);
      if (!latest?.enabled || isSuperseded(initial, latest)) {
        return EMPTY_OUTCOME;
      }
      const error = `recording trigger failed: ${errorMessage(err)}`;
      await this.reportState(latest, error);
      return { triggered: 0, error };
    }
    const latest = this.deps.getSubscription(initial.id);
    if (!latest?.enabled || hasSubscriptionConfigChanged(initial, latest)) {
      return { triggered: 1, error: null };
    }
    await this.reportState(latest, null);
    return { triggered: 1, error: null };
  }

  private enabledSlackSubscriptions(): SubscriptionRecord[] {
    return this.enabledSubscriptions().filter((s) => s.config.source === "slack");
  }

  private async reportSlackError(error: string | null): Promise<void> {
    this.slack.lastError = error;
    await Promise.allSettled(
      this.enabledSlackSubscriptions().map((subscription) => this.reportState(subscription, error)),
    );
  }

  private closeSlack(): void {
    if (this.slack.reconnectTimer) {
      clearTimeout(this.slack.reconnectTimer);
      this.slack.reconnectTimer = null;
    }
    this.slack.attempt = 0;
    this.dropSlackSocket();
  }

  private dropSlackSocket(): void {
    this.slack.generation += 1;
    const socket = this.slack.socket;
    this.slack.socket = null;
    this.slack.botUserId = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }
  }

  /** Opens/closes the shared Socket Mode connection to match the enabled Slack subscriptions. */
  private reconcileSlack(preloadedEnabled?: readonly SubscriptionRecord[]): Promise<void> {
    const hasEnabledSlack =
      preloadedEnabled !== undefined
        ? preloadedEnabled.some((s) => s.config.source === "slack")
        : this.enabledSlackSubscriptions().length > 0;
    const wanted = !this.stopped && !this.deps.isSafeMode() && hasEnabledSlack;
    if (!wanted) {
      this.closeSlack();
      return this.slack.connecting ?? Promise.resolve();
    }
    if (this.slack.socket || this.slack.reconnectTimer) {
      return Promise.resolve();
    }
    if (this.slack.connecting) {
      return this.slack.connecting;
    }
    const token = this.env[SLACK_APP_TOKEN_ENV];
    if (!token) {
      return this.reportSlackError(SLACK_TOKEN_MISSING_ERROR);
    }
    const connecting = this.connectSlack(token).finally(() => {
      if (this.slack.connecting === connecting) {
        this.slack.connecting = null;
      }
    });
    this.slack.connecting = connecting;
    return connecting;
  }

  private async connectSlack(token: string): Promise<void> {
    this.slack.generation += 1;
    const generation = this.slack.generation;
    let closedDuringSetup = false;
    try {
      const socket = await this.slackConnector.connect(token, {
        onMessage: (data, from) => this.handleSlackFrame(data, from, generation),
        onClose: () => {
          closedDuringSetup = true;
          this.handleSlackClose(generation);
        },
      });
      if (generation !== this.slack.generation) {
        socket.close();
        this.scheduleSlackReconnectIfNeeded();
        return;
      }
      const envBotUserId = this.env[SLACK_BOT_USER_ID_ENV]?.trim() || null;
      const botToken = this.env[SLACK_BOT_TOKEN_ENV]?.trim() || null;
      const socketResolved =
        socket.botUserIdResolved === true || typeof socket.botUserId === "string";
      const botUserId =
        envBotUserId ??
        (socketResolved
          ? (socket.botUserId ?? null)
          : botToken
            ? await resolveSlackBotUserId(botToken)
            : null);
      if (generation !== this.slack.generation) {
        socket.close();
        this.scheduleSlackReconnectIfNeeded();
        return;
      }
      if (closedDuringSetup) {
        this.scheduleSlackReconnectIfNeeded();
        return;
      }
      this.slack.socket = socket;
      this.slack.botUserId = botUserId;
      this.slack.attempt = 0;
      await this.reportSlackError(null);
      this.scheduleSlackReconnectIfNeeded();
    } catch (err) {
      if (generation !== this.slack.generation) {
        this.scheduleSlackReconnectIfNeeded();
        return;
      }
      await this.reportSlackError(`Slack connection failed: ${errorMessage(err)}`);
      this.scheduleSlackReconnect();
    }
  }

  private scheduleSlackReconnectIfNeeded(): void {
    if (
      !this.stopped &&
      !this.deps.isSafeMode() &&
      !this.slack.socket &&
      this.enabledSlackSubscriptions().length > 0
    ) {
      this.scheduleSlackReconnect();
    }
  }

  private handleSlackClose(generation: number): void {
    if (generation !== this.slack.generation) {
      return;
    }
    this.slack.socket = null;
    this.scheduleSlackReconnect();
  }

  private scheduleSlackReconnect(): void {
    if (this.stopped || this.slack.reconnectTimer) {
      return;
    }
    const delay = Math.min(SLACK_BACKOFF_BASE_MS * 2 ** this.slack.attempt, SLACK_BACKOFF_MAX_MS);
    this.slack.attempt += 1;
    this.slack.reconnectTimer = setTimeout(() => {
      this.slack.reconnectTimer = null;
      void this.reconcileSlack();
    }, delay);
    this.slack.reconnectTimer.unref();
  }

  private handleSlackFrame(data: string, socket: SlackSocket, generation: number): void {
    const envelope = parseSlackEnvelope(data);
    if (!envelope) {
      return;
    }
    if (envelope.envelopeId) {
      try {
        socket.send(JSON.stringify({ envelope_id: envelope.envelopeId }));
      } catch {
        // The socket is closing; Slack redelivers unacknowledged envelopes.
      }
    }
    if (generation !== this.slack.generation) {
      return;
    }
    if (envelope.botUserId && !this.slack.botUserId) {
      this.slack.botUserId = envelope.botUserId;
    }
    if (envelope.type === "disconnect") {
      this.dropSlackSocket();
      this.slack.attempt = 0;
      void this.reconcileSlack();
      return;
    }
    const event = envelope.event;
    if (event) {
      this.slackQueue = this.slackQueue.then(() => this.dispatchSlackEvent(event));
    }
  }

  private hasPendingSlackRetry(subscriptionId: string): boolean {
    return this.slackRetryQueue.some((item) => item.subscriptionId === subscriptionId);
  }

  private recordDroppedSlackRetry(dropped: PendingSlackRetry): void {
    const nextCount = (this.slackRetryDroppedCounts.get(dropped.subscriptionId) ?? 0) + 1;
    this.slackRetryDroppedCounts.set(dropped.subscriptionId, nextCount);
    console.warn(
      `[subscriptions] slack retry queue overflow: dropped ${dropped.external.dedupeKey} for subscription ${dropped.subscriptionId} (total dropped: ${nextCount})`,
    );
  }

  private enqueueSlackRetry(item: PendingSlackRetry): void {
    const duplicate = this.slackRetryQueue.some(
      (queued) =>
        queued.subscriptionId === item.subscriptionId &&
        queued.external.dedupeKey === item.external.dedupeKey,
    );
    if (duplicate) {
      return;
    }
    if (this.slackRetryQueue.length >= MAX_SLACK_RETRY_QUEUE) {
      const dropped = this.slackRetryQueue.shift();
      if (dropped) {
        this.recordDroppedSlackRetry(dropped);
      }
    }
    this.slackRetryQueue.push(item);
  }

  private async flushSlackRetries(): Promise<void> {
    if (this.slackRetryQueue.length === 0 || !this.canFire()) {
      return;
    }
    const pending = this.slackRetryQueue.splice(0, this.slackRetryQueue.length);
    const blockedSubs = new Set<string>();
    const remaining: PendingSlackRetry[] = [];
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      if (!item) {
        continue;
      }
      if (!this.canFire()) {
        remaining.push(...pending.slice(i));
        break;
      }
      if (blockedSubs.has(item.subscriptionId)) {
        remaining.push(item);
        continue;
      }
      const subscription = this.deps.getSubscription(item.subscriptionId);
      if (
        !subscription?.enabled ||
        subscription.config.source !== "slack" ||
        !subscriptionConfigsEqual(item.acceptedConfig, subscription.config)
      ) {
        continue;
      }
      const effectiveBotUserId = this.slack.botUserId ?? item.matchedBotUserId;
      if (
        subscription.config.mentionOnly &&
        item.event.type !== "app_mention" &&
        effectiveBotUserId === null
      ) {
        blockedSubs.add(item.subscriptionId);
        remaining.push(item);
        continue;
      }
      if (!matchesSlackSubscription(subscription.config, item.event, effectiveBotUserId)) {
        continue;
      }
      const streams = readStreams(subscription);
      const cursor = streams.get(SLACK_STREAM) ?? initialStreamCursor(subscription.createdAt);
      if (!isEventNew(cursor, item.external)) {
        continue;
      }
      streams.set(SLACK_STREAM, advanceStreamCursor(cursor, item.external, false));
      try {
        await this.deps.recordTrigger({
          subscription,
          trigger: buildTrigger(subscription, item.external),
          cursorStateJson: serializeStreams(streams),
        });
        await this.reportState(subscription, null);
      } catch (err) {
        const latest = this.deps.getSubscription(subscription.id);
        if (!latest?.enabled || hasSubscriptionConfigChanged(subscription, latest)) {
          continue;
        }
        await this.reportState(latest, `recording trigger failed: ${errorMessage(err)}`);
        blockedSubs.add(item.subscriptionId);
        remaining.push(item);
      }
    }
    if (remaining.length > 0) {
      const merged = [...remaining, ...this.slackRetryQueue];
      const overflow = merged.length - MAX_SLACK_RETRY_QUEUE;
      if (overflow > 0) {
        for (const dropped of merged.slice(0, overflow)) {
          this.recordDroppedSlackRetry(dropped);
        }
      }
      this.slackRetryQueue.splice(
        0,
        this.slackRetryQueue.length,
        ...merged.slice(-MAX_SLACK_RETRY_QUEUE),
      );
    }
  }

  private async dispatchSlackEvent(event: SlackMessageEvent): Promise<void> {
    if (!this.canFire()) {
      return;
    }
    const external = slackEventToExternal(event);
    for (const listed of this.enabledSlackSubscriptions()) {
      if (!this.canFire()) {
        return;
      }
      const subscription = this.deps.getSubscription(listed.id);
      if (!subscription?.enabled) {
        continue;
      }
      const config = subscription.config;
      const matchedBotUserId = this.slack.botUserId;
      if (config.source !== "slack" || !matchesSlackSubscription(config, event, matchedBotUserId)) {
        continue;
      }
      const streams = readStreams(subscription);
      const cursor = streams.get(SLACK_STREAM) ?? initialStreamCursor(subscription.createdAt);
      if (!isEventNew(cursor, external)) {
        continue;
      }
      if (this.hasPendingSlackRetry(subscription.id)) {
        this.enqueueSlackRetry({
          subscriptionId: subscription.id,
          acceptedConfig: structuredClone(subscription.config),
          event,
          external,
          matchedBotUserId,
        });
        continue;
      }
      streams.set(SLACK_STREAM, advanceStreamCursor(cursor, external, false));
      try {
        await this.deps.recordTrigger({
          subscription,
          trigger: buildTrigger(subscription, external),
          cursorStateJson: serializeStreams(streams),
        });
      } catch (err) {
        const latest = this.deps.getSubscription(subscription.id);
        if (!latest?.enabled || hasSubscriptionConfigChanged(subscription, latest)) {
          continue;
        }
        await this.reportState(latest, `recording trigger failed: ${errorMessage(err)}`);
        this.enqueueSlackRetry({
          subscriptionId: subscription.id,
          acceptedConfig: structuredClone(subscription.config),
          event,
          external,
          matchedBotUserId,
        });
      }
    }
  }
}
