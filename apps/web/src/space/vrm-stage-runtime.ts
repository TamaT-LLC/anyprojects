// Space3DStage からのみ動的に読む。エントリや設定画面からの参照は型だけに限る。
import {
  MAX_SPACE_FULL_AVATARS,
  MAX_VRM_ASSET_BYTES,
  type SPACE_AVATAR_SLOTS,
  SPACE_TRANSITION_DURATION_MS,
  shouldRunSpaceRenderLoop,
  validateVrmGlbBinary,
} from "@anyprojects/contracts";
import { type VRM, VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import {
  createVRMAnimationClip,
  type VRMAnimation,
  VRMAnimationLoaderPlugin,
  VRMLookAtQuaternionProxy,
} from "@pixiv/three-vrm-animation";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { Space2DFloorProps } from "../components/space/Space2DFloor.js";
import {
  deriveSpaceAgentState,
  resolveSpaceBaseAvatarSlot,
  resolveSpaceProximity,
  type SpaceTarget,
  spaceText,
} from "../components/space/space-meta.js";
import { getBundledVrmaBinary, getBundledVrmBinary } from "./bundled-vrm-assets.js";

export interface SpaceAvatarTarget {
  url: string;
  headers: Readonly<Record<string, string>>;
}
interface Asset {
  id: string;
  name: string;
  byteLength: number;
  sha256: string;
  vrmVersion: string;
  createdAt: number;
}
export interface SpaceAvatarState {
  assets: readonly Asset[];
  slots: Readonly<Record<string, string>>;
  variants: Readonly<Record<string, string>>;
}
export interface StageInput extends Space2DFloorProps {
  selectionToken?: number;
  selectionOrigin?: "pointer" | "proximity" | "jump";
  onProximity?: (target: SpaceTarget | null) => void;
  onInspect?: () => void;
  onAttention?: (step: 1 | -1) => void;
  motionMode: "live" | "eco";
  visible?: boolean;
  avatarState?: SpaceAvatarState | null;
}
type Slot = (typeof SPACE_AVATAR_SLOTS)[number];
type Motion = Parameters<typeof getBundledVrmaBinary>[0];
export type SpaceAvatarFallback = "budget" | "load";
class AvatarBudgetError extends Error {}

export function createSpaceLoadingManager() {
  return new THREE.LoadingManager().setURLModifier(() => {
    throw new Error("External VRM resource blocked");
  });
}

export async function decodeSpaceTexture(blob: Blob) {
  const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none" });
  try {
    const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas =
      typeof OffscreenCanvas === "undefined"
        ? document.createElement("canvas")
        : new OffscreenCanvas(width, height);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

type Images = Map<number, ReturnType<typeof decodeSpaceTexture>>;
function parse(bytes: Uint8Array, images: Images) {
  const loader = new GLTFLoader(createSpaceLoadingManager());
  loader.register((parser) => {
    // URL を生成しない。サンプラー・UV 変換は GLTFLoader に任せる。
    parser.loadImageSource = async (index) => {
      const image = parser.json.images[index];
      if (!Number.isInteger(image.bufferView) || image.uri !== undefined)
        throw new Error("Invalid embedded image");
      let pending = images.get(index);
      if (!pending) {
        pending = parser
          .getDependency("bufferView", image.bufferView)
          .then((data: ArrayBuffer) =>
            decodeSpaceTexture(new Blob([data], { type: image.mimeType })),
          );
        images.set(index, pending);
      }
      return new THREE.CanvasTexture(await pending);
    };
    return new VRMLoaderPlugin(parser);
  });
  loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
  return loader.parseAsync(bytes.slice().buffer, "");
}

const motions = new Map<Motion, Promise<VRMAnimation>>();
export function loadSpaceMotion(motion: Motion) {
  let clip = motions.get(motion);
  if (!clip) {
    clip = parse(getBundledVrmaBinary(motion), new Map()).then(({ userData }) => {
      const animation: VRMAnimation | undefined = userData.vrmAnimations?.[0];
      if (!animation) throw new Error("Missing VRMA");
      return animation;
    });
    motions.set(motion, clip);
  }
  return clip;
}
const motionNames = ["idle", "typing", "hand_raise", "walk", "celebrate"] as const;

export function updateSpaceRig(vrm: VRM, seated: boolean, delta: number) {
  if (!seated) {
    vrm.update(delta);
  } else {
    // 挙手・祝福中も、着席している限り SpringBone は休止する。
    vrm.humanoid.update();
    vrm.nodeConstraintManager?.update();
  }
}

// モーフは WebGLRenderer がジオメトリごとに RGBA32F の配列テクスチャへ展開する。
// 行末のパディング込みで最大でも元の2倍。共有バッファの重複計上も安全側に倒す。
function geometryBytes(g: THREE.BufferGeometry) {
  let bytes = g.index?.array.byteLength ?? 0;
  for (const a of Object.values(g.attributes)) bytes += a.array.byteLength;
  const m = g.morphAttributes;
  const layers = (m.position ?? m.normal ?? m.color)?.length ?? 0;
  const stride = m.color ? 3 : m.normal ? 2 : 1;
  return bytes + layers * stride * g.getAttribute("position").count * 32;
}

type Resource = THREE.BufferGeometry | THREE.Texture;
function resourceBytes(resource: Resource) {
  if (resource instanceof THREE.BufferGeometry) return geometryBytes(resource);
  const { width, height } = resource.image as { width: number; height: number };
  // 細長いテクスチャの最終ミップも含めて見積もる。
  return width * height * 4 * (resource.generateMipmaps ? 2 : 1);
}
interface SharedAsset {
  refs: number;
  images: Images;
  source: Promise<Uint8Array>;
  resources: Map<string, Resource>;
  bytes: number;
}

// 同じ GLB の同じ描画位置だけを共有する。ボーン、表情バインド、材質は毎回独立させる。
function bindResources(vrm: VRM, shared: SharedAsset) {
  const materials = new Set<THREE.Material>(vrm.materials);
  const skeletons = new Set<THREE.Skeleton>();
  const unique = new Set(shared.resources.values());
  function intern<T extends Resource>(key: string, value: T): T {
    const first = shared.resources.get(key);
    if (first) {
      if (first !== value) value.dispose();
      return first as T;
    }
    shared.resources.set(key, value);
    if (!unique.has(value)) {
      unique.add(value);
      shared.bytes += resourceBytes(value);
    }
    return value;
  }
  let mesh = 0;
  vrm.scene.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) skeletons.add(obj.skeleton);
    if (!(obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points))
      return;
    obj.geometry = intern(`mesh:${mesh++}`, obj.geometry);
    for (const material of [obj.material].flat()) materials.add(material);
  });
  let index = 0;
  for (const material of materials) {
    // 透過用の画面全体のマルチサンプルターゲットを生成させない。
    if (material instanceof THREE.MeshPhysicalMaterial) material.transmission = 0;
    const prefix = `material:${index}:`;
    index++;
    for (const [key, value] of Object.entries(material)) {
      if (value instanceof THREE.Texture) Reflect.set(material, key, intern(prefix + key, value));
    }
    if (material instanceof THREE.ShaderMaterial) {
      for (const [key, uniform] of Object.entries(material.uniforms)) {
        if (uniform.value instanceof THREE.Texture)
          uniform.value = intern(`${prefix}uniform:${key}`, uniform.value);
      }
    }
  }
  let bytes = 0;
  for (const skeleton of skeletons)
    bytes += 16 * Math.max(4, Math.ceil(Math.sqrt(skeleton.bones.length * 4) / 4) * 4) ** 2;
  return {
    bytes,
    dispose() {
      vrm.scene.removeFromParent();
      for (const skeleton of skeletons) skeleton.dispose();
      for (const material of materials) material.dispose();
    },
  };
}

