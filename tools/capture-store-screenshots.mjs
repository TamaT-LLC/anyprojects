#!/usr/bin/env node
// macOS / Node 24 / Chrome / ImageMagick 7
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

process.chdir(resolve(import.meta.dirname, ".."));
const output = resolve(process.argv[2] ?? "release/store-assets");
const preview = resolve(process.argv[3] ?? join(output, "preview.png"));
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const icon = "apps/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-1024x1024@1x.png";
const pnpm = ["--filter", "@anyprojects/mobile"];
const magick = (...args) => execFileSync("magick", args, { encoding: "utf8" });
const devices = [
  ["iphone", 1320, 2868, 3, 5],
  ["ipad", 2064, 2752, 2, 3],
  ["phone", 1080, 1920, 3, 5],
  ["tablet", 1600, 2560, 2, 3],
  // Google Play の大型画面向け掲載用に、追加文字のない 9:16 の実画面も残す。
  ["tablet-play", 1440, 2560, 2, 4],
];

// 専用プロファイルとパイプを使い、デバッグ用ポートを外部に公開しない。
function connect(child) {
  const pending = new Map();
  let sequence = 0;
  let buffer = "";
  child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    const frames = (buffer + chunk).split("\0");
    buffer = frames.pop();
    for (const frame of frames) {
      const { id, result, error } = JSON.parse(frame);
      pending.get(id)?.(result, error);
    }
  });
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => reject(new Error(method + " timed out")), 15000);
      pending.set(id, (result, error) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(new Error(method + ": " + error.message));
        else resolve(result);
      });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
}

async function page(send) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(result.description);
    return result.value;
  };
  async function wait(expression) {
    for (let i = 0; i < 80; i++) {
      if (await evaluate(expression)) return;
      await delay(80);
    }
    throw new Error(expression + "\n" + (await evaluate("document.body.innerText.slice(0,850)")));
  }
  const find = (selector) => "document.querySelector(" + JSON.stringify(selector) + ")";
  async function click(selector) {
    const element = find(selector);
    await wait(element + " && !" + element + ".disabled");
    await evaluate(element + ".click()");
    await delay(320);
  }
  async function screenshot(file) {
    await evaluate(
      "document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))",
    );
    const { data } = await call("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(data, "base64"));
  }
  return {
    call,
    evaluate,
    wait,
    click,
    screenshot,
    close: () => send("Target.closeTarget", { targetId }),
  };
}

