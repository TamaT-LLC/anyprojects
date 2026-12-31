// 描画ループ、カメラ、ポインター操作、HTML ラベルの位置合わせ。
// 画面外、背面のタブ、一時停止中は requestAnimationFrame を予約しない。
import { PerspectiveCamera, Raycaster, Scene, Vector2, Vector3, WebGLRenderer } from "three";
import { createBloom } from "./bloom.js";
import { focus } from "./gl.js";

const FIELD_OF_VIEW = 26;
const HALF_TAN = Math.tan((FIELD_OF_VIEW * Math.PI) / 360);
const LABEL_MARGIN = 6;
const LABEL_GAP = 5;
// 高解像度の大きな画面でも、1 枚に描く画素をこの数までに抑える。
const MAX_PIXELS = 3.6e6;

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
 * 視点の回転に少し遅れて付いていく向き。厚みを見せながら、読める向きを保つものに使う。
 * 遅れは lag までで、1 周ごとに 0 へ戻る。何周回しても、同じ視点からは同じ向きに見える。
 */
export const trail = (yaw, lag) => yaw - Math.sin(yaw) * lag;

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

/**
 * 描画の間隔を見て、縦横の画素を何倍に減らすかを返す。間に合っているあいだは 1 のまま変えない。
 * 減らしても速くならないときは、省電力で描画の回数が抑えられているなど画素のほかに原因があるため、
 * 1 つ前の大きさに戻して以後は変えない。
 */
