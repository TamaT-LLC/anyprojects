// リポジトリ直下で Web をビルド後、node apps/web/test/interactive-surface.chrome.mjs で実行。
// 一時プロファイルと pipe を使用。テスト用のフレームはブラウザ内だけで応答する。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { startHarnessServer } from "../../../verification/bombadil/harness-server.mjs";

function fixture() {
  if (window !== top) return;
  if (location.hash === "#desktop")
    window.anyprojectsDesktop = { rendererSandboxed: true, htmlFrameGuarded: true };
  const html = `<style>body{margin:24px;font:16px system-ui;color:#232b35}input,button{display:block;padding:10px;margin:12px 0;border:1px solid #bbc1ce;border-radius:6px;font:inherit}button{color:white;background:#225793}</style>
 <label>候補名<input id="field" oninput="anyprojects.draft({name:this.value})"></label>
 <button onclick="for(let i=1;i<=60;i++)anyprojects.draft({name:field.value,amount:i});anyprojects.requestSubmit()">内容を確認</button>
 <button onclick="anyprojects.draft({name:field.value,amount:NaN});anyprojects.requestSubmit()">不正な数値</button>
 <button onclick="for(let i=61;i<=120;i++)anyprojects.draft({name:field.value,amount:i})">数量を更新</button>
 <script>addEventListener("anyprojects:state",e=>field.value=e.detail.values.name??"")</script>`;
  const recipes = location.hash === "#recipes";
  const projectId = recipes ? "operations" : "@chats",
    threadId = "example";
  const thread = {
    id: threadId,
    projectId,
    title: "候補を選ぶ",
    role: recipes ? "coordinator" : "chat",
    origin: "primary",
    status: "idle",
    preferredEngine: "codex",
    pendingPermissionCount: 0,
    conflictCount: 0,
    conflictThreadIds: [],
    parentThreadId: null,
    arenaGroupId: null,
    remindAt: null,
    preferredEffort: null,
    preferredModel: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    updatedAt: Date.now(),
    createdAt: Date.now(),
    revision: 1,
  };
  const artifact = {
    kind: "interactive",
    id: "demo",
    threadId,
    projectId,
    turnId: "turn",
    title: "候補の確認",
    ordinal: 2,
    sha256: "0".repeat(64),
    byteLength: new TextEncoder().encode(html).length,
    untrusted: recipes,
    createdAt: Date.now(),
    surfaceId: "plan",
    revision: 1,
  };
  const state = {
    projectId,
    projects: recipes
      ? {
          operations: {
            id: projectId,
            name: "Operations",
            defaultCoordinatorEngine: "codex",
            defaultWorkerEngine: "codex",
            createdAt: 1,
            updatedAt: 1,
          },
        }
      : {},
    threads: { [threadId]: thread },
    threadSummaries: { [threadId]: thread },
    turns: {},
    items: { demo: artifact },
    timeline: { [threadId]: ["demo"] },
    permissions: {},
    repositories: {},
  };
  const schema = {
    type: "object",
    properties: {
      name: { type: "string", title: "候補名", minLength: 1 },
      amount: { type: "number", title: "数量" },
    },
    required: ["name"],
  };
  let draft = { values: {}, baseRevision: 1, draftVersion: 0 };
  let seq = 1;
  window.draftReads = 0;
  window.commands = [];
  window.WebSocket = class {
    readyState = 1;
    constructor() {
      queueMicrotask(() => this.onopen?.({}));
    }
    send(raw) {
      const f = JSON.parse(raw);
      const reply = (m) =>
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ requestId: f.requestId, ...m }) }),
        );
      if (f.t === "subscribe") {
        if (recipes && f.projectId !== projectId) {
          reply({
            t: "snapshot",
            epoch: "test",
            seq,
            state: {
              ...state,
              projectId: "@chats",
              threads: {},
              items: {},
              timeline: {},
              threadSummaries: {
                [threadId]: {
                  ...thread,
                  pendingInteractiveCount: 1,
                  pendingInteractive: [artifact],
                },
              },
            },
          });
          return;
        }
        reply({ t: "snapshot", epoch: "test", seq, state });
        window.setTrust = (trustLevel) => {
          const id = `turn-${++seq}`;
          state.turns = { [id]: { id, threadId, projectId, trustLevel, status: "completed" } };
          reply({ t: "snapshot", epoch: "test", seq, state });
        };
      }
      if (f.t === "requestSurfaceDraft") window.draftReads++;
      if (f.t === "requestHtmlArtifact")
        reply({ t: "htmlArtifact", ok: true, artifact: state.items[f.artifactId], html, schema });
      if (f.t === "saveSurfaceDraft" && window.nextRevision) {
        window.lastSave = f.values;
        state.items.next = { ...artifact, id: "next", revision: 2, ordinal: 3 };
        state.timeline[threadId] = ["demo", "next"];
        draft = { baseRevision: 2, draftVersion: draft.draftVersion + 1, values: { name: "New" } };
        reply({ t: "snapshot", epoch: "test", seq: ++seq, state });
        reply({ t: "surfaceDraft", ok: false, code: "CONFLICT", draft });
        return;
      }
      if (f.t === "saveSurfaceDraft")
        draft = { ...draft, values: f.values, draftVersion: draft.draftVersion + 1 };
      if (f.t === "requestSurfaceDraft" || f.t === "saveSurfaceDraft")
        reply({ t: "surfaceDraft", ok: true, draft });
      if (f.t === "command") {
        window.commands.push(f.payload);
        reply({ t: "command.ack", commandId: f.commandId, seq: ++seq, ok: true });
      }
    }
    close() {
      this.readyState = 3;
    }
  };
}

