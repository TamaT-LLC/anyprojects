import { resolve } from "node:path";
import type {
  ClientFrame,
  DaemonPhase,
  ReviewGuideRef,
  ReviewGuideResult,
  ServerFrame,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ReviewGuides } from "../src/components/ReviewGuidePanel.js";
import { parseUnifiedPatch, resolvePatchTarget } from "../src/diff-parser.js";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";
import {
  collectNodes,
  findOne,
  getText,
  hasProp,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

const first = "https://github.com/org/app/pull/42";
const second = "https://github.com/org/app/pull/43";
const revision = {
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeBaseSha: "c".repeat(40),
  baseRefName: "main",
};
const ref = {
  id: "F1H1",
  path: "file.txt",
  hunk: 1,
  side: "old",
  line: 181,
  note: "inspect",
} as const;
const empty: ReviewGuideResult = {
  attempt: null,
  guide: null,
  outline: null,
  freshness: "unknown",
};
function saved(target: ReviewGuideRef = ref): ReviewGuideResult {
  return {
    ...empty,
    freshness: "current",
    guide: {
      ...revision,
      attemptId: "saved",
      generatedAt: 10,
      content: {
        purpose: "<img src=x> [link](javascript:bad)",
        steps: [{ title: "start", reason: "reason", refs: [target] }],
        humanDecisions: ["decide"],
        testFocus: ["verify"],
        unreferenced: [
          { path: "a", reason: "not_mentioned" },
          { path: "b", reason: "not_sent" },
          { path: "c", reason: "patch_unavailable" },
        ],
      },
    },
  };
}
let mount: (
  client: Omit<ReviewGuides, "subscribe">,
  canGenerate: boolean,
  feedbackTest?: {
    patch: string;
    reviewBase?: string;
    renamedTo?: string | undefined;
    send: (text: string) => void;
    insert: (text: string) => void;
  },
) => {
  root: TestNode;
  store: ReturnType<typeof createWorkspaceStore>;
  dispose: () => void;
  setConnected: (connected: boolean) => void;
  refreshEvidence: () => void;
};
let locale: (value: string) => void;
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
});

