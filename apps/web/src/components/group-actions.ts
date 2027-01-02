import {
  type ClientCommandPayload,
  type GroupDetails,
  isHidden,
  type RepoGroup,
  type RepoGroupCommand,
} from "@anyprojects/contracts";
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { WorkspaceStoreState } from "../store.js";
import type { WorkspaceWsClient } from "../ws-client.js";

export type GroupDialogTarget =
  | { kind: "create" }
  | { kind: "edit"; id: string }
  | { kind: "from" | "assign" | "close"; id: string };
export interface GroupActions {
  state: WorkspaceStoreState;
  ready: () => boolean;
  allowed: () => boolean;
  request: WorkspaceWsClient["requestGroupDetails"];
  requestGroupDispatchReceipt: WorkspaceWsClient["requestGroupDispatchReceipt"];
  send: (
    command: RepoGroupCommand | Extract<ClientCommandPayload, { type: "CreateProject" }>,
    settle: (failure?: string, code?: string) => void,
  ) => void;
}
export function fullGroup(group: Pick<RepoGroup, "id" | "name">): group is RepoGroup {
  return "version" in group && typeof group.version === "number";
}
export function activeGroup(
  state: WorkspaceStoreState,
  id: string | null | undefined,
): RepoGroup | undefined {
  const group = id ? state.repoGroups[id] : undefined;
  return group && fullGroup(group) && !isHidden(group) ? group : undefined;
}

export function createDetails(
  actions: GroupActions,
  view: "group" | "project",
  id: string,
  discoveries = () => false,
) {
  const [details, setDetails] = createSignal<GroupDetails>();
  createEffect(() => {
    if (!actions.ready() || !actions.allowed()) {
      // 再接続直後は新しい阻害条件が届くまで確定させない。
      if (view === "project") setDetails(undefined);
      return;
    }
    onCleanup(actions.request(view, id, discoveries(), setDetails));
  });
  return details;
}

export function createGroupSubmission(actions: GroupActions) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const submit = (command: Parameters<GroupActions["send"]>[0], done: () => void) => {
    if (!actions.ready() || !actions.allowed() || busy()) return;
    setBusy(true);
    setError(undefined);
    actions.send(command, (failure) => {
      setBusy(false);
      if (failure) setError(failure);
      else done();
    });
  };
  return { submit, error, busy, disabled: () => busy() || !actions.ready() || !actions.allowed() };
}
