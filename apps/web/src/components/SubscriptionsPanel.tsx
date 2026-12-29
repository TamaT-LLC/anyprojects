import {
  ALL_SUBSCRIPTION_SOURCES,
  type GithubPrSubscriptionEvent,
  getGithubPrOneShotWatch,
  isValidCronExpression,
  type ProjectRepository,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SubscriptionSource,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { tParts, t as tr } from "../i18n/index.js";

import { ConfirmAction } from "./ConfirmationDialog.js";
import {
  type CreateSubscriptionInput,
  countEnabledSubscriptions,
  formatSubscriptionSourceLabel,
  getPrWatchStatus,
  isExternalSubscriptionSource,
  isUntrustedSubscription,
  PrWatchBadge,
  SubscriptionSourceBadge,
  UntrustedBadge,
} from "./subscription-meta.js";
import { Badge, Button, Card, FieldLabel, Input, Notice, Select, Textarea } from "./ui/index.js";

export {
  type CreateSubscriptionInput,
  countEnabledSubscriptions,
  formatSubscriptionSourceLabel,
  isExternalSubscriptionSource,
  isUntrustedSubscription,
  SubscriptionSourceBadge,
  UntrustedBadge,
} from "./subscription-meta.js";

export const GITHUB_PR_EVENT_OPTIONS: readonly {
  readonly value: GithubPrSubscriptionEvent;
  readonly label: string;
}[] = [
  {
    value: "opened",
    get label() {
      return tr("PR opened");
    },
  },
  {
    value: "review_comment",
    get label() {
      return tr("Review comment");
    },
  },
  {
    value: "issue_comment",
    get label() {
      return tr("Issue comment");
    },
  },
];

const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const SLACK_CHANNEL_PATTERN = /^[A-Z0-9]{3,}$/;
const CRON_WHITESPACE_RE = /\s+/;

export interface SubscriptionDraft {
  readonly onlyWhenChanged?: boolean;
  readonly source: SubscriptionSource;
  readonly name: string;
  readonly repo: string;
  readonly prEvents: readonly GithubPrSubscriptionEvent[];
  readonly branch: string;
  readonly channelId: string;
  readonly mentionOnly: boolean;
  readonly schedule: string;
  readonly prompt: string;
}

export const DEFAULT_SUBSCRIPTION_DRAFT: SubscriptionDraft = {
  source: "github_pr",
  name: "",
  repo: "",
  prEvents: ["opened", "review_comment"],
  branch: "",
  channelId: "",
  mentionOnly: true,
  schedule: "0 9 * * 1-5",
  prompt: "",
};

const GITHUB_PATH = /(?:^|[/@])github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/|$)/i;

export function inferGithubRepoSlugs(
  repositories: readonly ProjectRepository[] | undefined,
): readonly string[] {
  const slugs = new Map<string, string>();
  for (const repo of [...(repositories ?? [])].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary),
  )) {
    if (repo.kind === "folder") continue;
    const slug = GITHUB_PATH.exec(repo.rootPath)?.[1];
    if (
      slug &&
      REPO_PATTERN.test(slug) &&
      !slug.split("/").some((part) => part === "." || part === "..") &&
      !slugs.has(slug.toLowerCase())
    )
      slugs.set(slug.toLowerCase(), slug);
  }
  return [...slugs.values()];
}

const presets = [
  ["Every hour", "0 * * * *"],
  ["Daily 9:00", "0 9 * * *"],
  ["Weekdays 9:00", "0 9 * * 1-5"],
  ["Weekdays 18:00", "0 18 * * 1-5"],
  ["Mon 9:00", "0 9 * * 1"],
] as const;

const SIMPLE_CRON = /^(\d{1,2}) (\*|\d{1,2}) \* \* (\*|1-5|1)$/;
export function describeCronSchedule(schedule: string): string {
  const normalized = schedule.trim().split(CRON_WHITESPACE_RE).join(" ");
  const match = SIMPLE_CRON.exec(normalized);
  if (match && isValidCronExpression(normalized)) {
    const minute = String(match[1]).padStart(2, "0");
    const hour = match[2];
    const day = match[3];
    if (hour === "*" && day === "*") return tr("Every hour at :{p0}", { p0: minute });
    if (hour !== "*") {
      const days =
        day === "*" ? tr("Every day") : day === "1" ? tr("Every Monday") : tr("Weekdays (Mon–Fri)");
      return tr("{p0} at {p1}:{p2} local time", {
        p0: days,
        p1: String(hour).padStart(2, "0"),
        p2: minute,
      });
    }
  }
  return tr("Custom 5-field schedule (local time)");
}