beforeAll(async () => {
  const renderer = "virtual:guide-renderer";
  const entry = "virtual:guide-entry";
  const source = `
 import { createElement, render } from "${renderer}";
 import { DiffViewer } from "/src/components/DiffViewer.tsx";
 import { createWorkspaceStore } from "/src/store.ts";
 import { Suspense, createComponent, createSignal } from "solid-js";
 export { setLocalePreference as locale } from "/src/i18n/index.ts";
 import {createFeedbackDrafts} from "/src/diff-feedback.ts";
 export function mount(client, canGenerate, test) {
   const root=createElement("div");
   const store=createWorkspaceStore({resubscribe(){},requestBody(){}});
   store.selectProject("p");
   const [connected,setConnected]=createSignal(true);
   const drafts=createFeedbackDrafts();
   const extra=test?{
     feedback:{get draft(){return drafts.get("p:w")},change:d=>drafts.change("p:w",d),canSend:true,send:test.send,insert:test.insert},
     diff:{scope:test.reviewBase?"since_last_review":"all",baseCommit:test.reviewBase,
       files:[{path:test.renamedTo??"file.txt",oldPath:test.renamedTo?"file.txt":undefined,status:test.renamedTo?"renamed":"modified",binary:false,patch:test.patch,additions:1,deletions:1}]},
     evidence:{status:"unconfigured",verdictMatchesLatestTree:!test.reviewBase,latestVerdict:{targetTreeHash:"a".repeat(40),verdict:"comment",independence:"independent",findings:[{file:"file.txt",line:181,message:"Review this change",severity:"warning",suggestion:"Check the input"}]}}
   }:{};
   const [evidence,setEvidence]=createSignal(extra.evidence);
   const props={...extra,get evidence(){return evidence()},projectId:"p",thread:{id:"w",projectId:"p"},conflicts:[],threads:{},get isConnected(){return connected()},
     prs:[${JSON.stringify(first)},${JSON.stringify(second)}].map(prUrl=>({threadId:"w",repoId:"r",prUrl,title:prUrl,branchName:"dev"})),
     defaultBaseBranch:"main",canCreatePr:false,reviewGuides:{...client,subscribe:store.subscribeReviewGuide},canGenerateGuide:canGenerate,highlightClient:{}};
   const dispose=render(()=>createComponent(Suspense,{fallback:"suspended",get children(){return createComponent(DiffViewer,props)}}),root);
   return {root,store,dispose(){dispose();store.dispose()},setConnected,refreshEvidence:()=>setEvidence(prev=>({...prev}))};
 }`;
  const built = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "guide-test",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith(entry)) return `\0${entry}`;
          if (id === renderer) return `\0${renderer}`;
          if (id.endsWith("/shiki-client.js")) return "\0shiki";
          if (id.endsWith("/MediaGallery.js")) return "\0media";
          if (id.endsWith("/EngineBadge.js")) return "\0badge";
          return null;
        },
        load(id) {
          if (id === `\0${entry}`) return source;
          if (id === `\0${renderer}`) return universalRendererSource;
          if (id === "\0shiki") return "export const getSharedShikiHighlightClient=()=>({})";
          if (id === "\0media")
            return "export const useMediaContext=()=>null,MediaGallery=()=>null";
          if (id === "\0badge")
            return "export const ConflictBadge=()=>null, collectConflictFiles=()=>new Set()";
          return null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: {
      write: false,
      lib: { entry, formats: ["es"], fileName: "entry" },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const out = Array.isArray(built) ? built[0] : built;
  const chunk = out && "output" in out ? out.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("レビューガイドのテストをビルドできません");
  ({ mount, locale } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
});

const patch = [
  "@@ -1,202 +1,202 @@",
  ...Array(180).fill(" context"),
  "-deleted",
  "+added",
  ...Array(21).fill(" next"),
].join("\n");
async function setup(initial: ReviewGuideResult, canGenerate = true) {
  let result = initial;
  const read = vi.fn<ReviewGuides["read"]>(async (_, url) => (url === first ? result : empty));
  const generate = vi.fn<ReviewGuides["generate"]>(async () => true);
  const file = vi.fn<ReviewGuides["file"]>(async () => ({ ...revision, patch, truncated: false }));
  locale("en");
  const ui = mount({ read, generate, file }, canGenerate);
  dispose = ui.dispose;
  const find = (key: string, value?: string) => findOne(ui.root, (n) => hasProp(n, key, value));
  const has = (key: string) =>
    collectNodes(ui.root, (n) => hasProp(n, key) && n.props[key] !== undefined).length > 0;
  const click = async (key: string, value?: string) => {
    (find(key, value).props["onClick"] as () => void)();
    await Promise.resolve();
  };
  const change = async (next: ReviewGuideResult, prUrl = first) => {
    result = next;
    ui.store.applyFrame({ t: "reviewGuide.changed", projectId: "p", repoId: "r", prUrl });
    await Promise.resolve();
  };
  await click("data-open-guide", first);
  return {
    store: ui.store,
    setConnected: ui.setConnected,
    read,
    file,
    generate,
    find,
    has,
    click,
    change,
    text: () => getText(find("data-review-guide")),
  };
}

it("停止要求から再開までガイド生成を送らず、保存済みガイドと差分は読める", async () => {
  const ui = await setup(saved());
  const phase = (phase: DaemonPhase) =>
    ui.store.applyFrame({
      t: "system",
      event: {
        type: "DaemonDrainChanged",
        at: 1,
        status: {
          phase,
          pid: 1,
          version: "1",
          protocolVersion: 1,
          startedAt: 0,
          wsPort: 43120,
          safeMode: false,
          activeTurnCount: 0,
          pendingPermissionCount: 0,
          activeWorkerCount: 0,
        },
      },
    });
  const blocked = async () => {
    expect(ui.find("data-generate-guide").props.disabled).toBe(true);
    await ui.click("data-generate-guide");
    expect(ui.generate).not.toHaveBeenCalled();
  };
  phase("running");
  ui.store.trackPendingCommand({ commandId: "drain", type: "BeginDaemonDrain" });
  await blocked();
  phase("draining");
  ui.store.onCommandAck({ t: "command.ack", commandId: "drain", seq: 1, ok: true });
  await blocked();
  await ui.click("data-refresh-guide");
  expect(ui.read).toHaveBeenLastCalledWith("r", first, true);
  await ui.click("data-guide-file");
  expect(ui.file).toHaveBeenCalledOnce();
  await ui.click("data-open-guide", second);
  await blocked();
  phase("shutting_down");
  await blocked();
  phase("running");
  expect(ui.find("data-generate-guide").props.disabled).toBeFalsy();
  await ui.click("data-generate-guide");
  expect(ui.generate).toHaveBeenCalledOnce();
});

it("PR 切替時に保存済み本文だけを再取得し、プレーンテキストで日英表示する", async () => {
  const ui = await setup(saved());
  expect(ui.text()).toContain("github.com/org/app #42");
  for (const text of [
    ...Object.values(revision),
    "<img src=x>",
    "decide",
    "verify",
    "Not mentioned",
    "Not sent to the engine",
    "Patch unavailable",
    "Up to date",
  ])
    expect(ui.text()).toContain(text);
  expect(
    collectNodes(ui.find("data-review-guide"), (n) => n.tag === "img" || n.tag === "a"),
  ).toHaveLength(0);
  await ui.click("data-open-guide", second);
  expect(ui.text()).toContain("Generate review guide");
  expect(ui.text()).not.toContain("decide");
  await ui.click("data-open-guide", first);
  expect(ui.read.mock.calls.map((c) => c[1])).toEqual([first, second, first]);
  expect(ui.generate).not.toHaveBeenCalled();
  locale("ja");
  expect(ui.text()).toContain("人の判断が必要な点");
  expect(ui.text()).toContain("最新");
});

it("古い本文を維持しながら再生成し、通知で更新して多重送信を防ぐ", async () => {
  const ui = await setup({ ...saved(), freshness: "stale" });
  expect(ui.text()).toContain("older revision");
  expect(ui.text()).toContain("Regenerate");
  locale("ja");
  await ui.click("data-generate-guide");
  expect(ui.generate).toHaveBeenCalledWith({
    type: "GenerateReviewGuide",
    projectId: "p",
    threadId: "w",
    repoId: "r",
    prUrl: first,
    locale: "ja",
  });
  await ui.change({
    ...saved(),
    attempt: { id: "a", status: "generating", startedAt: 1, error: null },
  });
  expect(ui.has("data-generate-guide")).toBe(false);
  expect(ui.text()).toContain("decide");
  await ui.change(empty, second);
  expect(ui.text()).toContain("生成中");
  await ui.change(saved());
  expect(ui.text()).toContain("最新");
});

it("鮮度不明は最新と表示せず、再確認だけ refresh を指定する", async () => {
  const ui = await setup({ ...saved(), freshness: "unknown" });
  expect(ui.text()).not.toContain("Up to date");
  expect(ui.text()).toContain("Freshness unconfirmed");
  await ui.click("data-refresh-guide");
  expect(ui.read).toHaveBeenLastCalledWith("r", first, true);
  expect(ui.generate).not.toHaveBeenCalled();
});

it("最新表示は受領から60秒で失効し、再確認と再取得で期限を更新する", async () => {
  vi.useFakeTimers();
  const ui = await setup(saved());
  const freshness = () => ui.find("data-guide-freshness").props["data-guide-freshness"];
  expect(freshness()).toBe("current");
  vi.advanceTimersByTime(59_999);
  expect(freshness()).toBe("current");
  vi.advanceTimersByTime(1);
  expect(freshness()).toBe("unknown");
  expect(ui.text()).toContain("Freshness unconfirmed");
  expect(ui.text()).not.toContain("Up to date");
  await ui.click("data-refresh-guide");
  expect(ui.read).toHaveBeenLastCalledWith("r", first, true);
  expect(freshness()).toBe("current");
  vi.advanceTimersByTime(60_000);
  expect(freshness()).toBe("unknown");
  await ui.click("data-refresh-guide");
  vi.advanceTimersByTime(40_000);
  await ui.change(saved());
  vi.advanceTimersByTime(20_000);
  expect(freshness()).toBe("current");
  expect(vi.getTimerCount()).toBe(1);
  dispose?.();
  dispose = undefined;
  expect(vi.getTimerCount()).toBe(0);
});

it("PR 切替と切断でタイマーを破棄し、再接続後の応答まで最新扱いしない", async () => {
  vi.useFakeTimers();
  const ui = await setup(saved());
  await ui.click("data-open-guide", second);
  expect(vi.getTimerCount()).toBe(0);
  await ui.click("data-open-guide", first);
  expect(vi.getTimerCount()).toBe(1);
  ui.setConnected(false);
  expect(vi.getTimerCount()).toBe(0);
  ui.setConnected(true);
  expect(ui.text()).toContain("Freshness unconfirmed");
  await Promise.resolve();
  expect(ui.text()).toContain("Up to date");
  expect(vi.getTimerCount()).toBe(1);
});

const sendError = "Could not start generation";
it.each(["false", "reject"])("送信失敗 (%s) 後に Retry で再送できる", async (mode) => {
  const ui = await setup(empty);
  if (mode === "false") ui.generate.mockResolvedValueOnce(false);
  else ui.generate.mockRejectedValueOnce(new Error("offline"));
  await ui.click("data-generate-guide");
  expect(ui.text()).toContain(sendError);
  const retry = ui.find("data-generate-guide");
  expect(getText(retry)).toBe("Retry");
  expect(retry.props["disabled"]).toBeFalsy();
  await ui.click("data-generate-guide");
  expect(ui.generate).toHaveBeenCalledTimes(2);
  expect(ui.text()).not.toContain(sendError);
  expect(ui.text()).toContain("Generate review guide");
});

it("送信エラーは同じ本文の通知では維持し、生成開始・新本文・再確認・再接続で解消する", async () => {
  const ui = await setup(saved());
  ui.generate.mockResolvedValue(false);
  const fail = async () => {
    await ui.click("data-generate-guide");
    expect(ui.text()).toContain(sendError);
  };
  await fail();
  await ui.change(saved());
  expect(ui.text()).toContain(sendError);
  await ui.change({
    ...saved(),
    attempt: { id: "a", status: "generating", startedAt: 1, error: null },
  });
  expect(ui.text()).not.toContain(sendError);
  expect(ui.text()).toContain("Generating review guide");
  await ui.change(empty);
  await fail();
  await ui.change(saved());
  expect(ui.text()).not.toContain(sendError);
  await fail();
  await ui.click("data-refresh-guide");
  expect(ui.text()).not.toContain(sendError);
  await fail();
  ui.setConnected(false);
  ui.setConnected(true);
  await Promise.resolve();
  expect(ui.text()).not.toContain(sendError);
});

it("切断前の送信失敗が再接続後の送信や表示を上書きしない", async () => {
  const ui = await setup(empty);
  let rejectOld!: (reason: Error) => void;
  let resolveNext!: (ok: boolean) => void;
  ui.generate
    .mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectOld = reject;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveNext = resolve;
      }),
    );
  await ui.click("data-generate-guide");
  ui.setConnected(false);
  ui.setConnected(true);
  await Promise.resolve();
  await ui.click("data-generate-guide");
  rejectOld(new Error("disconnected"));
  await Promise.resolve();
  expect(ui.text()).not.toContain(sendError);
  expect(ui.has("data-generate-guide")).toBe(false);
  resolveNext(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(ui.text()).not.toContain(sendError);
  expect(ui.text()).toContain("Generate review guide");
});

