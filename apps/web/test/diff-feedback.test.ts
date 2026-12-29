import { newConversation, type WorkRequestView } from "@anyprojects/contracts";
import { expect, it } from "vitest";
import {
  canSendFeedback,
  createFeedbackDrafts,
  findingFeedback,
  insertFeedback,
} from "../src/diff-feedback.js";

const worker = {
  ...newConversation(
    { projectId: "p", id: "w", title: "Worker", role: "coordinator", preferredEngine: "codex" },
    0,
  ),
  role: "worker" as const,
};
it("返送先を確認し、Coordinator の既存下書きに追記して開いている依頼に紐付ける", () => {
  const request = {
    id: "request",
    threadIds: ["w"],
    projectId: "p",
    derivedStatus: "running",
    closure: null,
    title: "Review",
    originTurnId: null,
    originMessageId: null,
    planIds: [],
    arenaIds: [],
    waits: [],
    next: null,
    revision: 1,
    createdAt: 0,
    updatedAt: 1,
    statusReason: "worker",
    subStatus: "worker",
    canClose: false,
    closeBlockers: [],
    closedSinceLastUserPrompt: false,
  } satisfies WorkRequestView;
  const active = { ...worker, role: "coordinator" as const };
  const requests = [
    { ...request, id: "closed", derivedStatus: "closed" as const },
    { ...request, id: "other", threadIds: ["other"] },
    request,
  ];
  expect(insertFeedback("before", "review", active, worker, requests)).toEqual({
    text: "before\n\nreview",
    targetWorkRequestId: "request",
  });
  expect(
    insertFeedback("", "review", worker, worker, requests).targetWorkRequestId,
  ).toBeUndefined();
  expect(canSendFeedback(worker)).toBe(true);
  expect(canSendFeedback(active)).toBe(false);
  expect(canSendFeedback({ ...worker, readOnly: true })).toBe(false);
  for (const status of ["queued", "running", "archived"] as const)
    expect(canSendFeedback({ ...worker, status })).toBe(false);
});
it("対象別に16件を保持し、送信後に編集した下書きは成功時にも消さない", () => {
  const drafts = createFeedbackDrafts();
  const draft = {
    items: [findingFeedback({ severity: "error", message: "finding" })],
    note: "note",
  };
  for (let n = 0; n < 17; n++) drafts.change(`p:${n}`, draft);
  expect(drafts.get("p:0").items).toHaveLength(0);
  drafts.change("p:1", { ...draft, note: "new" });
  drafts.acknowledge("p:1", draft);
  expect(drafts.get("p:1").note).toBe("new");
  drafts.acknowledge("p:2", draft);
  expect(drafts.get("p:2").items).toHaveLength(0);
});
