// トップページの操作。3D 図は近づいてから読み込み、使えない環境では HTML と SVG の表示をそのまま残す。
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const find = (selector, from = document) => from.querySelector(selector);
const all = (selector, from = document) => [...from.querySelectorAll(selector)];

let scene;
const loadScene = () => {
  scene ??= import("./dist/lp-scene.js");
  return scene;
};

/** 表示する 1 件だけを残し、ほかを隠す。 */
function show(elements, chosen) {
  for (const element of elements) element.hidden = element !== chosen;
}

function setUpOverview({ createHero }) {
  const viewer = find("#overview");
  const modes = all("input[name=mode]", viewer);
  const pause = find(".pause", viewer);
  const tabs = find(".tabs", viewer);
  const stepsByMode = Object.fromEntries(
    modes.map(({ value }) => [value, all(`.caption.${value} .steps li`, viewer)]),
  );
  let activeStep = null;
  let lastProgress = "";
  let pinned = false;
  let playing = true;

  const hero = createHero(find(".stage", viewer), {
    still,
    onPhase(mode, phase) {
      if (still) return;
      const next = stepsByMode[mode]?.[phase] ?? null;
      if (next === activeStep) return;
      activeStep?.removeAttribute("aria-current");
      next?.setAttribute("aria-current", "step");
      activeStep = next;
    },
    onProgress(ratio) {
      const value = pinned ? "1" : ratio.toFixed(4);
      if (value === lastProgress) return;
      lastProgress = value;
      tabs.style.setProperty("--progress", value);
    },
    onEnd() {
      if (pinned) return;
      const next = modes[(modes.findIndex(({ checked }) => checked) + 1) % modes.length];
      next.checked = true;
      hero.setMode(next.value);
    },
    /** 静止画に戻ったら、動いていたあいだの進み具合を消す。 */
    onFail() {
      lastProgress = "";
      tabs.style.removeProperty("--progress");
      activeStep?.removeAttribute("aria-current");
      activeStep = null;
    },
  });
  if (!hero) return;

  for (const mode of modes) {
    mode.addEventListener("change", () => hero.setMode(mode.value));
    // 選択中のボタンを押したときも、自動で次へ進むのを止める。
    mode.addEventListener("click", () => {
      pinned = true;
    });
  }
  hero.setMode(modes.find(({ checked }) => checked).value);

  if (still) return;
  pause.hidden = false;
  pause.addEventListener("click", () => {
    playing = !playing;
    show(pause.children, pause.children[playing ? 0 : 1]);
    hero.setPlaying(playing);
  });
}

function setUpLayers({ createHarness }) {
  const viewer = find("#layers");
  const layers = all("input[name=layer]", viewer);
  const harness = createHarness(find(".stage", viewer), {
    still,
    onPick(index) {
      layers[index].click();
    },
  });
  if (!harness) return;
  for (const [index, layer] of layers.entries()) {
    layer.addEventListener("change", () => harness.select(index));
  }
  harness.select(layers.findIndex(({ checked }) => checked));
}

/** 図が画面に近づいたら 3D を読み込む。読み込めなければ静止画のまま使える。 */
function whenNear(target, setUp) {
  const observer = new IntersectionObserver(
    (entries) => {
      // 素早く動くと、出入りがまとめて届く。1 件でも近づいていれば読み込む。
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      observer.disconnect();
      loadScene().then(setUp, () => {});
    },
    { rootMargin: "400px" },
  );
  observer.observe(target);
}

/** マウスを少し留めた層を選ぶ。通り過ぎただけでは切り替えない。 */
function previewOnHover() {
  for (const label of all("#layers .tab")) {
    let timer = 0;
    label.addEventListener("pointerenter", ({ pointerType }) => {
      if (pointerType === "mouse") timer = setTimeout(() => label.control.click(), 140);
    });
    label.addEventListener("pointerleave", () => clearTimeout(timer));
  }
}

function detectPlatform() {
  const { userAgent, userAgentData, maxTouchPoints } = navigator;
  const platform = userAgentData?.platform || navigator.platform || "";
  // iPadOS の Safari は Mac と名乗るため、タッチの数で見分ける。
  if (
    /Android|iPhone|iPad|iPod/.test(userAgent) ||
    (/^mac/i.test(platform) && maxTouchPoints > 1)
  ) {
    return "mobile";
  }
  // userAgentData は「macOS」、navigator.platform は「MacIntel」を返す。
  return { mac: "macos", win: "windows", lin: "linux" }[platform.slice(0, 3).toLowerCase()] ?? "";
}

