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
import { Badge } from "./ui/index.js";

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
          <Badge
            tone={props.proposed ? "accent" : "neutral"}
            class="max-w-full shrink whitespace-normal wrap-anywhere"
          >
            {formatSlotRoute(cell().route)}
          </Badge>
          <Show when={cell().strict}>
            <Badge
              tone="privileged"
              data-routing-patch-strict="true"
              class="max-w-full shrink whitespace-normal wrap-anywhere"
            >
              {tr("Stops if unavailable")}
            </Badge>
          </Show>
          <div>{sourceLabel(cell().source)}</div>
          <Show when={cell().note}>{(note) => <div>{note()}</div>}</Show>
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
    <table data-routing-patch="true" class="w-full table-fixed text-left">
      <caption class="sr-only">{tr("Routing changes by slot")}</caption>
      <thead>
        <tr>
          <th scope="col" class="w-28 py-1 pr-2">
            {tr("Slot")}
          </th>
          <th scope="col" class="py-1 pr-2">
            {tr("Before")}
          </th>
          <th scope="col" class="py-1">
            {tr("After")}
          </th>
        </tr>
      </thead>
      <tbody>
        <For each={rows()}>
          {(row) => (
            <tr data-routing-patch-slot={row.slot} class="align-top wrap-anywhere">
              <th scope="row" class="py-1.5 pr-2">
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
