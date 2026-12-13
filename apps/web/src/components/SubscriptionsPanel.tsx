import {
  ALL_SUBSCRIPTION_SOURCES,
  type GithubPrSubscriptionEvent,
  isValidCronExpression,
  resolveSubscriptionConfigTrustLevel,
  resolveSubscriptionTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SubscriptionSource,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { ConfirmAction } from "./ConfirmationDialog.js";

export const GITHUB_PR_EVENT_OPTIONS: readonly {
  readonly value: GithubPrSubscriptionEvent;
  readonly label: string;
}[] = [
  { value: "opened", label: "PR opened" },
  { value: "review_comment", label: "Review comment" },
  { value: "issue_comment", label: "Issue comment" },
];

const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const SLACK_CHANNEL_PATTERN = /^[A-Z0-9]{3,}$/;

export interface SubscriptionDraft {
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

export type SubscriptionDraftResult =
  | { readonly ok: true; readonly name: string; readonly config: SubscriptionConfig }
  | { readonly ok: false; readonly error: string };

export function formatSubscriptionSourceLabel(source: SubscriptionSource): string {
  switch (source) {
    case "github_pr":
      return "GitHub PR";
    case "github_ci":
      return "GitHub CI";
    case "slack":
      return "Slack";
    case "cron":
      return "Cron";
  }
}

/** External sources always resolve to `untrusted` (contracts single source of truth). */
export function isExternalSubscriptionSource(source: SubscriptionSource): boolean {
  return resolveSubscriptionTrustLevel(source) === "untrusted";
}

export function isUntrustedSubscription(record: Pick<SubscriptionRecord, "trustLevel" | "config">) {
  return (
    record.trustLevel === "untrusted" ||
    resolveSubscriptionConfigTrustLevel(record.config) === "untrusted"
  );
}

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
        return { ok: false, error: "Repository must look like owner/name." };
      }
      if (draft.prEvents.length === 0) {
        return { ok: false, error: "Select at least one PR event." };
      }
      config = { source: "github_pr", repo, events: [...draft.prEvents] };
      break;
    }
    case "github_ci": {
      if (!REPO_PATTERN.test(repo)) {
        return { ok: false, error: "Repository must look like owner/name." };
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
          error: "Slack channel ID must be uppercase letters/digits (e.g. C0123456789).",
        };
      }
      config = { source: "slack", channelId, mentionOnly: draft.mentionOnly };
      break;
    }
    case "cron": {
      const schedule = draft.schedule.trim().split(/\s+/).join(" ");
      if (!isValidCronExpression(schedule)) {
        return {
          ok: false,
          error: "Cron schedule must be 5 numeric fields (min hour dom mon dow).",
        };
      }
      const prompt = draft.prompt.trim();
      if (prompt.length === 0) {
        return { ok: false, error: "Cron prompt is required." };
      }
      config = { source: "cron", schedule, prompt };
      break;
    }
  }
  const name = draft.name.trim() || defaultSubscriptionName(draft);
  return { ok: true, name, config };
}

export function summarizeSubscriptionConfig(config: SubscriptionConfig): string {
  switch (config.source) {
    case "github_pr":
      return `${config.repo} · ${config.events.join(", ")}`;
    case "github_ci":
      return `${config.repo}${config.branch ? ` @ ${config.branch}` : ""}`;
    case "slack":
      return `${config.channelId}${config.mentionOnly ? " · mentions only" : " · all messages"}`;
    case "cron":
      return `${config.schedule} · ${config.prompt}`;
  }
}

export function formatSubscriptionTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "never";
  }
  return new Date(ms).toLocaleString();
}

export function countEnabledSubscriptions(records: readonly SubscriptionRecord[]): number {
  return records.filter((record) => record.enabled).length;
}

function sourceBadgeClass(source: SubscriptionSource): string {
  switch (source) {
    case "github_pr":
      return "border-violet-500/40 bg-violet-500/15 text-violet-200";
    case "github_ci":
      return "border-sky-500/40 bg-sky-500/15 text-sky-200";
    case "slack":
      return "border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-200";
    case "cron":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-200";
  }
}