async function fetchAvatar(target: SpaceAvatarTarget, asset: Asset, signal: AbortSignal) {
  if (!/^[a-f0-9]{64}$/.test(asset.sha256) || asset.byteLength > MAX_VRM_ASSET_BYTES)
    throw new Error("Invalid VRM asset");
  const url = new URL(target.url);
  url.searchParams.set("sha256", asset.sha256);
  const response = await fetch(url, { headers: target.headers, signal, redirect: "error" });
  if (!response.ok) throw new Error("VRM unavailable");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== asset.byteLength || !validateVrmGlbBinary(bytes))
    throw new Error("Invalid VRM");
  return bytes;
}

export function createSpaceAvatarPool(target?: SpaceAvatarTarget | null) {
  const assets = new Map<string, SharedAsset>();
  const abort = new AbortController();
  const active = new Set<() => void>();
  let privateBytes = 0;
  function usedBytes() {
    let total = privateBytes;
    for (const entry of assets.values()) total += entry.bytes;
    return total;
  }
  async function retain(slot: Slot, asset?: Asset) {
    abort.signal.throwIfAborted();
    const key = asset && target ? asset.sha256 : slot;
    let shared = assets.get(key);
    if (!shared) {
      shared = {
        refs: 0,
        images: new Map(),
        resources: new Map(),
        bytes: 0,
        source:
          asset && target
            ? fetchAvatar(target, asset, abort.signal)
            : Promise.resolve(getBundledVrmBinary(slot)),
      };
      assets.set(key, shared);
    }
    const entry = shared;
    entry.refs++;
    let own: ReturnType<typeof bindResources> | undefined;
    let mixer: THREE.AnimationMixer | undefined;
    function release() {
      if (!active.delete(release)) return;
      if (mixer) {
        mixer.stopAllAction();
        mixer.uncacheRoot(mixer.getRoot());
      }
      if (own) {
        privateBytes -= own.bytes;
        own.dispose();
      }
      if (--entry.refs === 0) {
        assets.delete(key);
        for (const item of new Set(entry.resources.values())) item.dispose();
        entry.resources.clear();
        entry.images.clear();
      }
    }
    active.add(release);
    try {
      const data = await entry.source;
      abort.signal.throwIfAborted();
      const [gltf, animations] = await Promise.all([
        parse(data, entry.images),
        Promise.all(motionNames.map(async (name) => [name, await loadSpaceMotion(name)] as const)),
      ]);
      const vrm: VRM = gltf.userData.vrm;
      if (!vrm?.humanoid) throw new Error("Missing VRM humanoid");
      abort.signal.throwIfAborted();
      own = bindResources(vrm, entry);
      privateBytes += own.bytes;
      // 同梱素体への退避用に 1 MiB を確保する。
      if (!(usedBytes() < (asset ? 35 : 36) * 1024 * 1024))
        throw new AvatarBudgetError("VRM budget exceeded");
      VRMUtils.rotateVRM0(vrm);
      if (vrm.lookAt) {
        const proxy = new VRMLookAtQuaternionProxy(vrm.lookAt);
        proxy.name = "VRMLookAtQuaternionProxy";
        vrm.scene.add(proxy);
      }
      const clips = new Map(
        animations.map(([name, clip]) => [name, createVRMAnimationClip(clip, vrm)]),
      );
      const animator = new THREE.AnimationMixer(vrm.scene);
      mixer = animator;
      let last: Motion | undefined;
      const head = vrm.humanoid.getNormalizedBoneNode("head");
      const rotation = new THREE.Quaternion();
      let nodded = false;
      let wasSeated = false;
      // rotateVRM0 はルートを回すだけなので、正規化ボーンの X 回転は VRMA と同じく反転する。
      const pitchSign = vrm.meta?.metaVersion === "0" ? -1 : 1;
      function pose(
        motion: Motion,
        delta: number,
        { seated, review }: { seated: boolean; review: boolean },
      ) {
        if (head && nodded) head.quaternion.copy(rotation);
        nodded = review;
        const postureChanged = seated !== wasSeated;
        if (motion !== last || postureChanged) {
          animator.stopAllAction();
          if (postureChanged) {
            const pitch = seated ? 1.32 * pitchSign : 0;
            for (const side of ["left", "right"] as const) {
              vrm.humanoid.getNormalizedBoneNode(`${side}UpperLeg`)?.rotation.set(-pitch, 0, 0);
              vrm.humanoid.getNormalizedBoneNode(`${side}LowerLeg`)?.rotation.set(pitch, 0, 0);
            }
            wasSeated = seated;
          }
          const clip = clips.get(motion);
          if (!clip) throw new Error("Missing VRMA");
          animator.clipAction(clip).play();
          last = motion;
        }
        animator.update(delta);
        if (review && head) {
          rotation.copy(head.quaternion);
          head.rotateX(pitchSign * 0.13 * Math.sin(animator.time * 4));
        }
        updateSpaceRig(vrm, seated, delta);
        if (postureChanged) vrm.scene.updateMatrixWorld(true);
      }
      return { vrm, mixer: animator, clips, pose, release };
    } catch (error) {
      release();
      throw error;
    }
  }
  return {
    retain,
    usedBytes,
    dispose() {
      abort.abort();
      for (const release of active) release();
    },
  };
}

export function spacePixelRatio(width: number, height: number, dpr: number) {
  return Math.min(dpr, 1.5, Math.sqrt((1920 * 1080 * 1.5) / (width * height)));
}

type LoopState = Parameters<typeof shouldRunSpaceRenderLoop>[0];
export function createSpaceLoop(state: () => LoopState, draw: (deltaMs: number) => void) {
  let frame: number | undefined;
  let last: number | undefined;
  let stopped = false;
  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    last = undefined;
  }
  function schedule() {
    if (stopped || !shouldRunSpaceRenderLoop(state())) {
      cancel();
    } else if (frame === undefined) frame = requestAnimationFrame(tick);
  }
  function tick(now: number) {
    frame = undefined;
    if (stopped || !shouldRunSpaceRenderLoop(state())) return cancel();
    const elapsed = last === undefined ? 0 : now - last;
    if (last === undefined || elapsed >= 1000 / 30 - 0.5) {
      last = now;
      draw(elapsed);
    }
    schedule();
  }
  return {
    refresh() {
      const s = state();
      if (!stopped && s.visible && !s.documentHidden && !shouldRunSpaceRenderLoop(s)) draw(0);
      schedule();
    },
    dispose() {
      stopped = true;
      cancel();
    },
  };
}