async function capture(send, url, lang, [device, width, height, scale, count]) {
  const { call, evaluate, wait, click, screenshot, close } = await page(send);
  await call("Emulation.setDeviceMetricsOverride", {
    width: width / scale,
    height: height / scale,
    deviceScaleFactor: scale,
    mobile: true,
  });
  await call("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
  await call("Page.enable");
  await call("Page.addScriptToEvaluateOnNewDocument", {
    source: `
    localStorage.setItem('anyprojects.ui.locale','${lang}');
    Date.now = () => Date.parse("2026-12-22T09:41:00+09:00");
  `,
  });
  await call("Page.navigate", { url });
  await wait("document.readyState === 'complete' && location.href === '" + url + "'");
  await wait(
    "document.documentElement.lang === '" +
      lang +
      "' && !!document.querySelector('[data-mobile-hosts-sheet] details + button')",
  );
  const policy = await evaluate("document.querySelector('[data-mobile-hosts-sheet] a[href]')?.href");
  if (policy !== `https://tamat-llc.github.io/anyprojects/${lang === "ja" ? "" : "en/"}privacy/`) {
    throw new Error("Unexpected privacy policy link: " + policy);
  }
  if (count === 5) {
    await click("[data-mobile-hosts-sheet] summary");
    await screenshot(join(temp, device + "5.png"));
    await click("[data-mobile-hosts-sheet] summary");
  }
  await click("[data-mobile-hosts-sheet] details + button");
  await wait(
    "!!document.querySelector('[data-mobile-tab=projects]') && !document.querySelector('[data-mobile-hosts-sheet]')",
  );
  await click("[data-mobile-tab=projects]");
  await click("[data-project-id=acme-shop][data-thread-id=lead]");
  await wait("document.body.innerText.includes('Welcome to the offline demo')");
  await evaluate("document.querySelector('.ap-composer-wrap textarea').focus()");
  await call("Input.insertText", {
    text: lang === "ja" ? "リリース前に残っている作業は？" : "What’s left before launch?",
  });
  await click(".ap-send");
  await wait("document.body.innerText.includes('Shipping is ready')");
  await evaluate("document.activeElement.blur()");
  await screenshot(join(temp, device + "1.png"));
  await click("[data-mobile-tab=inbox]");
  await wait("!!document.querySelector('[data-decision-card=run]')");
  await screenshot(join(temp, device + "2.png"));
  await click('#ap-right button:is([aria-label="Project settings"],[aria-label="プロジェクト設定"])');
  await click("#tab-tasks");

  async function panel(id, selector) {
    await wait("!!document.querySelector('" + selector + "')");
    const bottom = await evaluate(
      "Math.max(...[...document.querySelectorAll('" +
        selector +
        "')].map(el=>el.getBoundingClientRect().bottom))",
    );
    const file = join(temp, device + id + ".png");
    await screenshot(file);
    if (device === "tablet-play") return;
    magick(file, "-crop", width + "x" + Math.ceil((bottom + 20) * scale) + "+0+0", "+repage", file);
  }
  await panel(3, "[data-task-id]");
  await click("#tab-context");
  await panel("c", "[data-goal-document]");
  if (count === 5) {
    await click("[data-mobile-tab=projects]");
    await click("[data-thread-item][data-thread-id=cart]");
    await click("[data-mobile-tab=work]");
    await click("#tab-diff");
    await click('[data-review-file="src/cart.ts"]');
    await wait("document.body.innerText.includes('Math.min')");
    await evaluate("document.querySelector('[data-review-file]').scrollIntoView({block:'center'})");
    await delay(300);
    await screenshot(join(temp, device + "4.png"));
  }
  await close();
}

const titles = {
  ja: [
    "進捗を、会話で確認",
    "実行前に、内容を確認",
    "作業と目標を見渡す",
    "変更を一行ずつ確認",
    "デスクトップとペアリング",
  ],
  en: [
    "Check in with your AI team",
    "Review requests before they run",
    "See tasks and project goals",
    "Inspect each code change",
    "Pair with your desktop",
  ],
};
const names = ["chat", "inbox", "tasks-context", "diff", "hosts"];
const files = [];

function save(source, relative, width, height) {
  const file = join(output, relative);
  mkdirSync(dirname(file), { recursive: true });
  magick(source, "-resize", width + "x" + height, "-strip", "-alpha", "off", "PNG24:" + file);
  const stats = magick(file, "-format", "%w %h %[channels] %[fx:standard_deviation]", "info:")
    .trim()
    .split(" ");
  if (
    +stats[0] !== width ||
    +stats[1] !== height ||
    readFileSync(file)[25] !== 2 ||
    !(+stats.at(-1) > 0.04)
  )
    throw new Error(relative + " invalid PNG " + stats);
  files.push(file);
  console.log(relative, stats.join(" "));
}

const uri = (file) => "data:image/png;base64," + readFileSync(file).toString("base64");
async function render(send, lang, [device, width, height, , count]) {
  if (device === "tablet-play") {
    for (const [id, name] of [
      [1, "01-chat"],
      [2, "02-inbox"],
      [3, "03-tasks"],
      ["c", "04-context"],
    ]) {
      save(
        join(temp, device + id + ".png"),
        lang + "/" + device + "/" + name + ".png",
        width,
        height,
      );
    }
    return;
  }
  const { call, evaluate, screenshot, close } = await page(send);
  const shot = (id) => uri(join(temp, device + id + ".png"));
  async function draw(w, h, body, relative) {
    await call("Emulation.setDeviceMetricsOverride", {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const html = `<html lang="${lang}"><meta charset="utf-8"><style>
      body{margin:0;background:radial-gradient(ellipse at 80% 120%,#19475f,transparent 68%),linear-gradient(140deg,#101c2e,#080a11 65%);color:#f8fafc;font:600 4vw -apple-system,BlinkMacSystemFont,Arial,sans-serif;text-align:center}
      header{height:16vh;display:grid;align-content:center;gap:1.3vh}
      small{font-size:min(3.3vw,2.3vh);color:#88d5fe;letter-spacing:.06em}
      strong{font-size:min(${lang === "ja" ? 7 : 5.7}vw,4.4vh);letter-spacing:-.025em}
      main{display:flex;flex-direction:column;align-items:center;justify-content:center;height:80vh;gap:2vh}
      img{display:block;max-width:92vw;max-height:80vh;border-radius:min(3vw,2vh);box-shadow:0 0 0 .32vw #405365,0 1vh 3vh #0006}
      main.pair img{max-height:39vh}
      section{position:absolute;left:8%;top:32%;text-align:left;font-size:6.5vw;letter-spacing:-.05em}
      p{color:#b8e4ff;font-size:2.5vw;letter-spacing:0}
      aside{position:absolute;left:61%;top:11%;transform:rotate(5deg)}
      aside img{width:31vw;border-radius:2vw}
    </style><body>${body}</body></html>`;
    await evaluate(
      "document.open();document.write(" + JSON.stringify(html) + ");document.close();",
    );
    await evaluate("Promise.all([...document.images].map(i=>i.decode())).then(()=>true)");
    const raw = join(temp, "card.png");
    await screenshot(raw);
    save(raw, relative, w, h);
  }
  for (let i = 0; i < count; i++) {
    const images = i === 2 ? [3, "c"] : [i + 1];
    await draw(
      width,
      height,
      `<header><small>AnyProjects</small><strong>${titles[lang][i]}</strong></header>
      <main class="${i === 2 ? "pair" : ""}">${images.map((id) => '<img src="' + shot(id) + '">').join("")}</main>`,
      `${lang}/${device}/0${i + 1}-${names[i]}.png`,
    );
  }
  if (device === "iphone")
    await draw(
      1024,
      500,
      `<section>AnyProjects<p>${lang === "ja" ? "AI の作業を、手元でレビュー" : "Review AI work on the go"}</p></section><aside><img src="${shot(2)}"></aside>`,
      lang + "/feature.png",
    );
  await close();
}

function contactSheet() {
  const rows = [];
  for (const lang of ["en", "ja"]) {
    for (const group of [
      ["iphone", "ipad"],
      ["phone", "tablet"],
    ]) {
      const row = join(temp, "row" + rows.length + ".png");
      const shots = files.filter((f) =>
        group.some((device) => f.includes("/" + lang + "/" + device + "/")),
      );
      magick(
        ...shots,
        "-resize",
        "x340",
        "-bordercolor",
        "#11151e",
        "-border",
        "5",
        "+append",
        row,
      );
      rows.push(row);
    }
  }
  const large = join(temp, "large.png");
  magick(
    ...files.filter((f) => f.includes("/tablet-play/")),
    "-resize",
    "x340",
    "-bordercolor",
    "#11151e",
    "-border",
    "5",
    "+append",
    large,
  );
  rows.push(large);
  const footer = join(temp, "footer.png");
  magick(
    ...files.filter((f) => /\/(feature|icon)\.png$/.test(f)),
    "-resize",
    "x220",
    "-bordercolor",
    "#11151e",
    "-border",
    "5",
    "+append",
    footer,
  );
  mkdirSync(dirname(preview), { recursive: true });
  magick(
    ...rows,
    footer,
    "-gravity",
    "center",
    "-background",
    "#11151e",
    "-append",
    "PNG24:" + preview,
  );
  console.log(preview);
}

if (!existsSync(chrome)) throw new Error("CHROME に Chrome のパスを指定してください");
magick("-version");
execFileSync("pnpm", [...pnpm, "build"], { stdio: "inherit" });
const temp = mkdtempSync(join(tmpdir(), "anyprojects-store-"));

const server = spawn(
  "pnpm",
  [...pnpm, "preview", "--host", "127.0.0.1", "--port", "4189", "--strictPort"],
  {
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, NO_COLOR: "1" },
  },
);
let browser;
try {
  const url = "http://127.0.0.1:4189/";
  let log = "";
  server.stdout.on("data", (chunk) => {
    log += chunk;
  });
  for (let i = 0; i < 100 && server.exitCode === null && !log.includes(url); i++) await delay(100);
  if (!log.includes(url)) throw new Error("Vite preview failed: " + log);
  browser = spawn(
    chrome,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--user-data-dir=" + join(temp, "profile"),
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const send = connect(browser);
  for (const lang of ["en", "ja"])
    for (const device of devices) {
      await capture(send, url, lang, device);
      await render(send, lang, device);
    }
  save(icon, "icon.png", 512, 512);
  contactSheet();
  await send("Browser.close");
} finally {
  if (server.exitCode === null) process.kill(-server.pid, "SIGTERM");
  if (browser && browser.exitCode === null) {
    browser.kill();
    await once(browser, "exit");
  }
  rmSync(temp, { recursive: true, force: true });
}
