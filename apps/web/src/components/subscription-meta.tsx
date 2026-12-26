import {
  getGithubPrOneShotWatch,
  parseGithubPrWatchRun,
  resolveSubscriptionConfigTrustLevel,
  resolveSubscriptionTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SubscriptionSource,
} from "@anyprojects/contracts";
import { t as tr } from "../i18n/index.js";

export interface CreateSubscriptionInput {
  readonly name: string;
  readonly config: SubscriptionConfig;
  readonly enabled: boolean;
}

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

export function countEnabledSubscriptions(records: readonly SubscriptionRecord[]): number {
  let count = 0;
  for (let i = 0; i < records.length; i += 1) {
    if (records[i]?.enabled) {
      count += 1;
    }
  }
  return count;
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

export type PrWatchStatus = "watching" | "completed" | "expired" | "stopped";

/** Status of a one-shot PR watch, or `null` for a recurring subscription. */
export function getPrWatchStatus(
  record: Pick<SubscriptionRecord, "config" | "enabled" | "lastTriggeredAt" | "cursorStateJson">,
): PrWatchStatus | null {
  if (!getGithubPrOneShotWatch(record.config)) return null;
  if (record.enabled) return "watching";
  if (record.lastTriggeredAt === null) return "stopped";
  // The last poll may pass the deadline and still find a result, so ask why it fired, not when.
  return parseGithubPrWatchRun(record.cursorStateJson)?.firedReason === "expired"
    ? "expired"
    : "completed";
}

function formatPrWatchStatus(status: PrWatchStatus): string {
  switch (status) {
    case "watching":
      return tr("Watching");
    case "completed":
      return tr("Completed");
    case "expired":
      return tr("Expired");
    case "stopped":
      return tr("Stopped");
  }
}

export function PrWatchBadge(props: { readonly prNumber: number; readonly status: PrWatchStatus }) {
  return (
    <span
      data-pr-watch-status={props.status}
      class={`shrink-0 rounded border px-1.5 py-0.5 text-[9.5px] font-semibold ${
        props.status === "watching"
          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
          : "border-zinc-700 bg-zinc-800 text-zinc-300"
      }`}
    >
      {tr("One-shot PR #{p0}", { p0: props.prNumber })} · {formatPrWatchStatus(props.status)}
    </span>
  );
}

export function UntrustedBadge(props: { readonly title?: string }) {
  return (
    <span
      data-untrusted-badge="true"
      title={props.title ?? tr("External source: every triggered action requires human approval")}
      class="shrink-0 rounded border border-rose-500/50 bg-rose-500/20 px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase tracking-wide text-rose-200"
    >
      {tr("UNTRUSTED")}
    </span>
  );
}