type Room = StageInput["floor"]["rooms"][number];
type Agent = Room["commandDesk"][number]["reviewers"][number];
type Position = { x: number; z: number };
interface Desk extends Position {
  id: string;
  kind: "command" | "worktree" | "studio" | "booth";
  label: string;
  locked?: boolean;
  ready?: boolean;
  scale: number;
}
interface Person extends Position {
  deskId?: string;
  id: string;
  projectId: string;
  threadId: string | null;
  slot: Slot;
  asset: Asset | undefined;
  review: boolean;
  full: boolean;
  scale: number;
  state: ReturnType<typeof deriveSpaceAgentState>;
}
const ROOM_WIDTH = 16;
const ROOM_DEPTH = 12;
const familyColor: Record<Slot, number> = {
  anthropic: 0xff8d60,
  openai: 0x4ce1bc,
  google: 0x72afff,
  xai: 0xc797ff,
  you: 0xffce5c,
};

export function layoutSpaceOffice(p: StageInput, previousRows?: ReadonlyMap<string, number>) {
  const { floor } = p;
  const locks = Object.fromEntries(
    floor.rooms.flatMap((r) => r.folderStudios.map((s) => [s.repoId, s.lock])),
  );
  // 最後の列が空になっても同じ Host の既存デスクを詰め直さない。
  const rowCounts = new Map<string, number>();
  const rooms = floor.rooms.map((r) => ({
    id: r.projectId,
    name: r.name,
    beacon: r.beacon,
    x: r.x * (ROOM_WIDTH + 1.5),
    z: r.y * (ROOM_DEPTH + 1.5),
  }));
  const desks: Desk[] = [];
  const people: Person[] = [];
  const state = p.avatarState;
  const asset = (id: string | undefined) => state?.assets.find((a) => a.id === id);
  const tr = (key: Parameters<typeof spaceText>[1]) => spaceText(p.locale, key);
  const idle = { state: "idle", tone: "neutral", motion: "idle" } as const;
  const hasYou = floor.rooms.length > 0;
  const youProjectId =
    floor.you?.projectId ??
    [...floor.rooms].sort((a, b) => a.index - b.index)[0]?.projectId ??
    null;
  let left = MAX_SPACE_FULL_AVATARS - Number(hasYou);
  const now = p.nowMs ?? Date.now();
  for (const [i, r] of floor.rooms.entries()) {
    const center = rooms[i];
    if (!center) continue;
    const maxIndex = Math.max(
      7,
      ...[...r.worktreeDesks, ...r.folderStudios, ...r.booths].map((d) => d.index ?? 0),
    );
    const rows = Math.max(previousRows?.get(r.projectId) ?? 0, Math.ceil((maxIndex + 2) / 3));
    rowCounts.set(r.projectId, rows);
    const { x: roomX, z: roomZ } = center;
    const scale = 3 / rows;
    function zone(kind: Desk["kind"], index: number | undefined, label: string, locked = false) {
      // 3列の中央を Coordinator 専用に確保する。欠番はそのまま残す。
      const slot = index === undefined ? 4 : index >= 4 ? index + 1 : index;
      const desk = {
        kind,
        id: `${r.projectId}:${slot}`,
        locked,
        label,
        scale,
        x: roomX + ((slot % 3) - 1) * 4.9,
        z: roomZ + (Math.floor(slot / 3) - (rows - 1) / 2) * 3.7 * scale,
      };
      desks.push(desk);
      return desk;
    }
    // 追加の書込先を待つ Worker も、そのスタジオのソファへ一度だけ置く。
    const queues = new Map<string, string>();
    const waitingByRepo = new Map<string, Agent[]>();
    for (const studio of r.folderStudios) {
      waitingByRepo.set(studio.repoId, []);
      for (const id of studio.lock.waitingThreadIds ?? []) queues.set(id, studio.repoId);
    }
    function group(desk: Desk, members: Agent[], waiting = false) {
      const agents =
        waiting || desk.kind === "booth"
          ? members
          : members.filter((a) => {
              const repo = queues.get(a.threadId);
              if (!repo) return true;
              waitingByRepo.get(repo)?.push(a);
              return false;
            });
      const size = desk.scale * Math.min(1, 3 / Math.max(1, agents.length));
      for (const [j, a] of agents.entries()) {
        const summary = p.summariesById[a.threadId];
        const slot = resolveSpaceBaseAvatarSlot(a.slot, summary);
        const model = summary?.executionModel;
        const variant =
          model && state && Object.hasOwn(state.variants, model)
            ? state.variants[model]
            : undefined;
        const custom = asset(variant) ?? asset(a.slot) ?? asset(state?.slots[slot]);
        if (a.lod === "full") left--;
        people.push({
          id: a.threadId,
          deskId: desk.id,
          projectId: r.projectId,
          threadId: a.threadId,
          slot,
          asset: custom,
          scale: size,
          review: !!summary?.reviewOfThreadId,
          full: a.lod === "full" && left >= 0,
          x: desk.x + (j - (agents.length - 1) / 2) * 1.16 * size,
          z: desk.z + (waiting ? 1 : -0.62) * desk.scale,
          state: summary
            ? deriveSpaceAgentState(summary, locks, now, p.recentCompletedUntilByThreadId)
            : idle,
        });
      }
    }
    const pair = (a: Room["commandDesk"][number]) => [a, ...a.reviewers];
    group(zone("command", undefined, tr("Command Desk")), r.commandDesk.flatMap(pair));
    for (const d of r.worktreeDesks)
      group(
        zone("worktree", d.index, p.summariesById[d.threadId]?.worktreeBranch || "Worktree"),
        pair(d),
      );
    const studios = r.folderStudios.map((s) => {
      const desk = zone("studio", s.index, `${tr("Folder")} ${(s.index ?? 0) + 1}`, s.lock.held);
      group(desk, s.agents.flatMap(pair));
      return { desk, repoId: s.repoId };
    });
    for (const { desk, repoId } of studios) group(desk, waitingByRepo.get(repoId) ?? [], true);
    for (const b of r.booths) {
      const desk: Desk = zone("booth", b.index, `Compare ${(b.index ?? 0) + 1}`);
      desk.ready = !!p.readyArenas?.has(b.id);
      group(desk, b.candidates);
    }
    if (youProjectId === r.projectId) {
      const selected = people.find((a) => a.threadId === floor.you?.threadId);
      const destination = selected && desks.find((d) => d.id === selected.deskId);
      people.push({
        id: "@you",
        threadId: null,
        projectId: r.projectId,
        slot: "you",
        review: false,
        asset: asset(state?.slots.you),
        x: destination
          ? destination.x +
            (selected && selected.x < destination.x ? -2.13 : 2.13) * destination.scale
          : center.x + 2.1,
        z: destination ? destination.z + 0.65 * destination.scale : center.z + 1.4,
        scale: selected?.scale ?? 1,
        full: MAX_SPACE_FULL_AVATARS > 0,
        state: idle,
      });
    }
  }
  return { rooms, desks, people, rowCounts };
}
type Layout = ReturnType<typeof layoutSpaceOffice>;

