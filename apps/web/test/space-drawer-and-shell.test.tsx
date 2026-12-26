import { resolve } from "node:path";
import { type ClientFrame, newConversation } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { SpaceController } from "../src/space/controller.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

interface Harness {
  root: TestNode;
  space: SpaceController;
  send: (data: unknown) => void;
  subscriptions: Extract<ClientFrame, { t: "subscribe" }>[];
  setHost: (id: string) => void;
  dispose: () => void;
}
let mount: (resolvePermission: (id: string, decision: string) => void) => Harness;
let ui: Harness | undefined;
beforeAll(async () => {
  const renderer = "virtual:space-renderer";
  const entry = "virtual:space-entry";
  const source = `
    import {createSignal,Show} from "solid-js";
    import {render,createElement,createComponent} from "${renderer}";
    import {createWorkspaceStore} from "/src/store.ts";
    import {createWorkspaceWsClient} from "/src/ws-client.ts";
    import {createSpaceController} from "/src/space/controller.ts";
    import {WorkspaceHeader} from "/src/components/WorkspaceHeader.tsx";
    import {SpaceStage} from "/src/components/space/SpaceStage.tsx";
    import {SpaceThreadDrawer} from "/src/components/space/SpaceThreadDrawer.tsx";
    import {setLocalePreference} from "/src/i18n/index.ts";
    export function mount(onResolvePermission){
      setLocalePreference("en");
      const root=createElement("div");
      const noop=()=>{};
      const [host,setHost]=createSignal("local");
      const [drawer,setDrawer]=createSignal(false);
      const subscriptions=[];
      const socket={readyState:1,close:noop,send(raw){
        const frame=JSON.parse(raw);
        if(frame.t==="subscribe")subscriptions.push(frame);
      }};
      const store=createWorkspaceStore({requestBody:noop,resubscribe:noop});
      const ws=createWorkspaceWsClient({store,initialProjectId:"A",createSocket:()=>socket});
      socket.onopen({});
      let space;
      const unmount=render(()=>{
        space=createSpaceController(store,ws,host,()=>ws.status()==="connected",()=>setDrawer(false));
        return [
          createComponent(WorkspaceHeader,{
            space,panels:{left:()=>true,right:drawer},projectName:"Alpha",connected:true,
            onFocusInSpace:()=>space.enter(store.state.projectId,store.state.selectedThreadId),
            onExitSpace:space.close
          }),
          createComponent(Show,{get when(){return space.open()},get children(){
            return createComponent(SpaceStage,{space,get summaries(){return store.state.threadSummaries},onOpenDrawer:()=>setDrawer(true)});
          }}),
          createComponent(Show,{get when(){return drawer()},get children(){
            return createComponent(SpaceThreadDrawer,{space,store,privileged:ws.privileged,onResolvePermission,onOpenFull:space.close});
          }}),
        ];
      },root);
      return {root,space,subscriptions,setHost,send(frame){socket.onmessage({data:JSON.stringify(frame)})},dispose(){unmount();ws.dispose();store.dispose()}};
    }
  `;
  const result = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "space-harness",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Icon.js")) return "\0icon";
          if (id.endsWith(entry)) return `\0${entry}`;
          return id === renderer ? `\0${renderer}` : null;
        },
        load(id) {
          if (id === "\0icon") return "export const Icon=()=>null";
          if (id === `\0${entry}`) return source;
          return id === `\0${renderer}` ? universalRendererSource : null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: { write: false, lib: { entry, formats: ["es"], fileName: "entry" } },
  });
  const output = Array.isArray(result) ? result[0] : result;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("Space のテスト用ビルドに失敗しました");
  ({ mount } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
}, 20000);

afterEach(() => {
  ui?.dispose();
  ui = undefined;
  vi.unstubAllGlobals();
});

function snapshot(projectId: string, requestId?: string) {
  const id = projectId.toLowerCase();
  const threads = ["a", "b"].map((t) =>
    newConversation(
      {
        id: t,
        projectId: t.toUpperCase(),
        title: t,
        preferredEngine: "codex",
        role: "coordinator",
      },
      1,
    ),
  );
  return {
    t: "snapshot",
    epoch: "e",
    seq: 1,
    requestId,
    state: {
      projectId,
      projects: { A: { id: "A", name: "Alpha" }, B: { id: "B", name: "Beta" } },
      repositories: {},
      threads: { [id]: threads.find((t) => t.id === id) },
      turns: {},
      threadSummaries: Object.fromEntries(
        threads.map((t) => [t.id, { ...t, pendingPermissionCount: 1, conflictCount: 0 }]),
      ),
      timeline: { [id]: ["msg"] },
      items: {
        msg: {
          kind: "message",
          id: "msg",
          threadId: id,
          role: "assistant",
          status: "streaming",
          text: id,
          turnId: "turn",
        },
      },
      permissions: {
        [id]: {
          id,
          threadId: id,
          turnId: "turn",
          status: "pending",
          toolKind: "execute",
          toolName: "shell",
          inputSummary: "pwd",
          createdAt: Date.now(),
        },
      },
      safeMode: { active: false },
    },
  };
}
const click = (node: TestNode) =>
  (node.props.onClick as (event: { detail: number }) => void)({ detail: 1 });