function setUpMemory(demo) {
  const proposals = all("[data-proposal]", demo);
  const messages = all("[data-say]", demo);
  const learned = all("[data-learned]", demo);
  const say = (name) => show(messages, find(`[data-say="${name}"]`, demo));
  demo.addEventListener("click", ({ target }) => {
    const answer = target.closest("[data-answer]")?.dataset.answer;
    if (!answer) return;
    const index = proposals.findIndex(({ hidden }) => !hidden);
    delete demo.dataset.synced;
    if (answer === "again") {
      show(learned);
      show(proposals, proposals[0]);
      say("wait");
    } else {
      if (answer === "accept") {
        learned[index].hidden = false;
        // 同じ動きを続けて再生できるよう、いったん外した状態を反映してから付け直す。
        void demo.offsetWidth;
        demo.dataset.synced = "";
      }
      show(proposals, proposals[index + 1]);
      say(answer);
    }
    // 押したボタンは隠れるため、次に押せるボタンへフォーカスを移す。
    find("[data-proposal]:not([hidden]) button", demo).focus({ preventScroll: true });
  });
}

/** 押すたびに 2 つの状態を行き来する見本。 */
function setUpToggle(demo, trigger, state) {
  const button = find(trigger, demo);
  button.addEventListener("click", () => {
    const on = demo.toggleAttribute(state);
    show(button.children, button.children[on ? 1 : 0]);
    show(all("[data-say]", demo), find(`[data-say="${on ? "after" : "before"}"]`, demo));
    for (const input of all("input", demo)) input.disabled = on;
  });
}

function setUpApproval(demo) {
  demo.addEventListener("click", ({ target }) => {
    const decision = target.closest("[data-decide]")?.dataset.decide;
    if (!decision) return;
    show(all("[data-when]", demo), find(`[data-when="${decision}"]`, demo));
    const again = find("[data-decide=ask]", demo);
    again.hidden = decision === "ask";
    (again.hidden ? find("[data-decide=approve]", demo) : again).focus({ preventScroll: true });
  });
}

/** アプリ画面の見本。場面の切り替えは HTML だけで動き、ここでは押したボタンの結果を足す。 */
function setUpWorkspace(demo) {
  demo.addEventListener("click", ({ target }) => {
    const decision = target.closest("[data-decide]")?.dataset.decide;
    if (!decision) return;
    const [topic] = decision.split(":");
    for (const part of all(`[data-when^="${topic}:"]`, demo)) {
      part.hidden = part.dataset.when !== decision;
    }
    find(`[data-when="${decision}"] button`, demo).focus({ preventScroll: true });
  });
  if (!still) replayRequest(demo);
}

/** 初めて画面に入ったときに一度だけ、依頼が送られて進行が 1 行にまとまるまでを見せる。 */
function replayRequest(demo) {
  const sample = find(".window", demo);
  let away = false;
  const observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (target !== sample) {
        // 依頼の吹き出しが出る場所まで見えたら送る。画面が低くても、会話を空のまま残さない。
        if (isIntersecting) setTimeout(send, 1000);
      } else if (isIntersecting && away) {
        demo.dataset.draft = "";
      } else if (isIntersecting || away) {
        // 最初から見えていたときと、見ないまま通り過ぎたときは、動きを付けない。
        send();
      } else {
        away = true;
      }
    }
  });
  const send = () => {
    observer.disconnect();
    delete demo.dataset.draft;
  };
  demo.addEventListener("change", send);
  observer.observe(sample);
  observer.observe(find(".bubble", demo));
}

document.documentElement.dataset.os = detectPlatform();
whenNear(find("#overview"), setUpOverview);
whenNear(find("#layers"), setUpLayers);
previewOnHover();
setUpWorkspace(find("[data-demo=workspace]"));
setUpMemory(find("[data-demo=memory]"));
setUpToggle(find("[data-demo=routing]"), "[data-apply]", "data-applied");
setUpToggle(find("[data-demo=arena]"), "[data-adopt]", "data-adopted");
setUpApproval(find("[data-demo=approve]"));

const menu = find("#menu");
menu.addEventListener("click", ({ target }) => {
  if (target.closest("a") && menu.matches(":popover-open")) menu.hidePopover();
});