// 家具を形状ごとにまとめ、部屋数に依存せず少数の draw call で描く。
function buildFurniture(layout: Layout, focused: string | null, selected: string | null) {
  const group = new THREE.Group();
  type Part = [number, number, number, number, number, number, number];
  const blocks: Part[] = [],
    lights: Part[] = [],
    shadows: Part[] = [],
    orbs: Part[] = [];
  const box = (...part: Part) => blocks.push(part);
  const glow = (x: number, y: number, z: number, r: number, c: number) =>
    lights.push([x, y, z, r, r, r, c]);
  const shadow = (x: number, z: number, w: number, d: number) =>
    shadows.push([x, 0.025, z, w, 0.012, d, 0x111c30]);
  const amber = 0xffba40,
    ink = 0x25374c,
    mint = 0x66efc4;
  for (const { x, z, id, beacon } of layout.rooms) {
    const trim = focused === id ? 0x75cfff : 0x526c89;
    box(x, -0.48, z, 16, 0.64, 12, ink);
    box(x, -0.15, z, 16, 0.16, 12, trim);
    box(x, -0.045, z, 15.8, 0.09, 11.8, 0xa5bbca);
    for (let i = -5; i <= 5; i++) box(x, 0.002, z + i, 15.78, 0.004, 0.012, 0x91a8bf);
    box(x, 0.62, z - 5.86, 15.8, 1.24, 0.18, 0x58708e);
    box(x - 7.84, 0.62, z, 0.16, 1.24, 11.8, 0x69829c);
    box(x, 1.28, z - 5.86, 15.9, 0.08, 0.23, trim);
    box(x - 7.84, 1.28, z, 0.24, 0.08, 11.95, trim);
    for (let i = -2; i <= 2; i++) {
      box(x + i * 2.75, 0.77, z - 5.75, 2.5, 0.68, 0.08, 0x9cdcec);
      box(x + i * 2.75, 0.42, z - 5.66, 2.59, 0.09, 0.25, 0xc8deed);
    }
    for (const side of [-1, 1]) {
      const px = x + side * 7.08,
        pz = z + 5.12;
      shadow(px, pz, 0.63, 0.46);
      box(px, 0.28, pz, 0.65, 0.56, 0.65, 0xeff0df);
      for (let n = -1; n <= 1; n++)
        box(
          px + n * 0.21,
          0.8,
          pz + n * 0.12,
          0.25,
          1.15 - Math.abs(n) * 0.48,
          0.29,
          n === 0 ? 0x2da285 : 0x5fc593,
        );
    }
    box(x + 7, 1, z - 5, 0.15, 2, 0.15, ink);
    glow(x + 7, 2, z - 5, beacon ? 0.36 : 0.19, beacon ? amber : mint);
  }
  for (const { x, z, kind, locked, scale: s } of layout.desks) {
    const studio = kind === "studio";
    const accent =
      kind === "command" ? 0x2e7090 : kind === "booth" ? 0x815ba5 : studio ? 0x3c877e : 0x526476;
    const part = (dx: number, y: number, dz: number, w: number, h: number, d: number, c: number) =>
      box(x + dx * s, y * s, z + dz * s, w * s, h * s, d * s, c);
    part(0, 0.01, 0, 4.48, 0.02, 3.22, accent);
    shadow(x, z, 2.1 * s, 1.36 * s);
    for (const side of [-1, 1]) part(1.45 * side, 0.39, 0.18, 0.24, 0.76, 0.66, ink);
    part(0, 0.8, 0.18, 3.55, 0.14, 0.89, kind === "command" ? 0xf3c080 : 0xefe6d8);
    for (const dx of kind === "booth" ? [-0.86, 0.86] : [0]) {
      part(dx, 0.9, 0.48, 0.54, 0.08, 0.17, ink);
      part(dx, 1.1, 0.53, 0.64, 0.38, 0.08, ink);
      part(dx, 1.1, 0.58, 0.51, 0.27, 0.03, 0x7bcaf4);
    }
    if (studio) {
      part(0, 0.25, 1, 3.44, 0.46, 0.68, 0x78c1ac);
      part(0, 0.51, 0.69, 3.44, 0.76, 0.17, 0x428b87);
      glow(x + 1.43 * s, 1.06 * s, z + 0.2 * s, 0.16 * s, locked ? amber : mint);
    }
    if (kind === "booth")
      for (const side of [-1, 1]) part(1.9 * side, 0.6, -0.1, 0.1, 1.2, 2.32, 0xb091cc);
  }
  const orbPeople: Person[] = [];
  for (const a of layout.people) {
    if (a.slot === "you" && a.full) continue;
    const s = a.scale;
    shadow(a.x, a.z, 0.49 * s, 0.41 * s);
    if ((a.threadId && a.threadId === selected) || a.state.motion === "hand_raise")
      glow(a.x, 2.1 * s, a.z, 0.13 * s, a.threadId === selected ? 0xf2ffff : amber);
    if (a.full) {
      if (a.state.state !== "waiting_lock") {
        box(a.x, 0.25 * s, a.z, 0.24 * s, 0.5 * s, 0.24 * s, ink);
        box(a.x, 0.48 * s, a.z, 0.62 * s, 0.1 * s, 0.54 * s, ink);
        box(a.x, 0.75 * s, a.z - 0.23 * s, 0.62 * s, 0.56 * s, 0.1 * s, ink);
      }
    } else {
      orbPeople.push(a);
      orbs.push([a.x, 1.35 * s, a.z, 0.4 * s, 0.4 * s, 0.4 * s, familyColor[a.slot]]);
    }
  }
  function batch(parts: Part[], geometry: THREE.BufferGeometry, material: THREE.Material) {
    const mesh = new THREE.InstancedMesh(geometry, material, parts.length);
    const matrix = new THREE.Matrix4(),
      color = new THREE.Color();
    parts.forEach(([x, y, z, w, h, d, c], i) => {
      mesh.setMatrixAt(i, matrix.makeScale(w, h, d).setPosition(x, y, z));
      mesh.setColorAt(i, color.setHex(c));
    });
    group.add(mesh);
    return mesh;
  }
  batch(blocks, new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
  batch(lights, new THREE.SphereGeometry(1, 12, 8), new THREE.MeshBasicMaterial());
  batch(
    shadows,
    new THREE.SphereGeometry(1, 12, 6),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.32, depthWrite: false }),
  );
  const orbMesh = batch(orbs, new THREE.SphereGeometry(1, 16, 10), new THREE.MeshBasicMaterial());
  batch(
    orbs.map(([x, y, z, w, h, d, c]) => [x, y, z, w * 1.34, h * 1.34, d * 1.34, c]),
    new THREE.SphereGeometry(1, 12, 8),
    new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.27,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  return {
    group,
    orbMesh,
    orbPeople,
    dispose() {
      group.removeFromParent();
      for (const mesh of group.children)
        if (mesh instanceof THREE.InstancedMesh) {
          mesh.geometry.dispose();
          mesh.material.dispose();
          mesh.dispose();
        }
    },
  };
}