export function createPacer({ slow = 25, step = 0.75, least = 0.4 } = {}) {
  // 開いたままにしても増えないよう、決まった数の間隔だけを上書きしながら使う。
  const gaps = new Float64Array(64);
  let count = 0;
  let share = 1;
  let settled = false;
  let before = 0;
  let last = 0;
  let from = 0;
  /** following は、前の描画から休まずに続いているとき true。 */
  return (now, following = true) => {
    const gap = now - last;
    last = now;
    if (settled) return share;
    // 描くものがなく止まっていた時間は、描画の遅さに数えない。
    if (following) {
      gaps[count % gaps.length] = gap;
      count += 1;
    }
    if (count < 8 || now - from < 800) return share;
    // 読み込みの途中や、描画を止めていたあいだの長い間隔に左右されないよう、中央の値で比べる。
    const recent = gaps.subarray(0, count).sort();
    const pace = recent[recent.length >> 1];
    count = 0;
    from = now;
    if (before > 0 && pace > before * 0.85) {
      share /= step;
      settled = true;
    } else if (share * step < least) {
      settled = true;
    } else if (pace > slow) {
      before = pace;
      share *= step;
    } else {
      before = 0;
    }
    return share;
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
 * host に .frame があれば、注視範囲をその枠に収め、枠の外にも同じ空間の続きを描く。
 *
 * @param {HTMLElement} host
 * @param {object} options
 * @param {boolean} options.still 動きを減らす設定。視点は補間せず、操作のたびに 1 枚だけ描く
 * @param {(dt: number, playing: boolean) => boolean} options.update 動きが残っていれば true を返す
 * @param {(ratio: Vector2 | null, clicked: boolean) => void} [options.onPoint]
 * @param {() => void} [options.onFail] 途中で WebGL を使えなくなり、静止画に戻したときに呼ぶ
 * @param {number} [options.lowest] 見下ろす角度の下限
 * @param {boolean} [options.bloom] 明るい部分の光をにじませる
 * @param {HTMLElement} [options.tracker] マウスの位置に視点を合わせる範囲
 */
export function createStage(
  host,
  { still, update, onPoint, onFail, lowest = -0.25, bloom = false, tracker },
) {
  const canvas = document.createElement("canvas");
  const renderer = createRenderer(canvas);
  if (!renderer) return null;
  canvas.setAttribute("aria-hidden", "true");
  host.append(canvas);
  const haze = bloom ? createBloom(renderer) : null;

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
  const viewEntries = Object.entries(view);
  const goal = { yaw: 0, pitch: 0.3, x: 0, y: 0, width: 6, height: 6 };
  const drag = { yaw: 0, pitch: 0, speed: 0, active: false };
  const hover = { x: spring(), y: spring(), goalX: 0, goalY: 0 };
  const labels = [];
  let takenLeft = new Float64Array(16);
  let takenTop = new Float64Array(16);
  let takenWidth = new Float64Array(16);
  let takenHeight = new Float64Array(16);
  const size = { width: 0, height: 0 };
  const frame = host.querySelector(".frame");
  const box = { left: 0, top: 0, width: 0, height: 0 };
  const eye = new Vector3();
  const point = new Vector3();
  const right = new Vector3();

  const pace = createPacer();
  let share = 1;
  let density = 1;
  let moving = false;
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
      for (const [key, state] of viewEntries) {
        state.value = goal[key];
        state.speed = 0;
      }
      placed = true;
    } else {
      for (const [key, state] of viewEntries) {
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
    const pitch = clamp(view.pitch.value + drag.pitch + hover.y.value * 0.08, lowest, 1.25);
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
    stage.yaw = yaw;
    return rest;
  }

  function findBlocker(left, top, width, height, count) {
    for (let i = 0; i < count; i += 1) {
      if (
        left < takenLeft[i] + takenWidth[i] + LABEL_GAP &&
        left + width + LABEL_GAP > takenLeft[i] &&
        top < takenTop[i] + takenHeight[i] + LABEL_GAP &&
        top + height + LABEL_GAP > takenTop[i]
      ) {
        return i;
      }
    }
    return -1;
  }

  /**
   * ラベルは枠の中だけに置き、枠の外にある見出しや操作に重ねない。
   * 先に置いたラベルと重なるときは、近いほうの上か下へ押し出す。
   */
  function placeLabels(dt) {
    if (labels.length > takenLeft.length) {
      const cap = labels.length * 2;
      takenLeft = new Float64Array(cap);
      takenTop = new Float64Array(cap);
      takenWidth = new Float64Array(cap);
      takenHeight = new Float64Array(cap);
    }
    let takenCount = 0;
    let rest = 0;
    for (const label of labels) {
      const { element, width, height, side, shift, placed: wasPlaced } = label;
      label.placed = false;
      if (!label.shown) continue;
      point.copy(label.at).addScaledVector(right, label.reach).project(camera);
      const x = (point.x * 0.5 + 0.5) * size.width - box.left;
      const y = (-point.y * 0.5 + 0.5) * size.height - box.top;
      const across = side === "left" ? -width : side === "right" ? 0 : -width / 2;
      const down = side === "above" ? -height : side === "below" ? 0 : -height / 2;
      const left = clamp(x + across, LABEL_MARGIN, box.width - width - LABEL_MARGIN);
      const natural = clamp(y + down, LABEL_MARGIN, box.height - height - LABEL_MARGIN);
      let free = natural;
      let other = findBlocker(left, free, width, height, takenCount);
      const upward = other >= 0 && free + height / 2 < takenTop[other] + takenHeight[other] / 2;
      while (other >= 0) {
        // 端数の誤差で同じ相手に当たり続けないよう、わずかに離す。
        free = upward
          ? takenTop[other] - height - LABEL_GAP - 0.01
          : takenTop[other] + takenHeight[other] + LABEL_GAP + 0.01;
        other = findBlocker(left, free, width, height, takenCount);
      }
      const away =
        x < 0 || y < 0 || x > box.width || y > box.height || free < 0 || free + height > box.height;
      if (away !== label.away) {
        label.away = away;
        element.toggleAttribute("data-away", away);
      }
      if (away) continue;
      label.placed = true;
      if (!still && wasPlaced) rest = Math.max(rest, follow(shift, free - natural, 14, dt) * 0.02);
      // 見え始めるときと、なめらかに動かすと重なるときは、空いた場所へすぐ置く。
      if (
        still ||
        !wasPlaced ||
        findBlocker(left, natural + shift.value, width, height, takenCount) >= 0
      ) {
        shift.value = free - natural;
        shift.speed = 0;
      }
      const top = natural + shift.value;
      takenLeft[takenCount] = left;
      takenTop[takenCount] = top;
      takenWidth[takenCount] = width;
      takenHeight[takenCount] = height;
      takenCount += 1;
      const tx = Math.round(left * 10);
      const ty = Math.round(top * 10);
      if (tx !== label.tx || ty !== label.ty) {
        label.tx = tx;
        label.ty = ty;
        element.style.transform = `translate(${(tx / 10).toFixed(1)}px, ${(ty / 10).toFixed(1)}px)`;
      }
    }
    return rest;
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
    box,
    /**
     * 3D の位置に HTML のラベルを追従させる。reach は画面の右方向へ離す距離、side は文字を伸ばす向き。
     * 重なったときは、先に登録したものの位置を優先する。
     */
    pin(name, side, at, reach = 0) {
      const label = {
        element: host.querySelector(`[data-label="${name}"]`),
        at,
        reach,
        side,
        shift: spring(),
        shown: true,
        placed: false,
        away: false,
        tx: Number.NaN,
        ty: Number.NaN,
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

  const isOk = () => !failed;

  /** 1 フレームを描く。動きが残っていれば true を返す。 */
  function draw(dt) {
    const eased = pace(performance.now(), moving);
    // 画素の密度が変わったことを知らせない環境もあるため、描くたびにも比べる。
    if (eased !== share || window.devicePixelRatio !== density) {
      share = eased;
      resize();
    }
    const rest = moveCamera(dt);
    const busy = update(dt, playing);
    // シェーダーを用意できなかったときは、描画の中で fail が呼ばれている。
    const drawn = haze !== null ? haze.render(scene, camera, isOk) : false;
    if (!drawn) renderer.render(scene, camera);
    if (failed) return false;
    if (!host.dataset.live) {
      // 静止画ではラベルの文字を省くことがあるため、表示を切り替えてから大きさを測る。
      host.dataset.live = "true";
      measureLabels();
    }
    const settling = placeLabels(dt);
    // 押しているだけでは描き続けない。動かしたときの描画は pointermove が頼む。
    moving = playing || busy || Math.max(rest, settling) > 0.002;
    return moving;
  }

  /** 静止画に戻す。ラベルも CSS で決めた位置に戻し、初めから 3D を使えないときと同じ表示にする。 */
  function fail() {
    failed = true;
    halt();
    delete host.dataset.live;
    for (const label of labels) {
      label.placed = false;
      label.away = false;
      label.tx = Number.NaN;
      label.ty = Number.NaN;
      label.element.removeAttribute("data-away");
      label.element.style.transform = "";
    }
    onFail?.();
  }

  renderer.debug.onShaderError = fail;
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    fail();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    failed = false;
    if (haze) haze.prepare();
    request();
  });

  function resize() {
    density = window.devicePixelRatio;
    const crowd = Math.sqrt(MAX_PIXELS / (size.width * size.height));
    renderer.setPixelRatio(Math.min(density, 2, crowd) * share);
    renderer.setSize(size.width, size.height, false);
    if (haze) haze.resize();
  }

  const canvasRect = { left: 0, top: 0, width: 0, height: 0 };
  let rectDirty = true;
  const invalidateRect = () => {
    rectDirty = true;
  };
  const syncRect = (area) => {
    canvasRect.left = area.left;
    canvasRect.top = area.top;
    canvasRect.width = area.width;
    canvasRect.height = area.height;
    rectDirty = false;
  };

  function refit() {
    const area = canvas.getBoundingClientRect();
    const inner = frame?.getBoundingClientRect() ?? area;
    syncRect(area);
    size.width = area.width;
    size.height = area.height;
    if (size.width === 0 || size.height === 0) return;
    resize();
    box.left = inner.left - area.left;
    box.top = inner.top - area.top;
    box.width = inner.width;
    box.height = inner.height;
    // 枠の中の見え方を変えずに、描く範囲だけを canvas の端まで広げる。
    camera.setViewOffset(box.width, box.height, -box.left, -box.top, size.width, size.height);
    measureLabels();
    // 大きさを変えると描画内容が消えるため、停止中でも描き直す。
    request();
  }
  const resizing = new ResizeObserver(refit);
  resizing.observe(canvas);
  if (frame) resizing.observe(frame);
  window.addEventListener("scroll", invalidateRect, { passive: true });
  window.addEventListener("resize", invalidateRect, { passive: true });

  /** 別のディスプレイへ移すと、大きさはそのままで画素の密度だけが変わることがある。 */
  function watchDensity() {
    const query = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const change = () => {
      watchDensity();
      refit();
    };
    query.addEventListener("change", change, { once: true });
  }
  watchDensity();

  new IntersectionObserver((entries) => {
    // 素早く動くと、出入りがまとめて届く。最後の状態に合わせる。
    near = entries.at(-1).isIntersecting;
    if (near) {
      rectDirty = true;
      request();
    } else halt();
  }).observe(canvas);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) halt();
    else request();
  });

  const ratio = new Vector2();
  const locate = (event) => {
    if (rectDirty || canvasRect.width === 0 || canvasRect.height === 0) {
      syncRect(canvas.getBoundingClientRect());
    }
    return ratio.set(
      ((event.clientX - canvasRect.left) / canvasRect.width) * 2 - 1,
      1 - ((event.clientY - canvasRect.top) / canvasRect.height) * 2,
    );
  };
  const origin = { x: 0, y: 0, travelled: 0 };
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    invalidateRect();
    drag.active = true;
    drag.speed = 0;
    origin.x = event.clientX;
    origin.y = event.clientY;
    origin.travelled = 0;
    canvas.setPointerCapture(event.pointerId);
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
      if (dx !== 0 || dy !== 0) request();
      return;
    }
    if (event.pointerType === "mouse") onPoint?.(locate(event), false);
  });
  const release = (event) => {
    if (!drag.active) return;
    drag.active = false;
    if (event.type === "pointerup" && origin.travelled < 6) onPoint?.(locate(event), true);
    // 離した勢いで回り続ける。
    if (drag.speed !== 0) request();
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("pointerleave", () => onPoint?.(null, false));

  const lean = (x, y) => {
    if (still) return;
    hover.goalX = -clamp(x, -1, 1);
    hover.goalY = -clamp(y, -1, 1);
    request();
  };
  const field = tracker ?? canvas;
  field.addEventListener("pointerenter", invalidateRect);
  field.addEventListener("pointermove", (event) => {
    if (drag.active || event.pointerType !== "mouse") return;
    const at = locate(event);
    lean(at.x, at.y);
  });
  field.addEventListener("pointerleave", () => lean(0, 0));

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