export const STARTER_RECIPES = [
  {
    get label() {
      return tr("Watch PR reviews");
    },
    draft: {
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      get name() {
        return tr("PR Review Watch");
      },
    },
  },
  {
    get label() {
      return tr("Investigate CI failures");
    },
    draft: {
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      source: "github_ci",
      get name() {
        return tr("CI Failure Watch");
      },
    },
  },
  {
    get label() {
      return tr("Weekday morning check-in");
    },
    draft: {
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      source: "cron",
      get name() {
        return tr("Weekday Morning Digest");
      },
      prompt:
        "Review current Tasks, open PRs/CI status, and Shared Context, then summarize today's top priorities and any blocked items.",
    },
  },
  {
    get label() {
      return tr("Hourly progress check");
    },
    draft: {
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      source: "cron",
      get name() {
        return tr("Hourly Status Check");
      },
      schedule: "0 * * * *",
      prompt: "Check active Workers and pending reviews, and summarize anything needing attention.",
    },
  },
  {
    get label() {
      return tr("Operations cockpit checkup");
    },
    draft: {
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      source: "cron",
      get name() {
        return tr("Operations cockpit checkup");
      },
      schedule: "0 9 * * 1-5",
      get prompt() {
        return tr(
          "Use list_workers to review active and blocked Workers and check Tasks. Read decisions with read_shared_context and propose curate_shared_context only if they need consolidation. Summarize next actions or show a triage board with present_interactive.",
        );
      },
    },
  },
  {
    get label() {
      return tr("Routing and model generation checkup");
    },
    draft: {
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      source: "cron",
      get name() {
        return tr("Routing and model generation checkup");
      },
      schedule: "0 10 * * 1",
      get prompt() {
        return tr(
          "Use get_routing_config to inspect first-pass, final pass and clean-review rates by slot and model generation, and identify new generations. Call propose_routing_update only when concrete results or a new generation justify a change.",
        );
      },
    },
  },
] as const;

export type SubscriptionDraftResult =
  | { readonly ok: true; readonly name: string; readonly config: SubscriptionConfig }
  | { readonly ok: false; readonly error: string };

function defaultSubscriptionName(draft: SubscriptionDraft): string {
  switch (draft.source) {
    case "github_pr":
      return `PRs · ${draft.repo.trim()}`;
    case "github_ci":
      return `CI · ${draft.repo.trim()}${draft.branch.trim() ? `@${draft.branch.trim()}` : ""}`;
    case "slack":
      return `Slack · ${draft.channelId.trim()}`;
    case "cron":
      return `Cron · ${draft.schedule.trim()}`;
  }
}

/** Validates a create-form draft and builds the typed `SubscriptionConfig`. */
export function buildSubscriptionConfigFromDraft(
  draft: SubscriptionDraft,
): SubscriptionDraftResult {
  const repo = draft.repo.trim();
  let config: SubscriptionConfig;
  switch (draft.source) {
    case "github_pr": {
      if (!REPO_PATTERN.test(repo)) {
        return { ok: false, error: tr("Repository must look like owner/name.") };
      }
      if (draft.prEvents.length === 0) {
        return { ok: false, error: tr("Select at least one PR event.") };
      }
      config = { source: "github_pr", repo, events: [...draft.prEvents] };
      break;
    }
    case "github_ci": {
      if (!REPO_PATTERN.test(repo)) {
        return { ok: false, error: tr("Repository must look like owner/name.") };
      }
      const branch = draft.branch.trim();
      config = { source: "github_ci", repo, ...(branch.length > 0 ? { branch } : {}) };
      break;
    }
    case "slack": {
      const channelId = draft.channelId.trim();
      if (!SLACK_CHANNEL_PATTERN.test(channelId)) {
        return {
          ok: false,
          error: tr("Slack channel ID must be uppercase letters/digits (e.g. C0123456789)."),
        };
      }
      config = { source: "slack", channelId, mentionOnly: draft.mentionOnly };
      break;
    }
    case "cron": {
      const schedule = draft.schedule.trim().split(CRON_WHITESPACE_RE).join(" ");
      if (!isValidCronExpression(schedule)) {
        return {
          ok: false,
          error: tr("Cron schedule must be 5 numeric fields (min hour dom mon dow)."),
        };
      }
      const prompt = draft.prompt.trim();
      if (prompt.length === 0) {
        return { ok: false, error: tr("Cron prompt is required.") };
      }
      config = { source: "cron", schedule, prompt, onlyWhenChanged: draft.onlyWhenChanged ?? true };
      break;
    }
  }
  const name = draft.name.trim() || defaultSubscriptionName(draft);
  return { ok: true, name, config };
}

