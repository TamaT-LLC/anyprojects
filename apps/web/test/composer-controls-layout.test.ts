import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { describe, expect, it, onTestFinished } from "vitest";

const chromeBin = [
  process.env.CHROME_BIN,
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));

const fixtureSource = `
import "./styles.css";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { WorkspaceHeader } from "./components/WorkspaceHeader";
import { SystemStatusBar } from "./components/SystemStatusBar";
import { ChatTimeline } from "./components/ChatTimeline";
import { SubscriptionsPanel } from "./components/SubscriptionsPanel";
import { setLocalePreference } from "./i18n/index";
import { projectActivity } from "./project-activity";
import { declarativeDiagram } from "./components/diagram";
window.sanitizeDiagram=declarativeDiagram;
const [learning,setLearning]=createSignal(false);
const [example,showExample]=createSignal(null);
window.showExample=showExample;

const [leftOpen, setLeftOpen] = createSignal(true);
const [rightOpen, setRightOpen] = createSignal(false);
const [rightPanel, setRightPanel] = createSignal("context");
const [draft, setDraft] = createSignal("");
const [modelId, setModelId] = createSignal("gemini-carbon");
const [effort, setEffort] = createSignal(null);
const [permissionMode, setPermissionMode] = createSignal("auto_trusted");
const [bars, setBars] = createSignal("none");

const baseProject = {
  id: "proj-layout-01",
  name: "AnyProjects",
  defaultCoordinatorEngine: "antigravity",
  defaultWorkerEngine: "codex",
  permissionMode: "auto_trusted",
  autoFailoverEnabled: false,
  maxConcurrentWorkers: 4,
  maxAutonomousTurns: 6,
  worktreeSetupScript: null,
  routingPreset: "balanced",
  requireIndependentReview: true,
  createdAt: 1000,
  updatedAt: 1000,
};

const baseThread = {
  id: "thread-coord-01",
  projectId: baseProject.id,
  role: "coordinator",
  origin: "primary",
  readOnly: false,
  arenaGroupId: null,
  parentThreadId: null,
  forkFromSeq: null,
  title: "Coordinator",
  preferredEngine: "antigravity",
  preferredModel: "gemini-carbon",
  preferredEffort: null,
  status: "running",
  remindAt: null,
  finishSummary: null,
  finishNextSteps: null,
  latestCheckpointSummary: null,
  latestCheckpointRef: null,
  conflictThreadIds: [],
  revision: 1,
  createdAt: 1000,
  updatedAt: 1000,
};

const activeTurn = {
  id: "turn-active-01",
  projectId: baseProject.id,
  threadId: baseThread.id,
  promptText: "Verify composer toolbar layout",
  status: "streaming",
  startedAt: 1000,
  endedAt: null,
  errorMessage: null,
};

const modelHistory = {
  connected: true,
  recent: [],
  load: async () => ({
    antigravity: {
      models: [
        {
          id: "gemini-carbon",
          label: "Gemini Carbon",
          efforts: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "gemini-carbon-ultra-max-length",
          label: "Gemini Carbon Ultra Preview 2026 Extended Enterprise Edition",
          efforts: ["low", "medium", "high", "xhigh"],
        },
      ],
      fetchFailed: false,
    },
  }),
};

const noop = () => {};

function FixtureApp() {
 let action;
 window.openCommands=()=>action("commands");
 const [priority,setPriority]=createSignal(1);
 window.setPriority=setPriority;
 const [duplicate,setDuplicate]=createSignal(false);
 window.setDuplicate=setDuplicate;
 window.sent=[];
 const [resumed,setResumed]=createSignal(false);
 window.resumeWorker=setResumed;
 const [requests,setRequests]=createSignal([]);
 const [requestDialog,setRequestDialog]=createSignal();
 const [otherRole,setOtherRole]=createSignal();
 window.enterThread=setOtherRole;
 window.currentRole=()=>thread().role;
 window.onlyClosed=()=>setRequests(rs=>rs.filter(r=>r.derivedStatus==="closed"));
 const watchBlockers = ["pr_watch:s7:run7","pr_watch:s8:run8"];
 window.setWatchBlockers = blockers=>setRequests(rs=>rs.map(r=>r.id==="r0"?{...r,closeBlockers:blockers}:r));
 const [surface,setSurface]=createSignal();
 const [history,setHistory]=createSignal(false);
 window.showRequests=(count=5)=>setRequests(["waiting","running","waiting_on_user","closed","closed"].slice(0,count).map((derivedStatus,i)=>({
   id:"r"+i, projectId:baseProject.id,title:"Request "+i+"x".repeat(120),derivedStatus,
   subStatus:["pr_watch","verification","reply","closed","closed"][i],closedSinceLastUserPrompt:i===3,
   waits:i===0?[7,8].map(n=>({kind:"pr_watch",repo:"test/app",prNumber:n,subscriptionId:"s"+n,runId:"run"+n})):[],threadIds:i===0?["w"]:i===2?["resumed"]:[],closure:derivedStatus==="closed"?{closedBy:"user",closedAt:1}:null,arenaIds:[],
   originMessageId:"origin",latestReportMessageId:"msg-1",planIds:[],updatedAt:100-i,canClose:i===2,
   closeBlockers:i===0?watchBlockers:i===2?[]:i===1?["worker_turn:w:turn","future_blocker:internal"]:["worker:w"],next:i===0?"Review":null
 })));
 const toggle=(id,close)=>setRequests(rs=>rs.map(r=>r.id===id?{...r,closure:close?{closedBy:"user",closedAt:1}:null,derivedStatus:close?"closed":"waiting_on_user",closedSinceLastUserPrompt:close,subStatus:close?"closed":"reply"}:r));
 const config={source:"github_pr",repo:"test/app",events:[],oneShot:{prNumber:42,expiresAt:1000}};
 const [subs,setSubs]=createSignal([config,config,{source:"github_pr",repo:"test/app",events:["opened"]},{source:"cron",schedule:"0 9 * * *",prompt:"test"},config].map((config,i)=>({id:"sub"+i,name:"Watch"+i,projectId:baseProject.id,source:config.source,config,enabled:i===4,lastTriggeredAt:null})));
 window.showSubs=()=>{setRightPanel("subs");setRightOpen(true)};
 window.removed=[];

 const select=tab=>{setRightPanel(tab);setRightOpen(true)};

  const project = () => ({
    ...baseProject,
    permissionMode: permissionMode(),
  });
  const thread = () => ({
    ...baseThread,
    ...(otherRole()?{id:"other",role:otherRole(),title:"Other thread"}:{}),
    preferredModel: modelId(),
    preferredEffort: effort(),
  });
  return (
    <div class="ap-root flex flex-col">
      {bars() === "stacked" && <div role="alert" class="ap-top-bar">Alert</div>}
      {bars() !== "none" && <dialog />}
      <SystemStatusBar
        isRemoteSupervisor={bars() !== "none"}
        desktopUpdate={bars() === "stacked" ? {kind:"available",version:"1.0.0"} : null}
        remoteDeviceName={null}
        daemonStatus={null}
        isConnected={true}
        canCancelDrain={false}
        canForceInterrupt={false}
        onCancelDrain={noop}
        onForceInterrupt={noop}
      />
      <div class="ap-workspace">
        <aside id="ap-left" class="ap-sidebar" hidden={!leftOpen()}>
          <div class="ap-pane-head">
            <span>Projects</span>
          </div>
        </aside>
        <main class="ap-main">
<WorkspaceHeader coordinator={baseThread}
  onSelectThread={id=>{if(id===baseThread.id)setOtherRole(undefined)}}
  closedRequestCount={requests().filter(r=>r.derivedStatus==="closed").length}
  onOpenCompletedRequests={()=>setRequestDialog("closed")}
  panels={{left:leftOpen,right:rightOpen,close:()=>setRightOpen(false)}} space={{open:()=>false,canReturn:()=>false}} projectName={baseProject.name} thread={thread()} connected={true} onOpenPanel={select} onComposerAction={a=>action(a)} attention={1} blockingAttention={priority()}/>
 <ChatTimeline registerAction={fn=>action=fn}
            activity={{...projectActivity({
              projectId: baseProject.id,
              threads: resumed()?[thread(),{...thread(),role:"worker",origin:"spawned",id:"resumed",title:"Resumed worker",status:"running"}]:[thread()],
              requests:requests(),
              tasks: [],
              arenas: [],
              proposals: [],
              permissions: [],
              failovers: [],
            }),blockingAttention:1,pendingPrivileged:priority()===1?[{operationId:"op",threadId:"other"}]:[],proposals:[{}],review:priority()===-1?[{title:"Unassigned",assignedThreadId:null}]:[]}}
            onOpenPanel={select}
            onOpenDiff={noop}
            onSelectArena={noop}
            onSelectThread={noop}
            project={project()}
            canUpdateProjectSettings={true}
            canUpdateThreadPermissionMode={true}
            onUpdateProjectSettings={(input) => {
              if (input.permissionMode) setPermissionMode(input.permissionMode);
            }}
            onUpdateThreadPermissionMode={noop}
            projectName={baseProject.name}
            showApprovalNotice={true}
            startingComparison={false}
            onReconnect={noop}
            projectCount={1}
            canResolvePermissions={true}
            onResolvePermission={noop}
            onApproveAndEnableAutoWorktree={noop}
            thread={thread()}
            threads={{ [baseThread.id]: baseThread, [thread().id]: thread() }}
            activeTurn={activeTurn}
            requestActions={{get dialog(){return requestDialog()},setDialog:setRequestDialog,canManage:true,prs:{},onClose:(_,id)=>toggle(id,true),onReopen:(_,id)=>toggle(id,false),onLocate:id=>setSurface({threadId:baseThread.id,id})}}
            surfaceTarget={surface()} onSurfaceLocationEnd={()=>setSurface(undefined)}
            hasMoreHistory={!history() && requests().length>0}
            onLoadOlderHistory={()=>{queueMicrotask(()=>setHistory(true));return true}}
            learnMode={learning()} onLearnModeChange={setLearning}
            newChat={example()==="empty"}
            requestHtmlArtifact={async()=>example().html}
            itemIds={example()?example()==="empty"?[]:["msg-1","art"]:history()?["origin","msg-1"]:["msg-1"]}
            items={{
              ...(history()?{origin:{id:"origin",kind:"message",turnId:activeTurn.id,role:"user",text:"Start",status:"complete",createdAt:900}}:{}),
              ...(example() && example()!=="empty"?{art:{kind:"htmlArtifact",id:"art",threadId:thread().id,turnId:activeTurn.id,title:"Flow",untrusted:!!example().untrusted,byteLength:500,ordinal:2,createdAt:1100}}:{}),
              "msg-1": {
                id: "msg-1",
                kind: "message",
                turnId: activeTurn.id,
                role: "assistant",
                text: "Composer toolbar layout verification fixture.",
                status: "complete",
                createdAt: 1000,
              },
            }}
            pendingMessageIds={new Set()}
            safeMode={{ active: false }}
            engineCircuits={{}}
            autonomousPaused={false}
            autonomousTurnsSinceUser={0}
            autonomousPauseReason={null}
            lastError={null}
            isConnected={true}
            focusComposer={false}
            onComposerFocused={noop}
            hasProjectGoal={true}
            loadingProject={false}
            onOpenTour={noop}
            repositories={[
              {
                id: "repo-1",
                projectId: baseProject.id,
                kind: "git",
                rootPath: "/tmp/demo",
                defaultBranch: "main",
                createdAt: 1000,
              },
            ]}
            transfer={async () => ({ t: "attachment", ok: true })}
            uploadThreadId={baseThread.id}
            onSendPrompt={(text,_,id)=>{window.sent.push(text);window.target=id;return true}}
            commandCatalog={{connected:duplicate(),load:async (engine,threadId)=>({[engine]:{commands:[...(threadId==="other"?[{name:"diagram",kind:"skill",source:"project",description:"Custom diagram"},{name:"learn",kind:"command",source:"session",description:"Engine command"}]:[]),{trigger:"/CoMpArE",kind:"command",source:"user",name:"Compare",description:"Engine comparison"}]}})}}
            onBtwRequested={noop}
            onForkThread={noop}
            onStartArena={noop}
            onCancelTurn={noop}
            modelHistory={modelHistory}
            switchingModel={false}
            onSwitchEngine={noop}
            onResumeAutonomousLoop={noop}
            onDismissError={noop}
            draft={draft()}
            onDraftChange={setDraft}
            canControlThread={true}
          />
        </main>
        <aside
          id="ap-right"
          class="ap-inspector"
          data-panel={rightPanel()}
          hidden={!rightOpen()}
        >
          <div class="ap-pane-head">
            <span>Inspector</span>
            {rightPanel()==="subs" && <SubscriptionsPanel projectId={baseProject.id} isConnected canManage subscriptions={subs()} onDelete={(id,guard)=>{window.removed.push([id,guard]);setSubs(rows=>rows.filter(s=>s.id!==id));}}/>}
          </div>
        </aside>
      </div>
    </div>
  );
}

window.__composerFixture = {
  setBars,
  setLocale(locale) {
    setLocalePreference(locale);
    document.documentElement.lang = locale;
  },
  setPanels({ left, right, panel = "context" }) {
    setLeftOpen(left);
    setRightOpen(right);
    setRightPanel(panel);
  },
  setDraft(text) {
    setDraft(text);
  },
  setModel(id) {
    setModelId(id);
  },
  setEffort(level) {
    setEffort(level);
  },
  setPermissionMode(mode) {
    setPermissionMode(mode);
  },
};

setLocalePreference("ja");
document.documentElement.lang = "ja";
render(() => <FixtureApp />, document.getElementById("root"));
`;