const harness = await startHarnessServer();
const profile = mkdtempSync(join(tmpdir(), "ap-surface-"));
const chrome = spawn(
  process.env.CHROME_PATH ??
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "google-chrome"),
  [
    "--headless",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--disable-background-networking",
    `--user-data-dir=${profile}`,
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
);
const pending = new Map();
let buffer = "",
  id = 0;
chrome.stdio[4].setEncoding("utf8").on("data", (chunk) => {
  const packets = (buffer + chunk).split("\0");
  buffer = packets.pop();
  for (const packet of packets) {
    const m = JSON.parse(packet);
    if (m.id) pending.get(m.id)?.(m);
    if (m.method === "Runtime.exceptionThrown")
      console.error(m.params.exceptionDetails.exception?.description);
  }
});
function rpc(method, params = {}, sessionId) {
  const key = ++id;
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(10000);
    deadline.addEventListener(
      "abort",
      () => {
        if (pending.delete(key)) reject(new Error(method));
      },
      { once: true },
    );
    pending.set(key, (m) => {
      pending.delete(key);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    });
    chrome.stdio[3].write(`${JSON.stringify({ method, params, id: key, sessionId })}\0`);
  });
}
try {
  const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, p) => rpc(method, p, sessionId);
  await call("Runtime.enable");
  await call("Page.enable");
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `(${fixture.toString()})()` });
  const evaluate = async (expression) => {
    const res = await call("Runtime.evaluate", { expression, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception.description);
    return res.result.value;
  };
  const screenshot = async (name) => {
    if (!process.env.SURFACE_SCREENSHOTS) return;
    const { data } = await call("Page.captureScreenshot");
    writeFileSync(
      join(process.env.SURFACE_SCREENSHOTS, `${name}.png`),
      Buffer.from(data, "base64"),
    );
  };
  const wait = async (expr) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await evaluate(expr)) return;
      await scheduler.wait(75);
    }
    await screenshot("failure");
    throw new Error(`${expr} / ${await evaluate("document.body.innerText.slice(0,900)")}`);
  };
  const resize = (width) =>
    call("Emulation.setDeviceMetricsOverride", {
      width,
      height: 830,
      deviceScaleFactor: 1,
      mobile: false,
    });
  const click = async (selector, dx, dy, settle = true) => {
    const { x, y } = await evaluate(
      `(()=>{const el=document.querySelector('${selector}');el.scrollIntoView({block:'center'});const b=el.getBoundingClientRect();return {x:b.x+(${dx}??b.width/2),y:b.y+(${dy}??b.height/2)}})()`,
    );
    for (const type of ["mousePressed", "mouseReleased"])
      await call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    if (settle) await scheduler.wait(100);
  };
  await resize(1440);
  for (const mode of ["browser", "desktop"]) {
    await call("Page.navigate", { url: `${harness.origin}/?mode=${mode}#${mode}` });
    await wait("!!document.querySelector('[data-thread-id=example]')");
    if (!(await evaluate("!!document.querySelector('[data-open-surface]')")))
      await click("button[data-thread-id=example]");
    await wait("!!document.querySelector('[data-open-surface]')");
    if (!(await evaluate("!!document.querySelector('[data-locate-surface=demo]')")))
      await click("[data-open-inbox]");
    await wait("!!document.querySelector('[data-locate-surface=demo]')");
    assert.equal(
      await evaluate("document.querySelectorAll('[data-interactive-inbox] iframe').length"),
      0,
    );
    await screenshot("inbox");
    await click("[data-locate-surface=demo]");
    await wait("document.activeElement?.dataset.htmlArtifactId==='demo'");
    await click("[data-open-surface]");
    await wait("!!document.querySelector('.ap-surface-pane pre')");
    assert.equal(await evaluate("document.querySelectorAll('.ap-surface-pane iframe').length"), 0);
    assert.equal(await evaluate("document.querySelector('[data-surface-review]').disabled"), true);
    if (mode === "browser") {
      assert.equal(await evaluate("!!document.querySelector('[data-surface-start]')"), false);
      await screenshot("source");
    }
  }
  const selector = ".ap-surface-pane iframe";
  await click("[data-surface-start]");
  await wait(`!!document.querySelector('${selector}')`);
  await evaluate(
    `window.frameEl=document.querySelector('${selector}');window.frameWin=frameEl.contentWindow;true`,
  );
  await click(selector, 80, 79);
  await call("Input.insertText", { text: "Horizon" });
  await scheduler.wait(480);
  await wait("!document.querySelector('[data-surface-review]').disabled");
  await screenshot("wide");
  for (const width of [460, 1440]) {
    await resize(width);
    await scheduler.wait(180);
    assert.equal(
      await evaluate(
        `document.querySelector('${selector}')===frameEl && frameEl.contentWindow===frameWin`,
      ),
      true,
    );
    assert.equal(
      await evaluate(
        "getComputedStyle(document.querySelector('.ap-surface-pane')).position==='fixed'",
      ),
      width === 460,
    );
    assert.equal(await evaluate("document.querySelectorAll('aside').length"), 2);
    if (width === 460) await screenshot("compact");
  }
  await click(selector, 75, 190);
  await wait("document.querySelector('.ap-surface-pane').innerText.includes('不正な入力')");
  assert.equal(await evaluate("document.querySelector('[data-surface-review]').disabled"), true);
  assert.equal(await evaluate("!!document.querySelector('[data-surface-submit]')"), false);
  assert.equal(await evaluate("commands.length"), 0);
  await screenshot("invalid");
  await click("[data-surface-start]");
  await wait("!!document.querySelector('.ap-surface-pane pre')");
  await click("[data-surface-start]");
  await wait("!document.querySelector('[data-surface-review]').disabled");
  await click("[data-surface-review]");
  await wait("!!document.querySelector('[data-surface-submit]')");
  assert.match(await evaluate("document.querySelector('dialog[open]').innerText"), /Horizon/);
  await click("dialog[open] footer button:first-child");

  // 連続入力直後に閉じ、同じ操作画面を開き直したときにも末尾が残る。
  await click(selector, 75, 245, false);
  await evaluate("document.querySelector('.ap-surface-pane header button').click()");
  await wait("!document.querySelector('.ap-surface-pane')");
  await click("[data-open-surface]");
  await click("[data-surface-start]");
  await click("[data-surface-review]");
  await wait("!!document.querySelector('[data-surface-submit]')");
  assert.match(
    await evaluate("document.querySelector('dialog[open]').innerText"),
    /Horizon[\s\S]*120/,
  );
  await screenshot("reopened");
  await click("dialog[open] footer button:first-child");

  const reads = await evaluate("draftReads");
  await evaluate("setTrust('untrusted')");
  await wait("!!document.querySelector('.ap-surface-pane pre')");
  await click("[data-surface-start]");
  await wait(`document.querySelector('${selector}')?.inert`);
  assert.equal(await evaluate("draftReads"), reads);
  await evaluate("setTrust('trusted')");
  await wait(`draftReads===${reads + 1} && !!document.querySelector('.ap-surface-pane pre')`);
  assert.equal(await evaluate(`!!document.querySelector('${selector}')`), false);
  await click("[data-surface-start]");
  await wait("!document.querySelector('[data-surface-review]').disabled");
  assert.equal(await evaluate(`document.querySelector('${selector}').inert`), false);
  assert.equal(await evaluate("commands.length"), 0);
  await screenshot("trusted");
  await click(selector, 75, 135);
  await wait("!!document.querySelector('[data-surface-submit]')");
  assert.match(
    await evaluate("document.querySelector('dialog[open]').innerText"),
    /候補名[\s\S]*Horizon[\s\S]*数量[\s\S]*60/,
  );
  assert.equal(await evaluate("commands.length"), 0);
  await screenshot("confirmation");
  await click("[data-surface-submit]");
  assert.deepEqual(await evaluate("commands.map(c=>c.surfaceSubmission)"), [
    { surfaceId: "plan", revision: 1, values: { name: "Horizon", amount: 60 } },
  ]);
  await click(selector, 75, 135);
  assert.equal(await evaluate("!!document.querySelector('[data-surface-submit]')"), false);
  await click("[data-surface-review]");
  await wait("!!document.querySelector('[data-surface-submit]')");
  await click("dialog[open] footer button:first-child");
  assert.equal(await evaluate("commands.length"), 1);
  for (const hidden of [true, false]) {
    await evaluate(
      `Object.defineProperty(document,"hidden",{value:${hidden},configurable:true});document.dispatchEvent(new Event("visibilitychange"))`,
    );
    await wait(
      "!!document.querySelector('.ap-surface-pane pre') || !document.querySelector('.ap-surface-pane iframe')",
    );
    if (!hidden) await wait("!!document.querySelector('.ap-surface-pane pre')");
    assert.equal(await evaluate(`!!document.querySelector('${selector}')`), false);
  }
  await click("[data-surface-start]");
  await wait(`!!document.querySelector('${selector}')`);
  await evaluate(`document.querySelector('${selector}').dispatchEvent(new Event('load'))`);
  await wait("!!document.querySelector('.ap-surface-pane pre')");
  assert.equal(await evaluate("commands.length"), 1);
  await click(".ap-surface-pane header button");
  await click("[data-open-surface]");
  await click("[data-surface-start]");
  await wait(`!!document.querySelector('${selector}')`);
  await evaluate("window.nextRevision=true");
  await click(selector, 75, 245, false);
  await click("[data-surface-start]");
  await wait("!!document.querySelector('.ap-surface-pane pre')");
  await wait("window.lastSave?.amount===120");
  await wait("!!document.querySelector('[data-discard-surface-draft]')");
  await click(".ap-surface-pane header button");
  await click("[data-interactive=next] [data-open-surface]");
  await wait("!!document.querySelector('[data-surface-pane=next] [data-discard-surface-draft]')");
  await screenshot("conflict");
  await click("[data-discard-surface-draft]");
  assert.equal(await evaluate("!!document.querySelector('[data-discard-surface-draft]')"), false);
  assert.equal(await evaluate("commands.length"), 1);
  await call("Page.navigate", { url: `${harness.origin}/?mode=recipes#recipes` });
  await wait("!!document.querySelector('[data-project-node=operations] button[title=Operations]')");
  await click("[data-project-node=operations] .ap-permission-button");
  await wait(
    "!!document.querySelector('main[data-thread-id=example] [data-html-artifact-id=demo]')",
  );
  await click("[data-project-node=operations] .ap-project-menu");
  await wait("!!document.querySelector('[role=menu] .ap-library-delete')");
  assert.deepEqual(
    await evaluate(
      "Array.from(document.querySelectorAll('[role=menu] [role=menuitem]'),button=>button.disabled)",
    ),
    [false, false, false],
  );
  await evaluate("document.querySelector('dialog[data-library-menu]').requestClose()");
  await wait("!document.querySelector('[role=menu] .ap-library-delete')");
  await wait("!!document.querySelector('.ap-subscriptions button')");
  await click(".ap-subscriptions button");
  await wait("document.querySelectorAll('[data-cron-recipe]').length===4");
  for (const [index, schedule, tool] of [
    [2, "0 9 * * 1-5", "list_workers"],
    [3, "0 10 * * 1", "propose_routing_update"],
  ]) {
    await evaluate(`document.querySelectorAll('[data-cron-recipe]')[${index}].click()`);
    await wait(`document.querySelector('#ap-right form textarea')?.value.includes('${tool}')`);
    assert.equal(
      await evaluate("document.querySelector('[data-cron-valid]').previousElementSibling.value"),
      schedule,
    );
    assert.equal(await evaluate("commands.length"), 0);
    await screenshot(`recipe-${index}`);
  }
  console.log(
    "Chrome でソース限定、クリック起動、入力、同一 iframe と contentWindow、不正入力の阻止と再起動、閉じる直前の入力の復元、信頼回復後の明示起動、親確認、明示送信 1 回、背景化・再読み込み時の停止、停止直前の最終値、新版からの競合破棄を確認",
  );
} finally {
  const exit = once(chrome, "exit");
  await rpc("Browser.close").catch(() => {});
  await exit;
  await harness.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