it.each(["failed", "interrupted"] as const)(
  "%s の後も過去のガイドと再試行を表示する",
  async (status) => {
    const ui = await setup({
      ...saved(),
      attempt: { id: "a", status, error: status === "failed" ? "timeout" : null, startedAt: 1 },
    });
    expect(ui.text()).toContain(status === "failed" ? "timed out" : "interrupted");
    expect(ui.text()).toContain("decide");
    expect(ui.text()).toContain("Retry");
  },
);

it.each(["engine_unavailable", "engine_version_unverified"] as const)(
  "%s ではパス順の独立した変更ファイル一覧を表示する",
  async (error) => {
    const ui = await setup({
      ...empty,
      attempt: { id: "a", status: "failed", error, startedAt: 1 },
      outline: {
        ...revision,
        countMismatch: false,
        files: ["z.ts", "a.ts"].map((path) => ({
          path,
          kind: "modified",
          binary: false,
          additions: 2,
          deletions: 3,
        })),
      },
    });
    const list = () => getText(ui.find("data-changed-files"));
    expect(list()).toMatch(/Changed files.*a\.ts.*Modified.*\+2.*−3.*z\.ts/);
    expect(list()).not.toMatch(/review guide|reading order|priority/i);
    expect(ui.text()).toContain("Claude");
    locale("ja");
    expect(list()).toContain("変更ファイル一覧");
    expect(list()).not.toMatch(/レビューガイド|読み順|重要度/);
  },
);

