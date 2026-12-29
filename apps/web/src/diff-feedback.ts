import {
  isHidden,
  type ReviewFinding,
  type Thread,
  type WorkRequestView,
} from "@anyprojects/contracts";
import { createSignal } from "solid-js";
import type { ParsedDiffLine } from "./diff-parser.js";
import { t } from "./i18n/index.js";

export interface FeedbackItem {
  readonly id: string;
  readonly path: string;
  readonly line: number | null;
  readonly side: "old" | "new" | null;
  readonly code: string;
  readonly text: string;
  readonly severity?: ReviewFinding["severity"];
}
export interface FeedbackDraft {
  readonly items: readonly FeedbackItem[];
  readonly note: string;
}
export interface FeedbackActions {
  readonly draft: FeedbackDraft;
  readonly change: (draft: FeedbackDraft) => void;
  readonly canSend: boolean;
  readonly send: (text: string) => void;
  readonly insert: (text: string) => void;
}

const empty: FeedbackDraft = { items: [], note: "" };
export function createFeedbackDrafts() {
  return createDraftStore(empty, (draft) => draft.items.length > 0);
}

export function createDraftStore<T>(empty: T, keep: (draft: T) => boolean) {
  const [drafts, setDrafts] = createSignal(new Map<string, T>());
  function change(key: string, value: T) {
    setDrafts((prev) => {
      const next = new Map(prev);
      next.delete(key);
      if (keep(value)) next.set(key, value);
      for (const oldest of next.keys()) {
        if (next.size <= 16) break;
        next.delete(oldest);
      }
      return next;
    });
  }
  return {
    get: (key: string) => drafts().get(key) ?? empty,
    change,
    clear: () => setDrafts(new Map()),
    dirty: () => drafts().size > 0,
    acknowledge(key: string, submitted: T) {
      if (drafts().get(key) === submitted) change(key, empty);
    },
  };
}

export function lineFeedback(path: string, row: ParsedDiffLine): FeedbackItem {
  const side = row.kind === "del" ? "old" : "new";
  const line = side === "old" ? row.oldLineNumber : row.newLineNumber;
  const code = row.code.slice(0, 1000);
  return { id: JSON.stringify([path, side, line, code]), path, side, line, code, text: "" };
}
export function findingFeedback(finding: ReviewFinding, code = ""): FeedbackItem {
  const { file, line, severity, message, suggestion } = finding;
  const text = suggestion ? `${message}\n${t("Suggestion")} · ${suggestion}` : message;
  return {
    id: JSON.stringify(["finding", file, line, severity, message, suggestion]),
    path: file ?? "",
    line: line ?? null,
    side: null,
    severity,
    text,
    code: code.slice(0, 1000),
  };
}
export function addFeedback(draft: FeedbackDraft, items: readonly FeedbackItem[]): FeedbackDraft {
  const all = new Map(draft.items.map((item) => [item.id, item]));
  for (const item of items) if (!all.has(item.id)) all.set(item.id, item);
  return all.size === draft.items.length ? draft : { ...draft, items: [...all.values()] };
}
export function feedbackLocation(item: FeedbackItem) {
  return (
    (item.path || t("General feedback")) +
    (item.line ? `:${item.line}` : "") +
    (item.side === "old" ? ` ${t("(deleted)")}` : "")
  );
}
export function feedbackPrompt(draft: FeedbackDraft, worker: string) {
  const parts = [`## ${t("Review feedback for {p0}", { p0: worker })}`];
  for (const [index, item] of draft.items.entries()) {
    const label = item.severity ? ` [${item.severity}]` : "";
    const snippet = item.code ? `\n\n    ${item.code}` : "";
    parts.push(
      `### ${index + 1}. ${feedbackLocation(item)}${label}${snippet}\n\n${item.text.trim()}`,
    );
  }
  if (draft.note.trim()) parts.push(`### ${t("Additional notes")}\n\n${draft.note.trim()}`);
  return parts.join("\n\n");
}
export function canSendFeedback(thread: Thread | undefined) {
  return (
    thread?.role === "worker" &&
    !thread.readOnly &&
    !isHidden(thread) &&
    thread.status !== "archived" &&
    thread.status !== "running" &&
    thread.status !== "queued"
  );
}
export function insertFeedback(
  existing: string,
  text: string,
  active: Thread | undefined,
  target: Thread,
  requests: readonly WorkRequestView[],
) {
  const request =
    active?.role === "coordinator" &&
    target.role === "worker" &&
    active.projectId === target.projectId
      ? requests
          .filter(
            (r) =>
              r.projectId === target.projectId &&
              !r.closure &&
              r.derivedStatus !== "closed" &&
              r.threadIds.includes(target.id),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      : undefined;
  return { text: existing ? `${existing}\n\n${text}` : text, targetWorkRequestId: request?.id };
}
