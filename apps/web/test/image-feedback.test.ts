import { newConversation, type WorkRequestView } from "@anyprojects/contracts";
import { expect, it } from "vitest";
import { insertFeedback } from "../src/diff-feedback.js";
import {
  createImageDrafts,
  drawnImage,
  type ImageDraft,
  imageDelivery,
  imageKey,
  imagePin,
  imagePoint,
  imagePrompt,
} from "../src/image-feedback.js";

const square = { left: 20, top: 10, width: 200, height: 200 };
const wide = { width: 1280, height: 720 };
const target = {
  threadId: "w",
  artifactId: "media",
  entry: "shots/a.png",
  sha256: "0123456789abcdef",
};
const draft: ImageDraft = {
  items: [
    { kind: "point", x: 0.25, y: 0.5, text: "揃える" },
    { kind: "rect", x: 0.125, y: 0.25, width: 0.75, height: 0.5, text: "狭める" },
  ],
  note: "余白も確認",
};

it("object-contain の上下・左右の余白を除外し、ドラッグ終点だけを丸める", () => {
  const box = drawnImage(square, wide, true);
  expect(box).toEqual({ left: 20, top: 53.75, width: 200, height: 112.5 });
  expect(imagePoint(box, { x: 100, y: 53 })).toBeUndefined();
  expect(imagePoint(box, { x: 100, y: 167 })).toBeUndefined();
  expect(imagePoint(box, { x: 120, y: 110 })).toEqual({ x: 0.5, y: 0.5 });
  expect(imagePoint(box, { x: 230, y: -1 }, true)).toEqual({ x: 1, y: 0 });
  const tall = drawnImage(square, { width: 100, height: 200 }, true);
  expect(tall).toEqual({ left: 70, top: 10, width: 100, height: 200 });
  expect(imagePoint(tall, { x: 69, y: 40 })).toBeUndefined();
  expect(imagePoint(tall, { x: 171, y: 40 })).toBeUndefined();
  expect(imagePoint(tall, { x: 10, y: 300 }, true)).toEqual({ x: 0, y: 1 });
  expect(drawnImage(square, wide, false)).toEqual(square);
  expect(imagePoint({ ...square, width: 0 }, { x: 20, y: 10 })).toBeUndefined();
});
it("表示上の4px以下は点、逆向きドラッグは左上基準の矩形になる", () => {
  const start = { x: 0.75, y: 0.5 };
  expect(imagePin(start, { ...start, x: 0.77 }, square)).toEqual({
    ...start,
    kind: "point",
    text: "",
  });
  expect(imagePin(start, { x: 0.25, y: 0.125 }, square)).toEqual({
    x: 0.25,
    y: 0.125,
    width: 0.5,
    height: 0.375,
    kind: "rect",
    text: "",
  });
  expect(imagePin(start, { x: 0.765, y: 0.515 }, square).kind).toBe("rect");
});
it("画像と版、番号、割合、実寸、指摘とメモを順番どおりに出力する", () => {
  const text = imagePrompt(target, draft, wide);
  expect(text).toContain(
    "shots/a.png · 1280×720 px · sha256: 0123456789ab\n\n### #1 point\n\nx=25.0%, y=50.0%\n\nx=320px, y=360px\n\n揃える\n\n### #2 rect\n\nx=12.5%, y=25.0%, width=75.0%, height=50.0%\n\nx=160px, y=180px, width=960px, height=360px\n\n狭める",
  );
  expect(text.endsWith(draft.note)).toBe(true);
  expect(
    imagePrompt({ threadId: "w", entry: "preview.png" }, draft, { width: 0, height: 0 }),
  ).not.toMatch(/px|sha256/);
});
it("画像別に16件を保持し、再編集や別バージョンの下書きを送信確定で消さない", () => {
  const store = createImageDrafts();
  const key = imageKey(target);
  store.change(key, draft);
  for (let i = 0; i < 15; i++)
    store.change(imageKey({ threadId: "w", entry: "a", modifiedAt: i }), draft);
  store.change(key, { ...draft, note: "編集" });
  store.change(imageKey({ ...target, threadId: "other" }), draft);
  store.acknowledge(key, draft);
  expect(store.get(key).note).toBe("編集");
  expect(store.get(imageKey({ threadId: "w", entry: "a", modifiedAt: 0 })).items).toHaveLength(0);
  store.acknowledge(key, store.get(key));
  expect(store.get(key).items).toHaveLength(0);
});
const coordinator = newConversation(
  { projectId: "p", id: "c", title: "Coordinator", role: "coordinator", preferredEngine: "codex" },
  0,
);
const worker = { ...coordinator, id: "w", role: "worker" as const };
it("Coordinator では対象 Worker に紐付く最新の未完了依頼に画像の指摘を追記する", () => {
  const request = {
    id: "old",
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
  const text = imagePrompt(target, draft, wide);
  expect(
    insertFeedback("先頭", text, coordinator, worker, [
      request,
      { ...request, id: "new", updatedAt: 2 },
      { ...request, id: "closed", derivedStatus: "closed", updatedAt: 3 },
    ]),
  ).toEqual({ text: `先頭\n\n${text}`, targetWorkRequestId: "new" });
});
it("予約枠が空いている書き込み可能な Worker だけを送信先にする", () => {
  expect(imageDelivery(worker, false, false)).toBe("now");
  expect(imageDelivery(worker, true, false)).toBe("next");
  expect(imageDelivery({ ...worker, status: "queued" }, false, false)).toBe("next");
  expect(imageDelivery({ ...worker, status: "archived" }, false, false)).toBeUndefined();
  expect(imageDelivery({ ...worker, status: "awaiting_permission" }, true, false)).toBeUndefined();
  expect(imageDelivery(coordinator, false, false)).toBeUndefined();
  expect(imageDelivery(worker, false, true)).toBeUndefined();
  expect(imageDelivery({ ...worker, readOnly: true }, false, false)).toBeUndefined();
  expect(
    imageDelivery(
      {
        ...worker,
        queuedPrompt: {
          id: "reserved",
          projectId: "p",
          threadId: "w",
          phase: "waiting",
          text: "next",
          turnId: "t",
          userMessageId: "m",
          createdAt: 0,
          updatedAt: 0,
        },
      },
      true,
      false,
    ),
  ).toBeUndefined();
});
