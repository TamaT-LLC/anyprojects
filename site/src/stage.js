// 描画ループ、カメラ、ポインター操作、HTML ラベルの位置合わせ。
// 画面外、背面のタブ、一時停止中は requestAnimationFrame を予約しない。
import { PerspectiveCamera, Raycaster, Scene, Vector2, Vector3, WebGLRenderer } from "three";
import { focus } from "./gl.js";

const FIELD_OF_VIEW = 26;
const HALF_TAN = Math.tan((FIELD_OF_VIEW * Math.PI) / 360);
const LABEL_MARGIN = 6;

export const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));

export const spring = (value = 0) => ({ value, speed: 0 });

/** 臨界減衰のばね。途中で目標が変わっても速度を保って追従する。返り値は残りの動きの大きさ。 */
export function follow(state, goal, stiffness, dt) {
  const pull = dt * stiffness * stiffness;
  const scale = 1 / (1 + 2 * dt * stiffness + dt * pull);
  const value =
    ((1 + 2 * dt * stiffness) * state.value + dt * state.speed + dt * pull * goal) * scale;
  state.speed = (state.speed + pull * (goal - state.value)) * scale;
  state.value = value;
  return Math.abs(goal - value) + Math.abs(state.speed) * 0.2;
}

/**
 * 次のフレームで draw を呼び、true が返る間は続ける。
 * draw の中で request を呼ばれても描画が二重に走らないよう、予約は常に 1 つまでにする。
 *
 * @param {() => boolean} ready 描いてよい状態なら true を返す
 * @param {(dt: number) => boolean} draw
 */
export function createLoop(ready, draw) {
  // 予約の番号は 0 のこともあるため、予約がないことは null で表す。
  let frame = null;
  let last = 0;

  function reserve() {
    if (frame === null && ready()) frame = requestAnimationFrame(tick);
  }

  function tick(now) {
    frame = null;
    // フレームの時刻は request を呼んだ時刻より前になることがある。
    const dt = clamp((now - last) / 1000, 0, 0.05);
    last = now;
    if (draw(dt)) reserve();
  }

  return {
    request() {
      if (frame === null) last = performance.now();
      reserve();
    },
    halt() {
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    },
  };
}

function createRenderer(canvas) {
  const attributes = {
    alpha: true,
    antialias: true,
    premultipliedAlpha: true,
    powerPreference: "low-power",
  };
  // 先に取得を試し、非対応の環境で three がコンソールにエラーを出すのを防ぐ。
  const context = canvas.getContext("webgl2", attributes);
  return context && new WebGLRenderer({ canvas, context, ...attributes });
}

/**
 * host の中に canvas を置く。WebGL を使えないときは null を返し、host の静止画をそのまま残す。
 *
 * @param {HTMLElement} host
 * @param {object} options
 * @param {boolean} options.still 動きを減らす設定。視点は補間せず、操作のたびに 1 枚だけ描く
 * @param {(dt: number, playing: boolean) => boolean} options.update 動きが残っていれば true を返す
 * @param {(ratio: Vector2 | null, clicked: boolean) => void} [options.onPoint]
 */
