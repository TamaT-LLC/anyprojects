import type {
  RecentRoutingOutcomesSummary,
  RoutingGenerationSummary,
} from "@anyprojects/contracts";
import { RefreshCw } from "lucide";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { Icon } from "./Icon.js";

function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 100)}%`;
}

function Metric(props: {
  readonly name: string;
  readonly label: string;
  readonly value: string;
  readonly detail?: string | undefined;
}) {
  return (
    <div class="min-w-0" data-routing-metric={props.name}>
      <dt class="text-[10px] leading-snug text-zinc-400">{props.label}</dt>
      <dd class="font-mono text-[11px]">
        <span class="font-medium text-zinc-100">{props.value}</span>
        <Show when={props.detail}>
          <span class="ml-1 text-[10px] text-zinc-400">{props.detail}</span>
        </Show>
      </dd>
    </div>
  );
}

function GenerationRow(props: { readonly entry: RoutingGenerationSummary }) {
  const ratio = (count: number) =>
    props.entry.verdictCount > 0 ? `${count}/${props.entry.verdictCount}` : undefined;
  return (
    <li
      data-routing-generation={props.entry.isCurrentGeneration ? "current" : "previous"}
      class="space-y-1.5 rounded border border-zinc-800/60 bg-zinc-900/50 px-2 py-1.5"
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 space-y-0.5 font-mono text-[11px]">
          <div class="break-words text-zinc-200">{props.entry.profileId}</div>
          <div class="break-words text-[10.5px] text-sky-300" data-routing-model="">
            {[
              props.entry.engine,
              props.entry.actualModel ?? tr("Model not recorded"),
              props.entry.actualEffort,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-1.5 text-[10px]">
          <span
            class={`rounded-full px-1.5 py-0.5 font-medium ${
              props.entry.isCurrentGeneration
                ? "bg-emerald-500/15 text-emerald-300"
                : "bg-zinc-800 text-zinc-400"
            }`}
            title={
              props.entry.isCurrentGeneration
                ? tr("Used for routing recommendations")
                : tr("Not used for routing recommendations")
            }
          >
            {props.entry.isCurrentGeneration ? tr("Current") : tr("Previous gen")}
          </span>
          <span class="font-mono text-zinc-400">n={props.entry.sampleSize}</span>
        </div>
      </div>
      <dl class="grid grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-x-2 gap-y-1">
        <Metric
          name="first-pass"
          label={tr("1st-pass verify")}
          value={formatRate(props.entry.firstPassRate)}
          detail={ratio(props.entry.firstPassVerifiedCount)}
        />
        <Metric
          name="final"
          label={tr("Final verify")}
          value={formatRate(props.entry.passRate)}
          detail={ratio(props.entry.verifiedCount)}
        />
        <Metric
          name="clean-review"
          label={tr("No review rejections")}
          value={formatRate(props.entry.cleanReviewRate)}
          detail={ratio(props.entry.cleanReviewCount)}
        />
        <Metric
          name="repairs"
          label={tr("Avg repairs")}
          value={String(props.entry.avgRepairAttempts)}
        />
        <Metric name="adopted" label={tr("Adopted")} value={String(props.entry.adoptedCount)} />
      </dl>
    </li>
  );
}

/** 実際に動いたモデルごとの Worker の実績。表示するたびと、表示中に再接続したときに取得する。 */
export function RoutingScoreboard(props: {
  readonly projectId: string;
  readonly connected: boolean;
  /** パネルは閉じても破棄されないため、表示の切り替えを受け取る。 */
  readonly visible: boolean;
  readonly request: WorkspaceWsClient["requestRoutingOutcomes"];
}) {
  const [summary, setSummary] = createSignal<RecentRoutingOutcomesSummary | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  // 最後に送った要求の応答だけを使う。
  let latest = 0;
  onCleanup(() => {
    latest += 1;
  });
  const load = () => {
    if (!props.connected) return;
    latest += 1;
    const current = latest;
    setLoading(true);
    setFailed(false);
    void props.request(props.projectId).then((result) => {
      if (current !== latest) return;
      setLoading(false);
      setFailed(result === null);
      if (result) setSummary(result);
    });
  };
  const projectId = createMemo(() => props.projectId);
  const connected = createMemo(() => props.connected);
  const visible = createMemo(() => props.visible);
  createEffect(
    on([projectId, connected, visible], ([id, online, shown], previous) => {
      if (previous && previous[0] !== id) setSummary(null);
      latest += 1;
      setLoading(false);
      setFailed(false);
      if (online && shown) load();
    }),
  );
  const slots = createMemo(() => summary()?.slots.filter(({ sampleSize }) => sampleSize > 0) ?? []);

  return (
    <section
      aria-label={tr("Routing outcomes")}
      aria-busy={loading()}
      data-routing-scoreboard=""
      class="space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/70 p-2"
    >
      <div class="flex items-center justify-between gap-2">
        <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
          {tr("Routing outcomes")}
        </span>
        <div class="flex items-center gap-1.5">
          <Show when={summary()}>
            {(value) => (
              <span class="text-[10px] text-zinc-400" data-routing-window="">
                {tr("Latest {p0} per slot", { p0: value().maxSamplesPerSlot })}
              </span>
            )}
          </Show>
          <button
            type="button"
            data-refresh-routing-outcomes=""
            aria-label={tr("Refresh routing outcomes")}
            title={tr("Refresh routing outcomes")}
            disabled={!props.connected || loading()}
            onClick={load}
            class="shrink-0 rounded border border-zinc-700 bg-zinc-900 p-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
          >
            <Icon name={RefreshCw} size={12} />
          </button>
        </div>
      </div>
      <Show when={failed()}>
        <p role="alert" class="text-[10.5px] text-amber-300">
          {tr("Could not load Worker outcomes.")}
        </p>
      </Show>
      <Show
        when={summary()}
        fallback={
          <Show when={!failed()}>
            <p class="text-[10.5px] text-zinc-400" data-routing-pending="">
              {props.connected
                ? tr("Loading Worker outcomes…")
                : tr("Reconnect to load Worker outcomes.")}
            </p>
          </Show>
        }
      >
        <Show
          when={slots().length > 0}
          fallback={
            <p class="text-[10.5px] text-zinc-400" data-routing-empty="">
              {tr("No Worker outcomes recorded in this project yet")}
            </p>
          }
        >
          <p class="text-[10px] leading-snug text-zinc-400">
            {tr(
              "Each verification run counts once, including reruns after a repair. Rates use runs with a pass or fail result.",
            )}
          </p>
          <For each={slots()}>
            {(entry) => (
              <div class="space-y-1" data-routing-slot={entry.slot}>
                <div class="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <span class="font-semibold text-zinc-200">{entry.slot}</span>
                  <span class="text-[10px] text-zinc-400">n={entry.sampleSize}</span>
                </div>
                <ul class="space-y-1">
                  <For each={entry.generations}>{(item) => <GenerationRow entry={item} />}</For>
                </ul>
                <Show when={entry.omittedGenerations > 0}>
                  <p class="text-[10px] text-zinc-400">
                    {tr("{p0} older groups not shown", { p0: entry.omittedGenerations })}
                  </p>
                </Show>
              </div>
            )}
          </For>
        </Show>
      </Show>
    </section>
  );
}