it("閲覧専用では未生成時も再生成時も送信不可", async () => {
  const ui = await setup(empty, false);
  expect(ui.text()).toContain("Read only");
  expect(ui.has("data-generate-guide")).toBe(false);
  await ui.change(saved());
  expect(ui.has("data-generate-guide")).toBe(false);
  expect(ui.text()).toContain("decide");
});

it.each(["old", "new"] as const)("仮想化された %s 行を生成時の差分で強調する", async (side) => {
  const ui = await setup(saved({ ...ref, side }));
  await ui.click("data-guide-file");
  expect(ui.file).toHaveBeenCalledWith("r", first, ref.path);
  const line = ui.find("data-diff-revealed", side);
  expect(getText(line)).toContain(side === "old" ? "deleted" : "added");
  expect(line.parent).toMatchObject({ scrollTop: (side === "old" ? 181 : 182) * 20 });
  expect(line.parent?.children.length).toBeLessThan(100);
});

it("別の生成世代の差分を描画しない", async () => {
  const ui = await setup(saved());
  ui.file.mockResolvedValueOnce({ ...revision, headSha: "new", patch, truncated: false });
  await ui.click("data-guide-file");
  expect(ui.text()).toContain("original diff is unavailable");
  expect(ui.has("data-diff-revealed")).toBe(false);
});

