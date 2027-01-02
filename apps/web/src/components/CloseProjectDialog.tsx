import { GLOBAL_SCOPE, type SharedContextSection } from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { ulid } from "ulid";
import { t as tr } from "../i18n/index.js";
import {
  activeGroup,
  createDetails,
  createGroupSubmission,
  type GroupActions,
} from "./group-actions.js";
import { Badge, Button, CodeWell, Dialog, FieldLabel, Input, Notice } from "./ui/index.js";

const checks = {
  intakes: "Undelivered requests",
  heldIntakes: "Held reservations for this project",
  dependentReservations: "Reservations waiting on this project",
  workRequests: "Open work requests",
  threads: "Active or queued threads",
  decisions: "Pending decisions",
  permissions: "Pending permissions",
  elicitations: "Pending questions",
  verifications: "Active verifications",
  prWatches: "Active PR watches",
  plans: "Active plans",
  openArenas: "Open Compare sessions",
} as const;

interface Promotion {
  groupId: string;
  groupVersion: number;
  docVersion: number;
  before: readonly SharedContextSection[];
  additions: SharedContextSection[];
  source: string;
}

export function CloseProjectDialog(props: {
  actions: GroupActions;
  id: string;
  onClose: () => void;
}) {
  const { actions, id } = props;
  const name = actions.state.projects[id]?.name;
  const details = createDetails(actions, "project", id);
  const project = () => details()?.project;
  const group = () => activeGroup(actions.state, project()?.repoGroupId);
  const [consents, setConsents] = createSignal<Record<string, number>>({});
  const [promotion, setPromotion] = createSignal<Promotion>();
  const [closed, setClosed] = createSignal(false);
  const { error, busy, disabled, submit } = createGroupSubmission(actions);
  const proposal = createMemo(() => {
    const doc = details()?.architecture,
      g = group(),
      decisions = project()?.decisions;
    if (!g || doc?.repoGroupId !== g.id || !decisions?.length) return;
    return {
      groupId: g.id,
      groupVersion: g.version,
      docVersion: doc.version,
      before: doc.sections,
      source: JSON.stringify(decisions),
      additions: decisions.map((d) => ({ sectionId: ulid(), heading: d.title, body: d.body })),
    };
  });
  const stale = () => {
    const current = proposal(),
      selected = promotion();
    return (
      selected &&
      (selected.groupId !== current?.groupId ||
        selected.docVersion !== current.docVersion ||
        selected.groupVersion !== current.groupVersion ||
        selected.source !== current.source)
    );
  };
  const blocked = () => {
    const p = project();
    return (
      disabled() ||
      !p ||
      p.id !== id ||
      Object.values(p.blockers).some(Boolean) ||
      p.subscriptions.some((s) => consents()[s.id] !== s.updatedAt) ||
      stale()
    );
  };
  const close = () => {
    if (blocked()) return;
    const selected = promotion();
    const current = project();
    if (!current) return;
    const { repoGroupId, subscriptions } = current;
    const base = {
      type: "CloseProject",
      projectId: id,
      disableSubscriptionIds: subscriptions.map((s) => s.id),
      expectedSubscriptionUpdatedAt: Object.fromEntries(
        subscriptions.map((s) => [s.id, s.updatedAt]),
      ),
    } as const;
    submit(
      selected
        ? {
            ...base,
            repoGroupId: selected.groupId,
            expectedGroupVersion: selected.groupVersion,
            promotion: { expectedDocVersion: selected.docVersion, sections: selected.additions },
          }
        : {
            ...base,
            ...(repoGroupId ? { repoGroupId } : {}),
          },
      () => {
        if (selected) setClosed(true);
        else props.onClose();
      },
    );
  };
  const undoGroup = () => activeGroup(actions.state, promotion()?.groupId);
  const undo = () => {
    const applied = promotion();
    const current = undoGroup();
    if (!closed() || !applied || !current) return;
    submit(
      {
        type: "UpdateRepoGroup",
        projectId: GLOBAL_SCOPE,
        repoGroupId: applied.groupId,
        expectedVersion: current.version,
        contextEdit: {
          docName: "architecture",
          expectedDocVersion: applied.docVersion + 1,
          sections: applied.before,
        },
      },
      props.onClose,
    );
  };
  return (
    <Dialog
      open
      sheetOnMobile
      title={closed() ? tr("Project closed") : tr("Close project")}
      onClose={() => {
        if (!busy()) props.onClose();
      }}
      data-close-project=""
    >
      <div class="grid gap-3">
        <strong>{name}</strong>
        <Show
          when={closed()}
          fallback={
            <>
              <Show when={project()} fallback={tr("Loading…")}>
                {(p) => (
                  <>
                    <p>{tr("Closing archives this project. Clear all outstanding items first.")}</p>
                    <ul class="grid gap-1">
                      <For each={Object.keys(checks) as (keyof typeof checks)[]}>
                        {(key) => (
                          <li class="flex justify-between gap-2" data-blocker={key}>
                            {tr(checks[key])}
                            <Badge tone={p().blockers[key] ? "privileged" : "neutral"}>
                              {p().blockers[key]}
                            </Badge>
                          </li>
                        )}
                      </For>
                    </ul>
                    <For each={p().subscriptions}>
                      {(s) => (
                        <FieldLabel>
                          <Input
                            disabled={busy()}
                            type="checkbox"
                            checked={consents()[s.id] === s.updatedAt}
                            onChange={(e) =>
                              setConsents({
                                ...consents(),
                                [s.id]: e.currentTarget.checked ? s.updatedAt : -1,
                              })
                            }
                          />
                          {tr("Disable subscription {p0}", { p0: s.name })}
                        </FieldLabel>
                      )}
                    </For>
                  </>
                )}
              </Show>
              <Show when={promotion() ?? proposal()}>
                {(preview) => (
                  <>
                    <FieldLabel>
                      <Input
                        disabled={busy()}
                        type="checkbox"
                        checked={!!promotion()}
                        onChange={(e) =>
                          setPromotion(e.currentTarget.checked ? proposal() : undefined)
                        }
                      />
                      {tr("Add these decisions to Group architecture")} ·{" "}
                      {actions.state.repoGroups[preview().groupId]?.name} · v{preview().docVersion}
                    </FieldLabel>
                    <CodeWell class="max-h-48 overflow-auto">
                      {preview()
                        .additions.map(
                          (s) => `+ ${s.heading}\n+ ${s.body.replaceAll("\n", "\n+ ")}`,
                        )
                        .join("\n")}
                    </CodeWell>
                    <Show when={stale()}>
                      <Notice tone="caution">
                        {tr("Review the updated decisions and select again.")}
                      </Notice>
                    </Show>
                  </>
                )}
              </Show>
              <div class="flex justify-end gap-2">
                <Button disabled={busy()} onClick={props.onClose}>
                  {tr("Cancel")}
                </Button>
                <Button
                  data-close-confirm=""
                  variant="primary"
                  disabled={blocked()}
                  onClick={close}
                >
                  {tr("Close project")}
                </Button>
              </div>
            </>
          }
        >
          <Notice>
            {tr("Decisions added to Shared Context. Undo only removes this addition.")}
          </Notice>
          <div class="flex justify-end gap-2">
            <Button disabled={disabled() || !undoGroup()} onClick={undo}>
              {tr("Undo")}
            </Button>
            <Button variant="primary" disabled={busy()} onClick={props.onClose}>
              {tr("Close")}
            </Button>
          </div>
        </Show>
        <Show when={error()}>
          <Notice tone="danger">{error()}</Notice>
        </Show>
      </div>
    </Dialog>
  );
}