interface ControlItemMetric {
  readonly selector: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly centerY: number;
}

interface LayoutMetrics {
  readonly viewportWidth: number;
  readonly mainWidth: number;
  readonly coarsePointer: boolean;
  readonly controlsClientWidth: number;
  readonly controlsScrollWidth: number;
  readonly controlsRight: number;
  readonly controlsHeight: number;
  readonly settingsOpen: string | null;
  readonly permissionSelectWidth: number;
  readonly permissionSelectHeight: number;
  readonly permissionModeOpacity: string;
  readonly permissionModePosition: string;
  readonly permissionModeHeight: number;
  readonly permissionFieldWidth: number;
  readonly permissionFieldVisible: boolean;
  readonly permissionTriggerLeft: number;
  readonly permissionTriggerRight: number;
  readonly permissionBadgeLeft: number;
  readonly permissionBadgeRight: number;
  readonly compareVisible: boolean;
  readonly effortVisible: boolean;
  readonly configVisible: boolean;
  readonly stopVisible: boolean;
  readonly modelTriggerText: string;
  readonly visibleRowItems: readonly ControlItemMetric[];
}

class ChromeCdpSession {
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private nextId = 0;
  private buffer = "";
  private sessionId = "";
  private readonly errors: string[] = [];
  private readonly child;

  constructor(chromePath: string, userDataDir: string) {
    const args = [
      "--headless=new",
      "--remote-debugging-pipe",
      "--no-first-run",
      "--disable-background-networking",
      `--user-data-dir=${userDataDir}`,
    ];
    if (process.platform === "linux" && process.env.CI) {
      args.push("--no-sandbox");
    }
    this.child = spawn(chromePath, args, {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });
    const readStream = this.child.stdio[4];
    if (!readStream || !("setEncoding" in readStream)) {
      throw new Error("Chrome CDP read pipe unavailable");
    }
    readStream.setEncoding("utf8");
    readStream.on("data", (chunk: string) => {
      const packets = (this.buffer + chunk).split("\0");
      this.buffer = packets.pop() ?? "";
      for (const packet of packets) {
        if (!packet) continue;
        const msg = JSON.parse(packet) as {
          id?: number;
          method?: string;
          params?: {
            exceptionDetails?: {
              text?: string;
              exception?: { description?: string };
            };
          };
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.method === "Runtime.exceptionThrown") {
          const detail =
            msg.params?.exceptionDetails?.exception?.description ??
            msg.params?.exceptionDetails?.text ??
            "Unknown runtime exception";
          this.errors.push(detail);
        }
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      }
    });
  }