it("省略行を番号やリンクの対象から除外し、ハンクまたはファイルまでに留める", async () => {
  const lines = parseUnifiedPatch(
    "@@ -1,3 +1,3 @@\n real\n... (diff truncated)\n@@ -2 +2 @@\n real",
  );
  expect(lines[2]).toMatchObject({ kind: "meta", oldLineNumber: null, newLineNumber: null });
  expect(resolvePatchTarget(lines, { hunk: 1, line: 2, side: "old" })).toEqual({
    kind: "hunk",
    index: 0,
  });
  expect(resolvePatchTarget(lines, { hunk: 2 })).toEqual({ kind: "hunk", index: 3 });
  expect(resolvePatchTarget(lines, {})).toBeNull();
  expect(resolvePatchTarget(lines, { hunk: 2, side: "new", line: 2 })).toEqual({
    index: 4,
    kind: "new",
  });
  const ui = await setup(saved({ ...ref, line: 2 }));
  ui.file.mockResolvedValueOnce({
    ...revision,
    patch: "@@ -1,3 +1,3 @@\n real\n... (diff truncated)",
    truncated: true,
  });
  await ui.click("data-guide-file");
  expect(getText(ui.find("data-diff-revealed", "hunk"))).toContain("@@");
  expect(ui.text()).not.toContain("old:2");
});

