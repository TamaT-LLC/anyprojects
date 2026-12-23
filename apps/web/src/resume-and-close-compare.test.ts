import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isCommandAllowedForAuthContext } from "@anyprojects/contracts";
import { createServer } from "vite";
import solid from "vite-plugin-solid";
import { expect, it, onTestFinished, vi } from "vitest";
import { createResumeActions } from "./App.js";
import { RESUME_INTERRUPTED_TURN_PROMPT } from "./components/ChatTimeline.js";

it("再開対象と権限をクリック時にも確認し、送信中のワーカーを除く", () => {
  const pendingCommands: Record<string, unknown> = {};
  let supervisor = true;
  const store = {
    state: {
      projectId: "p",
      threads: { w: { role: "worker", projectId: "p", status: "idle" } },
      threadSummaries: { w: { interruptedByRestart: true } },
      pendingCommands,
    },
    isCommandAllowed: (type: "SendPrompt") =>
      isCommandAllowedForAuthContext(
        type,
        supervisor
          ? { mode: "remote", scope: "supervisor", deviceId: "d", deviceName: "d" }
          : { mode: "local", scope: "local" },
      ),
  };
  const send = vi.fn(() => {
    pendingCommands.c = { type: "SendPrompt", threadId: "w" };
  });
  const actions = createResumeActions(
    store as unknown as Parameters<typeof createResumeActions>[0],
    () => true,
    send,
  );
  actions.onResumeAllInterrupted(["w"]);
  expect(send).not.toHaveBeenCalled();
  supervisor = false;
  expect(actions.canResume("w")).toBe(true);
  expect(send).not.toHaveBeenCalled();
  actions.onResumeInterruptedThread("w");
  actions.onResumeAllInterrupted(["w", "missing"]);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    projectId: "p",
    threadId: "w",
    text: RESUME_INTERRUPTED_TURN_PROMPT,
  });
});

const chrome = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((path) => path && existsSync(path));

const fixture = `
import { render } from "solid-js/web";
import { createStore } from "solid-js/store";
import { createResumeActions } from "./App";
import { ResumeContext, WorkSummary } from "./components/ProjectActivity";
import { TaskBoard } from "./components/TaskBoard";
import { ArenaSplitView } from "./components/ArenaSplitView";
import { setLocalePreference } from "./i18n/index";
setLocalePreference("en");
const ids = ["a","b","c"];
const threads = Object.fromEntries(ids.map(id=>[id,{id,role:"worker",title:id,status:"idle",projectId:"p",preferredEngine:"codex",conflictThreadIds:[]}]));
const threadSummaries = Object.fromEntries(ids.map(id=>[id,{interruptedByRestart:true}]));
const [state,set] = createStore({projectId:"p",threads,threadSummaries,pendingCommands:{}});
const sent=[];
const actions = createResumeActions({state,isCommandAllowed:()=>true},()=>true,({threadId})=>{
 sent.push(threadId);
 set("pendingCommands",threadId,{type:"SendPrompt",threadId});
});
const tasks=ids.map(id=>({id,title:id,assignedThreadId:id,status:"in_progress"}));
render(()=><ResumeContext.Provider value={actions}>
 <TaskBoard {...{threads,threadSummaries,tasks,repositories:[],comparisons:[],conflictsByThread:{},prsByThread:{},isConnected:true}}/>
 <WorkSummary activity={{tasks,threadSummaries,byId:new Map(Object.entries(threads)),independent:[],ready:[],comparing:[]}}/>
 <ArenaSplitView {...{
 arena:{id:"arena",status:"ready",workerThreadIds:ids,engines:[],baseCommit:"abc",prompt:"Review"},
 threads:Object.fromEntries(ids.map(id=>[id,{...threads[id],status:"completed"}])),
 diffs:Object.fromEntries(ids.map(id=>[id,{files:[]}])),diffLoading:{},turns:{},items:{},repositories:[],safeMode:{active:false},
 isConnected:true,canManage:true,canPreview:false,onRequestDiff:()=>false,onDiscardArena:id=>sent.push(id)
 }}/>
</ResumeContext.Provider>,document.getElementById("root"));
const button = label => [...document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
if(sent.length) throw Error("automatic send");
if(!button("Resume")) throw Error("English resume missing");
setLocalePreference("ja");
const single=button("再開");
single.click();
single.click();
const bulk = document.querySelector(".ap-work summary button");
if(bulk.textContent.trim()!=="すべて再開（2）") throw Error("Japanese count missing");
setLocalePreference("en");
if(bulk.textContent.trim()!=="Resume all (2)" || !button("Resume all (2)")) throw Error("wrong count");
bulk.click();
bulk.click();
button("Done · Close comparison").click();
if(document.querySelector("dialog h2").textContent!=="Close this comparison?" || sent.length!==3) throw Error("confirmation");
setLocalePreference("ja");
if(document.querySelector("dialog h2").textContent!=="この比較を終了しますか？" || !button("完了して比較を終了")) throw Error("Japanese confirmation missing");
document.querySelector('[data-confirm-arena="discard"]').click();
document.body.textContent=sent.join(",");
`;

async function runResumeFixture() {
  const temp = await mkdtemp(join(tmpdir(), "resume-chrome-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    // 並行する SSR テストの依存再最適化で Chrome が読み込むファイルが消えないようにする。
    cacheDir: join(temp, "vite"),
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    plugins: [
      solid(),
      {
        name: "resume-fixture",
        resolveId(id) {
          if (id === "/src/resume-fixture.tsx")
            return fileURLToPath(new URL("./resume-fixture.tsx", import.meta.url));
        },
        load(id) {
          if (id.endsWith("/src/resume-fixture.tsx")) return fixture;
        },
        configureServer(server) {
          server.middlewares.use("/fixture", (_req, res) => {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(
              '<div id="root"></div><script>window.onerror=(m,u,l,c,e)=>document.body.textContent=e?.stack??m</script><script type="module" src="/src/resume-fixture.tsx"></script>',
            );
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    // 空のキャッシュからの依存変換を Chrome の起動制限時間に含めない。
    await server.transformRequest("/src/resume-fixture.tsx");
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
    expect(stdout.slice(stdout.indexOf("<body"))).toContain("<body>a,b,c,arena</body>");
  } finally {
    await server.close();
  }
}

it.skipIf(!chrome)(
  "Chrome で個別・一括再開と差分ゼロの比較終了をクリックする",
  runResumeFixture,
  60_000,
);