export function SubscriptionSourceBadge(props: { readonly source: SubscriptionSource }) {
  return (
    <span
      data-subscription-source={props.source}
      class={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase ${sourceBadgeClass(props.source)}`}
    >
      {formatSubscriptionSourceLabel(props.source)}
    </span>
  );
}

export function UntrustedBadge(props: { readonly title?: string }) {
  return (
    <span
      data-untrusted-badge="true"
      title={props.title ?? "External source: every triggered action requires human approval"}
      class="shrink-0 rounded border border-rose-500/50 bg-rose-500/20 px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase tracking-wide text-rose-200"
    >
      UNTRUSTED
    </span>
  );
}

export interface CreateSubscriptionInput {
  readonly name: string;
  readonly config: SubscriptionConfig;
  readonly enabled: boolean;
}

export interface SubscriptionsPanelProps {
  readonly projectId: string | undefined;
  readonly projectName: string | undefined;
  readonly subscriptions: readonly SubscriptionRecord[];
  readonly isConnected: boolean;
  /** `isCommandAllowedForAuthContext("CreateSubscription", ctx)` and friends. */
  readonly canManage: boolean;
  readonly onCreate: (input: CreateSubscriptionInput) => boolean;
  readonly onToggleEnabled: (subscriptionId: string, enabled: boolean) => void;
  readonly onPollNow: (subscriptionId: string) => void;
  readonly onDelete: (subscriptionId: string) => void;
}

export function SubscriptionsPanel(props: SubscriptionsPanelProps) {
  const [draft, setDraft] = createSignal<SubscriptionDraft>(DEFAULT_SUBSCRIPTION_DRAFT);
  const [deleting, setDeleting] = createSignal<string>();
  const [showForm, setShowForm] = createSignal(false);
  const [submitError, setSubmitError] = createSignal<string | null>(null);

  const draftResult = createMemo(() => buildSubscriptionConfigFromDraft(draft()));
  const cronValid = createMemo(() => isValidCronExpression(draft().schedule));
  const draftIsExternal = createMemo(() => isExternalSubscriptionSource(draft().source));
  const enabledCount = createMemo(() => countEnabledSubscriptions(props.subscriptions));
  const canEdit = createMemo(() => props.isConnected && props.canManage && !!props.projectId);

  const patchDraft = (patch: Partial<SubscriptionDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setSubmitError(null);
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
      setSubmitError(result.error);
      return;
    }
    const sent = props.onCreate({ name: result.name, config: result.config, enabled: true });
    if (sent) {
      setDraft({ ...DEFAULT_SUBSCRIPTION_DRAFT, source: draft().source });
      setShowForm(false);
    }
  };

  const fieldClass =
    "w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11.5px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50";

  return (
    <section aria-label="Subscriptions Panel" class="space-y-3">
      <div class="flex items-center justify-between px-0.5">
        <div class="min-w-0">
          <span class="text-[12px] font-semibold tracking-tight text-zinc-100">Subscriptions</span>
          <span class="ml-1.5 font-mono text-[10.5px] text-zinc-400">
            {enabledCount()}/{props.subscriptions.length} enabled
          </span>
        </div>
        <button
          type="button"
          aria-label="Toggle Create Subscription Form"
          aria-expanded={showForm()}
          disabled={!canEdit()}
          onClick={() => setShowForm((v) => !v)}
          class="rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
        >
          {showForm() ? "Cancel" : "+ Subscription"}
        </button>
      </div>

      <p class="ap-help">
        Send new events to this project. Requests from external sources require individual approval.
      </p>
      <Show when={!props.canManage}>
        <p class="rounded-lg border border-zinc-800 bg-zinc-900/50 px-2.5 py-1.5 text-[11px] text-zinc-400">
          You can manage subscriptions from the host or a device with full access.
        </p>
      </Show>

      <Show when={showForm() && canEdit()}>
        <form
          aria-label="Create Subscription"
          onSubmit={handleSubmit}
          class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-3"
        >
          <div class="grid grid-cols-2 gap-2">
            <label class="space-y-0.5 text-[10.5px] text-zinc-400">
              <span>Source</span>
              <select
                aria-label="Subscription Source"
                value={draft().source}
                onChange={(ev) =>
                  patchDraft({ source: ev.currentTarget.value as SubscriptionSource })
                }
                class={fieldClass}
              >
                <For each={ALL_SUBSCRIPTION_SOURCES}>
                  {(source) => (
                    <option value={source}>{formatSubscriptionSourceLabel(source)}</option>
                  )}
                </For>
              </select>
            </label>
            <label class="space-y-0.5 text-[10.5px] text-zinc-400">
              <span>Name (optional)</span>
              <input
                type="text"
                aria-label="Subscription Name"
                placeholder="Auto-named"
                value={draft().name}
                onInput={(ev) => patchDraft({ name: ev.currentTarget.value })}
                class={fieldClass}
              />
            </label>
          </div>

          <Show when={draftIsExternal()}>
            <div class="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-950/30 px-2 py-1.5 text-[10.5px] text-rose-200">
              <UntrustedBadge />
              <span>
                Text from this source is authored outside this machine. Worker spawns and arena
                forks it triggers always wait for explicit human approval.
              </span>
            </div>
          </Show>

          <Switch>
            <Match when={draft().source === "github_pr"}>
              <input
                type="text"
                aria-label="GitHub Repository"
                placeholder="owner/name"
                value={draft().repo}
                onInput={(ev) => patchDraft({ repo: ev.currentTarget.value })}
                class={fieldClass}
              />
              <fieldset aria-label="GitHub PR Events" class="flex flex-wrap gap-2.5">
                <For each={GITHUB_PR_EVENT_OPTIONS}>
                  {(option) => (
                    <label class="flex items-center gap-1 text-[11px] text-zinc-300 select-none">
                      <input
                        type="checkbox"
                        aria-label={`PR Event: ${option.label}`}
                        checked={draft().prEvents.includes(option.value)}
                        onChange={(ev) => togglePrEvent(option.value, ev.currentTarget.checked)}
                        class="accent-sky-500"
                      />
                      {option.label}
                    </label>
                  )}
                </For>
              </fieldset>
            </Match>
            <Match when={draft().source === "github_ci"}>
              <input
                type="text"
                aria-label="GitHub Repository"
                placeholder="owner/name"
                value={draft().repo}
                onInput={(ev) => patchDraft({ repo: ev.currentTarget.value })}
                class={fieldClass}
              />
              <input
                type="text"
                aria-label="CI Branch"
                placeholder="Branch (optional, default branch)"
                value={draft().branch}
                onInput={(ev) => patchDraft({ branch: ev.currentTarget.value })}
                class={fieldClass}
              />
            </Match>
            <Match when={draft().source === "slack"}>
              <input
                type="text"
                aria-label="Slack Channel ID"
                placeholder="C0123456789"
                value={draft().channelId}
                onInput={(ev) => patchDraft({ channelId: ev.currentTarget.value })}
                class={fieldClass}
              />
              <label class="flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                <input
                  type="checkbox"
                  aria-label="Slack Mentions Only"
                  checked={draft().mentionOnly}
                  onChange={(ev) => patchDraft({ mentionOnly: ev.currentTarget.checked })}
                  class="accent-sky-500"
                />
                Only messages that mention the bot
              </label>
            </Match>
            <Match when={draft().source === "cron"}>
              <input
                type="text"
                aria-label="Cron Schedule"
                aria-invalid={!cronValid()}
                placeholder="min hour day-of-month month day-of-week"
                value={draft().schedule}
                onInput={(ev) => patchDraft({ schedule: ev.currentTarget.value })}
                class={`${fieldClass} font-mono`}
              />
              <span
                data-cron-valid={cronValid() ? "true" : "false"}
                class={`block font-mono text-[10.5px] ${cronValid() ? "text-emerald-300" : "text-amber-300"}`}
              >
                {cronValid() ? "Valid 5-field schedule" : "Invalid: use 5 numeric fields"}
              </span>
              <textarea
                rows={2}
                aria-label="Cron Prompt"
                placeholder="Prompt delivered to the Coordinator when the schedule fires"
                value={draft().prompt}
                onInput={(ev) => patchDraft({ prompt: ev.currentTarget.value })}
                class={`${fieldClass} resize-y`}
              />
            </Match>
          </Switch>

          <Show when={submitError()}>
            {(err) => (
              <p data-subscription-form-error="true" class="text-[10.5px] text-amber-300">
                {err()}
              </p>
            )}
          </Show>

          <button
            type="submit"
            disabled={!canEdit() || !draftResult().ok}
            class="w-full rounded-md bg-sky-600 px-2.5 py-1.5 text-[11.5px] font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
          >
            Create Subscription
          </button>
        </form>
      </Show>

      <Show
        when={props.subscriptions.length > 0}
        fallback={
          <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-4 text-center text-[12px] text-zinc-500">
            No subscriptions for {props.projectName ?? "this project"} yet
          </div>
        }
      >
        <ul class="space-y-2">
          <For each={props.subscriptions}>
            {(sub) => (
              <li
                data-subscription-id={sub.id}
                data-subscription-enabled={sub.enabled ? "true" : "false"}
                class={`space-y-1.5 rounded-xl border p-2.5 ${
                  sub.enabled
                    ? "border-zinc-800/90 bg-zinc-900/60"
                    : "border-zinc-800/60 bg-zinc-950/60 opacity-75"
                }`}
              >
                <div class="flex items-center justify-between gap-2">
                  <strong class="min-w-0 text-sm font-medium text-zinc-100">{sub.name}</strong>
                  <label class="flex shrink-0 items-center gap-1 text-[10.5px] text-zinc-400 select-none">
                    <input
                      type="checkbox"
                      aria-label={`Enable subscription ${sub.name}`}
                      checked={sub.enabled}
                      disabled={!canEdit()}
                      onChange={(ev) => {
                        const next = ev.currentTarget.checked;
                        ev.currentTarget.checked = sub.enabled;
                        props.onToggleEnabled(sub.id, next);
                      }}
                      class="accent-emerald-500"
                    />
                    {sub.enabled ? "On" : "Off"}
                  </label>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <SubscriptionSourceBadge source={sub.source} />
                  <Show when={isUntrustedSubscription(sub)}>
                    <UntrustedBadge />
                  </Show>
                </div>
                <div class="ap-help">{summarizeSubscriptionConfig(sub.config)}</div>
                <div class="flex items-center justify-between gap-2 font-mono text-[10px] text-zinc-500">
                  <span class="ap-help">
                    {sub.lastTriggeredAt
                      ? `Last triggered ${formatSubscriptionTimestamp(sub.lastTriggeredAt)}`
                      : "No events yet"}
                  </span>
                </div>
                <Show when={sub.lastError}>
                  {(err) => (
                    <div
                      data-subscription-error="true"
                      class="rounded border border-rose-500/30 bg-rose-950/40 px-2 py-1 text-[10.5px] text-rose-300 break-words"
                    >
                      {err()}
                    </div>
                  )}
                </Show>
                <div class="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    data-subscription-poll={sub.id}
                    aria-label={`Check now: ${sub.name}`}
                    disabled={!canEdit() || !sub.enabled}
                    onClick={() => props.onPollNow(sub.id)}
                    class="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[10.5px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    Check now
                  </button>
                  <button
                    type="button"
                    data-subscription-delete={sub.id}
                    aria-label={`Delete subscription ${sub.name}`}
                    disabled={!canEdit()}
                    onClick={() => setDeleting(sub.id)}
                    class="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[10.5px] font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                  >
                    Delete
                  </button>
                </div>
                <Show when={deleting() === sub.id}>
                  <ConfirmAction
                    title={`Delete “${sub.name}”?`}
                    description="This removes the subscription. You can switch it off instead to keep its settings."
                    action="Delete subscription"
                    disabled={!canEdit()}
                    onClose={() => setDeleting(undefined)}
                    onConfirm={() => props.onDelete(sub.id)}
                  />
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