it("supervisor の WS は生成を送信せず、対象が一致する応答と購読中の変更通知だけを受け取る", async () => {
  const sent: ClientFrame[] = [];
  const socket: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    close: vi.fn(),
    send(data) {
      sent.push(JSON.parse(data));
    },
  };
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  const client = createWorkspaceWsClient({
    store,
    initialProjectId: "p",
    createSocket: () => socket,
  });
  const receive = (frame: ServerFrame) =>
    socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  const address = { repoId: "r", prUrl: first };
  try {
    socket.onopen?.({} as Event);
    receive({
      t: "snapshot",
      epoch: "ep",
      seq: 1,
      state: {
        projectId: "p",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
        authContext: { mode: "remote", scope: "supervisor", deviceId: "d", deviceName: "phone" },
      },
    });
    const guides = client.reviewGuides;
    const listener = vi.fn();
    const subscription = guides.subscribe(listener);
    receive({ t: "reviewGuide.changed", projectId: "elsewhere", ...address });
    receive({ t: "reviewGuide.changed", projectId: "p", ...address });
    subscription.unsubscribe();
    receive({ t: "reviewGuide.changed", projectId: "p", ...address });
    expect(listener).toHaveBeenCalledTimes(1);
    const pending = guides.read("r", first, true);
    const read = sent.at(-1);
    if (read?.t !== "requestReviewGuide" || !read.requestId) throw new Error("取得要求なし");
    expect(read.refresh).toBe(true);
    receive({ t: "reviewGuide", ...address, requestId: read.requestId, result: saved() });
    expect(await pending).toEqual(saved());
    const file = guides.file("r", first, ref.path);
    const request = sent.at(-1);
    if (request?.t !== "requestReviewGuideFile" || !request.requestId)
      throw new Error("差分要求なし");
    receive({
      t: "reviewGuideFile",
      ...address,
      requestId: request.requestId,
      path: "other",
      result: { ...revision, patch, truncated: false },
    });
    expect(await file).toBeNull();
    expect(
      await guides.generate({
        type: "GenerateReviewGuide",
        ...address,
        projectId: "p",
        threadId: "w",
        locale: "ja",
      }),
    ).toBe(false);
    expect(sent.some((f) => f.t === "command")).toBe(false);
    const disconnected = guides.read("r", first);
    client.dispose();
    expect(await disconnected).toBeNull();
  } finally {
    client.dispose();
    store.dispose();
  }
});

it("指摘から仮想化された181行目に移動し、コメントを保持して一括返送できる", async () => {
  locale("en");
  const send = vi.fn();
  const insert = vi.fn();
  const ui = mount({ read: vi.fn(), file: vi.fn(), generate: vi.fn() }, false, {
    patch,
    send,
    insert,
  });
  dispose = ui.dispose;
  const find = (key: string, value?: string) => findOne(ui.root, (n) => hasProp(n, key, value));
  const click = (key: string, value?: string) =>
    (find(key, value).props["onClick"] as () => void)();
  const input = (n: TestNode, value: string) =>
    (n.props["onInput"] as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value },
    });
  const rows = () => collectNodes(ui.root, (n) => hasProp(n, "data-comment-line")).length;
  expect(find("data-review-findings").tag).toBe("details");
  expect(getText(find("data-review-finding", "warning"))).toContain("Check the input");
  click("data-reveal-finding", "file.txt:181");
  await Promise.resolve();
  expect(getText(find("data-diff-revealed", "new"))).toContain("added");
  expect(rows()).toBeLessThan(120);
  click("data-comment-line", "old-181");
  expect(rows()).toBeGreaterThan(200);
  const editor = find("data-line-editor", "old-181");
  input(editor, "Revise");
  input(editor, "Revise deletion");
  expect(find("data-line-editor", "old-181") === editor).toBe(true);
  click("data-comment-line", "new-181");
  input(find("data-line-editor", "new-181"), "Keep addition");
  click("data-review-file", "file.txt");
  click("data-review-file", "file.txt");
  expect(find("data-line-editor", "old-181").props["value"]).toBe("Revise deletion");
  click("data-add-finding");
  click("data-add-findings");
  input(find("data-feedback-note"), "Please verify");
  click("data-insert-feedback");
  click("data-send-feedback");
  const text = send.mock.calls[0]?.[0] as string;
  expect(insert).toHaveBeenCalledWith(text);
  for (const value of [
    "file.txt:181",
    "deleted",
    "added",
    "Revise deletion",
    "Keep addition",
    "Please verify",
    "Check the input",
  ])
    expect(text).toContain(value);
  expect(text.match(/Review this change/g)).toHaveLength(1);
  click("data-remove-line");
  click("data-remove-line");
  expect(rows()).toBeLessThan(120);
  click("data-remove-feedback");
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-diff-feedback"))).toHaveLength(0);
});