export function summarizeSubscriptionConfig(config: SubscriptionConfig): string {
  switch (config.source) {
    case "github_pr": {
      const watch = getGithubPrOneShotWatch(config);
      if (watch) {
        const signals = [
          ...(watch.watchChecks !== false ? [tr("Checks finished")] : []),
          ...(watch.watchReviewsAndComments !== false ? [tr("New reviews or comments")] : []),
          ...(watch.watchStateChange !== false ? [tr("Merged or closed")] : []),
        ];
        return `${config.repo}#${watch.prNumber} · ${signals.join(", ")}`;
      }
      return `${config.repo} · ${config.events.map((event) => tr(event)).join(", ")}`;
    }
    case "github_ci":
      return `${config.repo}${config.branch ? ` @ ${config.branch}` : ""}`;
    case "slack":
      return `${config.channelId}${config.mentionOnly ? tr(" · mentions only") : tr(" · all messages")}`;
    case "cron":
      return `${config.schedule} · ${config.prompt}`;
  }
}

export function formatSubscriptionTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return tr("never");
  }
  return new Date(ms).toLocaleString();
}

export interface SubscriptionsPanelProps {
  readonly repositories?: readonly ProjectRepository[];
  readonly projectId: string | undefined;
  readonly projectName: string | undefined;
  readonly subscriptions: readonly SubscriptionRecord[];
  readonly isConnected: boolean;
  /** `isCommandAllowedForAuthContext("CreateSubscription", ctx)` and friends. */
  readonly canManage: boolean;
  readonly onCreate: (input: CreateSubscriptionInput) => boolean;
  readonly onToggleEnabled: (subscriptionId: string, enabled: boolean) => void;
  readonly onPollNow: (subscriptionId: string) => void;
  readonly onDelete: (subscriptionId: string, onlyStoppedPrWatch?: boolean) => void;
}

const POLL_FEEDBACK_MS = 5000;

function scheduleFeedbackReset(reset: () => void): () => void {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    const signal = AbortSignal.timeout(POLL_FEEDBACK_MS);
    signal.addEventListener("abort", reset, { once: true });
    return () => signal.removeEventListener("abort", reset);
  }
  if (typeof requestAnimationFrame !== "function") {
    queueMicrotask(reset);
    return () => {};
  }
  const deadline = performance.now() + POLL_FEEDBACK_MS;
  const check = (now: number) => {
    if (now >= deadline) reset();
    else frame = requestAnimationFrame(check);
  };
  let frame = requestAnimationFrame(check);
  return () => cancelAnimationFrame(frame);
}