export function createStage(host, { still, update, onPoint }) {
  const canvas = document.createElement("canvas");
  const renderer = createRenderer(canvas);
  if (!renderer) return null;
  canvas.setAttribute("aria-hidden", "true");
  host.append(canvas);

  const scene = new Scene();
  const camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 0.5, 60);
  const view = {
    yaw: spring(),
    pitch: spring(),
    x: spring(),
    y: spring(),
    width: spring(),
    height: spring(),
  };
  const goal = { yaw: 0, pitch: 0.3, x: 0, y: 0, width: 6, height: 6 };
  const drag = { yaw: 0, pitch: 0, speed: 0, active: false };
  const hover = { x: spring(), y: spring(), goalX: 0, goalY: 0 };
  const labels = [];
  const size = { width: 0, height: 0 };
  const eye = new Vector3();
  const point = new Vector3();
  const right = new Vector3();

  let near = false;
  let playing = !still;
  let failed = false;
  let placed = false;

  const { request, halt } = createLoop(
    () => near && !document.hidden && !failed && size.width > 0,
    draw,
  );

  function moveCamera(dt) {
    let rest = 0;
    if (still || !placed) {
      for (const [key, state] of Object.entries(view)) {
        state.value = goal[key];
        state.speed = 0;
      }
      placed = true;
    } else {
      for (const [key, state] of Object.entries(view)) {
        rest = Math.max(rest, follow(state, goal[key], 3.4, dt));
      }
      rest = Math.max(
        rest,
        follow(hover.x, hover.goalX, 5, dt),
        follow(hover.y, hover.goalY, 5, dt),
      );
    }
    if (!drag.active && Math.abs(drag.speed) > 0.001) {
      drag.yaw += drag.speed * dt;
      drag.speed *= Math.exp(-dt * 3.2);
      rest = Math.max(rest, Math.abs(drag.speed));
    }
    const yaw = view.yaw.value + drag.yaw + hover.x.value * 0.16;
    const pitch = clamp(view.pitch.value + drag.pitch + hover.y.value * 0.08, -0.25, 1.25);
    // 注視範囲の幅と高さが両方とも収まる距離まで下がる。
    const distance = Math.max(
      view.height.value / 2 / HALF_TAN,
      view.width.value / 2 / (HALF_TAN * camera.aspect),
    );
    focus.value = distance;
    eye.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    point.set(view.x.value, view.y.value, 0);
    camera.position.copy(point).addScaledVector(eye, distance);
    camera.lookAt(point);
    camera.updateMatrixWorld();
    right.setFromMatrixColumn(camera.matrixWorld, 0);
    return { rest, yaw };
  }

  function placeLabels() {
    for (const label of labels) {
      point.copy(label.at).addScaledVector(right, label.reach).project(camera);
      label.element.toggleAttribute("data-away", Math.abs(point.y) > 1 || Math.abs(point.x) > 1);
      const x = (point.x * 0.5 + 0.5) * size.width;
      const y = (-point.y * 0.5 + 0.5) * size.height;
      const shift =
        label.side === "left" ? -label.width : label.side === "right" ? 0 : -label.width / 2;
      const drop =
        label.side === "above" ? -label.height : label.side === "below" ? 0 : -label.height / 2;
      const left = clamp(x + shift, LABEL_MARGIN, size.width - label.width - LABEL_MARGIN);
      const top = clamp(y + drop, LABEL_MARGIN, size.height - label.height - LABEL_MARGIN);
      label.element.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
    }
  }

  function measureLabels() {
    for (const label of labels) {
      label.width = label.element.offsetWidth;
      label.height = label.element.offsetHeight;
    }
  }

  const stage = {
    canvas,
    scene,
    camera,
    goal,
    yaw: 0,
    request,
    measureLabels,
    /** 3D の位置に HTML のラベルを追従させる。reach は画面の右方向へ離す距離、side は文字を伸ばす向き。 */
    pin(name, side, at, reach = 0) {
      const label = {
        element: host.querySelector(`[data-label="${name}"]`),
        at,
        reach,
        side,
        width: 0,
        height: 0,
      };
      labels.push(label);
      return label;
    },
    setPlaying(next) {
      playing = next && !still;
      request();
    },
    resetDrag() {
      drag.yaw = 0;
      drag.pitch = 0;
      drag.speed = 0;
    },
  };

  /** 1 フレームを描く。動きが残っていれば true を返す。 */
  function draw(dt) {
    const { rest, yaw } = moveCamera(dt);
    stage.yaw = yaw;
    const busy = update(dt, playing);
    renderer.render(scene, camera);
    // シェーダーを用意できなかったときは、描画の中で fail が呼ばれている。
    if (failed) return false;
    placeLabels();
    host.dataset.live = "true";
    return playing || drag.active || busy || rest > 0.002;
  }

  /** 静止画に戻す。ラベルも CSS で決めた位置に戻す。 */
  function fail() {
    failed = true;
    halt();
    delete host.dataset.live;
    for (const { element } of labels) {
      element.removeAttribute("data-away");
      element.style.transform = "";
    }
  }

  renderer.debug.onShaderError = fail;
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    fail();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    failed = false;
    request();
  });

  new ResizeObserver(([entry]) => {
    size.width = entry.contentRect.width;
    size.height = entry.contentRect.height;
    if (size.width === 0 || size.height === 0) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(size.width, size.height, false);
    camera.aspect = size.width / size.height;
    camera.updateProjectionMatrix();
    measureLabels();
    // 大きさを変えると描画内容が消えるため、停止中でも描き直す。
    request();
  }).observe(host);

  new IntersectionObserver(([entry]) => {
    near = entry.isIntersecting;
    if (near) request();
    else halt();
  }).observe(host);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) halt();
    else request();
  });

  const ratio = new Vector2();
  const locate = (event) => {
    const box = canvas.getBoundingClientRect();
    return ratio.set(
      ((event.clientX - box.left) / box.width) * 2 - 1,
      1 - ((event.clientY - box.top) / box.height) * 2,
    );
  };
  const origin = { x: 0, y: 0, travelled: 0 };
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag.active = true;
    drag.speed = 0;
    origin.x = event.clientX;
    origin.y = event.clientY;
    origin.travelled = 0;
    canvas.setPointerCapture(event.pointerId);
    request();
  });
  canvas.addEventListener("pointermove", (event) => {
    if (drag.active) {
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      origin.x = event.clientX;
      origin.y = event.clientY;
      origin.travelled += Math.abs(dx) + Math.abs(dy);
      drag.yaw -= dx * 0.007;
      drag.pitch = clamp(drag.pitch + dy * 0.004, -0.5, 0.6);
      drag.speed = still ? 0 : clamp(-dx * 0.25, -4, 4);
      return;
    }
    if (event.pointerType !== "mouse") return;
    const at = locate(event);
    if (!still) {
      hover.goalX = -at.x;
      hover.goalY = -at.y;
      request();
    }
    onPoint?.(at, false);
  });
  const release = (event) => {
    if (!drag.active) return;
    drag.active = false;
    if (event.type === "pointerup" && origin.travelled < 6) onPoint?.(locate(event), true);
    request();
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("pointerleave", () => {
    hover.goalX = 0;
    hover.goalY = 0;
    onPoint?.(null, false);
    request();
  });

  return stage;
}

/** 画面上の位置にある最も手前の対象を返す。 */
export function createPicker(camera, targets) {
  const raycaster = new Raycaster();
  return (at) => {
    raycaster.setFromCamera(at, camera);
    return raycaster.intersectObjects(targets, false)[0]?.object;
  };
}
