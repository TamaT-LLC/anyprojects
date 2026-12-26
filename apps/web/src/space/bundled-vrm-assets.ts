type Vec = [number, number, number];
const colors = {
  anthropic: [0.95, 0.32, 0.15, 1],
  openai: [0.05, 0.68, 0.54, 1],
  google: [0.16, 0.42, 0.98, 1],
  xai: [0.39, 0.28, 0.66, 1],
  you: [1, 0.65, 0.09, 1],
};
type Slot = keyof typeof colors;
const durations = { typing: 1.2, hand_raise: 1.4, walk: 0.9, celebrate: 1.5, idle: 2 };
type Motion = keyof typeof durations;
const cache = new Map<Slot | Motion, Uint8Array>();
function skeleton() {
  const nodes: { name: string; translation: Vec; children?: number[] }[] = [];
  const world: Vec[] = [];
  const ids = new Map<string, number>();
  function add(name: string, parent: string, x: number, y: number, z = 0) {
    const p = ids.get(parent);
    const id = nodes.push({ name, translation: [x, y, z] }) - 1;
    ids.set(name, id);
    if (p !== undefined) {
      const node = nodes[p];
      if (node) {
        node.children ??= [];
        node.children.push(id);
      }
    }
    const [a, b, c] = world[p ?? -1] ?? [0, 0, 0];
    world.push([a + x, b + y, c + z]);
  }
  add("root", "", 0, 0);
  add("hips", "root", 0, 0.88);
  add("spine", "hips", 0, 0.12);
  add("chest", "spine", 0, 0.17);
  add("neck", "chest", 0, 0.21);
  add("head", "neck", 0, 0.1);
  for (const side of ["left", "right"]) {
    const s = side === "left" ? 1 : -1;
    add(side + "UpperArm", "chest", s * 0.19, 0.13);
    add(side + "LowerArm", side + "UpperArm", s * 0.28, 0);
    add(side + "Hand", side + "LowerArm", s * 0.24, 0);
    add(side + "UpperLeg", "hips", s * 0.1, -0.02);
    add(side + "LowerLeg", side + "UpperLeg", 0, -0.4);
    add(side + "Foot", side + "LowerLeg", 0, -0.39);
  }
  const humanBones = Object.fromEntries(
    nodes.slice(1).map(({ name }, i) => [name, { node: i + 1 }]),
  );
  function index(name: string) {
    const id = ids.get(name);
    if (id === undefined) throw Error(name);
    return id;
  }
  return { nodes, world, index, humanoid: { humanBones } };
}
const widths = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 };
class Glb {
  readonly rig = skeleton();
  private bin: number[] = [];
  private views: object[] = [];
  private accessors: object[] = [];
  add(type: keyof typeof widths, data: number[], short = false, bounds = false) {
    const byteOffset = this.bin.length;
    const bytes = new Uint8Array((short ? new Uint16Array(data) : new Float32Array(data)).buffer);
    this.bin.push(...bytes);
    while (this.bin.length % 4) this.bin.push(0);
    const bufferView = this.views.push({ buffer: 0, byteOffset, byteLength: bytes.length }) - 1;
    const width = widths[type];
    const range = (fn: typeof Math.min) =>
      Array.from({ length: width }, (_, i) =>
        fn(...data.filter((_, j) => j % width === i).map(Math.fround)),
      );
    return (
      this.accessors.push({
        bufferView,
        type,
        componentType: short ? 5123 : 5126,
        count: data.length / width,
        ...(bounds ? { min: range(Math.min), max: range(Math.max) } : {}),
      }) - 1
    );
  }
  finish(key: Slot | Motion, body: object, meta?: object) {
    const ext = meta ? "VRMC_vrm" : "VRMC_vrm_animation";
    const nodes = [...this.rig.nodes];
    const roots = [0];
    if (meta)
      roots.push(
        nodes.push(
          Object.assign({ name: "Body", translation: [0, 0, 0] as Vec }, { mesh: 0, skin: 0 }),
        ) - 1,
      );
    const json = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: roots }],
        nodes,
        extensionsUsed: [ext],
        extensions: { [ext]: { specVersion: "1.0", meta, humanoid: this.rig.humanoid } },
        buffers: [{ byteLength: this.bin.length }],
        bufferViews: this.views,
        accessors: this.accessors,
        ...body,
      }),
    );
    const n = Math.ceil(json.length / 4) * 4;
    const out = new Uint8Array(28 + n + this.bin.length);
    const view = new DataView(out.buffer);
    [0x46546c67, 2, out.length, n, 0x4e4f534a].forEach((v, i) => {
      view.setUint32(i * 4, v, true);
    });
    out.fill(32, 20, 20 + n);
    out.set(json, 20);
    view.setUint32(20 + n, this.bin.length, true);
    view.setUint32(24 + n, 0x004e4942, true);
    out.set(this.bin, 28 + n);
    cache.set(key, out);
    return out;
  }
}
export function getBundledVrmBinary(slot: Slot) {
  const hit = cache.get(slot);
  if (hit) return hit;
  const g = new Glb();
  const { index, world } = g.rig;
  const positions: number[] = [],
    normals: number[] = [],
    joints: number[] = [],
    weights: number[] = [];
  const groups: number[][] = [[], [], []];
  function box(
    bone: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    material = 0,
  ) {
    const joint = index(bone);
    const origin = world[joint];
    if (!origin) throw Error(bone);
    const base = positions.length / 3;
    for (const c of [-1, 1])
      for (const b of [-1, 1])
        for (const a of [-1, 1]) {
          positions.push(
            origin[0] + x + (a * w) / 2,
            origin[1] + y + (b * h) / 2,
            origin[2] + z + (c * d) / 2,
          );
          normals.push(a / Math.sqrt(3), b / Math.sqrt(3), c / Math.sqrt(3));
          joints.push(joint - 1, 0, 0, 0);
          weights.push(1, 0, 0, 0);
        }
    groups[material]?.push(
      ...[
        0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1,
        3, 5, 3, 7, 5,
      ].map((i) => base + i),
    );
  }
  box("hips", 0, 0, 0, 0.36, 0.16, 0.22, 1);
  box("spine", 0, 0.05, 0, 0.32, 0.2, 0.2);
  box("chest", 0, 0.08, 0, 0.39, 0.24, 0.24);
  box("neck", 0, 0.04, 0, 0.13, 0.13, 0.13, 1);
  box("head", 0, 0.1, 0, 0.38, 0.32, 0.32);
  box("head", 0, 0.1, 0.16, 0.33, 0.15, 0.04, 1);
  for (const side of ["left", "right"]) {
    const s = side === "left" ? 1 : -1;
    box("head", s * 0.075, 0.1, 0.185, 0.035, 0.07, 0.02, 2);
    box(side + "UpperArm", s * 0.14, 0, 0, 0.28, 0.14, 0.15);
    box(side + "LowerArm", s * 0.12, 0, 0, 0.24, 0.11, 0.12, 1);
    box(side + "Hand", s * 0.06, 0, 0, 0.13, 0.13, 0.13, 2);
    box(side + "UpperLeg", 0, -0.2, 0, 0.16, 0.4, 0.17, 1);
    box(side + "LowerLeg", 0, -0.195, 0, 0.14, 0.39, 0.15);
    box(side + "Foot", 0, -0.01, 0.04, 0.17, 0.12, 0.26, 1);
  }
  const hat = (x: number, y: number, w: number, h: number, d: number, z = 0) =>
    box("head", x, y, z, w, h, d, 2);
  switch (slot) {
    case "anthropic":
      hat(0, 0.31, 0.07, 0.13, 0.29);
      break;
    case "openai":
      hat(0, 0.245, 0.46, 0.055, 0.23, 0.12);
      break;
    case "google":
      for (const s of [-1, 1]) {
        hat(0, 0.35, 0.38, 0.03, 0.03, s * 0.15);
        hat(0.175 * s, 0.35, 0.03, 0.03, 0.3);
      }
      break;
    case "xai":
      hat(0.1, 0.34, 0.025, 0.18, 0.025);
      hat(0.1, 0.44, 0.08, 0.08, 0.08);
      break;
    case "you":
      hat(0, 0.27, 0.37, 0.06, 0.28);
      for (const x of [-0.15, 0, 0.15]) hat(x, 0.33, 0.06, x === 0 ? 0.16 : 0.1, 0.06, 0.11);
  }
  const attributes = {
    POSITION: g.add("VEC3", positions, false, true),
    NORMAL: g.add("VEC3", normals),
    JOINTS_0: g.add("VEC4", joints, true),
    WEIGHTS_0: g.add("VEC4", weights),
  };
  const primitives = groups.map((indices, material) => ({
    attributes,
    material,
    indices: g.add("SCALAR", indices, true),
  }));
  const bones = world.slice(1);
  const inverseBindMatrices = g.add(
    "MAT4",
    bones.flatMap(([x, y, z]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1]),
  );
  const materials = [colors[slot], [0.032, 0.044, 0.08, 1], [0.9, 0.95, 1, 1]].map(
    (baseColorFactor) => ({
      pbrMetallicRoughness: { baseColorFactor, metallicFactor: 0, roughnessFactor: 0.72 },
    }),
  );
  return g.finish(
    slot,
    {
      materials,
      meshes: [{ primitives }],
      skins: [{ skeleton: 1, joints: bones.map((_, i) => i + 1), inverseBindMatrices }],
    },
    {
      name: "AnyProjects " + slot,
      version: "1.0",
      authors: ["AnyProjects"],
      licenseUrl: "https://spdx.org/licenses/MIT.html",
      avatarPermission: "everyone",
      commercialUsage: "corporation",
    },
  );
}
export function getBundledVrmaBinary(motion: Motion) {
  const hit = cache.get(motion);
  if (hit) return hit;
  const g = new Glb();
  const frames = Array.from({ length: 25 }, (_, i) => i / 24);
  const input = g.add(
    "SCALAR",
    frames.map((t) => t * durations[motion]),
    false,
    true,
  );
  const samplers: object[] = [],
    channels: object[] = [];
  function track(name: string, sample: (phase: number) => number[]) {
    const translation = name === "hips";
    const output = g.add(
      translation ? "VEC3" : "VEC4",
      frames.flatMap((t) => sample((t % 1) * 2 * Math.PI)),
    );
    const sampler = samplers.push({ input, output, interpolation: "LINEAR" }) - 1;
    channels.push({
      sampler,
      target: { node: g.rig.index(name), path: translation ? "translation" : "rotation" },
    });
  }
  const walk = motion === "walk",
    typing = motion === "typing",
    cheer = motion === "celebrate",
    wave = motion === "hand_raise";
  track("hips", (t) => [
    0,
    0.88 + (walk ? 0.025 : cheer ? 0.05 : 0.004) * (1 - Math.cos(2 * t)),
    0,
  ]);
  track("spine", (t) => {
    const a = typing ? 0.09 + 0.008 * Math.sin(t) : 0.01 * Math.sin(t);
    return [Math.sin(a), 0, 0, Math.cos(a)];
  });
  track("head", (t) => {
    const a = Math.sin(t) * (cheer ? 0.13 : 0.055);
    return wave
      ? [0, 0, Math.sin(0.08 + a / 3), Math.cos(0.08 + a / 3)]
      : cheer
        ? [Math.sin(a), 0, 0, Math.cos(a)]
        : [0, Math.sin(a), 0, Math.cos(a)];
  });
  for (const side of ["left", "right"]) {
    const s = side === "left" ? 1 : -1;
    const raised = wave && s < 0;
    track(side + "UpperArm", (t) => {
      const z = s * (cheer ? 0.52 : raised ? 0.65 : typing ? -0.65 : -0.75);
      const x = walk ? s * 0.22 * Math.sin(t) : typing ? -0.14 : 0;
      return [
        Math.sin(x) * Math.cos(z),
        -Math.sin(x) * Math.sin(z),
        Math.cos(x) * Math.sin(z),
        Math.cos(x) * Math.cos(z),
      ];
    });
    if (typing || raised) {
      track(side + "LowerArm", (t) => {
        const a = typing ? -s * (0.73 + 0.045 * s * Math.sin(2 * t)) : 0.15 * Math.sin(t);
        return typing ? [0, Math.sin(a), 0, Math.cos(a)] : [0, 0, Math.sin(a), Math.cos(a)];
      });
      track(side + "Hand", (t) => {
        const a = s * 0.12 * Math.sin(2 * t);
        return typing ? [Math.sin(a), 0, 0, Math.cos(a)] : [0, 0, Math.sin(a), Math.cos(a)];
      });
    }
    if (walk)
      track(side + "UpperLeg", (t) => {
        const a = -s * 0.27 * Math.sin(t);
        return [Math.sin(a), 0, 0, Math.cos(a)];
      });
  }
  return g.finish(motion, { animations: [{ name: motion, samplers, channels }] });
}
