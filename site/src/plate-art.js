// 検証レイヤー 4 枚の模様。色はマスクとして使う（赤: 図、緑: 検出する不具合、青: 証明済みの部分）。
import { CanvasTexture } from "three";

const SIZE = 1024;
const BASE = "#f00";
const BUG = "#0f0";
const PROOF = "#00f";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

function pen(name, draw) {
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const g = canvas.getContext("2d");
  g.lineCap = "round";
  g.lineJoin = "round";
  // 透明な背景のまま転送すると、半透明の塗りが不透明な色に戻ってしまう。
  g.fillRect(0, 0, SIZE, SIZE);
  // 重なった線の色を混ぜず、マスクごとに足し合わせる。
  g.globalCompositeOperation = "lighter";
  const tools = {
    box(x, y, w, h, color, { r = 14, width = 5, fill = 0 } = {}) {
      g.beginPath();
      g.roundRect(x, y, w, h, r);
      if (fill) {
        g.globalAlpha = fill;
        g.fillStyle = color;
        g.fill();
        g.globalAlpha = 1;
      }
      g.lineWidth = width;
      g.strokeStyle = color;
      g.stroke();
    },
    path(points, color, { width = 5, dash = [], arrow = false } = {}) {
      g.beginPath();
      g.moveTo(...points[0]);
      for (const p of points.slice(1)) {
        if (p.length === 4) g.quadraticCurveTo(...p);
        else g.lineTo(...p);
      }
      g.lineWidth = width;
      g.strokeStyle = color;
      g.setLineDash(dash);
      g.stroke();
      g.setLineDash([]);
      if (!arrow) return;
      const end = points.at(-1).slice(-2);
      const before =
        points.at(-1).length === 4 ? points.at(-1).slice(0, 2) : points.at(-2).slice(-2);
      const angle = Math.atan2(end[1] - before[1], end[0] - before[0]);
      g.beginPath();
      for (const turn of [2.6, 0, -2.6]) {
        const reach = turn === 0 ? 0 : 24;
        g.lineTo(end[0] + Math.cos(angle + turn) * reach, end[1] + Math.sin(angle + turn) * reach);
      }
      g.lineWidth = width;
      g.stroke();
    },
    disc(x, y, r, color, { width = 5, fill = 0 } = {}) {
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      if (fill) {
        g.globalAlpha = fill;
        g.fillStyle = color;
        g.fill();
        g.globalAlpha = 1;
      }
      if (width) {
        g.lineWidth = width;
        g.strokeStyle = color;
        g.stroke();
      }
    },
    cross(x, y, reach, color, width = 12) {
      for (const s of [1, -1]) {
        tools.path(
          [
            [x - reach, y - reach * s],
            [x + reach, y + reach * s],
          ],
          color,
          { width },
        );
      }
    },
    text(value, x, y, color, { size = 34, align = "left", weight = 500 } = {}) {
      g.font = `${weight} ${size}px ${MONO}`;
      g.textAlign = align;
      g.textBaseline = "middle";
      g.fillStyle = color;
      g.fillText(value, x, y);
    },
  };
  // 名前は手前の縁に書き、重ねた状態でも読めるようにする。
  tools.text(name, 62, 956, BASE, { size: 62, weight: 700 });
  g.setTransform(0.89, 0, 0, 0.89, 56, 4);
  draw(tools);
  const texture = new CanvasTexture(canvas);
  texture.anisotropy = 8;
  return texture;
}

/** Depgraph: 許可した向きの参照と、境界を越える参照・循環。 */
const depgraph = () =>
  pen("Depgraph", ({ box, path, text, cross }) => {
    const module = (x, y, w, name, cells) => {
      box(x, y, w, 230, BASE, { r: 22, width: 6, fill: 0.05 });
      text(name, x + 26, y + 46, BASE, { size: 36, weight: 600 });
      for (const [i, cell] of cells.entries()) {
        box(x + 26 + i * 92, y + 100, 70, 88, PROOF, { r: 12, width: 5, fill: cell ? 0.28 : 0.06 });
      }
    };
    module(92, 96, 400, "apps/web", [1, 0, 1, 1]);
    module(540, 96, 392, "apps/server", [0, 1, 1, 0]);
    module(92, 698, 400, "contracts", [1, 1, 0, 1]);
    module(540, 698, 392, "acp-adapters", [1, 0, 1, 0]);
    path(
      [
        [190, 330],
        [190, 690],
      ],
      PROOF,
      { width: 8, arrow: true },
    );
    path(
      [
        [850, 330],
        [850, 690],
      ],
      PROOF,
      { width: 8, arrow: true },
    );
    path(
      [
        [536, 820],
        [500, 820],
      ],
      PROOF,
      { width: 8, arrow: true },
    );
    path(
      [
        [640, 330],
        [640, 420, 380, 690],
      ],
      PROOF,
      { width: 8, arrow: true },
    );
    path(
      [
        [330, 690],
        [360, 520, 536, 270],
      ],
      BUG,
      { width: 15, dash: [30, 24], arrow: true },
    );
    cross(398, 498, 34, BUG, 18);
  });

