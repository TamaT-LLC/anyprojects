import { fileURLToPath } from "node:url";
import type { SharedContextState } from "@anyprojects/contracts";
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import {
  mergeRuleDraft,
  type RuleDraftState,
  resolveRuleSubmission,
} from "../src/components/shared-context-drafts.js";
import { canPromoteMessage, hasUntrustedWorkerTurn } from "../src/rule-promotion.js";
import { createWorkspaceStore } from "../src/store.js";
import { loadPersistedUiSession, savePersistedUiSession } from "../src/ui-session-storage.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

const draft: RuleDraftState = {
  destination: "decisions",
  sectionId: "",
  title: "タイトル",
  body: "入力中の本文",
  sourceThreadId: "t",
};

describe("ルールの下書き", () => {
  it("先頭行から72文字以内のタイトルを作り、本文は全文を残す", () => {
    const text = `## ${"長い見出し".repeat(30)}\n- 詳細`;
    const next = mergeRuleDraft(undefined, { text: `  ${text}\n`, threadId: "t" });
    expect(next).toMatchObject({ destination: "decisions", body: text, sourceThreadId: "t" });
    expect(next.title.startsWith("長い見出し")).toBe(true);
    expect(next.title.length).toBeLessThanOrEqual(72);
    expect(mergeRuleDraft(undefined, { text: "#123 を直す", threadId: "t" }).title).toBe(
      "#123 を直す",
    );
  });

  it("入力中の下書きを上書きせず末尾に追記し、同じ本文は重複させない", () => {
    const edited: RuleDraftState = { ...draft, destination: "architecture", sectionId: "s" };
    const once = mergeRuleDraft(edited, { text: "追加のルール", threadId: "t" });
    expect(once).toEqual({ ...edited, body: "入力中の本文\n\n追加のルール" });
    expect(mergeRuleDraft(once, { text: "追加のルール", threadId: "t" })).toEqual(once);
    expect(mergeRuleDraft(once, { text: "別の会話", threadId: "u" }).sourceThreadId).toBeNull();
    expect(mergeRuleDraft({ ...draft, title: " " }, { text: "補う", threadId: "t" }).title).toBe(
      "補う",
    );
  });

  it("保存先ごとに送信内容を作り、既存セクションを置き換えない", () => {
    const architecture = {
      version: 4,
      sections: [
        { sectionId: "section", heading: "既存", body: "元の本文\n" },
        { sectionId: "flow", heading: "Flow", body: "" },
      ],
    };
    expect(resolveRuleSubmission(draft, architecture)).toEqual({
      kind: "entry",
      title: "タイトル",
      body: "入力中の本文",
    });
    const section = { ...draft, destination: "architecture" } as const;
    expect(resolveRuleSubmission(section, architecture)).toMatchObject({
      sectionId: "section-2",
      heading: "タイトル",
      expectedVersion: 4,
    });
    expect(resolveRuleSubmission({ ...section, title: "Flow" }, architecture)).toMatchObject({
      sectionId: "flow-2",
    });
    expect(resolveRuleSubmission({ ...section, sectionId: "section" }, architecture)).toEqual({
      kind: "section",
      sectionId: "section",
      heading: "既存",
      body: "元の本文\n\n入力中の本文",
      expectedVersion: 4,
    });
    expect(resolveRuleSubmission(section, undefined)).toMatchObject({ expectedVersion: 0 });
    expect(resolveRuleSubmission({ ...section, sectionId: "gone" }, architecture)).toBeNull();
    expect(resolveRuleSubmission({ ...draft, title: " " }, architecture)).toBeNull();
    expect(resolveRuleSubmission({ ...draft, body: " " }, architecture)).toBeNull();
  });

  it("画面の再読み込み後も下書きを復元し、壊れた値は捨てる", () => {
    let saved = "";
    const storage = {
      getItem: () => saved,
      setItem: (_: string, value: string) => {
        saved = value;
      },
    } as unknown as Storage;
    savePersistedUiSession({ ruleDraftsByProject: { p: draft } }, storage);
    expect(loadPersistedUiSession(storage).ruleDraftsByProject).toEqual({ p: draft });
    saved = JSON.stringify({ ruleDraftsByProject: { p: { ...draft, destination: "goal" } } });
    expect(loadPersistedUiSession(storage).ruleDraftsByProject).toEqual({});
  });
});

