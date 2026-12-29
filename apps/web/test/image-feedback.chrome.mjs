// リポジトリ直下で Web をビルド後、node apps/web/test/image-feedback.chrome.mjs で実行。
// 一時プロファイルと pipe を使い、実際のエージェントは起動しない。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { startHarnessServer } from "../../../verification/bombadil/harness-server.mjs";

// full / supervisor のスナップショットと画像を用意し、SendPrompt は検証サーバーで処理する。
function fixture(url) {
  if (window !== top) return;
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "silver";
  ctx.fillRect(0, 0, 1280, 720);
  ctx.fillStyle = "teal";
  ctx.fillRect(320, 180, 640, 360);
  const dataUrl = canvas.toDataURL();
  window.sent = [];
  window.accepted = [];
  const ids = new Set();
  window.WebSocket = class extends WebSocket {
    constructor() {
      super(url);
    }
    send(data) {
      const frame = JSON.parse(data);
      if (frame.payload?.type === "SendPrompt") {
        window.sent.push(frame.payload);
        ids.add(frame.commandId);
      }
      super.send(data);
    }
    set onmessage(callback) {
      super.onmessage =
        callback &&
        ((event) => {
          const frame = JSON.parse(event.data);
          if (frame.t === "command.ack" && frame.ok && ids.has(frame.commandId))
            window.accepted.push(frame.commandId);
          if (frame.t === "snapshot") {
            const state = frame.state;

            state.authContext = {
              mode: "remote",
              scope: location.hash === "#supervisor" ? "supervisor" : "full",
              deviceId: "test",
            };
            const media = state.mediaArtifacts["media-verif-01"];
            if (media) {
              for (const id of ["media-verif-01", "media-untrusted-01"])
                state.mediaArtifacts[id] = {
                  ...media,
                  id,
                  source: { kind: "turn", turnId: "test-turn" },
                  width: 1280,
                  height: 720,
                };
            }
          }
          if (frame.t === "mediaTicket") frame.url = dataUrl;
          if (frame.t === "arenaPreview")
            frame.previews = frame.previews.map(({ threadId }) => ({
              kind: "image",
              threadId,
              entry: "preview.png",
              modifiedAt: 1,
              dataUrl,
            }));
          callback(new MessageEvent("message", { data: JSON.stringify(frame) }));
        });
    }
    get onmessage() {
      return super.onmessage;
    }
  };
}

