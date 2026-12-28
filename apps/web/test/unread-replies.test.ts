import { createEffect, createRoot, createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceStoreState } from "../src/store.js";
import {
  canRead,
  createUnreadReplies,
  eligible,
  initialize,
  isUnread,
  remember,
} from "../src/unread-replies.js";

vi.mock("solid-js", () => vi.importActual("solid-js/dist/solid.js"));
describe("返信の未読境界", () => {
  it("非アクティブと過去ログ閲覧中は未読を保ち、既読後も送信または移動まで区切りを残す", () => {
    const win = new EventTarget();
    let focused = false;
    vi.stubGlobal("window", win);
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused }),
    );
    vi.stubGlobal("localStorage", {
      getItem: () => JSON.stringify({ baselineAt: 1, readByThread: {} }),
      setItem: vi.fn(),
    });
    const [selected, select] = createSignal("a");
    const [away, scroll] = createSignal(false);
    const state = {
      epoch: "e",
      get selectedThreadId() {
        return selected();
      },
      threadSummaries: { a: { id: "a", role: "chat" } },
      timeline: { a: ["m", "n"] },
      items: {
        m: { kind: "message", role: "assistant", turnId: "t", status: "complete", text: "ok" },
        n: { kind: "message", role: "assistant", turnId: "u", status: "complete", text: "next" },
      },
      turns: {
        t: { id: "t", status: "completed", endedAt: 2 },
        u: { id: "u", status: "completed", endedAt: 3 },
      },
    } as unknown as WorkspaceStoreState;
    for (const end of ["send", "switch"]) {
      focused = false;
      select("a");
      const { dispose, replies } = createRoot((dispose) => {
        const replies = createUnreadReplies(state, () => "host");
        createEffect(() => replies.view(selected(), false, away()));
        return { dispose, replies };
      });
      try {
        expect(replies.selected()).toBe(true);
        scroll(true);
        focused = true;
        win.dispatchEvent(new Event("focus"));
        expect(replies.selected()).toBe(true);
        scroll(false);
        expect(replies.selected()).toBe(false);
        expect(replies.divider()).toBe("m");
        if (end === "send") replies.read("a", true);
        else select("b");
        expect(replies.divider()).toBeUndefined();
      } finally {
        dispose();
      }
    }
    vi.unstubAllGlobals();
  });
  it("初回の時計ずれを吸収し、再読込しても新着を残す", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => data.get(k),
      setItem: (k: string, v: string) => data.set(k, v),
    });
    try {
      const old = { at: 200, turnId: "one" },
        next = { at: 201, turnId: "two" };
      const first = initialize("host", [old], 100);
      expect(isUnread(first, "a", old)).toBe(false);
      const reload = initialize("host", [next], 300);
      expect(isUnread(reload, "a", next)).toBe(true);
      expect(isUnread(remember(reload, "a", next), "a", { ...next, at: 202 })).toBe(false);
      expect(initialize("other", [next], 300).baselineAt).toBe(300);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("背景の巡回と自律 Worker を除外する", () => {
    expect(eligible("coordinator", { triggerKind: "inbox", disposition: "silent" })).toBe(false);
    expect(eligible("coordinator", { triggerKind: "inbox", disposition: "briefing" })).toBe(true);
    expect(eligible("coordinator", { triggerKind: "user" })).toBe(true);
    expect(eligible("worker", { triggerKind: "coordinator_steer" })).toBe(false);
    expect(eligible("worker", { triggerKind: "user" })).toBe(true);
    expect(eligible("chat", { triggerKind: "inbox" })).toBe(true);
  });
  it("フォーカス復帰後に本文の下端が見えた場合だけ既読にする", () => {
    expect(canRead(false, true, false, false)).toBe(false);
    expect(canRead(true, false, false, false)).toBe(false);
    expect(canRead(true, true, true, false)).toBe(false);
    expect(canRead(true, true, false, true)).toBe(false);
    expect(canRead(true, true, false, false)).toBe(true);
  });
});