type Rig = Awaited<ReturnType<ReturnType<typeof createSpaceAvatarPool>["retain"]>>;
interface Occupant {
  person: Person;
  rig?: Rig;
  facing?: number;
  avatarFallback?: SpaceAvatarFallback;
  remaining: number;
}
const duration = SPACE_TRANSITION_DURATION_MS;
const ease = (t: number) => t * t * (3 - 2 * t);
const pixel = new THREE.Vector3();

export function createSpaceStage(
  canvas: HTMLCanvasElement,
  target: SpaceAvatarTarget | null | undefined,
  labels: ReadonlyMap<string, HTMLElement>,
  fallback: (reason: string) => void,
  onAvatarFallback?: (reasons: ReadonlySet<SpaceAvatarFallback>) => void,
) {
  // Three.js はコンテキスト生成失敗をコンソールに出力するため、先に可用性を確認する。
  const context = canvas.getContext("webgl2", {
    antialias: false,
    powerPreference: "low-power",
    alpha: false,
  });
  if (!context || context.isContextLost()) throw new Error("WebGL unavailable");
  const renderer = new THREE.WebGLRenderer({
    context,
    canvas,
    antialias: false,
    powerPreference: "low-power",
    alpha: false,
  });
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x111b2a);
  const sun = new THREE.DirectionalLight(0xfff0da, 2.1);
  sun.position.set(4, 10, 7);
  scene.add(sun, new THREE.HemisphereLight(0xe6f5ff, 0xbcb7df, 1.85));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 4000);
  const direction = new THREE.Vector3(1, 1, 1).normalize();
  const pool = createSpaceAvatarPool(target);
  const occupants = new Map<string, Occupant>();
  const events = new AbortController();
  const { signal } = events;
  const view = new THREE.Vector3(),
    goal = new THREE.Vector3();
  const you = new THREE.Vector2(),
    from = new THREE.Vector2(),
    to = new THREE.Vector2();
  let walking = 0;
  let manualYou = false,
    youHeading = 0.48;
  const bounds = new THREE.Box2();
  const marker = new THREE.Group();
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.55, 32),
    new THREE.MeshBasicMaterial({ color: 0x111b2a, transparent: true, opacity: 0.32 }),
  );
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.55, 0.64, 32),
    new THREE.MeshBasicMaterial({ color: 0xffce5c }),
  );
  marker.add(shadow, ring);
  marker.rotation.x = -Math.PI / 2;
  scene.add(marker);
  const arrows = new Map<string, "left" | "right" | "up" | "down">([
    ["ArrowLeft", "left"],
    ["ArrowRight", "right"],
    ["ArrowUp", "up"],
    ["ArrowDown", "down"],
  ] as const);
  const pressedArrows = new Set<"left" | "right" | "up" | "down">();
  const velocity = new THREE.Vector2();
  let tapRemainingMs = 0;
  const hasKeys = () => pressedArrows.size > 0 || tapRemainingMs > 0;
  const stepping = () => (pressedArrows.size ? velocity.lengthSq() > 0 : tapRemainingMs > 0);
  function setDirection() {
    const sx = Number(pressedArrows.has("right")) - Number(pressedArrows.has("left"));
    const sy = Number(pressedArrows.has("down")) - Number(pressedArrows.has("up"));
    if (!sx && !sy) tapRemainingMs = 0;
    velocity.set(sx + sy, sy - sx).normalize();
  }
  function clearArrows() {
    pressedArrows.clear();
    tapRemainingMs = 0;
  }
  function advanceYou(ms: number) {
    if (stepping()) {
      const elapsed = Math.min(ms, 100, pressedArrows.size ? Infinity : tapRemainingMs);
      tapRemainingMs = Math.max(0, tapRemainingMs - elapsed);
      const x = you.x,
        z = you.y;
      you.addScaledVector(velocity, (elapsed * 6.5) / 1000).clamp(bounds.min, bounds.max);
      const dx = you.x - x,
        dz = you.y - z;
      if (dx || dz) {
        youHeading = Math.atan2(dx, dz);
        const { x: px0, y: py0 } = pixel.set(x, 1, z).project(camera);
        const { x: px1, y: py1 } = pixel.set(you.x, 1, you.y).project(camera);
        if (Math.abs(px0) > 1.05 || Math.abs(py0) > 1.05) {
          manualCamera = true;
          goal.x = you.x;
          goal.y = you.y;
        } else {
          // 画面の外へ進む軸だけ追従し、中央へ戻る動きは妨げない。
          if ((px1 > 0.68 && px1 > px0) || (px1 < -0.68 && px1 < px0)) {
            const h = (dx - dz) / 2;
            manualCamera = true;
            goal.x += h;
            goal.y -= h;
          }
          if ((py1 > 0.68 && py1 > py0) || (py1 < -0.68 && py1 < py0)) {
            const v = (dx + dz) / 2;
            manualCamera = true;
            goal.x += v;
            goal.y += v;
          }
        }
      }
    } else if (walking > 0) {
      walking = Math.max(0, walking - ms);
      you.lerpVectors(from, to, ease(1 - walking / duration));
    }
    marker.position.set(you.x, 0.025, you.y);
  }
  let input: StageInput | undefined;
  let office: Layout = { rooms: [], desks: [], people: [], rowCounts: new Map() };
  let furniture: ReturnType<typeof buildFurniture> | undefined;
  let width = 1,
    height = 1;
  let running = false;
  let transition = 0;
  let initialized = false;
  let manualCamera = false;
  let furnitureKey = "";
  let labelsDirty = true;
  const moving = () => view.distanceToSquared(goal) > 0.000001;
  const loop = createSpaceLoop(
    () => ({
      visible: !!input && input.visible !== false && !signal.aborted,
      documentHidden: document.hidden,
      motionMode: input?.motionMode ?? "eco",
      hasCameraMotion: moving(),
      hasActiveTransition: stepping() || walking > 0 || transition > 0,
      hasRunningOrAttentionAgent: running,
    }),
    draw,
  );

  function focus() {
    manualCamera = false;
    const selected = office.rooms.find((r) => r.id === input?.focusedProjectId);
    const rooms = selected ? [selected] : office.rooms;
    const bounds = new THREE.Box2();
    for (const room of rooms) bounds.expandByPoint(new THREE.Vector2(room.x, room.z));
    const center = bounds.getCenter(new THREE.Vector2());
    const size = bounds.getSize(new THREE.Vector2());
    const span = size.x + size.y + ROOM_WIDTH + ROOM_DEPTH;
    goal.set(center.x, center.y, Math.min(width / (span * 0.76), height / (span * 0.44 + 3.5)));
    if (!initialized) view.copy(goal);
    initialized = true;
    loop.refresh();
  }
  let proximate: SpaceTarget | null = null;
  let destination: SpaceTarget | null = null;
  let preserve = false;
  const sizes = new Map<string, { w: number; h: number }>();
  function jump(target: SpaceTarget) {
    const a = office.people.find((person) => person.threadId === target.threadId);
    if (!a) return;
    clearArrows();
    manualYou = manualCamera = true;
    destination = target;
    // 次の描画より先に Enter を受けても移動先を開く。
    proximate = target;
    input?.onProximity?.(target);
    from.copy(you);
    to.set(a.x, a.z + 1.9 * a.scale);
    goal.set(a.x, a.z, Math.max(view.z, Math.min(width / 12, height / 10)));
    walking = duration;
    youHeading = Math.atan2(to.x - from.x, to.y - from.y);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      walking = 0;
      you.copy(to);
      view.copy(goal);
    }
    labelsDirty = true;
    loop.refresh();
  }
  function resize() {
    sizes.clear();
    width = Math.max(canvas.clientWidth, 1);
    height = Math.max(canvas.clientHeight, 1);
    renderer.setDrawingBufferSize(
      width,
      height,
      spacePixelRatio(width, height, window.devicePixelRatio || 1),
    );
    camera.left = -width / 2;
    camera.right = width / 2;
    camera.top = height / 2;
    camera.bottom = -height / 2;
    labelsDirty = true;
    if (!input) return;
    // パネル開閉で表示領域が変わっても、手動操作後は中心と倍率を維持する。
    if (preserve) {
      camera.updateProjectionMatrix();
      pixel.set(you.x, 0.7, you.y).project(camera);
      const dx = ((pixel.x - THREE.MathUtils.clamp(pixel.x, -0.82, 0.82)) * width) / 2;
      const dy = ((pixel.y - THREE.MathUtils.clamp(pixel.y, -0.82, 0.82)) * height) / 2;
      if (dx || dy) pan(-dx, dy);
    }
    if (manualCamera) loop.refresh();
    else focus();
  }
  // 画面上で重なる札を間引く。全席には常設の選択欄からも移動できる。
  function projectLabels() {
    const occupied: { x: number; y: number; w: number; h: number }[] = [];
    function label(
      key: string,
      x: number,
      y: number,
      z: number,
      minZoom = 0,
      compact = false,
      important = false,
      short = false,
    ) {
      const el = labels.get(key);
      if (!el) return;
      if (el.dataset.compact !== String(compact) || el.dataset.short !== String(short)) {
        el.dataset.short = String(short);
        el.dataset.compact = String(compact);
        for (const part of el.querySelectorAll<HTMLElement>("[data-plate-detail]"))
          part.hidden = compact || (short && part.tagName === "SMALL");
        sizes.delete(key);
      }
      let size = sizes.get(key);
      if (!size) {
        size = { w: el.offsetWidth / 2, h: el.offsetHeight / 2 };
        sizes.set(key, size);
      }
      pixel.set(x, y, z).project(camera);
      let px = ((pixel.x + 1) * width) / 2,
        py = ((1 - pixel.y) * height) / 2;
      const { w, h } = size;
      const overlaps = () =>
        occupied.some((b) => Math.abs(b.x - px) < w + b.w + 3 && Math.abs(b.y - py) < h + b.h + 3);
      if (important && Math.abs(pixel.x) < 1.15 && Math.abs(pixel.y) < 1.15) {
        px = THREE.MathUtils.clamp(px, w, width - w);
        py = THREE.MathUtils.clamp(py, h, height - h - 76);
        const base = py;
        for (let i = 1; i <= 30 && overlaps(); i++) {
          const y = base + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * (2 * h + 4);
          if (y >= h && y <= height - h - 76) py = y;
        }
      }
      const hide =
        camera.zoom < minZoom ||
        px < w ||
        py < h ||
        px > width - w ||
        py > height - h - 76 ||
        overlaps();
      el.style.visibility = hide ? "hidden" : "visible";
      if (!hide) occupied.push({ x: px, y: py, w, h });
      el.style.transform = `translate(${px.toFixed(1)}px,${py.toFixed(1)}px) translate(-50%,-50%)`;
    }
    const priority = (a: Person) =>
      a.id === input?.selectedThreadId
        ? 0
        : a.id === proximate?.threadId
          ? 1
          : a.state.state === "needs_human"
            ? 2
            : a.state.state === "error"
              ? 3
              : a.state.state === "running"
                ? 5
                : 6;
    const agents = office.people
      .filter((a) => a.threadId)
      .sort((a, b) => priority(a) - priority(b));
    function plate(a: Person) {
      const rank = priority(a);
      label(
        `agent:${a.id}`,
        a.x,
        2.1 * a.scale,
        a.z,
        rank === 6 && ["idle", "completed", "celebrating"].includes(a.state.state)
          ? 18 / a.scale
          : 0,
        rank > 1 && camera.zoom < 26 / a.scale,
        rank <= 1,
        rank > 1 && camera.zoom < 35 / a.scale,
      );
    }
    for (const a of agents) if (priority(a) < 4) plate(a);
    for (const r of office.rooms)
      label(
        `room:${r.id}`,
        r.x - 7.35,
        2.3,
        r.z - 5.3,
        0,
        false,
        agents.some(
          (a) => a.projectId === r.id && ["needs_human", "error"].includes(a.state.state),
        ),
      );
    for (const a of agents) if (priority(a) > 4) plate(a);
    for (const d of office.desks) {
      if (d.kind === "studio") {
        label(
          `desk:${d.id}`,
          d.x + 1.43 * d.scale,
          1.68 * d.scale,
          d.z + 0.2 * d.scale,
          30 / d.scale,
        );
      } else {
        label(`desk:${d.id}`, d.x, 0.04, d.z + 1.5 * d.scale, 30 / d.scale);
      }
    }
    if (marker.visible) label("agent:@you", you.x, 2.42 * marker.scale.x, you.y);
  }
  function draw(ms: number) {
    transition = Math.max(0, transition - ms);
    if (stepping() || moving() || walking > 0) labelsDirty = true;
    if (moving()) {
      view.lerp(goal, 1 - Math.exp(-ms / 130));
      if (!moving()) view.copy(goal);
    }
    const center = camera.position.set(view.x, 0.7, view.y).clone();
    camera.position.addScaledVector(direction, 1800);
    camera.lookAt(center);
    camera.zoom = view.z;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    advanceYou(ms);
    if (labelsDirty) {
      const next =
        destination && (walking > 0 || destination.threadId)
          ? destination
          : resolveSpaceProximity(proximate, { x: you.x, z: you.y }, office.people, office.rooms);
      if (!walking && !destination?.threadId) destination = null;
      if (next?.projectId !== proximate?.projectId || next?.threadId !== proximate?.threadId) {
        proximate = next;
        input?.onProximity?.(next);
      }
    }
    const live = input?.motionMode === "live";
    for (const o of occupants.values()) {
      const { person: a, rig } = o;
      o.remaining = Math.max(0, o.remaining - ms);
      if (!rig) continue;
      const seated = a.threadId !== null;
      const walk = !seated && (stepping() || walking > 0);
      const action = a.state.motion;
      const animate = live || o.remaining > 0;
      const motion = walk
        ? "walk"
        : !animate || (action === "celebrate" && !o.remaining)
          ? "idle"
          : action;
      const root = rig.vrm.scene;
      if (!seated) {
        root.position.set(you.x, 0, you.y);
        root.rotation.y = (o.facing ?? 0) + youHeading;
      } else {
        root.position.set(a.x, -0.29 * a.scale, a.z);
      }
      rig.pose(motion, animate || walk ? Math.min(ms, 100) / 1000 : 0, {
        seated,
        review: live && a.review,
      });
    }
    if (labelsDirty) {
      projectLabels();
      labelsDirty = false;
    }
    renderer.render(scene, camera);
  }
  // 同じアセットを使う複数の席があるため、現在の席から通知の理由を集計する。
  function publishAvatarFallbacks() {
    const reasons = new Set<SpaceAvatarFallback>();
    for (const o of occupants.values()) if (o.avatarFallback) reasons.add(o.avatarFallback);
    onAvatarFallback?.(reasons);
  }
  async function load(o: Occupant) {
    const { slot, asset, id } = o.person;
    const valid = () => !signal.aborted && occupants.get(id) === o;
    try {
      let rig: Rig;
      let reason: SpaceAvatarFallback | undefined;
      try {
        rig = await pool.retain(slot, asset);
      } catch (error) {
        if (!valid() || !asset) throw error;
        reason = error instanceof AvatarBudgetError ? "budget" : "load";
        rig = await pool.retain(slot);
      }
      if (!valid()) return rig.release();
      o.rig = rig;
      o.facing = rig.vrm.scene.rotation.y;
      const head = rig.vrm.humanoid.getNormalizedBoneNode("head");
      const size = head?.getWorldPosition(new THREE.Vector3()).y ?? 1.48;
      rig.vrm.scene.scale.setScalar((o.person.scale * 1.48) / Math.max(0.1, size));
      scene.add(rig.vrm.scene);
      if (reason) {
        o.avatarFallback = reason;
        publishAvatarFallbacks();
      }
      loop.refresh();
    } catch {
      if (valid()) fail("vrm-load");
    }
  }
  function update(next: StageInput, layout: Layout) {
    if (signal.aborted) return;
    // 明示した担当者は歩行開始まで固定する。退席済みの対象は解除する。
    if (
      destination?.threadId &&
      !layout.people.some(
        (a) => a.threadId === destination?.threadId && a.projectId === destination?.projectId,
      )
    )
      destination = null;
    const explicitSelect = input !== undefined && input.selectionToken !== next.selectionToken;
    const refocus =
      !input ||
      explicitSelect ||
      input.focusedProjectId !== next.focusedProjectId ||
      (!next.focusedProjectId && office.rooms.length !== layout.rooms.length);
    const visitor = layout.people.find((a) => !a.threadId);
    const selected =
      input?.focusedProjectId !== next.focusedProjectId ||
      input?.selectedThreadId !== next.selectedThreadId ||
      explicitSelect;
    if (selected) {
      preserve = next.selectionOrigin === "proximity";
      if (preserve) manualYou = manualCamera = true;
      else
        destination = visitor
          ? { projectId: visitor.projectId, threadId: next.selectedThreadId }
          : null;
    }
    if (!visitor || selected || next.visible === false) clearArrows();
    marker.visible = !!visitor;
    if (!visitor) {
      walking = 0;
    } else {
      marker.scale.setScalar(visitor.scale);
      bounds.makeEmpty();
      for (const room of layout.rooms) bounds.expandByPoint(new THREE.Vector2(room.x, room.z));
      bounds.expandByVector(new THREE.Vector2(ROOM_WIDTH / 2 + 1.5, ROOM_DEPTH / 2 + 1.5));
      if (!office.rooms.length) {
        manualYou = false;
        walking = 0;
        youHeading = 0.48;
        you.set(visitor.x, visitor.z);
        from.copy(you);
        to.copy(you);
      } else if (
        (selected && !preserve) ||
        (!manualYou && (visitor.x !== to.x || visitor.z !== to.y))
      ) {
        manualYou = false;
        from.copy(you);
        to.set(visitor.x, visitor.z);
        walking = from.equals(to) ? 0 : duration;
        if (walking) youHeading = Math.atan2(to.x - from.x, to.y - from.y);
      } else if (manualYou) you.clamp(bounds.min, bounds.max);
    }
    running = layout.people.some(
      (a) => a.state.motion === "typing" || a.state.motion === "hand_raise",
    );
    transition = 0;
    const desired = new Map(layout.people.filter((a) => a.full).map((a) => [a.id, a]));
    let removedFallback = false;
    for (const [key, o] of occupants) {
      const a = desired.get(key);
      if (!a || o.person.asset?.sha256 !== a.asset?.sha256 || o.person.slot !== a.slot) {
        o.rig?.release();
        occupants.delete(key);
        if (o.avatarFallback) removedFallback = true;
      }
    }
    if (removedFallback) publishAvatarFallbacks();
    for (const [id, a] of desired) {
      const old = occupants.get(id);
      if (old) {
        if (old.person.state.motion !== a.state.motion) old.remaining = duration;
        if (old.rig) old.rig.vrm.scene.scale.multiplyScalar(a.scale / old.person.scale);
        old.person = a;
        transition = Math.max(transition, old.remaining);
      } else {
        const remaining = a.state.motion === "celebrate" ? duration : 0;
        const o = { person: a, remaining };
        occupants.set(id, o);
        transition = Math.max(transition, remaining);
        void load(o);
      }
    }
    input = next;
    office = layout;
    sizes.clear();
    labelsDirty = true;
    const key = JSON.stringify([
      next.focusedProjectId,
      next.selectedThreadId,
      layout.rooms,
      layout.desks,
      layout.people.map((a) => [
        a.id,
        a.slot,
        a.x,
        a.z,
        a.full,
        a.scale,
        a.state.motion === "hand_raise",
      ]),
    ]);
    if (furnitureKey !== key) {
      furnitureKey = key;
      furniture?.dispose();
      furniture = buildFurniture(layout, next.focusedProjectId, next.selectedThreadId);
      scene.add(furniture.group);
    }
    if (refocus && !preserve && (selected || !manualYou)) focus();
    else loop.refresh();
  }

  function zoom(factor: number) {
    manualCamera = true;
    goal.z = THREE.MathUtils.clamp(goal.z * factor, 1, 220);
    loop.refresh();
  }
  function pan(dx: number, dy: number) {
    manualCamera = true;
    goal.x -= (dx + dy * Math.sqrt(3)) / (Math.SQRT2 * goal.z);
    goal.y += (dx - dy * Math.sqrt(3)) / (Math.SQRT2 * goal.z);
    loop.refresh();
  }
  function pick(event: PointerEvent) {
    if (!input || !furniture) return;
    const rect = canvas.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(
      new THREE.Vector2(
        ((event.clientX - rect.left) * 2) / width - 1,
        1 - ((event.clientY - rect.top) * 2) / height,
      ),
      camera,
    );
    const orbHit = ray.intersectObject(furniture.orbMesh)[0];
    let agent = furniture.orbPeople[orbHit?.instanceId ?? -1];
    let nearest = orbHit?.distance ?? Infinity;
    for (const { person, rig } of occupants.values()) {
      if (!rig) continue;
      const hit = ray.intersectObject(rig.vrm.scene)[0];
      if (hit && hit.distance < nearest) {
        agent = person;
        nearest = hit.distance;
      }
    }
    if (agent?.threadId) return input.onSelectAgent(agent.projectId, agent.threadId);
    const ground = ray.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0)),
      new THREE.Vector3(),
    );
    const room = office.rooms.find(
      (r) =>
        ground &&
        Math.abs(ground.x - r.x) <= ROOM_WIDTH / 2 &&
        Math.abs(ground.z - r.z) <= ROOM_DEPTH / 2,
    );
    if (room) input.onSelectRoom(room.id);
  }
  const pointers = new Map<number, THREE.Vector2>();
  let dragged = false;
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      dragged = pointers.size > 0;
      pointers.set(e.pointerId, new THREE.Vector2(e.clientX, e.clientY));
    },
    { signal },
  );
  canvas.addEventListener(
    "pointermove",
    (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const point = new THREE.Vector2(e.clientX, e.clientY);
      if (!dragged && prev.distanceTo(point) < 4) return;
      dragged = true;
      const other = [...pointers.values()].find((p) => p !== prev);
      if (other) zoom(point.distanceTo(other) / Math.max(1, prev.distanceTo(other)));
      else pan(point.x - prev.x, point.y - prev.y);
      prev.copy(point);
    },
    { signal },
  );
  canvas.addEventListener(
    "pointerup",
    (e) => {
      if (pointers.delete(e.pointerId) && !dragged) pick(e);
    },
    { signal },
  );
  canvas.addEventListener("lostpointercapture", (e) => pointers.delete(e.pointerId), { signal });
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    },
    { passive: false, signal },
  );
  function excluded(target: EventTarget | null) {
    const el = target instanceof Element ? target : document.activeElement;
    return (
      canvas.closest("[inert], [hidden]") ||
      document.querySelector("dialog[open]") ||
      el?.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], #ap-right, [role="listbox"], [role="menu"], [role="menubar"], [role="tablist"], [role="tab"], [role="radiogroup"], [role="slider"], [role="tree"]',
      ) ||
      (el?.closest("#ap-left") && !el.closest("[data-space-nav]"))
    );
  }
  const modifier = (key: string) => key === "Meta" || key === "Control" || key === "Alt";
  function stopKeys() {
    clearArrows();
    loop.refresh();
  }
  window.addEventListener("blur", stopKeys, { signal });
  window.addEventListener(
    "focusin",
    (e) => {
      if (hasKeys() && excluded(e.target)) stopKeys();
    },
    { signal },
  );
  window.addEventListener(
    "keyup",
    (e) => {
      if (modifier(e.key) && pressedArrows.size) return stopKeys();
      const arrow = arrows.get(e.key);
      if (!arrow || !pressedArrows.delete(arrow)) return;
      if (pressedArrows.size) setDirection();
      loop.refresh();
    },
    { signal },
  );
  window.addEventListener(
    "keydown",
    (e) => {
      // macOS では Command を押したまま離した矢印の keyup が届かない。
      if (modifier(e.key) || e.metaKey || e.ctrlKey || e.altKey) {
        if (hasKeys()) stopKeys();
        return;
      }
      if (
        !input ||
        input.visible === false ||
        document.hidden ||
        !office.rooms.length ||
        e.defaultPrevented ||
        e.isComposing ||
        excluded(e.target)
      )
        return;
      if (document.activeElement === canvas && (e.key === "Enter" || e.key.toLowerCase() === "n")) {
        e.preventDefault();
        if (!e.repeat) {
          if (e.key === "Enter") input.onInspect?.();
          else input.onAttention?.(e.shiftKey ? -1 : 1);
        }
        return;
      }
      const arrow = arrows.get(e.key);
      if (arrow && e.shiftKey) clearArrows();
      if (arrow && !e.shiftKey) {
        if (
          document.activeElement?.closest("[data-space-floor],[data-space-nav]") &&
          document.activeElement !== canvas
        )
          canvas.focus({ preventScroll: true });
        destination = null;
        pressedArrows.add(arrow);
        if (!e.repeat) tapRemainingMs = 150;
        setDirection();
        manualYou = true;
        walking = 0;
        loop.refresh();
      } else
        switch (e.key) {
          case "ArrowLeft":
            pan(65, 0);
            break;
          case "ArrowRight":
            pan(-65, 0);
            break;
          case "ArrowUp":
            pan(0, 65);
            break;
          case "ArrowDown":
            pan(0, -65);
            break;
          case "+":
          case "=":
            zoom(1.25);
            break;
          case "-":
            zoom(0.8);
            break;
          case "Home":
            focus();
            break;
          default:
            return;
        }
      e.preventDefault();
    },
    { signal },
  );
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  document.addEventListener(
    "visibilitychange",
    () => (document.hidden ? stopKeys() : loop.refresh()),
    { signal },
  );
  canvas.addEventListener(
    "webglcontextlost",
    (e) => {
      e.preventDefault();
      fail("webglcontextlost");
    },
    { signal },
  );
  function fail(reason: string) {
    dispose();
    fallback(reason);
  }
  function dispose() {
    if (signal.aborted) return;
    clearArrows();
    events.abort();
    observer.disconnect();
    loop.dispose();
    pool.dispose();
    occupants.clear();
    publishAvatarFallbacks();
    furniture?.dispose();
    for (const mesh of [shadow, ring]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    scene.clear();
    renderer.dispose();
  }
  return { update, jump, zoom, focus, dispose };
}