it("前回レビュー以降の指摘は Evidence 更新でスクロールを戻さず、再クリックで同じ行へ戻る", async () => {
  const ui = mount({ read: vi.fn(), file: vi.fn(), generate: vi.fn() }, false, {
    patch,
    reviewBase: "a".repeat(40),
    send: vi.fn(),
    insert: vi.fn(),
  });
  dispose = ui.dispose;
  const jump = async () => {
    const link = findOne(ui.root, (n) => hasProp(n, "data-reveal-finding", "file.txt:181"));
    (link.props["onClick"] as () => void)();
    await Promise.resolve();
    return findOne(ui.root, (n) => hasProp(n, "data-diff-revealed", "old"));
  };
  const pane = (await jump()).parent;
  if (!pane) throw new Error("差分のスクロール領域がありません");
  expect(pane).toMatchObject({ scrollTop: 181 * 20 });
  const scrollIntoView = vi.fn();
  Object.assign(pane, { scrollTop: 200, scrollIntoView });
  (pane.props["onScroll"] as (event: { currentTarget: TestNode }) => void)({ currentTarget: pane });
  ui.refreshEvidence();
  await Promise.resolve();
  expect(pane).toMatchObject({ scrollTop: 200 });
  expect(scrollIntoView).not.toHaveBeenCalled();
  expect((await jump()).parent).toBe(pane);
  expect(pane).toMatchObject({ scrollTop: 181 * 20 });
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
});

it.each([
  { reviewBase: "a".repeat(40), renamedTo: undefined, side: "old", action: "data-add-finding" },
  {
    reviewBase: "a".repeat(40),
    renamedTo: "renamed.txt",
    side: "old",
    action: "data-add-findings",
  },
  { reviewBase: "b".repeat(40), renamedTo: undefined, side: "new", action: "data-add-findings" },
])(
  "前回レビュー以降の指摘でジャンプと引用が同じ行を使う ($side, $renamedTo)",
  async ({ reviewBase, renamedTo, side, action }) => {
    locale("en");
    const send = vi.fn();
    const ui = mount({ read: vi.fn(), file: vi.fn(), generate: vi.fn() }, false, {
      reviewBase,
      renamedTo,
      patch: "@@ -181 +181 @@\n-beforeValue();\n+afterValue();",
      send,
      insert: vi.fn(),
    });
    dispose = ui.dispose;
    const find = (key: string, value?: string) => findOne(ui.root, (n) => hasProp(n, key, value));
    const click = (key: string, value?: string) =>
      (find(key, value).props["onClick"] as () => void)();
    click("data-reveal-finding", "file.txt:181");
    await Promise.resolve();
    const expected = side === "old" ? "beforeValue();" : "afterValue();";
    expect(getText(find("data-diff-revealed", side))).toContain(expected);
    click(action);
    click("data-send-feedback");
    const prompt = send.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("file.txt:181");
    expect(prompt).toContain(expected);
    expect(prompt).not.toContain(side === "old" ? "afterValue();" : "beforeValue();");
  },
);

it.each([119, 120, 121])("仮想化境界の %i 行でコメント開閉と画面外の最長行の幅を保つ", (count) => {
  const ui = mount({ read: vi.fn(), file: vi.fn(), generate: vi.fn() }, false, {
    patch: [
      `@@ -0,0 +1,${count - 1} @@`,
      ...Array(count - 2).fill("+x"),
      `+${"x".repeat(200)}`,
    ].join("\n"),
    send: vi.fn(),
    insert: vi.fn(),
  });
  dispose = ui.dispose;
  const find = (key: string, value?: string) => findOne(ui.root, (n) => hasProp(n, key, value));
  const click = (key: string, value?: string) =>
    (find(key, value).props["onClick"] as () => void)();
  const checkRows = (virtual: boolean) => {
    const rows = collectNodes(ui.root, (n) => hasProp(n, "data-comment-line"));
    expect(rows.length < count - 1).toBe(virtual);
    expect(rows[0]?.props["style"]).toMatchObject({ height: "20px" });
    const sizers = collectNodes(ui.root, (n) => hasProp(n, "data-diff-width-sizer"));
    expect(sizers).toHaveLength(virtual ? 1 : 0);
    if (virtual)
      expect(sizers[0]?.props["style"]).toMatchObject({ width: "calc(200ch + 6.5rem + 2.75rem)" });
  };
  click("data-review-file", "file.txt");
  checkRows(count >= 120);
  click("data-comment-line", "new-1");
  checkRows(false);
  click("data-remove-line");
  checkRows(count >= 120);
});