  private rpc(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    const id = ++this.nextId;
    const writeStream = this.child.stdio[3];
    if (!writeStream || !("write" in writeStream)) {
      throw new Error("Chrome CDP write pipe unavailable");
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 15_000);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      writeStream.write(`${JSON.stringify(payload)}\0`);
    });
  }

  async init(url: string) {
    const target = (await this.rpc("Target.createTarget", { url: "about:blank" })) as {
      targetId: string;
    };
    const attached = (await this.rpc("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    })) as { sessionId: string };
    this.sessionId = attached.sessionId;
    await this.call("Runtime.enable");
    await this.call("Page.enable");
    await this.call("Page.navigate", { url });
    await this.waitFor(
      () => "Boolean(window.__composerFixture && document.querySelector('.ap-controls'))",
    );
  }

  call(method: string, params: Record<string, unknown> = {}) {
    return this.rpc(method, params, this.sessionId);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = (await this.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      exceptionDetails?: { exception?: { description?: string }; text?: string };
      result?: { value: T };
    };
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "Runtime.evaluate failed",
      );
    }
    return result.result?.value as T;
  }

  async waitFor(expressionFactory: () => string, timeoutMs = 15_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.errors.length > 0) {
        throw new Error(`Browser runtime error: ${this.errors.join("\n")}`);
      }
      const ok = await this.evaluate<boolean>(expressionFactory());
      if (ok) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(
      `Timed out waiting for: ${expressionFactory()}${this.errors.length ? `\nErrors: ${this.errors.join("\n")}` : ""}`,
    );
  }

  async setViewport(width: number, height: number, options: { mobile?: boolean } = {}) {
    const mobile = options.mobile ?? false;
    await this.call("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
    await this.call(
      "Emulation.setTouchEmulationEnabled",
      mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
    );
    await this.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async captureScreenshot(filePath: string) {
    const { data } = (await this.call("Page.captureScreenshot", { format: "png" })) as {
      data: string;
    };
    writeFileSync(filePath, Buffer.from(data, "base64"));
  }

  async close() {
    const exitPromise =
      this.child.exitCode !== null || this.child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(killTimer);
              this.child.off("exit", done);
              this.child.off("close", done);
              resolve();
            };
            const killTimer = setTimeout(() => {
              if (this.child.exitCode === null && this.child.signalCode === null) {
                try {
                  this.child.kill("SIGKILL");
                } catch {
                  // ignore if process already exited
                }
              }
            }, 3_000);
            killTimer.unref();
            this.child.once("exit", done);
            this.child.once("close", done);
          });

    try {
      await this.rpc("Browser.close");
    } catch {
      // ignore if already closing
    }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore if process already exited
      }
    }
    await exitPromise;
  }
}

const measureScript = `(() => {
  const main = document.querySelector("main.ap-main");
  const controls = document.querySelector(".ap-controls");
  const permField = controls.querySelector("[data-permission-trigger]");
  const permSelect = controls.querySelector(".ap-permission-select");
  const permMode = controls.querySelector(".ap-permission-mode");
  const compareBtn = controls.querySelector(".ap-open-compare");
  const effortBtn = controls.querySelector(".ap-effort-trigger");
  const configBadge = controls.querySelector(".ap-config");
  const stopBtn = controls.querySelector(".ap-stop");
  const modelTrigger = controls.querySelector(".ap-model-trigger");

  const isVisible = (el) => {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const candidates = [
    ["attach", controls.querySelector("button[aria-label]")],
    ["commands", controls.querySelector(".ap-command-toggle:not(.ap-open-compare)")],
    ["compare", compareBtn],
    ["model", modelTrigger],
    ["effort", effortBtn],
    ["permission", permField],
    ["config", configBadge],
    ["stop", stopBtn],
    ["send", controls.querySelector(".ap-send")],
  ];

  const visibleRowItems = [];
  for (const [selector, el] of candidates) {
    if (!isVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    visibleRowItems.push({
      selector,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      centerY: rect.top + rect.height / 2,
    });
  }

  const permSelectRect = permField.getBoundingClientRect();
  const permModeStyle = getComputedStyle(permMode);

  const permFieldRect = permField.getBoundingClientRect();
  const permBadge = permField.querySelector(".ap-ui-badge");
  const permBadgeRect = permBadge ? permBadge.getBoundingClientRect() : permFieldRect;
  const controlsRect = controls.getBoundingClientRect();

  return {
    viewportWidth: window.innerWidth,
    mainWidth: Math.round(main.getBoundingClientRect().width),
    coarsePointer: window.matchMedia("(pointer: coarse)").matches,
    controlsClientWidth: controls.clientWidth,
    controlsScrollWidth: controls.scrollWidth,
    controlsRight: controlsRect.right,
    controlsHeight: Math.round(controlsRect.height),
    settingsOpen: controls.getAttribute("data-settings"),
    permissionSelectWidth: Math.round(permSelectRect.width),
    permissionSelectHeight: Math.round(permSelectRect.height),
    permissionModeOpacity: permModeStyle.opacity,
    permissionModePosition: permModeStyle.position,
    permissionModeHeight: permMode.offsetHeight,
    permissionFieldWidth: Math.round(permFieldRect.width),
    permissionFieldVisible: isVisible(permField),
    permissionTriggerLeft: Math.round(permFieldRect.left * 10) / 10,
    permissionTriggerRight: Math.round(permFieldRect.right * 10) / 10,
    permissionBadgeLeft: Math.round(permBadgeRect.left * 10) / 10,
    permissionBadgeRight: Math.round(permBadgeRect.right * 10) / 10,
    compareVisible: isVisible(compareBtn),
    effortVisible: isVisible(effortBtn),
    configVisible: isVisible(configBadge),
    stopVisible: isVisible(stopBtn),
    modelTriggerText: (modelTrigger?.textContent ?? "").trim(),
    visibleRowItems,
  };
})()`;

function assertSingleRowDesktop(metrics: LayoutMetrics, label: string) {
  expect(metrics.coarsePointer, `${label}: expected fine pointer`).toBe(false);
  expect(metrics.stopVisible, `${label}: stop button should be visible`).toBe(true);
  expect(metrics.permissionFieldVisible).toBe(true);
  expect(metrics.compareVisible).toBe(false);
  expect(metrics.effortVisible).toBe(false);
  expect(
    metrics.controlsScrollWidth,
    `${label}: horizontal overflow (${metrics.controlsScrollWidth} > ${metrics.controlsClientWidth}) items=${JSON.stringify(metrics.visibleRowItems.map((i) => ({ s: i.selector, w: Math.round(i.width), r: Math.round(i.right) })))}`,
  ).toBeLessThanOrEqual(metrics.controlsClientWidth);
  expect(metrics.visibleRowItems.length, `${label}: visible controls count`).toBeGreaterThanOrEqual(
    5,
  );
  const baseCenterY = metrics.visibleRowItems[0]?.centerY ?? 0;
  for (const item of metrics.visibleRowItems) {
    expect(
      Math.abs(item.centerY - baseCenterY),
      `${label}: item ${item.selector} wrapped onto another row (centerY=${item.centerY}, base=${baseCenterY})`,
    ).toBeLessThanOrEqual(4);
    expect(
      item.right,
      `${label}: item ${item.selector} overflowed controls right edge (${item.right} > ${metrics.controlsRight})`,
    ).toBeLessThanOrEqual(metrics.controlsRight + 0.5);
  }
  expect(metrics.controlsHeight, `${label}: toolbar height`).toBeLessThanOrEqual(58);
}

