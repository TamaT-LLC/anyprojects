import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildSpaceFloorViewModel,
  classifySpaceAttention,
  type ProjectThreadSummary,
  SPACE_AVATAR_SLOTS,
  validateVrmGlbBinary,
} from "@anyprojects/contracts";
import tailwindcss from "@tailwindcss/vite";
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it, onTestFinished } from "vitest";
import {
  buildSpaceAttentionQueue,
  deriveSpaceAgentState,
  formatSpaceSummaryStateLabel,
} from "../src/components/space/space-meta.js";
import { getBundledVrmaBinary, getBundledVrmBinary } from "../src/space/bundled-vrm-assets.js";

function parse(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const read = (offset: number) => view.getUint32(offset, true);
  expect([read(0), read(4), read(8), read(16)]).toEqual([0x46546c67, 2, bytes.length, 0x4e4f534a]);
  const end = 20 + read(12);
  expect(end % 4).toBe(0);
  expect(read(end + 4)).toBe(0x004e4942);
  expect(read(end) % 4).toBe(0);
  expect(end + 8 + read(end)).toBe(bytes.length);
  return {
    json: JSON.parse(new TextDecoder().decode(bytes.subarray(20, end))),
    start: end + 8,
    view,
  };
}
it("5枠の自作モデルを検証し再利用する", () => {
  const models = SPACE_AVATAR_SLOTS.map((slot) => {
    const bytes = getBundledVrmBinary(slot);
    expect(bytes).toBe(getBundledVrmBinary(slot));
    expect(bytes.length).toBeLessThanOrEqual(32768);
    expect(validateVrmGlbBinary(bytes)).toBe(true);
    const { json } = parse(bytes);
    expect(json.extensions.VRMC_vrm.meta.licenseUrl).toBe("https://vrm.dev/licenses/1.0/");
    expect(json.extensions.VRMC_vrm.specVersion).toBe("1.0");
    expect(json.skins[0].joints).toHaveLength(17);
    return Buffer.from(bytes).toString("base64");
  });
  expect(new Set(models).size).toBe(5);
});
it.each(["typing", "hand_raise", "walk", "celebrate", "idle"] as const)(
  "%s のボーンと回転を検証する",
  (motion) => {
    const bytes = getBundledVrmaBinary(motion);
    expect(bytes).toBe(getBundledVrmaBinary(motion));
    expect(bytes.length).toBeLessThanOrEqual(16384);
    const { json, start, view } = parse(bytes);
    const ext = json.extensions.VRMC_vrm_animation;
    expect(ext.specVersion).toBe("1.0");
    const bones = ext.humanoid.humanBones;
    expect(Object.keys(bones)).toHaveLength(17);
    for (const key of Object.keys(bones)) expect(json.nodes[bones[key].node].name).toBe(key);
    const anim = json.animations[0];
    expect(anim.channels.length).toBeGreaterThan(2);
    for (const { target, sampler } of anim.channels) {
      const a = json.accessors[anim.samplers[sampler].output];
      expect(a.componentType).toBe(5126);
      if (target.path === "translation") {
        expect(target.node).toBe(bones.hips.node);
        expect(a.type).toBe("VEC3");
        continue;
      }
      expect(a.type).toBe("VEC4");
      const base = start + json.bufferViews[a.bufferView].byteOffset;
      for (let i = 0; i < a.count; i++)
        expect(
          Math.hypot(...[0, 4, 8, 12].map((off) => view.getFloat32(base + i * 16 + off, true))),
        ).toBeCloseTo(1, 5);
    }
  },
);
function worker(id: string, fields: Partial<ProjectThreadSummary> = {}): ProjectThreadSummary {
  return {
    id,
    title: id,
    projectId: "p",
    role: "worker",
    origin: "spawned",
    preferredEngine: "codex",
    status: "running",
    pendingPermissionCount: 0,
    remindAt: null,
    conflictCount: 0,
    updatedAt: 0,
    ...fields,
  };
}
it("再起動で中断した待機 Worker にビーコンと優先 LOD を割り当てる", () => {
  const idle = worker("z", { status: "idle", interruptedByRestart: true });
  expect(classifySpaceAttention(idle)).toBe("needs_review");
  expect(classifySpaceAttention({ ...idle, pendingInteractiveCount: 1 })).toBe("needs_human");
  expect(classifySpaceAttention(worker("w", { status: "needs_input" }))).toBe("needs_review");
  expect(classifySpaceAttention(worker("c", { role: "chat", status: "needs_input" }))).toBe(
    "needs_human",
  );
  const floor = buildSpaceFloorViewModel({
    projects: [{ id: "p", name: "p" }],
    threadSummaries: [worker("a"), idle],
    repositorySummaries: [],
    arenaSummaries: [],
    folderLocksByRepoId: {},
    focusedProjectId: null,
    selectedThreadId: null,
    maxFullAvatars: 1,
  });
  expect(floor.rooms[0]?.beacon).toBe(true);
  expect(floor.rooms[0]?.worktreeDesks.find((t) => t.threadId === "z")?.lod).toBe("full");
  expect(floor.rooms[0]?.worktreeDesks.find((t) => t.threadId === "a")?.lod).toBe("orb");
});
const locks = { folder: { held: true, ownerThreadId: "writer", waitingThreadIds: ["queue"] } };
it("要対応、異常、待機、実行、完了の順に判定する", () => {
  const state = (fields: Partial<ProjectThreadSummary>) =>
    deriveSpaceAgentState(worker("queue", fields), locks, 10).state;
  expect(state({ status: "failed", pendingInteractiveCount: 1 })).toBe("needs_human");
  expect(state({ interruptedByRestart: true })).toBe("error");
  expect(state({})).toBe("waiting_lock");
  expect(deriveSpaceAgentState(worker("w"), {}, 10).motion).toBe("typing");
  const done = worker("w", { status: "completed" });
  expect(deriveSpaceAgentState(done, {}, 9, { w: 10 }).state).toBe("celebrating");
  expect(deriveSpaceAgentState(done, {}, 10, { w: 10 }).state).toBe("completed");
});
it("複数の部屋、レビュー、ロック待機、Compare を日英で表示する", async () => {
  const server = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [solidPlugin({ ssr: true })],
  });
  try {
    const { Space2DFloor } = await server.ssrLoadModule("/src/components/space/Space2DFloor.tsx");
    const threadSummaries = [
      worker("lead", { role: "coordinator" }),
      worker("extra", { pendingPermissionCount: 1 }),
      worker("code", { worktreeBranch: "  feat/search  " }),
      worker("review", { reviewOfThreadId: "code", modelFamily: "anthropic" }),
      worker("writer", { repoId: "01MA6QQV0Q25HCZN2QV1E2YTGM" }),
      worker("queue", { repoId: "01MA6QQV0Q25HCZN2QV1E2YTGM" }),
      worker("one", { projectId: "q" }),
      worker("two", { projectId: "q" }),
    ];
    const floor = buildSpaceFloorViewModel({
      projects: [
        { id: "p", name: "Alpha" },
        { id: "q", name: "Beta" },
      ],
      threadSummaries,
      repositorySummaries: [{ id: "01MA6QQV0Q25HCZN2QV1E2YTGM", kind: "folder", projectId: "p" }],
      arenaSummaries: [
        {
          id: "01MASP5YYTRNSZMR59W43NSTHE",
          projectId: "q",
          status: "ready",
          candidateThreadIds: ["one", "two"],
        },
      ],
      focusedProjectId: "p",
      selectedThreadId: "code",
      folderLocksByRepoId: { "01MA6QQV0Q25HCZN2QV1E2YTGM": locks.folder },
      previousSlots: {
        rooms: { p: 0, q: 3 },
        desks: { p: { "thread:extra": 2, "thread:code": 0 } },
      },
    });
    for (const locale of ["en", "ja"]) {
      const html = renderToString(() =>
        Space2DFloor({
          floor: { ...floor, rooms: [...floor.rooms].reverse() },
          readyArenas: new Set(["01MASP5YYTRNSZMR59W43NSTHE"]),
          locale,
          summariesById: Object.fromEntries(threadSummaries.map((t) => [t.id, t])),
          focusedProjectId: "p",
          selectedThreadId: "code",
        }),
      );
      expect(html).not.toContain("Worktree");
      expect(html).toContain("feat/search");
      expect(html.match(/data-space-zone="command-desk"/g)).toHaveLength(1);
      expect(html).toMatch(/data-space-zone="command-desk".*?data-space-thread-id="lead"/s);
      for (const token of [
        'data-space-floor="true"',
        'data-space-renderer="2d"',
        'data-space-beacon="true"',
        'data-space-folder-locked="true"',
        'data-space-review-of="code"',
        "Claude",
        "Codex",
        "Coordinator",
        locale === "ja" ? "待機ソファ" : "Waiting Sofa",
        locale === "ja" ? "ロック中" : "LOCKED (1 writer)",
      ])
        expect(html).toContain(token);
      expect(html.replace(/<[^>]+>/g, "")).not.toMatch(/[0-9A-Z]{26}/);
      expect(html).toContain(locale === "ja" ? "採用待ち" : "Ready");
      const empty = renderToString(() =>
        Space2DFloor({
          locale,
          floor: { ...floor, rooms: [], you: null },
          summariesById: {},
          selectedThreadId: null,
          focusedProjectId: null,
        }),
      );
      expect(empty).toContain(
        locale === "ja" ? "アクティブなプロジェクトはありません。" : "No active projects.",
      );
      expect(html).not.toContain("grid-row");
      expect(html).not.toContain('<div aria-hidden="true"');
      expect(html).toMatch(/desk-slot="0".*desk-slot="2"/s);
      const pressed = html.match(/<button[^>]*aria-pressed="true"[^>]*>.*?<\/button>/gs) ?? [];
      expect(pressed.shift()).toContain('data-space-2d-filter="all"');
      expect(pressed).toHaveLength(2);
      expect(pressed[0]).toContain("Alpha");
      expect(pressed[1]).toContain('data-space-thread-id="code"');
      expect(pressed[1]).toContain('data-variant="secondary"');
      expect(pressed[1]).toContain("YOU");
      expect(pressed[1]).toContain(locale === "ja" ? "実行中" : "Running");
      const [first, second] = html.split("</section>");
      expect(first).toMatch(
        /Alpha.*YOU.*thread-id="writer".*waiting-sofa="true".*thread-id="queue"/s,
      );
      expect(second).toMatch(/Beta.*compare-booth.*thread-id="one".*thread-id="two"/s);
      expect(second).not.toContain("YOU");
      expect(html).not.toMatch(/Approve|Deny|承認|拒否/);
    }
  } finally {
    await server.close();
  }
});

