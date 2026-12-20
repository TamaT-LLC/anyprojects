import type { Permission, Project, RemoteAuthContext, Thread } from "@anyprojects/contracts";
import { expect, it } from "vitest";
import {
  canApproveAndEnableAutoTrusted,
  canApproveAndEnableAutoWorktree,
} from "./components/inspector-helpers.js";

const project = { id: "p", permissionMode: "auto_worktree" } as Project;
const worker = { id: "w", role: "worker", projectId: "p" } as Thread;
const permission = {
  threadId: "w",
  status: "pending",
  toolKind: "execute",
  trustLevel: "trusted",
} as Permission;
const local = { mode: "local", scope: "local" } as const;
const supervisor: RemoteAuthContext = {
  mode: "remote",
  scope: "supervisor",
  deviceId: "d",
  deviceName: "d",
};
it("実効モードとツールに合う昇格だけを許可する", () => {
  expect(canApproveAndEnableAutoTrusted(permission, worker, project, local)).toBe(true);
  const standard = { ...worker, permissionMode: "standard" } as const;
  expect(canApproveAndEnableAutoWorktree(permission, standard, project, local)).toBe(true);
  expect(canApproveAndEnableAutoTrusted(permission, standard, project, local)).toBe(false);
  expect(
    canApproveAndEnableAutoTrusted(
      { ...permission, toolKind: "edit" },
      { ...standard, role: "chat" },
      project,
      { ...supervisor, scope: "full" },
    ),
  ).toBe(true);
  expect(
    canApproveAndEnableAutoTrusted(
      permission,
      { ...worker, permissionMode: "auto_trusted" },
      project,
      local,
    ),
  ).toBe(false);
});
it("未信頼、読取専用、Coordinator、supervisor に昇格を許さない", () => {
  for (const check of [canApproveAndEnableAutoTrusted, canApproveAndEnableAutoWorktree]) {
    const thread = {
      ...worker,
      permissionMode: check === canApproveAndEnableAutoTrusted ? "auto_worktree" : "standard",
    } as const;
    expect(check(permission, thread, project, local)).toBe(true);
    expect(check({ ...permission, trustLevel: "untrusted" }, thread, project, local)).toBe(false);
    expect(check(permission, { ...thread, readOnly: true }, project, local)).toBe(false);
    expect(check(permission, { ...thread, role: "coordinator" }, project, local)).toBe(false);
    expect(check(permission, thread, project, supervisor)).toBe(false);
    expect(check(permission, { ...thread, projectId: "other" }, project, local)).toBe(false);
  }
});