function setup() {
  const resolve = vi.fn();
  ui = mount(resolve);
  ui.send(snapshot("A"));
  const { root } = ui;
  const by = (key: string, value = "true") => findOne(root, (n) => n.props[key] === value);
  const agent = (id: string) => click(by("data-space-thread-id", id));
  const decisions = (node: TestNode) =>
    collectNodes(node, (n) => n.tag === "button" && ["Approve", "Deny"].includes(getText(n)));
  const approve = () => findOne(root, (n) => n.tag === "button" && getText(n) === "Approve");
  return { ...ui, resolve, by, agent, approve, decisions };
}

it("Focus in Space、Host 別の Live / Eco、フロアの決裁禁止と全画面への復帰", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, v: string) => values.set(key, v),
  });
  const { by, space, agent, decisions, setHost } = setup();
  click(by("data-focus-in-space"));
  expect(space.targetProjectId()).toBe("A");
  expect(space.selectedThreadId()).toBe("a");
  expect(space.motion()).toBe("live");
  click(by("data-space-motion-mode", "eco"));
  expect(space.motion()).toBe("eco");
  agent("a");
  expect(decisions(by("data-space-floor"))).toHaveLength(0);
  expect(decisions(by("data-space-thread-drawer"))).toHaveLength(2);
  click(by("data-space-open-full-thread"));
  expect(space.open()).toBe(false);
  setHost("second");
  expect(space.motion()).toBe("live");
  setHost("local");
  expect(space.motion()).toBe("eco");
  click(by("data-focus-in-space"));
  click(by("data-space-motion-mode", "live"));
  expect(space.motion()).toBe("live");
  click(by("data-exit-space"));
  expect(space.open()).toBe(false);
});

it("A₁ → B₂ → A₃ で解除済みの決裁を再実行せず、同期した A₃ の本文だけを更新する", () => {
  const { space, agent, by, send, approve, resolve, subscriptions, decisions, root } = setup();
  space.enter();
  agent("a");
  const a1 = approve();
  const first = space.stamp();
  agent("b");
  const bReq = subscriptions.at(-1)?.requestId;
  expect(bReq).toBeTruthy();
  expect(by("data-space-drawer-syncing")).toBeDefined();
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("B", bReq));
  const b2 = approve();
  const second = space.stamp();
  agent("a");
  const aReq = subscriptions.at(-1)?.requestId;
  expect(aReq).not.toBe(bReq);
  send(snapshot("A", "space-old"));
  send(snapshot("B", bReq));
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("A", aReq));
  expect(space.stamp()?.itemGen).toBe(3);
  expect(first && space.canAct(first)).toBe(false);
  expect(second && space.canAct(second)).toBe(false);
  click(a1);
  click(b2);
  expect(resolve).not.toHaveBeenCalled();
  send({ t: "stream", mid: "msg", off: 1, text: "!" });
  expect(getText(by("data-space-message", "msg"))).toContain("a!");
  click(approve());
  expect(resolve).toHaveBeenCalledExactlyOnceWith("a", "approved");
});

it("完了演出中だけ描画を予約し、非表示・期限切れ・離脱時には止める", () => {
  const { space, send } = setup();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const pending = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    pending.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => pending.delete(n));
  const update = (status: string) =>
    send({
      t: "threadSummaries",
      summaries: [{ ...snapshot("A").state.threadSummaries.a, status }],
    });
  space.enter();
  expect(pending.size).toBe(0);
  update("completed");
  expect(pending.size).toBe(1);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(pending.size).toBe(0);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(pending.size).toBe(1);
  pending.get(id)?.(performance.now() + 1600);
  expect(pending.size).toBe(0);
  update("running");
  update("completed");
  expect(pending.size).toBe(1);
  space.close();
  expect(pending.size).toBe(0);
});

it("B の応答前に A に戻っても残存データでドロワーを開かない", () => {
  const { space, agent, send, subscriptions, decisions, root } = setup();
  space.enter();
  agent("a");
  agent("b");
  const b = subscriptions.at(-1);
  agent("a");
  const a = subscriptions.at(-1);
  expect(a?.requestId).toBeTruthy();
  expect(space.activeSubGen()).toBeNull();
  send(snapshot("B", b?.requestId));
  expect(decisions(root)).toHaveLength(0);
  send(snapshot("A", a?.requestId));
  expect(space.activeSubGen()).toBe(3);
  expect(decisions(root)).toHaveLength(2);
});