async function assertLearning(chrome: ChromeCdpSession, snap: (name: string) => Promise<void>) {
  const evaluate = (code: string) => chrome.evaluate(code);
  const click = (selector: string) => evaluate(`document.querySelector('${selector}').click()`);
  await evaluate(
    `window.__composerFixture.setPanels({left:false,right:false});window.__composerFixture.setDraft("");window.sent=[];window.enterThread("worker")`,
  );
  expect(await evaluate('!!document.querySelector("[data-learn-mode-toggle]")')).toBe(false);
  await evaluate('window.enterThread("chat");window.showExample("empty")');
  await click("[data-learn-starter]");
  expect(await evaluate("document.activeElement.tagName")).toBe("TEXTAREA");
  expect(await evaluate('document.querySelector("[data-learn-mode-toggle]").offsetWidth')).toBe(0);
  expect(await evaluate('document.querySelector("[data-learn-active]").innerText')).toContain(
    "図解解説",
  );
  await snap("learn-mobile");
  await click("[data-learn-active] button");
  await evaluate("window.openCommands()");
  await click('[data-command-trigger="/diagram"]');
  expect(await evaluate("document.activeElement.tagName")).toBe("TEXTAREA");
  expect(await evaluate('document.querySelector("[data-learn-mode-toggle]").ariaPressed')).toBe(
    "true",
  );
  await evaluate(
    `window.enterCommand=()=>document.querySelector(".ap-composer textarea").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))`,
  );
  for (const char of "/diagram-foo") {
    await chrome.call("Input.insertText", { text: char });
  }
  const draftValue = 'document.querySelector(".ap-composer textarea").value';
  const active = '!!document.querySelector("[data-learn-active]")';
  expect(await evaluate(draftValue)).toBe("/diagram-foo");
  expect(await evaluate(active)).toBe(true);
  const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  const holdEnter = async () => {
    const down = { ...enter, type: "keyDown", text: "\r" };
    await chrome.call("Input.dispatchKeyEvent", down);
    await chrome.call("Input.dispatchKeyEvent", { ...down, autoRepeat: true });
    await chrome.call("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
  };
  await holdEnter();
  expect(await evaluate(draftValue)).toBe("/diagram-foo\n\n");
  expect(await evaluate("window.sent")).toEqual([]);
  await chrome.call("Input.insertText", { text: "続き" });
  await click(".ap-send");
  expect(await evaluate("window.sent")).toEqual(["/diagram-foo\n\n続き"]);
  await evaluate('window.sent=[];window.typeCompare("/diagram")');
  expect(await evaluate(draftValue)).toBe("/diagram");
  expect(await evaluate(active)).toBe(true);
  expect(await evaluate("window.enterCommand()")).toBe(true);
  expect(await evaluate(draftValue)).toBe("/diagram");
  await click(".ap-send");
  expect(await evaluate(draftValue)).toBe("");
  expect(await evaluate(active)).toBe(false);
  await evaluate('window.typeCompare("  /diagram  ")');
  await click(".ap-send");
  expect(await evaluate(active)).toBe(true);
  expect(await evaluate(draftValue)).toBe("");
  expect(await evaluate("window.sent")).toEqual([]);
  await click("[data-learn-active] button");

  const supported = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width"><title>Steps</title>
    <style>:root {font-size:16px} #one:checked ~ label {font-weight:700}</style></head>
    <body><input type="checkbox" id="one"><label for="one">Step</label>
    <section role="region" lang="en" dir="ltr" data-step="1" aria-labelledby="heading">
      <h2 id="heading">Request flow</h2>
      <svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="title desc"
           viewBox="0 0 320 80" width="100%" preserveAspectRatio="xMidYMid meet">
        <title id="title">Request</title><desc id="desc">From client to server</desc>
        <defs>
          <linearGradient id="blue"><stop offset="0" stop-color="navy"/><stop offset="1" stop-color="teal"/></linearGradient>
          <marker id="arrow" viewBox="0 0 10 10" markerWidth="6" markerHeight="6" refX="9" refY="5" orient="auto">
            <path d="M0 0 L10 5 L0 10 Z" fill="currentColor"/>
          </marker>
          <clipPath id="bounds"><rect width="320" height="80" rx="8" clip-rule="nonzero"/></clipPath>
        </defs>
        <g clip-path="url('#bounds')" fill="currentColor">
          <rect width="320" height="80" fill="url(#blue)"/>
          <line x1="100" y1="40" x2="220" y2="40" stroke="currentColor" stroke-width="2"
                stroke-dasharray="6 3" stroke-dashoffset="1" stroke-miterlimit="4"
                vector-effect="non-scaling-stroke" marker-end="url(#arrow)"/>
          <text x="16" y="40" dominant-baseline="middle" paint-order="stroke fill">Client</text>
          <text x="240" y="40" alignment-baseline="middle" letter-spacing="1">Server</text>
        </g>
      </svg>
      <details open><summary>Steps</summary>
        <table><thead><tr><th scope="col" id="from">From</th><th scope="col" id="to">To</th></tr></thead>
        <tbody><tr><td headers="from">Client</td><td headers="to">Server</td></tr>
        <tr><td headers="from to" colspan="2">HTTPS</td></tr></tbody></table>
      </details>
    </section></body></html>`;
  expect(
    await evaluate(`(()=>{
    const {body,lossless}=window.sanitizeDiagram(${JSON.stringify(supported)},false);
    const el=selector=>body.querySelector(selector);
    const attr=(selector,name)=>el(selector).getAttribute(name);
    const ref=selector=>"url(#"+el(selector).id+")";
    return {
      lossless, role:attr("section","role"), step:el("section").dataset.step,
      scope:attr("th","scope"), xmlns:attr("svg","xmlns"), open:el("details").open,
      heading:attr("section","aria-labelledby")===el("h2").id,
      labels:attr("svg","aria-labelledby")===el("svg title").id+" "+el("desc").id,
      headers:attr("td[colspan]","headers")===el("th").id+" "+el("th:last-child").id,
      arrow:el("marker").id!=="arrow" && attr("line","marker-end")===ref("marker"),
      clip:attr("g","clip-path")===ref("clipPath"),
      gradient:attr("g rect","fill")===ref("linearGradient")
    };
  })()`),
  ).toEqual({
    lossless: true,
    role: "region",
    step: "1",
    scope: "col",
    xmlns: "http://www.w3.org/2000/svg",
    open: true,
    heading: true,
    labels: true,
    headers: true,
    arrow: true,
    clip: true,
    gradient: true,
  });
  const unsupported = [
    "<canvas></canvas>",
    "<video></video>",
    "<iframe></iframe>",
    "<form></form>",
    '<img src="https://example.invalid/">',
    "<svg><foreignObject/></svg>",
    '<svg xmlns="https://example.invalid/"></svg>',
    '<svg><line marker-end="url(https://example.invalid/#arrow)"/></svg>',
    '<svg><path vector-effect="url(https://example.invalid/)"/></svg>',
    '<section role="region" data-step="1" onclick="bad()"></section>',
    '<input type="file">',
    '<p style="background:url(x)">X</p>',
    "<style>:scope {display:none}</style>",
    "<style>@import 'x';</style>",
  ];
  expect(
    await evaluate(
      `${JSON.stringify(unsupported)}.filter(extra=>window.sanitizeDiagram("<p>OK</p>"+extra,false)?.lossless!==false)`,
    ),
  ).toEqual([]);

  const html = `<!doctype html><style>#one:checked ~ label {font-weight:700}</style>
    <section onclick="bad()"><input type="radio" name="g" id="one"><label for="one">First</label>
    <details open><summary>Steps</summary><strong style="font-size:18px">First    step</strong></details>
    <svg viewBox="0 0 230 60"><defs><linearGradient id="paint"><stop offset="0" stop-color="teal"/></linearGradient></defs><rect width="230" height="60" fill="url(#paint)"/><text x="10" y="35">Next step</text>
    <foreignObject><p>bad</p></foreignObject><use href="https://example.invalid/"/></svg>
    <style>@import 'https://example.invalid/';</style><style>:host{display:none}</style>
    <div style="background:url(https://example.invalid/)"></div>
    <img src="https://example.invalid/"><iframe></iframe><form></form></section>`;
  expect(
    await evaluate(`(()=>{
    const {body:a}=window.sanitizeDiagram(${JSON.stringify(html)},false);
    const {body:b}=window.sanitizeDiagram(${JSON.stringify(html)},false);
    return [a.querySelector("input").id!==b.querySelector("input").id,
      a.querySelector("input").name!==b.querySelector("input").name,
      a.querySelector("label").htmlFor===a.querySelector("input").id,
      a.querySelector("rect").getAttribute("fill")==="url(#"+a.querySelector("linearGradient").id+")",
      a.querySelector("strong").style.fontSize,
      /https:|@import|:host|onclick|foreignObject|iframe|img|<use|<form/.test(a.outerHTML),
      window.sanitizeDiagram('<a href="java&#x09;script:bad()">x</a>',false),
      window.sanitizeDiagram("<svg><script>bad()</script></svg>",false),
      window.sanitizeDiagram("<p>safe</p>",true)]
  })()`),
  ).toEqual([true, true, true, true, "18px", false, null, null, null]);
  await evaluate(`window.showExample({html:${JSON.stringify(html)}})`);
  await chrome.waitFor(() => '!!document.querySelector("[data-html-diagram]")?.shadowRoot');
  expect(await evaluate('document.querySelector("[data-html-omitted]").innerText')).toBe(
    "一部の非対応要素を省略して表示しています。",
  );
  expect(
    await evaluate('document.querySelector("[data-html-omitted]").offsetHeight'),
  ).toBeGreaterThan(0);
  await click("[data-html-view]");
  expect(await evaluate('!!document.querySelector("[data-html-omitted]")')).toBe(false);
  expect(await evaluate('document.querySelector(".ap-html-card pre").textContent')).toBe(html);
  await click("[data-html-view]");
  await click(".ap-html-card header button:last-child");
  expect(await evaluate('document.querySelector(".ap-html-card").offsetHeight')).toBe(844);
  await evaluate(`window.selectText=node=>{const range=document.createRange();range.selectNodeContents(node);getSelection().removeAllRanges();getSelection().addRange(range)};
    window.diagram=document.querySelector("[data-html-diagram]").shadowRoot;
    window.diagram.querySelector("label").click();
    window.selectText(window.diagram.querySelector("strong"))`);
  expect(await evaluate('getComputedStyle(window.diagram.querySelector("label")).fontWeight')).toBe(
    "700",
  );
  await chrome.waitFor(() => '!!document.querySelector(".ap-html-card [data-ask-selection]")');
  expect(
    await evaluate(
      'document.querySelector(".ap-html-card .ap-selection").getBoundingClientRect().bottom',
    ),
  ).toBe(844);
  await chrome.call("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47 } });
  await snap("learn-selection");
  expect(
    await evaluate(`(()=>{
    const card=document.querySelector(".ap-html-card");
    const body=window.diagram.querySelector(".ap-diagram-body");
    body.style.minHeight="200vh";
    card.scrollTop=500;
    const header=card.querySelector("header");
    const metrics=[card.scrollTop,header.getBoundingClientRect().top,
      getComputedStyle(card).paddingTop,getComputedStyle(header).paddingTop];
    card.scrollTop=0;body.style.minHeight="";
    return metrics;
  })()`),
  ).toEqual([500, 0, "0px", "47px"]);
  await chrome.call("Emulation.setSafeAreaInsetsOverride", { insets: {} });
  await click(".ap-html-card [data-ask-selection]");
  expect(await evaluate('!!document.querySelector(".ap-html-card[aria-modal=true]")')).toBe(false);
  expect(await evaluate("document.activeElement.tagName")).toBe("TEXTAREA");
  await snap("learn-quote");
  await click(".ap-send");
  expect(await evaluate("window.sent")).toEqual([
    "> [Flow] First step\n\nこれについて詳しく教えてください。",
  ]);
  expect(await evaluate('!!document.querySelector("[data-composer-quote]")')).toBe(false);
  await chrome.setViewport(1280, 800);
  await click("[data-learn-mode-toggle]");
  expect(
    await evaluate('document.querySelector("[data-learn-mode-toggle]").offsetWidth'),
  ).toBeGreaterThan(0);
  await snap("learn-desktop");
  await evaluate('document.querySelector(".ap-composer textarea").focus()');
  await chrome.call("Input.insertText", { text: "長押し" });
  const sentBefore = await chrome.evaluate<string[]>("window.sent");
  await holdEnter();
  expect(await evaluate("window.sent")).toEqual([...sentBefore, "長押し"]);
  expect(await evaluate(draftValue)).toBe("");
  await evaluate(`window.typeCompare("/learn")`);
  await chrome.waitFor(() => "!!document.querySelector('[data-command-trigger=\"/learn\"]')");
  await evaluate("window.enterCommand()");
  await evaluate(`window.typeCompare("/diagram"); window.enterCommand()`);
  expect(await evaluate("window.sent.slice(-2)")).toEqual(["/learn", "/diagram"]);
  expect(await evaluate('!!document.querySelector("[data-learn-active]")')).toBe(true);
  await evaluate('window.selectText(document.querySelector(".ap-reply .ap-markdown p"))');
  await chrome.waitFor(() => '!!document.querySelector(".ap-composer [data-ask-selection]")');
  await evaluate("getSelection().removeAllRanges()");
  await chrome.waitFor(() => '!document.querySelector(".ap-composer [data-ask-selection]")');
  expect(
    await evaluate(`(() => {
      const markdown = document.querySelector(".ap-reply .ap-markdown");
      window.selectText(markdown);
      return getSelection().anchorNode === markdown && getSelection().focusNode === markdown;
    })()`),
  ).toBe(true);
  await chrome.waitFor(() => '!!document.querySelector(".ap-composer [data-ask-selection]")');
  await snap("markdown-block-selection");
  await click(".ap-composer [data-ask-selection]");
  await evaluate('window.__composerFixture.setDraft("why?")');
  await click(".ap-send");
  expect(await evaluate("window.sent.at(-1)")).toBe(
    "> Composer toolbar layout verification fixture.\n\nwhy?",
  );
  for (const example of [
    { html: "<script>bad()</script>" },
    { html: "<p>unsafe</p>", untrusted: true },
  ]) {
    await evaluate(`window.showExample(${JSON.stringify(example)})`);
    await chrome.waitFor(() => '!!document.querySelector(".ap-html-card pre")');
    expect(await evaluate('document.querySelector(".ap-html-card pre").textContent')).toBe(
      example.html,
    );
    expect(
      await evaluate('!!document.querySelector(".ap-html-card iframe,[data-html-diagram]")'),
    ).toBe(false);
  }
  await evaluate(`window.anyprojectsDesktop={rendererSandboxed:true,htmlFrameGuarded:true};
    window.showExample({html:${JSON.stringify(supported)}})`);
  await chrome.waitFor(() => '!!document.querySelector("[data-html-diagram]")?.shadowRoot');
  await snap("diagram-svg-table");
  expect(await evaluate('!!document.querySelector("[data-html-omitted],[data-html-start]")')).toBe(
    false,
  );
  for (const extra of ["<canvas></canvas>", "<style>:scope {display:none}</style>"]) {
    const partial = `<p>Original</p>${extra}`;
    await evaluate(`window.showExample({html:${JSON.stringify(partial)}})`);
    await chrome.waitFor(() => '!!document.querySelector("[data-html-start]")');
    expect(await evaluate('document.querySelector(".ap-html-card pre").textContent')).toBe(partial);
    expect(
      await evaluate('!!document.querySelector("[data-html-diagram],.ap-html-card iframe")'),
    ).toBe(false);
  }
  await evaluate(
    `window.showExample({html:'<p style="margin:0;font:20px/30px sans-serif">Sandbox text</p><script>void 0</script>'})`,
  );
  await chrome.waitFor(() => '!!document.querySelector("[data-html-start]")');
  await click("[data-html-start]");
  await chrome.waitFor(
    () => 'document.querySelector(".ap-html-card iframe")?.style.height==="120px"',
  );
  const point = await chrome.evaluate<{ x: number; y: number }>(`(async()=>{
    const frame=document.querySelector(".ap-html-card iframe");
    frame.scrollIntoView({block:"center",behavior:"instant"});
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    const rect=frame.getBoundingClientRect();
    return {x:rect.left+22,y:rect.top+22};
  })()`);

  for (const type of ["mousePressed", "mouseReleased"]) {
    await chrome.call("Input.dispatchMouseEvent", {
      type,
      ...point,
      button: "left",
      clickCount: 2,
    });
  }
  await chrome.waitFor(() => '!!document.querySelector(".ap-html-card [data-ask-selection]")');
  await click(".ap-html-card [data-ask-selection]");
  expect(await evaluate('document.querySelector("[data-composer-quote]").innerText')).toContain(
    "Sandbox",
  );
  await click("[data-composer-quote] button");
  expect(await evaluate('document.querySelector(".ap-send").disabled')).toBe(true);
}

async function assertMobileTopBars(chrome: ChromeCdpSession) {
  await chrome.setViewport(390, 844, { mobile: true });
  await chrome.evaluate(`
    window.__composerFixture.setPanels({left:false, right:true, panel:"inspector"});
    document.documentElement.style.setProperty("--safe-top", "52px");
    document.documentElement.style.setProperty("--safe-left", "24px");
    document.documentElement.style.setProperty("--safe-right", "28px");
  `);
  for (const [mode, padding] of [
    ["none", []],
    ["supervisor", [58]],
    ["stacked", [60, 6, 6]],
    ["none", []],
  ] as const) {
    const layout = await chrome.evaluate(`(() => {
      window.__composerFixture.setBars("${mode}");
      const bars = [...document.querySelectorAll(".ap-root > .ap-top-bar")];
      const bottom = bars.at(-1)?.getBoundingClientRect().bottom ?? 0;
      const workspace = document.querySelector(".ap-workspace");
      const header = selector => {
        const el = document.querySelector(selector);
        return { gap: el.getBoundingClientRect().top - bottom, padding: getComputedStyle(el).paddingTop };
      };
      return {
        bars: bars.map(bar => {
          const style = getComputedStyle(bar);
          return [style.paddingTop, style.paddingLeft, style.paddingRight];
        }),
        safeTop: getComputedStyle(workspace).getPropertyValue("--workspace-safe-top").trim(),
        chat: header(".ap-header"),
        inbox: header("#ap-right .ap-pane-head"),
      };
    })()`);
    const header = { gap: 0, padding: mode === "none" ? "52px" : "8px" };
    expect(layout, mode).toEqual({
      bars: padding.map((top) => [`${top}px`, "24px", "28px"]),
      safeTop: mode === "none" ? "52px" : "0px",
      chat: header,
      inbox: header,
    });
  }
}

describe("Composer toolbar desktop & responsive layout (real Chrome)", () => {
  it.skipIf(!chromeBin)(
    "keeps desktop toolbar on 1 single row without horizontal overflow and preserves mobile/coarse layouts",
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "composer-layout-"));
      onTestFinished(() => rm(tempDir, { recursive: true, force: true, maxRetries: 3 }));
      const screenshotDir = process.env.COMPOSER_SCREENSHOT_DIR?.trim() || null;
      if (screenshotDir) {
        mkdirSync(screenshotDir, { recursive: true });
      }

      const server = await createServer({
        configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
        root: fileURLToPath(new URL("../", import.meta.url)),
        cacheDir: join(tempDir, "vite"),
        server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
        plugins: [
          {
            name: "composer-layout-fixture",
            resolveId(id) {
              if (id === "/src/composer-layout-fixture.tsx") {
                return fileURLToPath(
                  new URL("../src/composer-layout-fixture.tsx", import.meta.url),
                );
              }
            },
            load(id) {
              if (id.endsWith("/src/composer-layout-fixture.tsx")) {
                return fixtureSource;
              }
            },
            configureServer(viteServer) {
              viteServer.middlewares.use("/composer-fixture", (_req, res) => {
                res.setHeader("Content-Type", "text/html; charset=utf-8");
                res.end(
                  '<!doctype html><html lang="ja"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="/src/composer-layout-fixture.tsx"></script></body></html>',
                );
              });
            },
          },
        ],
      });

      const chrome = new ChromeCdpSession(chromeBin ?? "", join(tempDir, "profile"));
      try {
        await server.listen();
        await server.transformRequest("/src/composer-layout-fixture.tsx");
        await server.waitForRequestsIdle();
        const url = `${server.resolvedUrls?.local[0]}composer-fixture`;
        await chrome.init(url);
        await chrome.waitFor(
          () =>
            "document.querySelector('.ap-model-trigger')?.textContent?.includes('Gemini Carbon')",
        );

        const snap = async (name: string) => {
          if (screenshotDir) {
            await chrome.captureScreenshot(join(screenshotDir, `${name}.png`));
          }
        };

        const measure = () => chrome.evaluate<LayoutMetrics>(measureScript);

        await chrome.evaluate('window.__composerFixture.setLocale("en")');
        expect(await chrome.evaluate('document.querySelector("#ap-right").hidden')).toBe(true);
        for (const [priority, tone] of [
          [1, "privileged"],
          [0, "inset"],
        ] as const) {
          expect(
            await chrome.evaluate(
              `window.setPriority(${priority});document.querySelector("[data-next-action-card]").dataset.tone`,
            ),
          ).toBe(tone);
          expect(
            await chrome.evaluate(
              'document.querySelector("[data-next-action-card] button").click();document.querySelector("#ap-right").dataset.panel',
            ),
          ).toBe("inspector");
        }
        expect(
          await chrome.evaluate(
            `[ {ctrlKey:true,metaKey:true},{shiftKey:true,metaKey:true},{altKey:true,ctrlKey:true},/Mac|iPhone|iPad|iPod/.test(navigator.platform)?{ctrlKey:true}:{metaKey:true}].every(mods=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",cancelable:true,...mods}))&&!document.querySelector("dialog[open]"))`,
          ),
        ).toBe(true);
        const paletteShortcut =
          'window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",...(/Mac|iPhone|iPad|iPod/.test(navigator.platform)?{metaKey:true}:{ctrlKey:true})}))';
        for (const [label, tab] of [
          ["Shared Context", "context"],
          ["Task Board", "tasks"],
          ["Subscriptions", "subs"],
          ["Evidence", "diff"],
        ]) {
          const open =
            tab === "context" || tab === "tasks"
              ? paletteShortcut
              : 'document.querySelector("[data-open-command-palette]").click()';
          expect(
            await chrome.evaluate(
              `${open};Array.from(document.querySelectorAll("dialog[open] button")).find(b=>b.textContent.includes("${label}")).click();document.querySelector("#ap-right").dataset.panel`,
            ),
          ).toBe(tab);
        }
        expect(
          await chrome.evaluate('document.querySelector("[data-permission-trigger]").textContent'),
        ).toContain("Project");
        expect(
          await chrome.evaluate(
            'window.__composerFixture.setDraft("/");document.querySelector("[data-command-trigger]").dataset.commandTrigger',
          ),
        ).not.toBe("/compare");
        expect(
          await chrome.evaluate(
            'window.__composerFixture.setDraft("/arena");document.querySelector("[data-command-trigger]").dataset.commandTrigger',
          ),
        ).toBe("/arena");
        expect(
          await chrome.evaluate(
            'window.__composerFixture.setDraft("/compare");document.querySelector("[data-command-trigger]").dataset.commandTrigger',
          ),
        ).toBe("/compare");
        for (const openCompare of [
          `document.querySelector('[data-command-trigger="/compare"]').click()`,
          'document.querySelector("[data-open-command-palette]").click();Array.from(document.querySelectorAll("dialog[open] button")).find(b=>b.textContent.includes("Compare")).click()',
        ]) {
          await chrome.evaluate(openCompare);
          await chrome.waitFor(
            () =>
              'document.querySelector("dialog[open]")?.textContent.includes("Compare approaches")',
          );
          await chrome.evaluate(
            `document.querySelector('dialog[open] [aria-label="Close dialog"]').click()`,
          );
        }
        expect
          .soft(
            await chrome.evaluate(
              'window.setPriority(-1);document.querySelector("[data-next-action-card] button").click();document.querySelector("#ap-right").dataset.panel',
            ),
          )
          .toBe("tasks");
        await chrome.evaluate(
          'window.setPriority(0);window.setDuplicate(true);window.typeCompare=(value="/compare")=>{const field=document.querySelector(".ap-composer textarea");field.value=value;field.dispatchEvent(new Event("input",{bubbles:true}))};window.typeCompare()',
        );
        await chrome.waitFor(() => 'document.querySelector("[data-command-trigger]")!==null');
        expect
          .soft(
            await chrome.evaluate(
              `Array.from(document.querySelectorAll('[data-command-trigger="/compare" i]'), el=>el.dataset.commandTrigger)`,
            ),
          )
          .toEqual(["/compare"]);
        for (const prompt of ["", "build a parser"]) {
          for (const submit of [
            'document.querySelector(".ap-send").click()',
            'document.querySelector(".ap-composer textarea").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))',
          ]) {
            await chrome.evaluate(
              `window.typeCompare(${JSON.stringify(`/compare ${prompt}`.trim())});${submit};new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`,
            );
            expect
              .soft(
                await chrome.evaluate(
                  'document.querySelector("dialog[open] [name=comparison-prompt]")?.value ?? null',
                ),
              )
              .toBe(prompt);
            expect.soft(await chrome.evaluate("window.sent")).toEqual([]);
            expect
              .soft(
                await chrome.evaluate(
                  'document.querySelector("dialog[open]")?.textContent.includes("Compare approaches")??false',
                ),
              )
              .toBe(true);
            await chrome.evaluate(
              `document.querySelector('dialog[open] [aria-label="Close dialog"]')?.click();window.sent=[]`,
            );
          }
        }
        for (const lang of ["ja", "en"] as const) {
          await chrome.evaluate(`window.__composerFixture.setLocale(${JSON.stringify(lang)})`);

          // 1. 1280x800 fine pointer: left sidebar open, right inspector closed
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: true, right: false }); window.__composerFixture.setModel("gemini-carbon"); window.__composerFixture.setDraft(""); window.__composerFixture.setEffort(null);`,
          );
          await chrome.setViewport(1280, 800, { mobile: false });
          const desktopWide = await measure();
          assertSingleRowDesktop(desktopWide, `1280x800-${lang}-wide`);
          expect(desktopWide.modelTriggerText).toContain("Gemini Carbon");
          await snap(`1280x800-${lang}-wide`);

          // 1b. 1280x800 wide with /btw + interactive permission select check
          await chrome.evaluate(`window.__composerFixture.setDraft("/btw wide check");`);
          await chrome.evaluate(
            "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
          );
          const desktopWideBtw = await measure();
          expect(desktopWideBtw.configVisible).toBe(false);
          assertSingleRowDesktop(desktopWideBtw, `1280x800-${lang}-wide-btw`);
          const changedMode = await chrome.evaluate<string>(`(() => {
            const sel = document.querySelector(".ap-permission-mode");
            sel.value = "standard";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
            const next = document.querySelector(".ap-permission-icon")?.getAttribute("data-mode") ?? "";
            sel.value = "auto_trusted";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
            return next;
          })()`);
          expect(changedMode).toBe("standard");

          // 1c. Wide container (>= 800px) with max-length model name + /ar + xhigh + Stop + Send
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: true, right: false }); window.__composerFixture.setModel("gemini-carbon-ultra-max-length"); window.__composerFixture.setEffort("xhigh"); window.__composerFixture.setDraft("/ar");`,
          );
          await chrome.setViewport(1280, 800, { mobile: false });
          const desktopMaxWide = await measure();
          expect(desktopMaxWide.configVisible).toBe(false);
          assertSingleRowDesktop(desktopMaxWide, `1280x800-${lang}-max-model-ar`);
          await snap(`1280x800-${lang}-max-model-ar`);

          // 1d. 820px main width (>= 800px lower edge) with max-length model name + /ar + xhigh + Stop + Send
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: false, right: false });`,
          );
          await chrome.setViewport(820, 800, { mobile: false });
          const main820Max = await measure();
          expect(main820Max.mainWidth).toBeGreaterThanOrEqual(800);
          expect(main820Max.configVisible).toBe(false);
          assertSingleRowDesktop(main820Max, `820x800-${lang}-max-model-ar`);
          await snap(`820x800-${lang}-max-model-ar`);

          await chrome.evaluate(`window.__composerFixture.setModel("gemini-carbon");`);

          // 2. 1280x800 fine pointer: both sidebars open + /btw + Extra high effort
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: true, right: true, panel: "context" }); window.__composerFixture.setDraft("/btw check toolbar"); window.__composerFixture.setEffort("xhigh");`,
          );
          await chrome.setViewport(1280, 800, { mobile: false });
          const desktopBoth = await measure();
          assertSingleRowDesktop(desktopBoth, `1280x800-${lang}-both-btw`);
          await snap(`1280x800-${lang}-both-btw`);

          // 3. 1060x800 fine pointer: BOTH #ap-left and #ap-right open (~420px main)
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: true, right: true, panel: "context" }); window.__composerFixture.setDraft("/btw check narrow"); window.__composerFixture.setEffort(null);`,
          );
          await chrome.setViewport(1060, 800, { mobile: false });
          const narrowBoth = await measure();
          expect(narrowBoth.mainWidth).toBeLessThanOrEqual(430);
          assertSingleRowDesktop(narrowBoth, `1060x800-${lang}-both-context`);
          await snap(`1060x800-${lang}-both-context`);

          // 3b. 1060x800 fine pointer: BOTH sidebars open with wider diff panel (~403px main) + xhigh effort
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: true, right: true, panel: "diff" }); window.__composerFixture.setEffort("xhigh");`,
          );
          await chrome.setViewport(1060, 800, { mobile: false });
          const narrowDiff = await measure();
          expect(narrowDiff.mainWidth).toBeLessThanOrEqual(415);
          assertSingleRowDesktop(narrowDiff, `1060x800-${lang}-both-diff`);
          await snap(`1060x800-${lang}-both-diff`);

          // 4. 800x800 fine pointer
          await chrome.evaluate(
            `window.__composerFixture.setPanels({ left: false, right: false }); window.__composerFixture.setDraft(""); window.__composerFixture.setEffort(null);`,
          );
          await chrome.setViewport(800, 800, { mobile: false });
          const midFine = await measure();
          assertSingleRowDesktop(midFine, `800x800-${lang}-fine`);
          await snap(`800x800-${lang}-fine`);

          // 5. 800x800 coarse pointer (touch tablet): permission chip
          await chrome.setViewport(800, 800, { mobile: true });
          const midCoarse = await measure();
          expect(midCoarse.coarsePointer).toBe(true);
          expect(midCoarse.permissionFieldVisible).toBe(true);
          expect(midCoarse.controlsScrollWidth).toBeLessThanOrEqual(midCoarse.controlsClientWidth);
          await snap(`800x800-${lang}-coarse`);

          // 6. 390x844 mobile collapsed (data-settings="false") and expanded (data-settings="true")
          // Verify with long model name + long permission mode ("auto_worktree") + Stop button visible
          await chrome.evaluate(
            `window.__composerFixture.setModel("gemini-carbon-ultra-max-length"); window.__composerFixture.setPermissionMode("auto_worktree");`,
          );
          await chrome.setViewport(390, 844, { mobile: true });
          const mobileCollapsed = await measure();
          expect(mobileCollapsed.settingsOpen).toBe("false");
          expect(mobileCollapsed.permissionFieldVisible).toBe(true);
          expect(mobileCollapsed.stopVisible).toBe(true);
          expect(mobileCollapsed.compareVisible).toBe(false);
          expect(mobileCollapsed.effortVisible).toBe(false);
          expect(mobileCollapsed.controlsScrollWidth).toBeLessThanOrEqual(
            mobileCollapsed.controlsClientWidth,
          );
          expect(
            mobileCollapsed.permissionBadgeRight,
            `390x844-${lang}: permission badge overflowed trigger button`,
          ).toBeLessThanOrEqual(mobileCollapsed.permissionTriggerRight + 0.5);
          expect(
            mobileCollapsed.permissionBadgeLeft,
            `390x844-${lang}: permission badge overflowed trigger left edge`,
          ).toBeGreaterThanOrEqual(mobileCollapsed.permissionTriggerLeft - 0.5);
          const sortedMobileItems = [...mobileCollapsed.visibleRowItems].sort(
            (a, b) => a.left - b.left,
          );
          for (let i = 0; i + 1 < sortedMobileItems.length; i++) {
            const current = sortedMobileItems[i];
            const next = sortedMobileItems[i + 1];
            if (current && next && Math.abs(current.centerY - next.centerY) <= 8) {
              expect(
                current.right,
                `390x844-${lang}: ${current.selector} overlapped ${next.selector}`,
              ).toBeLessThanOrEqual(next.left + 0.5);
            }
          }
          await snap(`390x844-${lang}-collapsed`);

          await chrome.evaluate(
            `document.querySelector("[data-permission-trigger]")?.click(); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`,
          );
          const mobileExpanded = await measure();
          expect(mobileExpanded.settingsOpen).toBe("true");
          expect(mobileExpanded.permissionFieldVisible).toBe(true);
          expect(mobileExpanded.compareVisible).toBe(false);
          expect(mobileExpanded.effortVisible).toBe(false);
          expect(mobileExpanded.permissionModeOpacity).toBe("1");
          expect(mobileExpanded.permissionModePosition).toBe("relative");
          expect(mobileExpanded.permissionModeHeight).toBeGreaterThanOrEqual(44);
          expect(mobileExpanded.controlsScrollWidth).toBeLessThanOrEqual(
            mobileExpanded.controlsClientWidth,
          );
          await snap(`390x844-${lang}-expanded`);

          // Close the permission dialog and restore default permission mode for the next locale iteration
          await chrome.evaluate(
            `document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel")); window.__composerFixture.setPermissionMode("auto_trusted"); window.__composerFixture.setModel("gemini-carbon"); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`,
          );
        }
        await chrome.setViewport(1280, 800);
        await chrome.evaluate('window.__composerFixture.setLocale("ja");window.showRequests()');
        expect(
          await chrome.evaluate(
            'document.querySelector("[data-request-id=r2] [data-request-status]").innerText',
          ),
        ).toContain("あなた待ち");
        const click = (selector: string) =>
          chrome.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const rows = () =>
          chrome.evaluate(
            '[...document.querySelectorAll("[data-request-id]")].map(el=>el.dataset.requestId)',
          );
        expect(await rows()).toEqual(["r2", "r1", "r0"]);
        expect(
          await chrome.evaluate('document.querySelector("[data-request-all]").textContent'),
        ).toContain("すべて表示");
        const blocked =
          "まだ閉じられません。確認が必要な項目：稼働中の Worker · その他の未完了項目";
        expect(
          await chrome.evaluate(
            'document.querySelector("[data-request-id=r1] [data-request-toggle]").title',
          ),
        ).toBe(blocked);
        const prUrl = () =>
          chrome.evaluate('document.querySelector("[data-request-id=r0] a")?.href ?? null');
        // #7、#8 の順で登録し、#8 の終了後も waits には両方の履歴が残る。
        expect(await prUrl()).toBeNull();
        await chrome.evaluate('window.setWatchBlockers(["pr_watch:s7:run7"])');
        expect(await prUrl()).toBe("https://github.com/test/app/pull/7");
        await chrome.evaluate('window.setWatchBlockers(["pr_watch:s7:replaced"])');
        expect(await prUrl()).toBeNull();
        await chrome.evaluate("window.setWatchBlockers([])");
        expect(await prUrl()).toBeNull();
        await chrome.evaluate('window.setWatchBlockers(["pr_watch:s8:run8"])');
        expect(await prUrl()).toBe("https://github.com/test/app/pull/8");
        await snap("requests-desktop");
        await chrome.evaluate(
          'window.__composerFixture.setPanels({left:true,right:true,panel:"diff"})',
        );
        await chrome.setViewport(1060, 800);
        await chrome.waitFor(() => '!!document.querySelector("[data-request-reply] svg")');
        expect(
          await chrome.evaluate(
            '[...document.querySelectorAll("[data-request-id]")].every(row=>row.scrollWidth<=row.clientWidth)',
          ),
        ).toBe(true);
        await snap("requests-narrow");
        await chrome.evaluate("window.__composerFixture.setPanels({left:false,right:false})");
        await chrome.setViewport(1280, 800);
        await click("[data-request-all]");
        expect(
          await chrome.evaluate(
            'document.querySelectorAll("dialog[open] [data-request-id]").length',
          ),
        ).toBe(5);
        expect(
          await chrome.evaluate(
            'document.querySelector("dialog[open] [data-request-id=r1] .ap-help").textContent',
          ),
        ).toBe(blocked);
        await click("dialog [data-request-id=r2] [data-request-reply]");
        expect(await chrome.evaluate('!!document.querySelector("[data-request-target]")')).toBe(
          true,
        );
        await click("[data-request-target]");
        expect(await chrome.evaluate('!!document.querySelector("[data-request-target]")')).toBe(
          false,
        );
        await click("[data-request-id=r2] [data-request-reply]");
        await chrome.evaluate(
          'window.__composerFixture.setDraft("details");document.querySelector(".ap-composer textarea").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))',
        );
        expect(
          await chrome.evaluate(
            '[window.target,!!document.querySelector("[data-request-target]")]',
          ),
        ).toEqual(["r2", false]);
        await click("[data-request-id=r2] [data-request-toggle]");
        expect(await rows()).toEqual(["r1", "r0"]);
        expect(
          await chrome.evaluate('document.querySelector("[data-request-closed]").textContent'),
        ).toBe("完了済み (3)");
        await chrome.evaluate("window.resumeWorker(true)");
        const progress = () =>
          chrome.evaluate('document.querySelector(".ap-work")?.textContent ?? ""');
        expect(await progress()).toContain("Resumed worker");
        await snap("requests-resumed");
        await click("[data-request-closed]");
        expect(await rows()).toEqual(["r1", "r0", "r2", "r3", "r4"]);
        await click("[data-request-dialog] [data-request-id=r2] [data-request-toggle]");
        expect(await rows()).toEqual(["r2", "r1", "r0"]);
        expect(await progress()).not.toContain("Resumed worker");
        await chrome.evaluate("window.resumeWorker(false)");
        await click("[data-request-closed]");
        expect(
          await chrome.evaluate(
            'document.querySelectorAll("dialog[open] [data-request-id]").length',
          ),
        ).toBe(2);
        await click("dialog footer button");
        await click("[data-request-jump=origin]");
        await chrome.waitFor(() => 'document.activeElement.dataset.messageId==="origin"');
        expect(
          await chrome.evaluate(
            '!!document.querySelector("[data-message-id=origin] [data-request-status]")',
          ),
        ).toBe(true);
        await chrome.setViewport(390, 844, { mobile: true });
        await chrome.waitFor(() => '!!document.querySelector("[data-request-summary]")');
        expect(
          await chrome.evaluate(
            'document.querySelector("[data-request-summary]").getBoundingClientRect().height',
          ),
        ).toBeGreaterThanOrEqual(44);
        const overflow = (selector: string) =>
          chrome.evaluate(
            `((el)=>el.scrollWidth-el.clientWidth)(document.querySelector(${JSON.stringify(selector)}))`,
          );
        expect(await overflow("[data-request-strip]")).toBe(0);
        expect(await overflow("html")).toBe(0);
        expect(await overflow("[data-message-id=origin]")).toBe(0);
        expect(
          await chrome.evaluate('document.querySelector("[data-request-summary]").textContent'),
        ).toBe("依頼 · あなた待ち 1 · 進行中 1 · 待機中 1");
        await snap("requests-mobile");
        await click("[data-request-summary]");
        await chrome.waitFor(() => '!!document.querySelector("dialog[open][data-sheet=true]")');
        expect(await overflow("dialog[open]")).toBe(0);
        await chrome.evaluate(
          'Promise.all(document.querySelector("dialog").getAnimations().map(a=>a.finished)).then(()=>true)',
        );
        await snap("requests-sheet");
        await click("dialog [data-request-id=r1] [data-request-reply]");
        expect(await chrome.evaluate('!!document.querySelector("[data-request-target]")')).toBe(
          true,
        );
        await click("[data-request-target]");
        const expectNoStrip = async () => {
          expect(
            await chrome.evaluate(
              'document.querySelectorAll("[data-request-strip], [data-request-summary], [data-request-all], [data-request-closed]").length',
            ),
          ).toBe(0);
        };
        const openHistory = async (label: string) => {
          await chrome.evaluate(paletteShortcut);
          await chrome.evaluate(
            `Array.from(document.querySelectorAll("dialog[open] button")).find(b=>b.textContent===${JSON.stringify(label)}).click()`,
          );
          await chrome.waitFor(() => '!!document.querySelector("[data-request-dialog][open]")');
          expect(await chrome.evaluate("window.currentRole()")).toBe("coordinator");
          expect(await rows()).toEqual(["r3", "r4"]);
        };
        await chrome.evaluate("window.onlyClosed()");
        await expectNoStrip();
        await snap("requests-empty-mobile");
        await chrome.evaluate('window.enterThread("worker")');
        await openHistory("完了済みの依頼 (2)");
        await click("[data-request-dialog] [data-request-id=r3] [data-request-reply]");
        await expectNoStrip();
        expect(
          await chrome.evaluate('document.querySelector("[data-request-target]").textContent'),
        ).toContain("返信先: Request 3");
        expect(await overflow("html")).toBe(0);
        await snap("requests-target-mobile");
        await click("[data-request-target]");
        await chrome.setViewport(1280, 800);
        await chrome.waitFor(() => "window.innerWidth===1280");
        await expectNoStrip();
        expect(await chrome.evaluate('!!document.querySelector("[data-request-target]")')).toBe(
          false,
        );
        await snap("requests-empty-desktop");
        await chrome.evaluate('window.__composerFixture.setLocale("en")');
        for (const [role, id] of [
          ["chat", "origin"],
          ["worker", "msg-1"],
        ]) {
          await chrome.evaluate(`window.enterThread("${role}")`);
          await openHistory("Completed requests (2)");
          await click(`[data-request-dialog] [data-request-id=r3] [data-request-jump="${id}"]`);
          await chrome.waitFor(() => `document.activeElement.dataset.messageId==="${id}"`);
        }
        await openHistory("Completed requests (2)");
        await chrome.evaluate(
          'Promise.all(document.querySelector("[data-request-dialog]").getAnimations().map(a=>a.finished)).then(()=>true)',
        );
        await snap("requests-completed");
        await click("[data-request-dialog] [data-request-id=r3] [data-request-toggle]");
        expect(await rows()).toEqual(["r3"]);
        await click("[data-request-closed]");
        await click("[data-request-dialog] [data-request-id=r4] [data-request-toggle]");
        expect(await rows()).toEqual(["r3", "r4"]);
        await chrome.evaluate(paletteShortcut);
        expect(
          await chrome.evaluate('document.querySelector("dialog[open]").innerText'),
        ).not.toContain("Completed requests");
        await chrome.evaluate(
          'document.querySelector("dialog[open]").dispatchEvent(new Event("cancel"))',
        );
        await chrome.evaluate("window.showRequests()");
        await click("[data-request-closed]");
        await click("[data-request-dialog] [data-request-id=r3] [data-request-toggle]");
        expect(await rows()).toEqual(["r2", "r3", "r1"]);
        expect(
          await chrome.evaluate('document.querySelector("[data-request-all]").textContent'),
        ).toContain("1 more");
        await chrome.evaluate(
          "window.showRequests();window.__composerFixture.setLocale('ja');window.showSubs()",
        );
        await snap("requests-subscriptions");
        await click("[data-prune-stopped-watches]");
        expect(await chrome.evaluate("window.removed")).toEqual([
          ["sub0", true],
          ["sub1", true],
        ]);
        expect(
          await chrome.evaluate('!!document.querySelector("[data-prune-stopped-watches]")'),
        ).toBe(false);
        await chrome.waitFor(
          () => 'document.querySelectorAll("[data-subscription-id]").length===3',
        );
        await assertMobileTopBars(chrome);
        await assertLearning(chrome, snap);
      } finally {
        await chrome.close();
        await server.close();
      }
    },
    60_000,
  );
});