describe("ルールにできるメッセージ", () => {
  const message = { role: "user", status: "complete", text: "方針", threadId: "t" } as const;
  const base = {
    message,
    turn: { trustLevel: "trusted" },
    thread: { projectId: "p" },
    project: { id: "p" },
    untrustedWorker: false,
    bodyIncomplete: false,
  } as const;

  it("Project 内の信頼済みで完了したメッセージだけを許可する", () => {
    expect(canPromoteMessage(base)).toBe(true);
    expect(canPromoteMessage({ ...base, message: { ...message, role: "assistant" } })).toBe(true);
    for (const override of [
      { message: { ...message, role: "thought" as const } },
      { message: { ...message, status: "streaming" as const } },
      { message: { ...message, status: "interrupted" as const } },
      { message: { ...message, text: " \n" } },
      { turn: { trustLevel: "untrusted" as const } },
      { turn: undefined },
      { thread: { projectId: "other" } },
      { thread: undefined },
      { project: undefined },
      { project: { id: "@chats" }, thread: { projectId: "@chats" } },
      { project: { id: "@global" }, thread: { projectId: "@global" } },
      { untrustedWorker: true },
      { bodyIncomplete: true },
    ])
      expect(canPromoteMessage({ ...base, ...override })).toBe(false);
  });

  it("外部起因のターンを実行した Worker は信頼しない", () => {
    const turns = {
      a: { threadId: "t", trustLevel: "untrusted" },
      b: { threadId: "t", trustLevel: "trusted" },
    } as const;
    expect(hasUntrustedWorkerTurn({ id: "t", role: "worker" }, turns)).toBe(true);
    expect(hasUntrustedWorkerTurn({ id: "u", role: "worker" }, turns)).toBe(false);
    expect(hasUntrustedWorkerTurn({ id: "t", role: "coordinator" }, turns)).toBe(false);
  });
});

it("走査の応答を要求 ID と Project で照合し、切断時は失敗として返す", async () => {
  const sent: { t: string; requestId: string }[] = [];
  const socket: WebSocketLike = {
    readyState: 0,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: (data: string) => void sent.push(JSON.parse(data)),
    close: vi.fn(),
  };
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  const client = createWorkspaceWsClient({
    store,
    initialProjectId: "p",
    createSocket: () => socket,
  });
  try {
    Object.assign(socket, { readyState: 1 });
    socket.onopen?.({} as Event);
    const repositories = [
      { repoId: "r", available: true, files: [], skills: [], skillsTruncated: false },
    ];
    const receive = (frame: object) =>
      socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
    const reply = (projectId: string) => ({
      t: "projectInstructions",
      requestId: sent.at(-1)?.requestId,
      ok: true,
      projectId,
      repositories,
    });
    const first = client.requestProjectInstructions("p");
    expect(sent.at(-1)).toMatchObject({ t: "requestProjectInstructions", projectId: "p" });
    receive({ ...reply("p"), requestId: "unknown" });
    receive(reply("p"));
    expect(await first).toEqual(repositories);
    const other = client.requestProjectInstructions("p");
    receive(reply("q"));
    expect(await other).toBeNull();
    const closed = client.requestProjectInstructions("p");
    Object.assign(socket, { readyState: 3 });
    socket.onclose?.({} as CloseEvent);
    expect(await closed).toBeNull();
  } finally {
    client.dispose();
  }
});

it("昇格ボタン、下書き、適用状況を日英で表示する", async () => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [solidPlugin({ ssr: true })],
  });
  try {
    const { SharedContextPanel } = await server.ssrLoadModule(
      "/src/components/SharedContextPanel.tsx",
    );
    const { setLocalePreference } = await server.ssrLoadModule("/src/i18n/index.ts");
    const context: SharedContextState = {
      entries: [],
      proposals: [],
      overallVersion: 1,
      docs: {
        architecture: {
          projectId: "p",
          docName: "architecture",
          version: 1,
          sections: [{ sectionId: "s", heading: "既存セクション", body: "本文" }],
          updatedAt: 1,
        },
      },
    };
    const render = (current: RuleDraftState | undefined, extra: object = {}) =>
      renderToString(() =>
        SharedContextPanel({
          projectId: "p",
          sharedContext: context,
          selectedDoc: "decisions",
          threads: {},
          isConnected: true,
          reviewProposals: false,
          requestInstructions: async () => null,
          repositories: [],
          rule: {
            draft: current,
            saving: false,
            focus: false,
            onFocused: () => {},
            onChange: () => {},
            onSave: () => true,
          },
          ...extra,
        }),
      );
    for (const locale of ["ja", "en"]) {
      setLocalePreference(locale);
      const html = render(draft);
      expect(html).toContain("data-rule-draft");
      expect(html).toContain("data-rule-title");
      expect(html).toContain(locale === "ja" ? "ルールを保存" : "Save rule");
      expect(html).toContain(
        locale === "ja" ? "ルールファイル・Skills 適用状況" : "Instruction Files &amp; Skills",
      );
      expect(html).not.toMatch(/Approve|Deny|承認|拒否/);
      const append = render({ ...draft, destination: "architecture", sectionId: "s" });
      expect(append).toContain("既存セクション");
      expect(append).not.toContain("data-rule-title");
    }
    const editing = render(
      { ...draft, destination: "architecture", sectionId: "s" },
      {
        archEditSectionDraft: { sectionId: "s", heading: "既存セクション", body: "編集中" },
        onArchEditSectionDraftChange: () => {},
      },
    );
    expect(editing).toMatch(/<button[^>]*data-save-rule[^>]*disabled/);
    expect(render(undefined)).not.toContain("data-rule-draft");
    const supervisor = render(draft, { rule: undefined, requestInstructions: undefined });
    expect(supervisor).not.toMatch(/data-rule-draft|data-instruction-files/);
  } finally {
    await server.close();
  }
});