const harness = await startHarnessServer({ holdTurns: true });
const profile = mkdtempSync(join(tmpdir(), "ap-pins-"));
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
  await call("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${fixture.toString()})(${JSON.stringify(harness.wsUrl)})`,
  });
  const evaluate = async (expression) => {
    const res = await call("Runtime.evaluate", { expression, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception.description);
    return res.result.value;
  };
  const screenshot = async (name) => {
    if (!process.env.PIN_SCREENSHOTS) return;
    const { data } = await call("Page.captureScreenshot");
    writeFileSync(join(process.env.PIN_SCREENSHOTS, `${name}.png`), Buffer.from(data, "base64"));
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
  const present = (selector) => wait(`!!document.querySelector('${selector}')`);
  const mark = async (selector, drag = false) => {
    const { x, y, width, height } = await evaluate(
      `document.querySelector('${selector}').getBoundingClientRect().toJSON()`,
    );
    for (const type of ["mousePressed", "mouseMoved", "mouseReleased"]) {
      const fraction = !drag ? 0.5 : type !== "mousePressed" ? 0.75 : 0.25;
      await call("Input.dispatchMouseEvent", {
        type,
        x: x + width * fraction,
        y: y + height * fraction,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
  };
  const project = "[data-project-node=proj-harness-01] .ap-folder button[title]";
  const worker = "button[data-thread-id=thread-worker-01]";
  const arena = "button[data-arena-item=arena-seed-01]";
  const open = "[data-media-preview-trigger=media-verif-01]";
  const dialog = "dialog[open][data-media-lightbox-open=true]";
  const card = "[data-arena-worker-id=thread-arena-claude]";
  for (const lang of ["en", "ja"]) {
    await call("Page.navigate", { url: `${harness.origin}/?lang=${lang}` });
    await present(project);
    await click(project);
    await present(worker);
    await click(worker);
    await present(open);
    await click(open);
    await present(`${dialog} [data-image-annotate]`);
    await click(`${dialog} [data-image-annotate]`);
    const layer = `${dialog} [data-image-layer]`;
    await click(`${dialog} img`, 5, 10);
    assert.equal(
      await evaluate(`document.querySelectorAll('${dialog} [data-image-pin]').length`),
      0,
    );
    await mark(layer);
    await present(`${dialog} input`);
    await click(`${dialog} input`);
    await call("Input.insertText", { text: "Align" });
    for (const key of ["ArrowLeft", "ArrowRight"])
      await call("Input.dispatchKeyEvent", { type: "keyDown", key });
    assert.equal(await evaluate(`document.querySelector('${dialog} input')?.value`), "Align");
    await call("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await mark(layer, true);
    await call("Emulation.setTouchEmulationEnabled", { enabled: true });
    const { x, y } = await evaluate(
      `document.querySelector('${layer}').getBoundingClientRect().toJSON()`,
    );
    await call("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: x + 24, y: y + 24 }],
    });
    await call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await call("Emulation.setTouchEmulationEnabled", { enabled: false });
    await wait(`document.querySelectorAll('${dialog} [data-image-pin]').length===3`);
    await click(`${dialog} [data-image-remove="3"]`);
    await screenshot(`lightbox-${lang}`);
    await click(`${dialog} [data-image-insert]`);
    await wait("document.activeElement.matches('.ap-composer textarea')");
    const text = await evaluate("document.activeElement.value");
    assert.match(text, /1280×720 px.*sha256:[\s\S]+#1 point[\s\S]+Align[\s\S]+#2 rect/);
    assert.doesNotMatch(text, /#3/);
    await click(open);
    await present(`${dialog} [data-image-annotate]`);
    await click(`${dialog} [data-image-annotate]`);
    await click(`${dialog} [data-image-send]`);
    await wait("accepted.length===1 && !document.querySelector('dialog[open] [data-image-pin]')");
    assert.equal(await evaluate("sent[0].threadId"), "thread-worker-01");
    await call("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await wait("!document.querySelector('dialog[open]')");
    await click(arena);
    await present(`${card} [data-image-annotate]`);
    await click(`${card} [data-image-annotate]`);
    await mark(`${card} [data-image-layer]`, true);
    await present(`${card} [data-image-pin]`);
    await screenshot(`compare-${lang}`);
    for (const actual of [false, true, false]) {
      if (
        (await evaluate(`document.querySelector('${card} [data-image-actual]').ariaPressed`)) !==
        String(actual)
      )
        await click(`${card} [data-image-actual]`);
      const pos = await evaluate(
        `(()=>{const card=document.querySelector('${card}');const img=card.querySelector('.ap-preview-image img').getBoundingClientRect(); const pin=card.querySelector('[data-image-pin]').getBoundingClientRect(); return [(pin.x-img.x)/img.width,(pin.y-img.y)/img.height,pin.width/img.width,img.width]})()`,
      );
      assert.ok(
        Math.abs(pos[0] - 0.25) < 0.01 &&
          Math.abs(pos[1] - 0.25) < 0.01 &&
          Math.abs(pos[2] - 0.5) < 0.01,
        JSON.stringify(pos),
      );
      assert.equal(pos[3] === 1280, actual);
    }
    assert.equal(
      await evaluate(`document.querySelector('${card} [data-image-send]').textContent`),
      lang === "ja" ? "次に送る" : "Send to Worker",
    );
    await click(`${card} [data-image-send]`);
    await wait(`accepted.length===2 && !document.querySelector('${card} [data-image-pin]')`);
    assert.equal(await evaluate("sent[1].threadId"), "thread-arena-claude");
    assert.match(await evaluate("sent[1].text"), /preview.png · 1280×720 px[\s\S]+#1 rect/);
    console.log(lang, "Lightbox・Compare のピンと送信を確認");
  }
  await call("Page.navigate", { url: `${harness.origin}/?lang=en#supervisor` });
  await present(project);
  await click(project);
  await present(arena);
  await click(arena);
  await present(`${card} [data-image-actual]`);
  await screenshot("supervisor");
  assert.equal(await evaluate("document.querySelector('[data-image-annotate]')===null"), true);
} finally {
  const exit = once(chrome, "exit");
  await rpc("Browser.close").catch(() => {});
  await exit;
  await harness.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
