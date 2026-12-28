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
  it.each(["chat", "drawer", "quota"])("%s の子ダイアログと保存失敗中も既読位置を守る", (mode) => {
    const win = new EventTarget();
    let open = false;
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible",
      hasFocus: () => true,
      querySelector: (selector: string) => (open && selector.includes("dialog[open]") ? {} : null),
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    const saved = { baselineAt: 1, readByThread: { a: { at: 2, turnId: "old" } } };
    vi.stubGlobal("localStorage", {
      getItem: () => JSON.stringify(saved),
      setItem: () => {
        throw new Error("quota");
      },
    });
    const [at, reply] = createSignal(0);
    const state = {
      epoch: "e",
      selectedThreadId: "a",
      timeline: {},
      threadSummaries: Object.fromEntries(
        ["a", "b"].map((id) => [
          id,
          {
            id,
            role: "chat",
            get latestReplyAt() {
              return at();
            },
            latestReplyTurnId: id,
          },
        ]),
      ),
    } as unknown as WorkspaceStoreState;
    const { r, dispose } = createRoot((dispose) => {
      const r = createUnreadReplies(state, () => "h");
      if (mode !== "quota")
        createEffect(() => (mode === "chat" ? r.view("a", false, false) : r.drawer("a", false)));
      return { r, dispose };
    });
    try {
      open = mode !== "quota";
      reply(10);
      expect(r.selected()).toBe(true);
      if (mode === "quota") {
        r.read("a");
        r.read("b");
        expect(r.unread().size).toBe(0);
        win.dispatchEvent(Object.assign(new Event("storage"), { key: "anyprojects.unread.v2:h" }));
        expect(r.unread().size).toBe(0);
      } else {
        open = false;
        doc.dispatchEvent(new Event("close"));
        expect(r.selected()).toBe(false);
        expect(r.others()).toBe(true);
      }
    } finally {
      dispose();
      vi.unstubAllGlobals();
    }
  });
  it("500件から退避した既読位置を復活させない", () => {
    const reads = remember(
      {
        baselineAt: 0,
        readByThread: Object.fromEntries(
          Array.from({ length: 500 }, (_, i) => [`t${i}`, { at: i + 120, turnId: null }]),
        ),
      },
      "new",
      { at: 501, turnId: null },
      new Map([["unseen", { at: 110, turnId: "other" }]]),
    );
    expect(isUnread(reads, "unseen", { at: 110, turnId: "other" })).toBe(true);
    expect(Object.keys(reads.readByThread)).toHaveLength(500);
    expect(isUnread(reads, "t0", { at: 1, turnId: "old" })).toBe(false);
  });
  it("同じホストの別タブで既読をマージし、遮蔽解除と保存イベントを反映する", () => {
    const win = new EventTarget();
    vi.stubGlobal("window", win);
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }),
    );
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => data.get(k),
      setItem: (k: string, v: string) => data.set(k, v),
    });
    const [at, reply] = createSignal(0);
    const [covered, cover] = createSignal(true);
    const state = {
      epoch: "e",
      selectedThreadId: "a",
      timeline: {},
      threadSummaries: Object.fromEntries(
        ["a", "b", "c"].map((id) => [
          id,
          {
            id,
            role: "chat",
            get latestReplyAt() {
              return at();
            },
            latestReplyTurnId: id,
          },
        ]),
      ),
    } as unknown as WorkspaceStoreState;
    const open = () =>
      createRoot((dispose) => ({ dispose, r: createUnreadReplies(state, () => "h", covered) }));
    const first = open(),
      second = open();
    try {
      reply(10);
      first.r.view("a", false, false);
      first.r.drawer("b", false);
      expect(first.r.unread().size).toBe(3);
      cover(false);
      first.r.view("a", false, false);
      second.r.drawer("b", false);
      const reload = open();
      try {
        expect([...reload.r.unread()]).toEqual(["c"]);
      } finally {
        reload.dispose();
      }
      win.dispatchEvent(Object.assign(new Event("storage"), { key: "anyprojects.unread.v2:h" }));
      expect([...first.r.unread()]).toEqual(["c"]);
    } finally {
      first.dispose();
      second.dispose();
      vi.unstubAllGlobals();
    }
  });
  it.each(["@chats", "project"])(
    "%s で非選択返信を受信し、窓外の既読・ライブ表示・Space・タイトルを同期する",
    (projectId) => {
      vi.stubGlobal("window", new EventTarget());
      vi.stubGlobal(
        "document",
        Object.assign(new EventTarget(), {
          visibilityState: "visible",
          hasFocus: () => true,
          title: "AnyProjects",
        }),
      );
      vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
      const [selected, select] = createSignal("a");
      const [at, complete] = createSignal(0);
      const [live, arrive] = createSignal(false);
      const state = {
        epoch: "e",
        projectId,
        threads: {},
        get selectedThreadId() {
          return selected();
        },
        threadSummaries: {
          a: { id: "a", role: "chat", projectId },
          b: {
            id: "b",
            role: "chat",
            projectId,
            get latestReplyAt() {
              return at();
            },
            get latestReplyTurnId() {
              return String(at());
            },
          },
        },
        timeline: {
          get a() {
            return live() ? ["m"] : [];
          },
          b: [],
        },
        items: {
          m: { kind: "message", role: "assistant", status: "complete", turnId: "t", text: "yes" },
        },
        turns: { t: { id: "t", status: "completed", endedAt: 1 } },
      } as unknown as WorkspaceStoreState;
      const { dispose, r } = createRoot((dispose) => {
        const r = createUnreadReplies(state, () => "h");
        createEffect(() => r.view(selected(), false, false));
        return { dispose, r };
      });
      try {
        arrive(true);
        expect(r.divider()).toBeUndefined();
        expect(r.selected()).toBe(false);
        complete(2);
        expect(r.unread().has("b")).toBe(true);
        expect(document.title).toBe("(1) AnyProjects");
        select("b");
        expect(r.selected()).toBe(false);
        select("a");
        complete(3);
        r.drawer("b", true);
        expect(r.others()).toBe(true);
        r.drawer("b", false);
        expect(r.others()).toBe(false);
        complete(4);
        expect(r.others()).toBe(true);
      } finally {
        dispose();
        expect(document.title).toBe("AnyProjects");
        vi.unstubAllGlobals();
      }
    },
  );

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
      threads: {},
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
      const first = initialize("host", [old]);
      expect(isUnread(first, "a", old)).toBe(false);
      const reload = initialize("host", [next]);
      expect(isUnread(reload, "a", next)).toBe(true);
      expect(isUnread(remember(reload, "a", next), "a", { ...next, at: 202 })).toBe(false);
      expect(initialize("other", [next]).baselineAt).toBe(201);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("背景の巡回と自律 Worker を除外する", () => {
    expect(eligible("coordinator", { triggerKind: "inbox", disposition: "silent" })).toBe(false);
    expect(eligible("coordinator", { triggerKind: "inbox", disposition: "briefing" })).toBe(true);
    expect(eligible("coordinator", { triggerKind: "user" })).toBe(true);
    expect(eligible("worker", { triggerKind: "coordinator_steer" })).toBe(false);
    expect(eligible("worker", { triggerKind: "user" }, {})).toBe(true);
    for (const thread of [
      { scheduledBy: "coordinator" as const },
      { planId: "plan" },
      { origin: "spawned" as const, parentThreadId: "coord" },
    ]) {
      expect(eligible("worker", { triggerKind: "user", ordinal: 1 }, thread)).toBe(false);
      expect(eligible("worker", { triggerKind: "user", ordinal: 2 }, thread)).toBe(true);
    }
    expect(eligible("worker", { triggerKind: "user", ordinal: 2 }, { readOnly: true })).toBe(false);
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
