import { isHidden, type Thread } from "@anyprojects/contracts";
import { createDraftStore } from "./diff-feedback.js";
import { t } from "./i18n/index.js";

interface Size {
  width: number;
  height: number;
}
interface Box extends Size {
  left: number;
  top: number;
}
interface Point {
  x: number;
  y: number;
}
export type Pin = Point & ({ kind: "point" } | ({ kind: "rect" } & Size)) & { text: string };
export interface ImageDraft {
  items: readonly Pin[];
  note: string;
}
export interface ImageTarget {
  threadId: string;
  entry: string;
  artifactId?: string;
  modifiedAt?: number;
  sha256?: string;
  width?: number | null;
  height?: number | null;
}

export function drawnImage(box: Box, image: Size, contain: boolean): Box {
  if (!contain || !(image.width > 0 && image.height > 0)) return box;
  const scale = Math.min(box.width / image.width, box.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
  };
}

export function imagePoint(box: Box, client: Point, clamp = false): Point | undefined {
  if (!(box.width > 0 && box.height > 0)) return;
  const x = (client.x - box.left) / box.width;
  const y = (client.y - box.top) / box.height;
  if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}

export function imagePin(start: Point, end: Point, box: Size): Pin {
  const width = Math.abs(start.x - end.x);
  const height = Math.abs(start.y - end.y);
  if (
    Math.hypot(width * box.width, height * box.height) <=
    4 + Number.EPSILON * Math.max(box.width, box.height)
  )
    return { kind: "point", ...start, text: "" };
  return {
    kind: "rect",
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width,
    height,
    text: "",
  };
}

export function imageKey(target: ImageTarget) {
  return JSON.stringify(
    target.artifactId
      ? [target.threadId, "media", target.artifactId]
      : [target.threadId, "preview", target.entry, target.modifiedAt],
  );
}

export const emptyImageDraft: ImageDraft = { items: [], note: "" };
export function createImageDrafts() {
  return createDraftStore(emptyImageDraft, (draft) => draft.items.length > 0 || !!draft.note);
}

export interface ImageFeedbackActions {
  drafts: ReturnType<typeof createImageDrafts>;
  canInsert: (threadId: string) => boolean;
  delivery: (threadId: string) => "now" | "next" | undefined;
  insert: (threadId: string, text: string) => void;
  send: (target: ImageTarget, text: string) => void;
}

export function imageDelivery(thread: Thread, live: boolean, pendingQuestion: boolean) {
  if (
    thread.role !== "worker" ||
    thread.readOnly ||
    isHidden(thread) ||
    thread.status === "archived" ||
    thread.status === "awaiting_permission" ||
    pendingQuestion ||
    thread.queuedPrompt
  )
    return;
  return live || thread.status === "running" || thread.status === "queued" ? "next" : "now";
}

export function imagePrompt(target: ImageTarget, draft: ImageDraft, size: Size) {
  const known = size.width > 0 && size.height > 0;
  const parts = [
    [
      `## ${t("Image feedback")} · ${target.entry}`,
      known && `${size.width}×${size.height} px`,
      target.sha256 && `sha256: ${target.sha256.slice(0, 12)}`,
    ]
      .filter(Boolean)
      .join(" · "),
  ];
  for (const [index, pin] of draft.items.entries()) {
    const coords = (pixels: boolean) => {
      const value = (n: number, extent: number) =>
        pixels ? `${Math.round(n * extent)}px` : `${(n * 100).toFixed(1)}%`;
      const origin = `x=${value(pin.x, size.width)}, y=${value(pin.y, size.height)}`;
      return pin.kind === "point"
        ? origin
        : `${origin}, width=${value(pin.width, size.width)}, height=${value(pin.height, size.height)}`;
    };
    parts.push(
      [`### #${index + 1} ${pin.kind}`, coords(false), known && coords(true), pin.text.trim()]
        .filter(Boolean)
        .join("\n\n"),
    );
  }
  if (draft.note.trim()) parts.push(`### ${t("Additional notes")}\n\n${draft.note.trim()}`);
  return parts.join("\n\n");
}