/** TLA+: ターンの状態遷移と、互いの解放を待ち続ける 2 つの処理。 */
const tla = () =>
  pen("TLA+", ({ path, disc, text }) => {
    const state = (x, y, name, color, fill = 0.12) => {
      disc(x, y, 74, color, { width: 7, fill });
      text(name, x, y + 108, color, { size: 32, align: "center", weight: 600 });
    };
    state(176, 220, "requested", PROOF);
    state(512, 220, "dispatched", PROOF);
    state(848, 220, "streaming", PROOF);
    state(848, 770, "completed", PROOF, 0.34);
    disc(848, 770, 56, PROOF, { width: 5 });
    path(
      [
        [256, 220],
        [430, 220],
      ],
      BASE,
      { width: 7, arrow: true },
    );
    path(
      [
        [592, 220],
        [766, 220],
      ],
      BASE,
      { width: 7, arrow: true },
    );
    path(
      [
        [848, 366],
        [848, 688],
      ],
      BASE,
      { width: 7, arrow: true },
    );
    state(176, 770, "wait A", BUG, 0.26);
    state(512, 770, "wait B", BUG, 0.26);
    path(
      [
        [236, 716],
        [344, 640, 446, 712],
      ],
      BUG,
      { width: 13, arrow: true },
    );
    path(
      [
        [452, 826],
        [344, 902, 242, 830],
      ],
      BUG,
      { width: 13, arrow: true },
    );
    path(
      [
        [176, 366],
        [176, 688],
      ],
      BASE,
      { width: 6, dash: [18, 18] },
    );
    path(
      [
        [512, 366],
        [512, 688],
      ],
      BASE,
      { width: 6, dash: [18, 18] },
    );
  });

/** Lean 4: 前提から結論へ下る証明木と、埋まっていない証明。 */
const lean = () =>
  pen("Lean 4", ({ path, text, box, disc }) => {
    const rule = (x, y, w, lines) => {
      path(
        [
          [x, y],
          [x + w, y],
        ],
        PROOF,
        { width: 7 },
      );
      for (const [i, line] of lines.entries()) {
        text(line, x + w / 2, y - 40 - i * 46, BASE, { size: 33, align: "center", weight: 600 });
      }
    };
    rule(92, 250, 350, ["mode ≠ trusted"]);
    text("sorry", 754, 208, BUG, { size: 62, align: "center", weight: 700 });
    path(
      [
        [590, 250],
        [918, 250],
      ],
      BUG,
      { width: 13, dash: [30, 22] },
    );
    box(566, 140, 376, 146, BUG, { r: 26, width: 9 });
    rule(180, 440, 664, ["untrusted  ⊢  ¬ autoAllow"]);
    path(
      [
        [266, 262],
        [400, 380],
      ],
      BASE,
      { width: 5 },
    );
    path(
      [
        [754, 300],
        [630, 380],
      ],
      BASE,
      { width: 5 },
    );
    path(
      [
        [512, 452],
        [512, 560],
      ],
      BASE,
      { width: 5 },
    );
    text("theorem", 512, 640, BASE, { size: 40, align: "center", weight: 500 });
    text("untrusted_mode_never_allows", 512, 708, PROOF, {
      size: 48,
      align: "center",
      weight: 700,
    });
    path(
      [
        [150, 762],
        [874, 762],
      ],
      PROOF,
      { width: 9 },
    );
    disc(512, 862, 48, PROOF, { width: 7, fill: 0.25 });
    path(
      [
        [490, 862],
        [506, 880],
        [536, 844],
      ],
      PROOF,
      { width: 10 },
    );
  });

/** Bombadil: 3 つの画面幅をランダムに操作した軌跡と、押せなくなったボタン。 */
const bombadil = () =>
  pen("Bombadil", ({ box, path, disc, cross, text }) => {
    const screen = (x, y, w, h, name) => {
      box(x, y, w, h, BASE, { r: 20, width: 7, fill: 0.04 });
      path(
        [
          [x, y + 48],
          [x + w, y + 48],
        ],
        BASE,
        { width: 5 },
      );
      disc(x + 28, y + 25, 8, BASE, { width: 0, fill: 1 });
      text(name, x + 50, y + 27, BASE, { size: 26, weight: 600 });
    };
    screen(80, 100, 560, 380, "1280 × 800");
    box(110, 176, 130, 274, BASE, { r: 10, width: 4 });
    box(268, 176, 344, 70, PROOF, { r: 10, width: 5, fill: 0.2 });
    box(268, 270, 160, 180, BASE, { r: 10, width: 4 });
    box(452, 270, 160, 180, PROOF, { r: 10, width: 5, fill: 0.2 });
    screen(80, 560, 430, 364, "800 × 800");
    box(110, 636, 370, 80, PROOF, { r: 10, width: 5, fill: 0.2 });
    box(110, 740, 172, 152, BASE, { r: 10, width: 4 });
    box(308, 740, 172, 152, PROOF, { r: 10, width: 5, fill: 0.2 });
    screen(690, 250, 256, 560, "390 × 844");
    box(716, 326, 204, 96, PROOF, { r: 10, width: 5, fill: 0.2 });
    box(716, 446, 204, 150, BASE, { r: 10, width: 4 });
    box(716, 690, 290, 84, BUG, { r: 14, width: 14, fill: 0.2 });
    cross(872, 732, 26, BUG, 14);
    const steps = [
      [176, 300],
      [420, 212],
      [532, 372],
      [394, 676],
      [196, 816],
      [404, 822],
      [806, 376],
      [812, 520],
      [800, 676],
    ];
    path(steps, PROOF, { width: 6, dash: [14, 16] });
    for (const [x, y] of steps) disc(x, y, 15, PROOF, { width: 5, fill: 0.7 });
  });

/** 第 1 層から順に並べる。ヒーローと詳細図で同じ模様を使う。 */
export const createPlateArt = () => [depgraph(), tla(), lean(), bombadil()];
