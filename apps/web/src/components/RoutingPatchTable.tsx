import {
  type EngineId,
  type Project,
  type RoutingUpdatePatch,
  resolveSlotPin,
  routingUpdateOverrideSource,
  type SlotOverrideSource,
} from "@anyprojects/contracts";
import { createMemo, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { formatSlotRoute } from "./SlotRouteEditor.js";

interface RouteCell {
  readonly route: {
    readonly engine: EngineId;
    readonly model: string | null;
    readonly effort: string | null;
  };
  readonly strict: boolean;
  readonly source: SlotOverrideSource;
  readonly note: string | null;
}

function sourceLabel(source: SlotOverrideSource): string {
  switch (source) {
    case "user":
      return tr("Set by user");
    case "research":
      return tr("From research");
    case "recommendation":
      return tr("From recommendation");
  }
}

function RouteValue(props: { readonly cell: RouteCell | null; readonly proposed?: boolean }) {
  return (
    <Show when={props.cell} fallback={<span>{tr("Preset")}</span>}>
      {(cell) => (
        <>
          <div class={`font-mono ${props.proposed ? "text-sky-200" : "text-zinc-300"}`}>
            {formatSlotRoute(cell().route)}
          </div>
          <Show when={cell().strict}>
            <span
              data-routing-patch-strict="true"
              class="mt-0.5 inline-block rounded border border-amber-500/40 bg-amber-500/15 px-1 text-[10px] text-amber-200"
            >
              {tr("Stops if unavailable")}
            </span>
          </Show>
          <div class="text-[10px] text-zinc-400">{sourceLabel(cell().source)}</div>
          <Show when={cell().note}>
            {(note) => <div class="text-[10px] text-zinc-300">{note()}</div>}
          </Show>
        </>
      )}
    </Show>
  );
}

/** Routing 変更案の差分。変更前は承認時に置き換わる現在の設定を示す。 */
export function RoutingPatchTable(props: {
  readonly patch: RoutingUpdatePatch;
  readonly project: Project | undefined;
}) {
  const rows = createMemo(() =>
    props.patch.updates.map(({ slot, target }) => {
      const project = props.project;
      const pin = project ? resolveSlotPin(slot, project) : null;
      const before: RouteCell | null = pin && {
        route: pin.profile,
        strict: pin.onUnavailable === "strict",
        source: pin.source,
        note: project?.slotRouteOverrides?.[slot]?.note ?? null,
      };
      const after: RouteCell | null = target && {
        route: {
          engine: target.engine,
          model: target.model ?? null,
          effort: target.effort ?? null,
        },
        strict: target.onUnavailable === "strict",
        source: routingUpdateOverrideSource(props.patch.source),
        note: target.note ?? null,
      };
      return { slot, before, after };
    }),
  );
  return (
    <table
      data-routing-patch="true"
      class="w-full table-fixed border-collapse text-left text-[11px] text-zinc-300"
    >
      <caption class="sr-only">{tr("Routing changes by slot")}</caption>
      <thead class="text-[10px] text-zinc-400">
        <tr>
          <th scope="col" class="w-28 py-1 pr-2 font-medium">
            {tr("Slot")}
          </th>
          <th scope="col" class="py-1 pr-2 font-medium">
            {tr("Before")}
          </th>
          <th scope="col" class="py-1 font-medium">
            {tr("After")}
          </th>
        </tr>
      </thead>
      <tbody>
        <For each={rows()}>
          {(row) => (
            <tr
              data-routing-patch-slot={row.slot}
              class="border-t border-zinc-800/80 align-top [overflow-wrap:anywhere]"
            >
              <th scope="row" class="py-1.5 pr-2 font-mono font-semibold text-zinc-200">
                {row.slot}
              </th>
              <td data-routing-patch-before={row.slot} class="py-1.5 pr-2">
                <Show when={props.project} fallback={<span>{tr("Unknown")}</span>}>
                  <RouteValue cell={row.before} />
                </Show>
              </td>
              <td data-routing-patch-after={row.slot} class="py-1.5">
                <RouteValue cell={row.after} proposed />
              </td>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );
}