export function SubscriptionsPanel(props: SubscriptionsPanelProps) {
  const stopped = createMemo(() =>
    props.subscriptions.filter(
      (sub) =>
        sub.projectId === props.projectId &&
        !sub.enabled &&
        getGithubPrOneShotWatch(sub.config) !== null,
    ),
  );
  const repos = createMemo(() => inferGithubRepoSlugs(props.repositories));
  const [draft, setDraft] = createSignal<SubscriptionDraft>(DEFAULT_SUBSCRIPTION_DRAFT);
  const [deleting, setDeleting] = createSignal<string>();
  const [showForm, setShowForm] = createSignal(false);

  const [showError, setShowError] = createSignal(false);

  const draftResult = createMemo(() => buildSubscriptionConfigFromDraft(draft()));
  const submitError = () => {
    const result = draftResult();
    return showError() && !result.ok ? result.error : null;
  };
  const cronValid = createMemo(() => isValidCronExpression(draft().schedule));
  const draftIsExternal = createMemo(() => isExternalSubscriptionSource(draft().source));
  const enabledCount = createMemo(() => countEnabledSubscriptions(props.subscriptions));
  const canEdit = createMemo(() => props.isConnected && props.canManage && !!props.projectId);

  const patchDraft = (patch: Partial<SubscriptionDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setShowError(false);
  };

  const selectSource = (source: SubscriptionSource) => {
    const github = source === "github_pr" || source === "github_ci";
    patchDraft({
      source,
      repo: github && !draft().repo.trim() ? (repos()[0] ?? "") : draft().repo,
    });
  };

  const togglePrEvent = (event: GithubPrSubscriptionEvent, checked: boolean) => {
    const current = draft().prEvents;
    const next = checked
      ? Array.from(new Set([...current, event]))
      : current.filter((value) => value !== event);
    patchDraft({ prEvents: next });
  };

  const handleSubmit = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!canEdit()) {
      return;
    }
    const result = draftResult();
    if (!result.ok) {
      setShowError(true);
      return;
    }
    const sent = props.onCreate({ name: result.name, config: result.config, enabled: true });
    if (sent) {
      setDraft({ ...DEFAULT_SUBSCRIPTION_DRAFT, source: draft().source });
      setShowForm(false);
    }
  };

  return (
    <section aria-label={tr("Subscriptions Panel")} class="space-y-3">
      <div class="flex items-center justify-between px-0.5">
        <div class="min-w-0">
          <span>{tr("Subscriptions")}</span>
          <span class="ml-1.5">
            {tr("{p0}/{p1} enabled", { p0: enabledCount(), p1: props.subscriptions.length })}
          </span>
        </div>
      </div>
      <Show when={stopped().length > 0 && canEdit()}>
        <Button
          data-prune-stopped-watches
          size="sm"
          class="max-w-full"
          singleClick
          title={tr(
            "Watches with pending notifications or notifications being processed will be kept.",
          )}
          onClick={() => {
            for (const sub of stopped()) props.onDelete(sub.id, true);
          }}
        >
          <span class="block min-w-0 truncate">
            {tr("Clear stopped PR watches ({p0})", { p0: stopped().length })}
          </span>
        </Button>
      </Show>
      <p class="ap-help">{tr("Ask the Coordinator in chat to propose a watch.")}</p>
      <Show
        when={props.subscriptions.length > 0}
        fallback={
          <Card padding="sm" tone="inset">
            <div class="text-center">
              {tr("No subscriptions for {p0} yet", { p0: props.projectName ?? tr("this project") })}
            </div>
          </Card>
        }
      >
        <ul class="space-y-2">
          <For each={props.subscriptions}>
            {(sub) => {
              const label = () => (sub.source === "cron" ? tr("Run now") : tr("Check now"));
              const watch = () => getGithubPrOneShotWatch(sub.config);
              // The server rejects restarting a watch whose deadline has passed.
              const cannotRestart = () => {
                const current = watch();
                return !sub.enabled && current !== null && current.expiresAt <= Date.now();
              };
              const [pending, setPending] =
                createSignal<Pick<SubscriptionRecord, "lastTriggeredAt" | "lastError">>();
              const requested = () =>
                pending()?.lastTriggeredAt === sub.lastTriggeredAt &&
                pending()?.lastError === sub.lastError;
              let cancel: (() => void) | undefined;
              onCleanup(() => cancel?.());
              const request = () => {
                if (requested()) return;
                cancel?.();
                setPending({ lastTriggeredAt: sub.lastTriggeredAt, lastError: sub.lastError });
                cancel = scheduleFeedbackReset(() => setPending(undefined));
                props.onPollNow(sub.id);
              };
              return (
                <li
                  data-subscription-id={sub.id}
                  data-subscription-enabled={sub.enabled ? "true" : "false"}
                >
                  <Card padding="sm" tone={sub.enabled ? "default" : "inset"}>
                    <div class="space-y-1.5">
                      <div class="flex items-center justify-between gap-2">
                        <strong class="min-w-0">{sub.name}</strong>
                        <FieldLabel class="flex shrink-0 items-center gap-1 select-none">
                          <Input
                            type="checkbox"
                            aria-label={tr("Enable subscription {p0}", { p0: sub.name })}
                            checked={sub.enabled}
                            disabled={!canEdit() || cannotRestart()}
                            onChange={(ev) => {
                              const next = ev.currentTarget.checked;
                              ev.currentTarget.checked = sub.enabled;
                              props.onToggleEnabled(sub.id, next);
                            }}
                          />
                          {sub.enabled ? tr("On") : tr("Off")}
                        </FieldLabel>
                      </div>
                      <div class="flex flex-wrap items-center gap-1.5">
                        <SubscriptionSourceBadge source={sub.source} />
                        <Show when={watch()}>
                          {(current) => (
                            <PrWatchBadge
                              prNumber={current().prNumber}
                              status={getPrWatchStatus(sub) ?? "stopped"}
                            />
                          )}
                        </Show>
                        <Show when={isUntrustedSubscription(sub)}>
                          <UntrustedBadge />
                        </Show>
                      </div>
                      <div class="ap-help">{summarizeSubscriptionConfig(sub.config)}</div>
                      <div class="flex items-center justify-between gap-2">
                        <span class="ap-help">
                          {sub.lastTriggeredAt
                            ? tr("Last triggered {p0}", {
                                p0: formatSubscriptionTimestamp(sub.lastTriggeredAt),
                              })
                            : tr("No events yet")}
                        </span>
                      </div>
                      <div role="status" class="empty:hidden">
                        {requested() &&
                          (sub.source === "cron"
                            ? tr("Requested run — check Coordinator")
                            : tr("Polling requested…"))}
                      </div>
                      <Show when={sub.lastError}>
                        {(err) => (
                          <Notice tone="danger" data-subscription-error="true" class="break-words">
                            {err()}
                          </Notice>
                        )}
                      </Show>
                      <div class="flex items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          type="button"
                          data-subscription-poll={sub.id}
                          aria-label={`${label()}: ${sub.name}`}
                          disabled={!canEdit() || !sub.enabled || requested()}
                          onClick={request}
                        >
                          {label()}
                        </Button>
                        <Button
                          size="sm"
                          type="button"
                          data-subscription-delete={sub.id}
                          aria-label={tr("Delete subscription {p0}", { p0: sub.name })}
                          disabled={!canEdit()}
                          onClick={() => setDeleting(sub.id)}
                        >
                          {tr("Delete")}
                        </Button>
                      </div>
                      <Show when={deleting() === sub.id}>
                        <ConfirmAction
                          title={tr("Delete “{p0}”?", { p0: sub.name })}
                          description={tr(
                            "This removes the subscription. You can switch it off instead to keep its settings.",
                          )}
                          action={tr("Delete subscription")}
                          disabled={!canEdit()}
                          onClose={() => setDeleting(undefined)}
                          onConfirm={() => props.onDelete(sub.id)}
                        />
                      </Show>
                    </div>
                  </Card>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <details
        data-manual-subscription-disclosure="true"
        open={showForm()}
        onToggle={(e) => {
          setShowForm(e.currentTarget.open);
          if (e.currentTarget.open) selectSource(draft().source);
        }}
      >
        <summary class="cursor-pointer">{tr("Manual setup")}</summary>{" "}
        <p class="ap-help">
          {tParts(
            "Wake this project’s {coordinator} automatically. Local Cron schedules are trusted by default. One-shot PR watches from the Coordinator are also trusted because they carry only counts and states. Both can start Workers automatically. Other GitHub PR, GitHub CI and Slack events are UNTRUSTED. The Coordinator can investigate them, but needs your approval before starting Workers.",
            { coordinator: <strong>Coordinator</strong> },
          )}
        </p>
        <Show when={!props.canManage}>
          <p class="px-2.5 py-1.5">
            {tr("You can manage subscriptions from the host or a device with full access.")}
          </p>
        </Show>
        <Show when={canEdit()}>
          <div class="space-y-1.5">
            <p>{tr("Starter recipes · Select one to review before creating")}</p>
            <div class="flex flex-wrap gap-1.5">
              <For each={STARTER_RECIPES}>
                {(recipe) => (
                  <Button
                    size="sm"
                    variant="ghost"
                    class="max-w-full h-auto py-1.5 whitespace-normal text-left wrap-anywhere"
                    type="button"
                    data-cron-recipe={
                      recipe.draft.source === "cron" ? recipe.draft.schedule : undefined
                    }
                    onClick={() => {
                      setDraft({ ...recipe.draft, repo: repos()[0] ?? "" });
                      setShowError(false);
                    }}
                  >
                    {recipe.label}
                  </Button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={canEdit()}>
          <form aria-label={tr("Create Subscription")} onSubmit={handleSubmit}>
            <Card padding="sm">
              <div class="relative isolate space-y-2">
                <div class="grid grid-cols-2 gap-2">
                  <FieldLabel class="space-y-0.5">
                    <span>{tr("Source")}</span>
                    <Select
                      aria-label={tr("Subscription Source")}
                      value={draft().source}
                      onChange={(ev) => selectSource(ev.currentTarget.value as SubscriptionSource)}
                      class="w-full"
                    >
                      <For each={ALL_SUBSCRIPTION_SOURCES}>
                        {(source) => (
                          <option value={source}>{formatSubscriptionSourceLabel(source)}</option>
                        )}
                      </For>
                    </Select>
                  </FieldLabel>
                  <FieldLabel class="space-y-0.5">
                    <span>{tr("Name (optional)")}</span>
                    <Input
                      type="text"
                      aria-label={tr("Subscription Name")}
                      placeholder={tr("Auto-named")}
                      value={draft().name}
                      onInput={(ev) => patchDraft({ name: ev.currentTarget.value })}
                      class="w-full"
                    />
                  </FieldLabel>
                </div>

                <Show when={draftIsExternal()}>
                  <Notice tone="danger" class="flex items-start gap-1.5">
                    <UntrustedBadge />
                    <span>
                      {tr(
                        "Text from this source is authored outside this machine. Worker spawns and arena forks it triggers always wait for explicit human approval.",
                      )}
                    </span>
                  </Notice>
                </Show>

                <Show when={draft().source === "github_pr" || draft().source === "github_ci"}>
                  <Show when={repos().length > 1}>
                    <div class="flex flex-wrap gap-1">
                      <For each={repos()}>
                        {(repo) => (
                          <Button
                            size="sm"
                            variant={draft().repo === repo ? "primary" : "secondary"}
                            class="max-w-full h-auto py-1.5 whitespace-normal text-left wrap-anywhere"
                            type="button"
                            aria-pressed={draft().repo === repo}
                            onClick={() => patchDraft({ repo })}
                          >
                            {repo}
                          </Button>
                        )}
                      </For>
                    </div>
                  </Show>
                  <Input
                    type="text"
                    aria-label={tr("GitHub Repository")}
                    placeholder="owner/name"
                    value={draft().repo}
                    onInput={(ev) => patchDraft({ repo: ev.currentTarget.value })}
                    class="w-full"
                  />
                  <p class="ap-help">
                    {tr(
                      "Polls via local gh CLI every 60s · Only new events after creation trigger.",
                    )}
                  </p>
                </Show>
                <Switch>
                  <Match when={draft().source === "github_pr"}>
                    <fieldset aria-label={tr("GitHub PR Events")} class="flex flex-wrap gap-2.5">
                      <For each={GITHUB_PR_EVENT_OPTIONS}>
                        {(option) => (
                          <FieldLabel class="flex items-center gap-1 select-none">
                            <Input
                              type="checkbox"
                              aria-label={tr("PR Event: {p0}", { p0: option.label })}
                              checked={draft().prEvents.includes(option.value)}
                              onChange={(ev) =>
                                togglePrEvent(option.value, ev.currentTarget.checked)
                              }
                            />
                            {option.label}
                          </FieldLabel>
                        )}
                      </For>
                    </fieldset>
                  </Match>
                  <Match when={draft().source === "github_ci"}>
                    <Input
                      type="text"
                      aria-label={tr("CI Branch")}
                      placeholder={tr("Branch (optional, default branch)")}
                      value={draft().branch}
                      onInput={(ev) => patchDraft({ branch: ev.currentTarget.value })}
                      class="w-full"
                    />
                  </Match>
                  <Match when={draft().source === "slack"}>
                    <p class="ap-help break-words">
                      {tr(
                        "For Slack Socket Mode, start the AnyProjects daemon with ANYPROJECTS_SLACK_APP_TOKEN (xapp-…) and ANYPROJECTS_SLACK_BOT_TOKEN (xoxb-…). Find the Channel ID (C…) at the bottom of Slack channel details.",
                      )}
                    </p>
                    <Input
                      type="text"
                      aria-label={tr("Slack Channel ID")}
                      placeholder="C0123456789"
                      value={draft().channelId}
                      onInput={(ev) => patchDraft({ channelId: ev.currentTarget.value })}
                      class="w-full"
                    />
                    <FieldLabel class="flex items-center gap-1.5 select-none">
                      <Input
                        type="checkbox"
                        aria-label={tr("Slack Mentions Only")}
                        checked={draft().mentionOnly}
                        onChange={(ev) => patchDraft({ mentionOnly: ev.currentTarget.checked })}
                      />
                      {tr("Only messages that mention the bot")}
                    </FieldLabel>
                  </Match>
                  <Match when={draft().source === "cron"}>
                    <FieldLabel class="flex items-center gap-1.5">
                      <Input
                        type="checkbox"
                        checked={draft().onlyWhenChanged ?? true}
                        onChange={(ev) => patchDraft({ onlyWhenChanged: ev.currentTarget.checked })}
                      />
                      {tr("Only wake when project or repo state changed (0 tokens when idle)")}
                    </FieldLabel>
                    <div class="flex flex-wrap gap-1">
                      <For each={presets}>
                        {([label, schedule]) => (
                          <Button
                            size="sm"
                            variant={draft().schedule === schedule ? "primary" : "secondary"}
                            class="max-w-full h-auto py-1.5 whitespace-normal text-left wrap-anywhere"
                            type="button"
                            aria-pressed={draft().schedule === schedule}
                            onClick={() => patchDraft({ schedule })}
                          >
                            {tr(label)}
                          </Button>
                        )}
                      </For>
                    </div>
                    <Input
                      type="text"
                      aria-label={tr("Cron Schedule")}
                      aria-invalid={!cronValid()}
                      placeholder={tr("min hour day-of-month month day-of-week")}
                      value={draft().schedule}
                      onInput={(ev) => patchDraft({ schedule: ev.currentTarget.value })}
                      class="w-full"
                    />
                    <Badge
                      tone={cronValid() ? "success" : "danger"}
                      data-cron-valid={cronValid() ? "true" : "false"}
                    >
                      {cronValid()
                        ? describeCronSchedule(draft().schedule)
                        : tr("Invalid: use 5 numeric fields")}
                    </Badge>
                    <Textarea
                      rows={2}
                      aria-label={tr("Cron Prompt")}
                      placeholder={tr(
                        "Prompt delivered to the Coordinator when the schedule fires",
                      )}
                      value={draft().prompt}
                      onInput={(ev) => patchDraft({ prompt: ev.currentTarget.value })}
                      class="w-full resize-y"
                    />
                  </Match>
                </Switch>

                <Show when={submitError()}>
                  {(err) => (
                    <Notice tone="caution" data-subscription-form-error="true">
                      {err()}
                    </Notice>
                  )}
                </Show>

                <Button
                  size="sm"
                  variant="primary"
                  type="submit"
                  disabled={!canEdit() || !draftResult().ok}
                  class="w-full"
                >
                  {tr("Create Subscription")}
                </Button>
              </div>
            </Card>
          </form>
        </Show>
      </details>
    </section>
  );
}