const chrome = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((path) => path && existsSync(path));

function snapshot(selectedThreadId: string | null, failed = false) {
  const threads = [
    worker("code", { status: failed ? "failed" : "running" }),
    worker("review", { reviewOfThreadId: "code" }),
    worker("writer", { repoId: "folder" }),
    worker("queue", { repoId: "folder" }),
    worker("candidate"),
    worker("chat", { role: "chat", status: "idle" }),
  ];
  return {
    selectedThreadId,
    focusedProjectId: "p",
    locale: "en",
    summariesById: Object.fromEntries(threads.map((t) => [t.id, t])),
    floor: buildSpaceFloorViewModel({
      projects: [{ id: "p", name: failed ? "Updated" : "Alpha" }],
      threadSummaries: threads,
      repositorySummaries: [{ id: "folder", kind: "folder", projectId: "p" }],
      arenaSummaries: [
        { id: "arena", projectId: "p", status: "running", candidateThreadIds: ["candidate"] },
      ],
      folderLocksByRepoId: locks,
      focusedProjectId: "p",
      selectedThreadId,
      maxFullAvatars: 2,
    }),
  };
}
it("エラー表示は中断・ブロック・要確認を区別する", () => {
  for (const [status, en, ja] of [
    ["idle", "Interrupted", "中断"],
    ["blocked", "Blocked", "ブロック中"],
    ["needs_input", "Needs review", "要確認"],
    ["failed", "Error", "エラー"],
  ] as const) {
    const t = worker("w", { status, interruptedByRestart: status === "idle" });
    const { state } = deriveSpaceAgentState(t, {}, 0);
    expect(formatSpaceSummaryStateLabel(t, state, "en")).toBe(en);
    expect(formatSpaceSummaryStateLabel(t, state, "ja")).toBe(ja);
  }
});
it("承認待ちの Worker と入力待ちの Chat は要確認にしない", () => {
  for (const t of [
    worker("w", { status: "needs_input", pendingPermissionCount: 1 }),
    worker("c", { role: "chat", status: "needs_input" }),
  ]) {
    expect(deriveSpaceAgentState(t, {}, 0).state).toBe("needs_human");
  }
});
const fixture = `
import {render} from "solid-js/web"
import {createSignal} from "solid-js"
import "./styles.css"
import {Space2DFloor} from "./components/space/Space2DFloor"
const [props,setProps]=createSignal(${JSON.stringify(snapshot("review"))})
let opened;const steps=[];
render(()=><Space2DFloor onAttention={step=>steps.push(step)} {...props()} floor={{...props().floor,shelvedIds:new Set(["chat"])}} onSelectAgent={(_,id)=>{opened=id;setProps(${JSON.stringify(snapshot("code"))})}}/>,document.getElementById("root"))
const buttons=()=>Array.from(document.querySelectorAll("[data-space-thread-id]"))
const before=buttons()
const code=document.querySelector('[data-space-thread-id="code"]')
function check(){
if(document.activeElement!==code)throw Error("focus lost")
if(before.length!==6||buttons().length!==6||buttons().some((el,i)=>before[i]!==el))throw Error("node replaced")
}
if(code.dataset.spaceLod!=="orb")throw Error("initial LOD")
code.focus()
code.click()
check()
if(code.dataset.spaceLod!=="full"||code.getAttribute("aria-pressed")!=="true")throw Error("selection stale")
setProps(${JSON.stringify(snapshot("code", true))})
check()
if(code.dataset.spaceState!=="error"||document.querySelector("section").ariaLabel!=="Updated")throw Error("state stale")
const details=document.querySelector("[data-space-shelved]");
details.open=true;
const chat=details.querySelector("button");
chat.focus();
setProps(${JSON.stringify(snapshot("code"))});
if(!details.open||document.activeElement!==chat)throw Error("shelf focus lost");
const key=(el,key,options={})=>el.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true,...options}))
chat.blur();key(document.body,"n");code.focus();key(code,"N",{shiftKey:true});key(code,"n",{isComposing:true});key(code,"n",{repeat:true})
if(steps.join()!=="1,-1")throw Error("attention routing")
const slash=()=>code.dispatchEvent(new KeyboardEvent("keydown",{key:"/",bubbles:true}))
slash()
const input=document.querySelector("[data-space-directory-search]")
key(input,"n");key(document.body,"n")
if(steps.length!==2||!document.querySelector('[data-space-directory-locate="chat"]'))throw Error("dialog routing")
const chosen=()=>document.getElementById(input.getAttribute("aria-activedescendant"))?.dataset.spaceDirectoryOpen
key(input,"ArrowUp")
if(chosen()!=="p")throw Error("clamp up")
key(input,"ArrowDown");key(input,"ArrowDown")
const active=chosen()
setProps({...props(),floor:{...props().floor,rooms:props().floor.rooms.map(r=>({...r,booths:[]}))}})
if(!active||active==="arena"||chosen()!==active)throw Error("stable")
for(let i=0;i<10;i++)key(input,"ArrowDown")
if(chosen()!=="chat")throw Error("clamp down")
input.value="queue";input.dispatchEvent(new Event("input",{bubbles:true}))
key(input,"Enter",{shiftKey:true})
queueMicrotask(()=>{
if(document.activeElement?.dataset.spaceThreadId!=="queue"||opened!=="code")throw Error("2D Locate")
slash()
const search=document.querySelector("[data-space-directory-search]")
search.value="WRITER"
search.dispatchEvent(new Event("input",{bubbles:true}))
search.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))
if(opened!=="writer"||document.querySelector("dialog[open]"))throw Error("2D Open")
const chatFloor=props().floor;setProps({...props(),floor:{rooms:[],you:null}})
if(buttons().length)throw Error("room not removed")
const host=document.body.appendChild(document.createElement("div"))
const [selection,select]=createSignal("chat")
let readFloor;const mount=initialFloor=>render(()=><Space2DFloor bindFloor={read=>readFloor=read} {...props()} floor={savedFloor} selectedThreadId={selection()} initialFloor={initialFloor}/>,host)
const savedFloor={...chatFloor,shelvedIds:new Set(["chat"])}
const shelf=()=>host.querySelector("[data-space-shelved]")
const leave=mount(null)
if(!shelf().open)throw Error("selected shelf not open")
shelf().open=false
const memory=readFloor()
leave()
const close=mount(memory)
if(shelf().open)throw Error("restored closed shelf reopened")
select("code");select("chat")
if(!shelf().open)throw Error("selection did not reopen shelf")
close()
const fresh=mount({...memory,closedShelves2d:[]})
if(!shelf().open)throw Error("new shelf did not open")
fresh()
select("code")
const filter=mode=>host.querySelector('[data-space-2d-filter="'+mode+'"]').click()
for(const open of [true,false]){
 const dispose=mount(null)
 shelf().open=open
 filter("active")
 if(shelf())throw Error("idle shelf still visible")
 filter("all")
 if(shelf().open!==open)throw Error("filter lost shelf state")
 filter("active")
 const hidden=readFloor()
 if(!hidden.activeFilter||!(open?hidden.openShelves2d:hidden.closedShelves2d).includes("p"))throw Error("hidden shelf missing from snapshot")
 dispose()
 const back=mount(hidden)
 if(shelf())throw Error("active filter lost on return")
 filter("all")
 if(shelf().open!==open)throw Error("hidden shelf lost on return")
 back()
}
host.style.cssText="height:240px;width:300px;overflow:auto"
const rows=[0,1,2].map(index=>({...savedFloor.rooms[0],index,projectId:"room"+index}))
render(()=><Space2DFloor {...props()} floor={{...savedFloor,rooms:rows}}/>,host)
const room=host.querySelector('[data-space-project-id="room1"]'),bar=host.querySelector("[data-space-toolbar]")
room.scrollIntoView({block:"start"})
if(!host.scrollTop||getComputedStyle(bar).position!=="sticky"||room.getBoundingClientRect().top<bar.getBoundingClientRect().bottom)throw Error("sticky toolbar hides room")
host.scrollTop=host.scrollHeight
const pill=room.querySelector("[data-space-thread-id]")
pill.focus()
if(pill.getBoundingClientRect().top<bar.getBoundingClientRect().bottom)throw Error("sticky toolbar hides focused pill")
for(const width of [300,390]){
 host.style.width=width+"px"
 if(host.scrollWidth>host.clientWidth)throw Error("floor overflows at "+width)
 const edge=host.getBoundingClientRect().right
 for(const el of host.querySelectorAll("[data-space-thread-id],[data-space-booth-id],[data-space-room-button],summary")){
  const box=el.getBoundingClientRect()
  if(box.height&&(box.height<44||box.right>edge))throw Error("touch target at "+width)
 }
}
// 机の増減で隣室が別の行や列へ動かない。
const plan=document.body.appendChild(document.createElement("div"))
const desk=savedFloor.rooms[0].worktreeDesks[0]
const [crew,setCrew]=createSignal(1)
const [roomCount,setRoomCount]=createSignal(5)
const layout=()=>Array.from({length:roomCount()},(_,i)=>i).map(index=>({projectId:"plan"+index,name:"Room "+index,index,x:0,y:0,beacon:false,shelved:[],commandDesk:[],folderStudios:[],booths:[],worktreeDesks:Array.from({length:index?1:crew()},(_,i)=>({...desk,reviewers:[],index:i,threadId:["code","review","writer","queue","candidate"][i]??"code"}))}))
const closePlan=render(()=><Space2DFloor {...props()} floor={{...savedFloor,rooms:layout()}}/>,plan)
const places=()=>{
 const boxes=[...plan.querySelectorAll("[data-space-project-id]")].map(el=>[el.dataset.spaceProjectId,el.getBoundingClientRect()])
 const rows=[...new Set(boxes.map(([,b])=>b.top))].sort((a,b)=>a-b)
 return boxes.map(([id,b])=>[id,b.left,b.width,rows.indexOf(b.top)].join()).join(" ")
}
// 2800px は上限がなければ5列入る幅。
for(const [width,columns] of [[390,1],[1108,2],[1600,3],[2200,4],[2800,4]]){
 plan.style.width=width+"px"
 setCrew(1)
 const before=places()
 if(new Set(before.split(" ").map(p=>p.split(",")[1])).size!==columns)throw Error("room columns at "+width+": "+before)
 for(const count of [5,2,0,1]){
  setCrew(count)
  if(plan.querySelectorAll('[data-space-project-id="plan0"] [data-space-thread-id]').length!==count)throw Error("desk count "+count)
  if(places()!==before)throw Error("rooms moved at "+width+" with "+count+": "+before+" -> "+places())
 }
}
// 2列に必要な幅は 940px。6px の縦スクロールバーが出入りしても列数を保つ。
plan.className="ap-scroll"
plan.style.height="450px"
plan.style.overflow="auto"
setRoomCount(2)
for(const [width,columns] of [[942,1],[948,2]]){
 plan.style.width=width+"px"
 setCrew(1)
 const before=places()
 const scrolls=[1,5,1].map(count=>{
  setCrew(count)
  if(places()!==before)throw Error("rooms moved by scrollbar at "+width+" with "+count+": "+before+" -> "+places())
  if(plan.offsetWidth-plan.clientWidth!==6)throw Error("scrollbar gutter at "+width+" with "+count+": "+(plan.offsetWidth-plan.clientWidth)+"px "+getComputedStyle(plan).scrollbarGutter+" "+plan.scrollHeight+"/"+plan.clientHeight)
  return plan.scrollHeight>plan.clientHeight
 })
 if(new Set(before.split(" ").map(p=>p.split(",")[1])).size!==columns)throw Error("room columns at "+width+": "+before)
 if(columns===2&&scrolls.join()!=="false,true,false")throw Error("scrollbar did not toggle: "+scrolls)
}
closePlan()
if(plan.style.getPropertyValue("scrollbar-gutter"))throw Error("scrollbar gutter kept after leaving 2D")
document.body.textContent="focus preserved"
})
`;
async function runSpaceFixture() {
  const temp = await mkdtemp(join(tmpdir(), "space-chrome-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    // 並行する SSR テストの依存再最適化で Chrome が読み込むファイルが消えないようにする。
    cacheDir: join(temp, "vite"),
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    plugins: [
      solidPlugin(),
      tailwindcss(),
      {
        name: "space-fixture",
        resolveId(id) {
          if (id === "/src/space-fixture.tsx")
            return fileURLToPath(new URL("../src/space-fixture.tsx", import.meta.url));
        },
        load(id) {
          if (id.endsWith("/src/space-fixture.tsx")) return fixture;
        },
        configureServer(server) {
          server.middlewares.use("/fixture", (_req, res) => {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(
              '<div id="root"></div><script>window.onerror=(m,u,l,c,e)=>document.body.textContent=e?.stack??m</script><script type="module" src="/src/space-fixture.tsx"></script>',
            );
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    // 空のキャッシュからの依存変換を Chrome の起動制限時間に含めない。
    await server.transformRequest("/src/space-fixture.tsx");
    await server.waitForRequestsIdle();
    const { stdout } = await promisify(execFile)(
      chrome ?? "",
      [
        "--headless",
        "--no-first-run",
        "--disable-background-networking",
        `--user-data-dir=${join(temp, "profile")}`,
        "--dump-dom",
        `${server.resolvedUrls?.local[0]}fixture`,
      ],
      { timeout: 30_000 },
    );
    expect(stdout.slice(stdout.indexOf("<body"))).toContain("<body>focus preserved</body>");
  } finally {
    await server.close();
  }
}

it.skipIf(!chrome)(
  "Chrome で選択と状態更新をまたいで各席の DOM とフォーカスを維持する",
  runSpaceFixture,
  60_000,
);
it("混雑した部屋の棚は選択・退席で揺れず、要対応の Chat は復席する", () => {
  const threads = Array.from({ length: 12 }, (_, i) =>
    worker(`w${i}`, {
      updatedAt: i,
      status: i < 6 ? "completed" : "running",
      conflictCount: i === 0 ? 1 : 0,
    }),
  );
  const chat = worker("chat", { role: "chat", status: "idle" });
  const input = {
    projects: [{ id: "p", name: "P" }],
    repositorySummaries: [],
    arenaSummaries: [],
    folderLocksByRepoId: {},
    focusedProjectId: "p",
    selectedThreadId: null,
    threadSummaries: [...threads, chat],
  };
  const first = buildSpaceFloorViewModel(input);
  expect(first.rooms[0]?.worktreeDesks).toHaveLength(8);
  expect([...first.shelvedIds].sort()).toEqual(["chat", "w1", "w2", "w3", "w4"]);
  const selected = {
    ...input,
    previousSlots: first.slots,
    previousShelvedIds: first.shelvedIds,
    selectedThreadId: "w1",
  };
  expect(buildSpaceFloorViewModel(selected).slots).toEqual(first.slots);
  const fewer = buildSpaceFloorViewModel({
    ...selected,
    threadSummaries: input.threadSummaries.filter((t) => t.id !== "w11"),
  });
  expect(fewer.shelvedIds).toEqual(first.shelvedIds);
  const active = worker("chat", { role: "chat", status: "needs_input" });
  const next = buildSpaceFloorViewModel({ ...selected, threadSummaries: [...threads, active] });
  expect(next.rooms[0]?.worktreeDesks.some((a) => a.threadId === "chat")).toBe(true);
  expect(buildSpaceAttentionQueue(next, { chat: active })[0]?.threadId).toBe("chat");
});
it("棚の完了 Worker 15 人は着席中の 9 人と YOU の VRM 枠を消費しない", () => {
  const threads = Array.from({ length: 23 }, (_, i) =>
    worker(String(i), { status: "completed", updatedAt: i }),
  );
  const floor = buildSpaceFloorViewModel({
    projects: [{ id: "p", name: "P" }],
    repositorySummaries: [],
    arenaSummaries: [],
    folderLocksByRepoId: {},
    focusedProjectId: "p",
    selectedThreadId: null,
    threadSummaries: [...threads, worker("lead", { role: "coordinator", status: "idle" })],
  });
  const room = floor.rooms[0];
  if (!room) throw Error("room");
  expect(room.shelved).toHaveLength(15);
  expect([...room.commandDesk, ...room.worktreeDesks].filter((a) => a.lod === "full")).toHaveLength(
    9,
  );
  expect(floor.you?.lod).toBe("full");
});
