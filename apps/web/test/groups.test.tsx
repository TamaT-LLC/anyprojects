import { resolve } from "node:path";
import { type ClientFrame, sha256Hex } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { WorkspaceStore } from "../src/store.js";
import { testComposerEnter } from "./composer-enter.js";
import {
  collectNodes,
  findOne,
  getText,
  hasProp,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

interface Harness {
  root: TestNode;
  store: WorkspaceStore;
  frames: ClientFrame[];
  update: (frame: unknown) => void;
  details: (
    threads: number,
    version?: number,
    updatedAt?: number,
    heldIntakes?: number,
    dependentReservations?: number,
  ) => void;
  review: string[];
  opened: string[][];
  setUnread: (turnId: string | undefined) => void;
  resync: () => void;
  reconnect: () => void;
  switchScope: (limited: boolean, cards?: Record<string, unknown>, includeThird?: boolean) => void;
  setReady: (ready: boolean) => void;
  loseNextAck: () => void;
  deferNext: () => void;
  settle: (error?: string, code?: string) => void;
  locale: (lang: string) => void;
  dispose: () => void;
}
let mount: (panel: string) => Harness;
let ui: Harness;
beforeAll(async () => {
  const renderer = "virtual:groups-renderer",
    entry = "virtual:groups-entry";
  const source = `
 import {createSignal,createComponent} from "solid-js";
 import {render,createElement} from "${renderer}";
 import {createWorkspaceStore} from "/src/store.ts";
 import {createWorkspaceWsClient} from "/src/ws-client.ts";
 import {GroupHome,createDispatchDrafts} from "/src/components/GroupHome.tsx";
 import {LibraryDialog} from "/src/components/LibraryDialog.tsx";
 import {LeftSidebar} from "/src/components/LeftSidebar.tsx";
 import {CloseProjectDialog} from "/src/components/CloseProjectDialog.tsx";
 import {setLocalePreference} from "/src/i18n/index.ts";
 export function mount(panel){
  setLocalePreference("en");
  const root=createElement("div"),frames=[],noop=()=>{};
  const [ready,setReady]=createSignal(true);
  const [unread,setUnread]=createSignal("report");
  const socket={readyState:1,close:noop,send(raw){frames.push(JSON.parse(raw))}};
  const unsettled=new Map();
  const store=createWorkspaceStore({requestBody:noop,resubscribe:noop,onCommandSettled:(id,ok)=>{
    const error=store.state.lastError;
    unsettled.get(id)?.(ok?undefined:error?.message,error?.code);
    unsettled.delete(id);
  }});
  const ws=createWorkspaceWsClient({store,initialProjectId:"a",createSocket:()=>socket});
  socket.onopen({});
  const update=frame=>socket.onmessage({data:JSON.stringify(frame)});
  const group={id:"g",name:"Studio",version:3,maxConcurrentWorkers:4};
  const card={dispatchId:"d",id:"i",projectId:"a",status:"failed",createdAt:2,coordinatorThreadId:"t",excerpt:"secret",excerptTurnId:"report"};
  const switchScope=(limited,cards,includeThird=false)=>update({t:"snapshot",epoch:"e",seq:1,state:{
    authContext:limited?{mode:"remote",scope:"supervisor",deviceId:"x"}:{mode:"local",scope:"local"},
    projectId:"a",projects:{a:{id:"a",name:"Alpha",repoGroupId:"g"},b:{id:"b",name:"Beta",repoGroupId:"g"},c:{id:"c",name:"Hidden",repoGroupId:includeThird?"g":null}},
    threads:{},turns:{},timeline:{},items:{},permissions:{},repositories:{},repoGroups:{g:group},
    groupClosedCounts:{g:3},repoGroupRepositories:{r:{id:"r",rootPath:"secret",repoGroupId:"g"}},
    projectIntakes:cards??{i:card,j:{...card,id:"j",dispatchId:"later",status:"waiting_on_user",excerpt:"late response",excerptTurnId:"late",createdAt:1}}
  }});
  switchScope(false);
  const state=store.state;
  let loseAck=false,defer=false,pending;
  const actions={state,allowed:()=>store.isCommandAllowed("UpdateRepoGroup"),ready:()=>ready()&&ws.status()==="connected"&&ws.groupsSynced(),
    request:ws.requestGroupDetails,requestGroupDispatchReceipt:ws.requestGroupDispatchReceipt,
    send:(cmd,settle)=>{const result=ws.sendGroupCommand(cmd);if(result.sent){
      if(defer){defer=false;pending=settle;unsettled.set(result.commandId,settle);return}
      settle(loseAck?"Disconnected":undefined,loseAck?"CONNECTION_LOST":undefined);loseAck=false}}};
  const review=[],opened=[];
  const dispose=render(()=>panel==="home"?createComponent(GroupHome,{id:"g",actions,onOpen:(...args)=>opened.push(args),onReviewClose:id=>review.push(id),drafts:createDispatchDrafts(),unreadTurnId:id=>id==="t"?unread():undefined,focus:0,leftOpen:true}):
  panel==="trash"?createComponent(LibraryDialog,{
    initial:{kind:"list",status:"trashed"},connected:true,onClose:noop,projects:[],
    groups:{g:{...group,library:{status:"trashed",version:1,changedAt:1}}},
    items:[{name:"Project A",projectId:"a",target:{kind:"project"},library:{status:"trashed",version:1,changedAt:1}}]
  }):
  panel==="sidebar"?createComponent(LeftSidebar,{groups:state.repoGroups,groupClosedCounts:state.groupClosedCounts,canEdit:true,
    projects:Object.values(state.projects),activeProjectId:"a",threads:[],threadsById:{},threadSummaries:{},arenas:[],libraryItems:[],
    repositories:[],worktreesByThread:{},conflictsByThread:{},pendingPermissionCountByThread:{},visible:true,isConnected:true,
    onSelectProject:()=>{throw Error("selection changed")}}):
    createComponent(CloseProjectDialog,{id:"a",actions,onClose:noop}),root);
  function details(threads,version=7,updatedAt=1,heldIntakes=0,dependentReservations=0){
    const req=frames.findLast(f=>f.t==="requestGroupDetails");
    update({t:"groupDetails",requestId:req.requestId,details:{architecture:{docName:"architecture",repoGroupId:"g",version,sections:[]},
      project:{id:"a",repoGroupId:"g",subscriptions:[{id:"s",name:"Daily",updatedAt}],decisions:[{id:"1",title:"Rule",body:"Keep"}],
      blockers:{threads,heldIntakes,dependentReservations,intakes:0,permissions:0,decisions:0,workRequests:0,elicitations:0,prWatches:0,verifications:0,openArenas:0,plans:0}}}});
  }
  return {root,frames,review,opened,reconnect:()=>{ws.disconnect();ws.connect();socket.onopen({})},locale:setLocalePreference,deferNext:()=>{defer=true},settle:(...args)=>pending(...args),loseNextAck:()=>{loseAck=true},setReady,setUnread,store,update,details,switchScope,resync:()=>ws.setSubscription("a",[],true),dispose(){dispose();ws.dispose();store.dispose()}};
 }`;
  const built = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "groups",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Icon.js")) return "\0icon";
          if (id.endsWith(entry)) return "\0entry";
          if (id === renderer) return "\0renderer";
          return null;
        },
        load(id) {
          if (id === "\0icon") return "export const Icon=()=>null";
          if (id === "\0entry") return source;
          if (id === "\0renderer")
            return universalRendererSource.replace(
              'kind: "element"',
              'showModal(){},kind:"element"',
            );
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
  if (chunk?.type !== "chunk") throw Error("グループ検証のビルドに失敗しました");
  ({ mount } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
}, 20000);
afterEach(() => {
  ui?.dispose();
  vi.unstubAllGlobals();
});
const fire = (n: TestNode, name = "onClick", value = "") =>
  (n.props[name] as (e: unknown) => void)({
    detail: 1,
    currentTarget: { value, checked: true },
    key: "Enter",
    preventDefault() {},
  });
const by = (prop: string, value?: string) => findOne(ui.root, (n) => hasProp(n, prop, value));
const commands = () => ui.frames.filter((f) => f.t === "command").map((f) => f.payload);
function openConversation(initial: unknown = null) {
  fire(by("data-group-talk"));
  const request = ui.frames.findLast((f) => f.t === "requestGroupDetails");
  const refresh = (latestTurn: unknown) =>
    ui.update({
      t: "groupDetails",
      requestId: request?.requestId,
      details: {
        coordinator: {
          busy: false,
          activeTurnId: null,
          latestTurn,
          messages: [{ id: "question", role: "user", status: "complete", text: "相談" }],
        },
      },
    });
  refresh(initial);
  return refresh;
}

testComposerEnter("Group Coordinator", () => {
  ui = mount("home");
  openConversation();
  return {
    input: by("data-group-draft"),
    send: () => fire(by("data-group-send")),
    sent: () => commands().map((cmd) => cmd.type === "SendGroupPrompt" && cmd.text),
  };
});

for (const target of ["new", "reply"]) {
  testComposerEnter(`Group Home ${target}`, () => {
    ui = mount("home");
    const panel = by("data-dispatch-input", target);
    return {
      input: findOne(panel, (node) => node.tag === "textarea"),
      send: () => fire(findOne(panel, (node) => hasProp(node, "data-dispatch-send"))),
      sent: () =>
        commands().map((cmd) =>
          target === "new"
            ? cmd.type === "CreateProject" && cmd.initialIntake?.text
            : cmd.type === "EnqueueProjectIntake" && cmd.targets[0]?.text,
        ),
    };
  });
}

const reservations = (settledOutcome: string | null, holdStatus = "held") => {
  const card = {
    dispatchId: "split",
    originMessageId: "question",
    status: "pending",
    createdAt: 1,
  };
  return {
    before: {
      ...card,
      id: "first",
      projectId: "b",
      coordinatorThreadId: "b-main",
      releaseGate: "work_completed",
      settledOutcome,
      createdAt: 10,
    },
    held: {
      ...card,
      id: "last",
      projectId: "a",
      coordinatorThreadId: "t",
      afterIntakeIds: ["first", "hidden"],
      holdStatus,
    },
    hidden: {
      ...card,
      id: "hidden",
      projectId: "c",
      coordinatorThreadId: "c-main",
      settledOutcome: "failed",
    },
  };
};
const within = (root: TestNode, attr: string) => findOne(root, (n) => hasProp(n, attr));
const lastKey = JSON.stringify(["split", "a"]);
it.each(["close", "leave"])(
  "失敗した先行が参照不能になっても、差分・再同期で元発話のない予約を要対応に残す（%s）",
  (change) => {
    ui = mount("home");
    const { before, held, hidden } = reservations(null);
    const next = {
      ...held,
      originMessageId: "earlier",
      afterIntakeIds: change === "close" ? [hidden.id] : [before.id, hidden.id],
    };
    const visible = { ...before, originMessageId: "earlier" };
    const failed = { ...hidden, originMessageId: "earlier", status: "failed", excerpt: "private" };
    const cards = { visible, next };
    ui.switchScope(false, { ...cards, failed }, true);
    openConversation();
    expect(collectNodes(ui.root, (n) => hasProp(n, "data-inline-key", lastKey))).toHaveLength(0);
    expect(getText(by("data-strip-key", lastKey))).toContain("failed or was cancelled");

    const detached = { ...failed, originMessageId: null };
    ui.update({
      t: "threadSummaries",
      summaries: [],
      groupPatch: true,
      ...(change === "close"
        ? { removedIntakeIds: [hidden.id] }
        : { projectIntakes: { [hidden.id]: detached } }),
    });
    const check = (reason: string) => {
      for (const attr of ["data-dispatch-key", "data-strip-key"]) {
        const node = by(attr, lastKey);
        expect(collectNodes(ui.root, (n) => typeof n.props[attr] === "string")[0]).toBe(node);
        expect(getText(node)).toContain(reason);
        expect(getText(node).includes("Beta")).toBe(change === "leave");
        expect(within(node, "data-intake-warning").props["data-intake-warning"]).toBe(
          "unavailable",
        );
        expect(getText(node)).not.toMatch(/Hidden|private|failed or was cancelled/);
        expect(
          collectNodes(node, (n) => hasProp(n, "data-intake-predecessor", hidden.id)),
        ).toHaveLength(0);
        expect(within(node, "data-intake-release").props.disabled).toBeFalsy();
        expect(within(node, "data-intake-cancel").props.disabled).toBeFalsy();
      }
    };
    check("could not be verified");
    ui.resync();
    ui.switchScope(false, change === "close" ? cards : { ...cards, detached });
    ui.locale("ja");
    check("先行条件を確認できません");
    expect(commands()).toHaveLength(0);
  },
);

it("複数の先行がすべて成功しても保留が続けば差分・再同期で手動確認を促す", () => {
  ui = mount("home");
  const { before, held: next, hidden } = reservations("succeeded");
  const other = { ...hidden, settledOutcome: null };
  ui.switchScope(false, { before, next, other }, true);
  openConversation();
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-strip-key", lastKey))).toHaveLength(0);
  const succeeded = { ...other, settledOutcome: "succeeded" };
  ui.update({
    t: "threadSummaries",
    summaries: [],
    groupPatch: true,
    projectIntakes: { [other.id]: succeeded },
  });
  const check = (reason: string) => {
    const home = by("data-dispatch-key", lastKey);
    expect(collectNodes(ui.root, (n) => typeof n.props["data-dispatch-key"] === "string")[0]).toBe(
      home,
    );
    for (const node of [home, by("data-inline-key", lastKey), by("data-strip-key", lastKey)]) {
      expect(getText(node)).toContain(reason);
      expect(getText(node)).not.toContain("became untrusted");
      expect(
        collectNodes(node, (n) => hasProp(n, "data-intake-outcome", "succeeded")),
      ).toHaveLength(2);
    }
  };
  check("automatic delivery is on hold");
  ui.resync();
  ui.switchScope(false, { before, next, succeeded }, true);
  ui.locale("ja");
  check("自動配送は保留中です");
  fire(within(by("data-strip-key", lastKey), "data-intake-release"));
  expect(commands()).toEqual([
    { type: "ReleaseProjectIntake", repoGroupId: "g", projectId: "a", intakeId: "last" },
  ]);
  ui.update({
    t: "threadSummaries",
    summaries: [],
    groupPatch: true,
    projectIntakes: { last: { ...next, holdStatus: "released" } },
  });
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-strip-key", lastKey))).toHaveLength(0);
  expect(getText(ui.root)).not.toContain("自動配送は保留中です");
});

it.each(["failed", "cancelled", "blocked_untrusted"])(
  "先行が %s なら保留カードを要対応の先頭と元発話に表示し、操作を共有する",
  (reason) => {
    ui = mount("home");
    ui.switchScope(false, reservations(reason));
    openConversation();
    const home = by("data-dispatch-key", lastKey);
    const strip = by("data-strip-key", lastKey);
    const inline = by("data-inline-key", lastKey);
    expect(collectNodes(ui.root, (n) => typeof n.props["data-dispatch-key"] === "string")[0]).toBe(
      home,
    );
    for (const node of [home, strip, inline]) {
      expect(getText(node)).toContain("Held");
      expect(getText(node)).toContain("Beta");
      expect(getText(node)).not.toContain("Hidden");
      expect(getText(node)).toContain("After work completes");
      expect(getText(node)).toContain(
        reason === "blocked_untrusted" ? "became untrusted" : "failed or was cancelled",
      );
      expect(within(node, "data-intake-outcome").props["data-intake-outcome"]).toBe(reason);
    }
    ui.setReady(false);
    fire(within(strip, "data-intake-release"));
    expect(commands()).toEqual([]);
    ui.setReady(true);
    ui.deferNext();
    fire(within(strip, "data-intake-release"));
    expect(within(home, "data-intake-cancel").props.disabled).toBe(true);
    fire(within(inline, "data-intake-cancel"));
    expect(commands()).toEqual([
      { type: "ReleaseProjectIntake", repoGroupId: "g", projectId: "a", intakeId: "last" },
    ]);
    ui.settle("Could not release");
    expect(getText(findOne(inline, (n) => hasProp(n, "role", "alert")))).toContain(
      "Could not release",
    );
    fire(within(inline, "data-intake-cancel"));
    expect(commands()[1]).toEqual({
      type: "CancelProjectIntakeReservation",
      repoGroupId: "g",
      projectId: "a",
      intakeId: "last",
    });
    ui.switchScope(false, reservations(reason, "cancelled"));
    for (const node of [home, strip, inline]) {
      expect(getText(node)).toContain("Reservation cancelled");
      expect(getText(node)).not.toContain("Pending delivery");
      expect(
        collectNodes(
          node,
          (n) =>
            hasProp(n, "data-dispatch-input") ||
            hasProp(n, "data-intake-release") ||
            hasProp(n, "data-intake-cancel"),
        ),
      ).toHaveLength(0);
    }
    ui.locale("ja");
    expect(getText(home)).toContain("予約取消済み");
  },
);
it("先行の予約が未配達のまま取り消されたら、決済結果がなくても後続を要対応にする", () => {
  ui = mount("home");
  const cards = reservations(null);
  ui.switchScope(false, { ...cards, before: { ...cards.before, holdStatus: "cancelled" } });
  openConversation();
  const strip = by("data-strip-key", lastKey);
  expect(getText(strip)).toContain("Reservation cancelled");
  expect(getText(strip)).toContain("failed or was cancelled");
  expect(within(strip, "data-intake-release").props.disabled).toBeFalsy();
});

it("先行の未配達中も手動解禁・取消を選べ、権限変更時はすべて隠す", () => {
  ui = mount("home");
  const cards = reservations(null);
  cards.held.afterIntakeIds = [cards.before.id];
  cards.before.releaseGate = "landed";
  ui.switchScope(false, cards);
  openConversation();
  const home = by("data-dispatch-key", lastKey);
  expect(getText(home)).toContain("After changes land");
  expect(getText(home)).toContain("Condition pending");
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-strip-key", lastKey))).toHaveLength(0);
  ui.locale("ja");
  expect(getText(home)).toContain("今すぐ送る（手動解禁）");
  expect(getText(home)).toContain("予約を取り消す");
  fire(within(home, "data-intake-release"));
  expect(commands()[0]).toMatchObject({ type: "ReleaseProjectIntake" });
  ui.switchScope(true, cards);
  for (const attr of [
    "data-group-talk",
    "data-group-conversation",
    "data-group-strip",
    "data-intake-hold",
    "data-intake-cancel",
    "data-intake-release",
  ])
    expect(collectNodes(ui.root, (n) => hasProp(n, attr))).toHaveLength(0);
});
it("クローズを阻む自分宛てと後続の保留件数を日英で表示する", () => {
  ui = mount("close");
  ui.details(0, 7, 1, 2, 3);
  const held = by("data-blocker", "heldIntakes"),
    dependent = by("data-blocker", "dependentReservations");
  expect(getText(held)).toBe("Held reservations for this project2");
  expect(getText(dependent)).toBe("Reservations waiting on this project3");
  ui.locale("ja");
  expect(getText(held)).toBe("このプロジェクト宛ての保留中の予約2");
  expect(getText(dependent)).toBe("このプロジェクトの作業を待つ後続の予約3");
  expect(by("data-close-confirm").props.disabled).toBe(true);
});

const queries = () => ui.frames.filter((f) => f.t === "requestGroupDispatchReceipt");
it.each(["accepted", "absent", "conflict"])(
  "応答を失った配送は再同期後に原文ハッシュで照会し、自動再送しない（%s）",
  (result) => {
    ui = mount("home");
    const create = result === "accepted";
    const editor = findOne(ui.root, (n) => n.tag === "textarea");
    if (!create)
      fire(
        findOne(ui.root, (n) => n.tag === "select"),
        "onChange",
        "a",
      );
    const text = "  確認😀\\@here\n";
    fire(editor, "onInput", text);
    ui.deferNext();
    fire(editor, "onKeyDown");
    expect(queries()).toHaveLength(0);
    const cmd = commands()[0];
    const dispatchId =
      cmd?.type === "CreateProject"
        ? cmd.initialIntake?.dispatchId
        : cmd?.type === "EnqueueProjectIntake"
          ? cmd.dispatchId
          : null;
    ui.reconnect();
    expect(queries()).toHaveLength(0);
    ui.switchScope(false);
    const first = queries()[0];
    expect(first?.request).toEqual({
      repoGroupId: "g",
      dispatchId,
      originKind: "human_direct",
      originMessageId: null,
      route: create ? "create" : "existing",
      targets: create ? [] : [{ projectId: "a", wireBodySha256: sha256Hex(text) }],
      createBodySha256: create ? sha256Hex(text) : null,
    });
    const deliveries = [{ projectId: "a", coordinatorThreadId: "t", intakeId: "last" }];
    ui.setReady(false);
    ui.setReady(true);
    ui.update({ t: "groupDispatchReceipt", requestId: first?.requestId, ok: true, deliveries });
    expect(editor.props.value).toBe(text);
    expect(editor.props.disabled).toBe(true);
    const last = queries()[1];
    ui.update({
      t: "groupDispatchReceipt",
      requestId: last?.requestId,
      ...(result === "conflict"
        ? { ok: false, code: "DISPATCH_ID_CONFLICT" }
        : { ok: true, deliveries: create ? deliveries : null }),
    });
    expect(commands()).toHaveLength(1);
    expect(editor.props.disabled).toBeFalsy();
    expect(editor.props.value).toBe(create ? "" : text);
    if (result === "conflict") expect(getText(ui.root)).toContain("different request");
    fire(editor, "onKeyDown");
    if (result === "absent") expect(commands()[1]).toEqual(cmd);
    else expect(commands()).toHaveLength(1);
  },
);
it("応答のない直通返信を supervisor として再同期しても照会しない", () => {
  ui = mount("home");
  const reply = findOne(by("data-dispatch-input", "reply"), (n) => n.tag === "textarea");
  fire(reply, "onInput", "確認");
  ui.deferNext();
  fire(reply, "onKeyDown");
  ui.setReady(false);
  ui.switchScope(true);
  ui.setReady(true);
  expect(queries()).toHaveLength(0);
  ui.switchScope(false);
  expect(queries()).toHaveLength(1);
  expect(queries()[0]?.request).toMatchObject({
    route: "existing",
    targets: [{ projectId: "a", wireBodySha256: sha256Hex("確認") }],
  });
});

it("40 件の会話では元発話直下のカードを再接続でも保ち、範囲外の要対応と最新完了を索引で開く", () => {
  ui = mount("home");
  const key = JSON.stringify(["d", "a"]);
  const initial = ui.store.state.projectIntakes[key];
  const result = { projectName: "請求", mergedPrNumbers: [12], landedShas: ["a".repeat(40)] };
  const i = { ...initial, originMessageId: "msg-1", status: "running" };
  const cards = {
    i,
    j: {
      ...i,
      id: "j",
      dispatchId: "older",
      originMessageId: "msg-0",
      createdAt: 0,
      status: "waiting_on_user",
    },
    k: {
      ...i,
      id: "k",
      dispatchId: "old",
      originMessageId: "old",
      createdAt: 1,
      terminalAt: 20,
      status: "completed",
      result,
    },
    l: { ...i, id: "l", dispatchId: "direct", originMessageId: null, status: "completed" },
    m: { ...i, id: "m", dispatchId: "assistant", originMessageId: "msg-2" },
  };
  ui.switchScope(false, cards);
  fire(by("data-group-talk"));
  const refresh = () =>
    ui.update({
      t: "groupDetails",
      requestId: ui.frames.findLast((f) => f.t === "requestGroupDetails")?.requestId,
      details: {
        coordinator: {
          busy: false,
          activeTurnId: null,
          latestTurn: null,
          messages: Array.from({ length: 40 }, (_, idx) => ({
            id: `msg-${idx + 1}`,
            role: idx % 2 ? "assistant" : "user",
            status: "complete",
            text: String(idx + 1),
          })),
        },
      },
    });
  refresh();
  const panel = by("data-group-conversation");
  const inline = () => collectNodes(panel, (n) => typeof n.props["data-inline-key"] === "string");
  const strip = () => collectNodes(by("data-group-strip"), (n) => hasProp(n, "data-strip-key"));
  const entries = () => strip().map((n) => n.props["data-dispatch-status"]);
  const within = (parent: TestNode, attr: string) => findOne(parent, (n) => hasProp(n, attr));
  const card = by("data-inline-key", key);
  expect(inline()).toHaveLength(1);
  expect(by("data-group-message", "msg-1").children.at(-1)).toBe(card);
  expect(entries()).toEqual(["waiting_on_user", "completed"]);
  const reply = findOne(card, (n) => n.tag === "textarea");
  fire(reply, "onInput", "直通");
  const updated = { ...cards, i: { ...i, status: "cancelled", terminalAt: 10, result } };
  ui.update({
    t: "threadSummaries",
    summaries: [],
    groupPatch: true,
    projectIntakes: { i: updated.i },
  });
  expect(card.props["data-dispatch-status"]).toBe("cancelled");
  expect(entries()).toEqual(["waiting_on_user", "completed", "cancelled"]);
  ui.setReady(false);
  expect(within(card, "data-group-consult").props.disabled).toBe(true);
  ui.switchScope(false, updated);
  ui.setReady(true);
  refresh();
  expect(inline()).toHaveLength(1);
  expect(inline()[0]).toBe(card);
  expect(findOne(card, (n) => n.tag === "textarea")).toBe(reply);
  expect(reply.props.value).toBe("直通");
  expect(strip()).toHaveLength(3);
  fire(within(by("data-strip-key", JSON.stringify(["older", "a"])), "data-dispatch-history"));
  expect(ui.opened).toEqual([["a", "t"]]);
  fire(within(card, "data-dispatch-close"));
  expect(ui.review).toEqual(["a"]);
  fire(within(by("data-strip-key", JSON.stringify(["old", "a"])), "data-group-consult"));
  expect(JSON.parse(String(by("data-group-draft").props.value))).toEqual({
    project: "請求",
    outcome: "completed",
    mergedPRs: [12],
    landedShas: result.landedShas,
  });
  expect(commands()).toHaveLength(0);
  fire(reply, "onKeyDown");
  expect(commands()).toMatchObject([
    { type: "EnqueueProjectIntake", targets: [{ projectId: "a", text: "直通" }] },
  ]);
  ui.switchScope(true, updated);
  ui.update({ t: "threadSummaries", summaries: [], groupPatch: true, projectIntakes: updated });
  expect(ui.store.state.projectIntakes).toEqual({});
  for (const attr of [
    "data-group-conversation",
    "data-inline-key",
    "data-group-strip",
    "data-group-consult",
    "data-group-draft",
  ])
    expect(collectNodes(ui.root, (n) => hasProp(n, attr))).toHaveLength(0);
});

it("相談は既存の下書きに安全な項目だけを追加し、人間が追記・送信するまで何も送らない", () => {
  ui = mount("home");
  const key = JSON.stringify(["d", "a"]);
  const sha = "b".repeat(40);
  const i = {
    ...ui.store.state.projectIntakes[key],
    originMessageId: "question",
    status: "failed",
    result: {
      projectName: null,
      mergedPrNumbers: [32, -1, "#999 secret"],
      landedShas: [sha, "bad sha"],
      summary: "untrusted secret",
    },
  };
  ui.switchScope(false, { i });
  openConversation();
  const input = by("data-group-draft");
  const card = by("data-inline-key", key);
  expect(getText(card)).toContain("secret");
  fire(input, "onInput", "既存");
  const insert = findOne(card, (n) => hasProp(n, "data-group-consult"));
  fire(insert);
  const expected = `既存\n${JSON.stringify({ project: "Project name hidden", outcome: "failed", mergedPRs: [32], landedShas: [sha] })}`;
  expect(input.props.value).toBe(expected);
  expect(input.props.value).not.toMatch(/secret|Alpha|untrusted/);
  expect(commands()).toEqual([]);
  fire(input, "onInput", `${expected}\n次は？`);
  fire(by("data-group-send"));
  expect(commands()).toMatchObject([
    {
      type: "SendGroupPrompt",
      projectId: "@global",
      repoGroupId: "g",
      text: `${expected}\n次は？`,
    },
  ]);
  expect(input.props.value).toBe("");
  ui.update({
    t: "threadSummaries",
    summaries: [],
    groupPatch: true,
    projectIntakes: { i: { ...i, status: "running" } },
  });
  expect(collectNodes(card, (n) => hasProp(n, "data-group-consult"))).toHaveLength(0);
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-group-strip"))).toHaveLength(0);
});

it("会話の ACK 消失後は未編集の再送だけが同じコマンド ID を使う", () => {
  ui = mount("home");
  openConversation();
  const input = () => findOne(by("data-group-conversation"), (n) => n.tag === "textarea");
  const send = () => fire(by("data-group-send"));
  const ids = () => ui.frames.flatMap((f) => (f.t === "command" ? [f.commandId] : []));
  fire(input(), "onInput", "同じ依頼");
  ui.loseNextAck();
  send();
  expect(getText(ui.root)).toContain("Disconnected");
  fire(by("data-group-talk"));
  openConversation();
  expect(input().props.value).toBe("同じ依頼");
  send();
  expect(ids()).toEqual([expect.any(String), ids()[0]]);
  expect(input().props.value).toBe("");
  fire(input(), "onInput", "同じ依頼");
  ui.loseNextAck();
  send();
  expect(ids()[2]).not.toBe(ids()[0]);
  fire(input(), "onInput", "別の依頼");
  send();
  expect(ids()).toHaveLength(4);
  expect(new Set(ids()).size).toBe(3);
});

it("会話で応答前の失敗を再表示し、次のターンで通知を消す", () => {
  ui = mount("home");
  const failed = { status: "failed", errorKind: "quota" };
  openConversation(failed);
  expect(getText(by("data-group-turn-failed"))).toContain("usage limit");
  fire(by("data-group-talk"));
  expect(getText(ui.root)).not.toContain("usage limit");
  const refresh = openConversation(failed);
  expect(getText(by("data-group-turn-failed"))).toContain("usage limit");
  refresh({ status: "failed", errorKind: "unknown" });
  expect(getText(by("data-group-turn-failed"))).toContain("could not finish responding");
  refresh({ status: "completed", errorKind: null });
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-group-turn-failed"))).toHaveLength(0);
});

it("会話は明示送信だけで起動し、購読世代と完了確認を分離する", () => {
  ui = mount("home");
  const request = () => ui.frames.filter((f) => f.t === "requestGroupDetails").at(-1);
  const group = request();
  expect(group?.coordinator).toBeUndefined();
  fire(by("data-group-talk"));
  const root = request();
  expect(root).toMatchObject({ coordinator: true, id: "g" });
  const details = (details: unknown) =>
    ui.update({ t: "groupDetails", requestId: root?.requestId, details });
  details({ coordinator: { busy: false, activeTurnId: null, messages: [] } });
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-group-stop"))).toHaveLength(0);
  const input = findOne(by("data-group-conversation"), (n) => n.tag === "textarea");
  fire(input, "onInput", "振り分けて");
  fire(input, "onCompositionStart");
  fire(input, "onKeyDown");
  fire(input, "onCompositionEnd");
  expect(commands()).toEqual([]);
  fire(input, "onKeyDown");
  expect(commands()).toEqual([
    {
      type: "SendGroupPrompt",
      projectId: "@global",
      repoGroupId: "g",
      text: "振り分けて",
      draftId: expect.any(String),
    },
  ]);
  details({
    coordinator: {
      busy: true,
      activeTurnId: "group-turn",
      messages: [{ id: "reply", role: "assistant", status: "streaming", text: "😀" }],
    },
  });
  for (const off of [2, 2]) details({ coordinatorChunk: { id: "reply", text: "応答", off } });
  expect(getText(ui.root)).toContain("😀応答");
  expect(getText(ui.root)).not.toContain("応答応答");
  expect(by("data-group-send").props.disabled).toBe(true);
  ui.update({ t: "groupDetails", requestId: group?.requestId, details: { closeProposals: ["a"] } });
  fire(by("data-group-review-close", "a"));
  expect(ui.review).toEqual(["a"]);
  expect(commands()).toHaveLength(1);
  expect(by("data-group-stop").props.disabled).toBe(false);
  fire(by("data-group-stop"));
  expect(commands().at(-1)).toEqual({
    type: "CancelGroupCoordinatorTurn",
    projectId: "@global",
    repoGroupId: "g",
    turnId: "group-turn",
  });
  details({
    coordinator: {
      busy: false,
      activeTurnId: null,
      messages: [{ id: "reply", role: "assistant", status: "interrupted", text: "😀応答" }],
    },
  });
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-group-stop"))).toHaveLength(0);
  fire(input, "onInput", "新しい相談");
  expect(by("data-group-send").props.disabled).toBe(false);
  fire(by("data-group-send"));
  expect(commands().at(-1)).toMatchObject({ type: "SendGroupPrompt", text: "新しい相談" });
  fire(by("data-group-talk"));
  expect(request()).toMatchObject({ coordinator: true, id: null });
  details({ coordinatorChunk: { id: "reply", text: "old", off: 4 } });
  expect(getText(ui.root)).not.toContain("応答");
  expect(ui.frames.filter((f) => f.t === "subscribe")).toHaveLength(1);
  ui.switchScope(true);
  expect(
    collectNodes(
      ui.root,
      (n) =>
        hasProp(n, "data-group-talk") ||
        hasProp(n, "data-group-review-close") ||
        hasProp(n, "data-group-stop"),
    ),
  ).toHaveLength(0);
});
it("グループとプロジェクトが混在するゴミ箱では両方の復元期限を案内する", () => {
  ui = mount("trash");
  expect(getText(ui.root)).toContain(
    "Groups have no restore deadline. Projects and chats can be restored for 30 days.",
  );
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-library-action", "restore"))).toHaveLength(
    2,
  );
});
it("折りたたんでも別の列に移動せず選択も購読も変えない", () => {
  ui = mount("sidebar");
  const before = ui.frames.length;
  const toggle = by("data-group-toggle");
  const parent = by("data-project-node", "a").parent;
  expect(parent).toBe(by("data-project-node", "b").parent);
  fire(toggle);
  expect(toggle.props["aria-expanded"]).toBe(false);
  expect(collectNodes(ui.root, (n) => hasProp(n, "data-project-node", "a"))).toHaveLength(0);
  fire(toggle);
  expect(by("data-project-node", "a").props["data-active-project"]).toBe("true");
  expect(ui.frames).toHaveLength(before);
});
it("作成と直通返信を分け、IME と再同期中は下書きを宛先別に保持する", () => {
  ui = mount("home");
  expect(by("data-dispatch-status").props["data-dispatch-status"]).toBe("waiting_on_user");
  expect(getText(ui.root)).toContain("secret");
  const editor = findOne(ui.root, (n) => n.tag === "textarea");
  const select = findOne(ui.root, (n) => n.tag === "select");
  fire(editor, "onInput", "New work");
  fire(editor, "onCompositionStart");
  fire(editor, "onKeyDown");
  fire(editor, "onCompositionEnd");
  fire(select, "onChange", "a");
  fire(editor, "onInput", "Existing");
  ui.setReady(false);
  fire(editor, "onKeyDown");
  expect(commands()).toHaveLength(0);
  ui.setReady(true);
  fire(select, "onChange", "");
  expect(editor.props.value).toBe("New work");
  fire(editor, "onKeyDown");
  expect(commands()[0]).toMatchObject({
    type: "CreateProject",
    repoGroupId: "g",
    expectedGroupVersion: 3,
    initialIntake: { text: "New work" },
  });
  fire(select, "onChange", "a");
  expect(editor.props.value).toBe("Existing");
  const reply = findOne(by("data-dispatch-input", "reply"), (n) => n.tag === "textarea");
  fire(reply, "onInput", "Reply");
  fire(reply, "onKeyDown");
  expect(commands()[1]).toMatchObject({
    type: "EnqueueProjectIntake",
    targets: [{ projectId: "a", text: "Reply" }],
  });
  expect(ui.frames.filter((f) => f.t === "subscribe")).toHaveLength(1);
});
it("新しい通常会話では既読の抜粋を出さず、先に配送した依頼の遅い報告を表示する", () => {
  ui = mount("home");
  const excerpts = () =>
    collectNodes(ui.root, (n) => hasProp(n, "data-dispatch-excerpt")).map((n) => getText(n));
  expect(excerpts()).toEqual(["secret"]);
  ui.setUnread(undefined);
  expect(excerpts()).toEqual([]);
  ui.setUnread("regular");
  expect(excerpts()).toEqual([]);
  ui.setUnread("late");
  expect(excerpts()).toEqual(["late response"]);
});
it("全量の再取得中は配送カード差分だけで送信を再開しない", () => {
  ui = mount("home");
  const editor = findOne(ui.root, (n) => n.tag === "textarea");
  fire(editor, "onInput", "Draft");
  ui.resync();
  ui.update({ t: "threadSummaries", summaries: [], groupPatch: true, projectIntakes: {} });
  fire(editor, "onKeyDown");
  expect(commands()).toHaveLength(0);
  ui.switchScope(false);
  expect(editor.props.value).toBe("Draft");
  fire(editor, "onKeyDown");
  expect(commands()).toHaveLength(1);
});
it("差分と再接続で配送を重複させず、supervisor の投影から詳細を消す", () => {
  ui = mount("home");
  const key = JSON.stringify(["d", "a"]);
  const card = ui.store.state.projectIntakes[key];
  ui.update({
    t: "delta",
    seq: 2,
    prevSeq: 1,
    ops: [
      {
        op: "repoGroups.changed",
        groupPatch: true,
        projectIntakes: { i: { ...card, status: "interrupted" } },
      },
    ],
  });
  expect(ui.store.state.projectIntakes[key]?.status).toBe("interrupted");
  expect(by("data-dispatch-status", "interrupted")).toBeDefined();
  ui.update({ t: "threadSummaries", summaries: [], groupPatch: true, removedIntakeIds: ["i"] });
  expect(ui.store.state.projectIntakes[key]).toBeUndefined();
  ui.switchScope(false);
  expect(Object.keys(ui.store.state.projectIntakes)).toHaveLength(2);
  ui.switchScope(true);
  expect(ui.store.state.repoGroups.g).toEqual({ id: "g", name: "Studio" });
  expect(ui.store.state.projectIntakes).toEqual({});
  expect(ui.store.state.groupClosedCounts).toEqual({});
  expect(ui.store.state.repoGroupRepositories).toEqual({});
  expect(getText(ui.root)).not.toContain("secret");
  expect(collectNodes(ui.root, (n) => n.tag === "textarea")).toHaveLength(0);
});
it("Shared Context を表示した版で保存し、discoveries は明示要求まで取得しない", () => {
  ui = mount("home");
  const requests = () => ui.frames.filter((f) => f.t === "requestGroupDetails" && f.id);
  expect(requests()).toMatchObject([{ view: "group", id: "g", discoveries: false }]);
  ui.details(0);
  const click = (label: string) =>
    fire(findOne(ui.root, (n) => n.tag === "button" && getText(n) === label));
  click("Edit");
  click("Add");
  fire(by("aria-label", "Section heading"), "onInput", "Build");
  fire(by("aria-label", "Section body"), "onInput", "pnpm check");
  click("Save");
  expect(commands()[0]).toMatchObject({
    type: "UpdateRepoGroup",
    repoGroupId: "g",
    expectedVersion: 3,
    contextEdit: {
      docName: "architecture",
      expectedDocVersion: 7,
      sections: [{ heading: "Build", body: "pnpm check" }],
    },
  });
  click("Load discoveries");
  expect(requests().at(-1)).toMatchObject({ discoveries: true });
});
it("停止同意と阻害条件を照合し、昇格後の版でだけ逆差分を送る", () => {
  ui = mount("close");
  ui.details(2);
  const confirm = by("data-close-confirm");
  expect(confirm.props.disabled).toBeTruthy();
  const input = () => collectNodes(ui.root, (n) => n.tag === "input");
  fire(input()[0] as TestNode, "onChange");
  expect(confirm.props.disabled).toBeTruthy();
  ui.details(0, 7, 2);
  expect(confirm.props.disabled).toBeTruthy();
  fire(input()[0] as TestNode, "onChange");
  fire(input()[1] as TestNode, "onChange");
  expect(confirm.props.disabled).toBeFalsy();
  fire(confirm);
  expect(commands()[0]).toMatchObject({
    type: "CloseProject",
    disableSubscriptionIds: ["s"],
    expectedSubscriptionUpdatedAt: { s: 2 },
    repoGroupId: "g",
    expectedGroupVersion: 3,
    promotion: { expectedDocVersion: 7, sections: [{ heading: "Rule", body: "Keep" }] },
  });
  ui.update({
    t: "threadSummaries",
    summaries: [],
    groupPatch: true,
    repoGroups: { g: { id: "g", name: "Renamed", version: 4 } },
  });
  fire(findOne(ui.root, (n) => n.tag === "button" && getText(n) === "Undo"));
  expect(commands()[1]).toMatchObject({
    type: "UpdateRepoGroup",
    repoGroupId: "g",
    expectedVersion: 4,
    contextEdit: { docName: "architecture", expectedDocVersion: 8, sections: [] },
  });
});
it("昇格の選択後に文書が変わったら再確認まで確定できない", () => {
  ui = mount("close");
  ui.details(0);
  for (const input of collectNodes(ui.root, (n) => n.tag === "input")) fire(input, "onChange");
  ui.details(0, 8);
  fire(by("data-close-confirm"));
  expect(commands()).toHaveLength(0);
});
