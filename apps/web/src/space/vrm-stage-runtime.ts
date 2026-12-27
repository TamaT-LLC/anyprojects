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
  excludedForShortcuts,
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
export interface StageView {
  youX: number;
  youZ: number;
  goalX: number;
  goalY: number;
  zoom: number;
}
export interface StageInput extends Space2DFloorProps {
  selectedArenaId?: string | null;
  selectionToken?: number;
  selectionOrigin?: "pointer" | "proximity" | "jump";
  onProximity?: (target: SpaceTarget | null) => void;
  onInspect?: () => void;
  onOpenDirectory?: () => void;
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
  projectId: string;
  arenaId?: string;
  id: string;
  kind: "command" | "worktree" | "studio" | "booth";
  label: string;
  locked?: boolean;
  ready?: boolean;
  screens?: number;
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
  reviewOf?: string | undefined;
  full: boolean;
  scale: number;
  state: ReturnType<typeof deriveSpaceAgentState>;
}
// 床面の重なり順は席数やアバター倍率に依存させない。
export const YOU_MARKER_Y = 0.029;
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
        projectId: r.projectId,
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
        const model = summary?.executionModel?.trim();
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
          reviewOf: summary?.reviewOfThreadId ?? undefined,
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
        zone("worktree", d.index, p.summariesById[d.threadId]?.worktreeBranch?.trim() ?? ""),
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
      desk.arenaId = b.id;
      desk.screens = Math.max(1, Math.min(b.candidates.length, 6));
      desk.ready = !!p.readyArenas?.has(b.id);
      group(desk, b.candidates);
    }
    if (youProjectId === r.projectId) {
      const selected = people.find((a) => a.threadId === floor.you?.threadId);
      const destination = desks.find((d) =>
        selected
          ? d.id === selected.deskId
          : !!p.selectedArenaId && d.arenaId === p.selectedArenaId && d.projectId === r.projectId,
      );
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

function officePalette(canvas?: HTMLCanvasElement) {
  const style = canvas && getComputedStyle(canvas),
    root = canvas && getComputedStyle(document.documentElement);
  const token = (name: string, fallback: number) => {
    const value = style?.getPropertyValue(name).trim() || root?.getPropertyValue(name).trim();
    return value ? new THREE.Color(fallback).setStyle(value).getHex() : fallback;
  };
  return {
    well: token("--bg-well", 0x090a0c),
    panel: token("--bg-panel", 0x111215),
    canvas: token("--bg-canvas", 0x17181b),
    raised: token("--bg-raised", 0x222428),
    wall: token("--fg-subtle", 0x71717a),
    muted: token("--fg-muted", 0xa4a7af),
    light: token("--fg-default", 0xf4f4f5),
    accent: token("--accent-fg", 0xa2d5ff),
    danger: token("--danger-fg", 0xfda4af),
    amber: token("--privileged-fg", 0xfcd34d),
    success: token("--success-fg", 0x86efac),
  };
}
type Palette = ReturnType<typeof officePalette>;
type Part = [number, number, number, number, number, number, number, number?];
function fillInstances(mesh: THREE.InstancedMesh, parts: Part[]) {
  const matrix = new THREE.Matrix4(),
    rotation = new THREE.Matrix4(),
    color = new THREE.Color();
  mesh.count = parts.length;
  parts.forEach(([x, y, z, w, h, d, c, angle], i) => {
    matrix.makeScale(w, h, d);
    if (angle) matrix.premultiply(rotation.makeRotationY(angle));
    mesh.setMatrixAt(i, matrix.setPosition(x, y, z));
    mesh.setColorAt(i, color.setHex(c));
  });
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.boundingSphere = null;
}
function releaseBatch(mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.Material>) {
  mesh.removeFromParent();
  mesh.geometry.dispose();
  mesh.material.dispose();
  mesh.dispose();
}
function reviewLinks(layout: Layout) {
  const byId = new Map(layout.people.map((a) => [a.id, a]));
  return layout.people.flatMap((a) => {
    const target = a.reviewOf && byId.get(a.reviewOf);
    return target && target.projectId === a.projectId && target !== a
      ? [[a.x, a.z, target.x, target.z, a.scale] as const]
      : [];
  });
}
function buildFurniture(layout: Layout, c: Palette, links: ReturnType<typeof reviewLinks>) {
  const blocks: Part[] = [];
  const box = (...p: Part) => blocks.push(p);
  const counts = { screens: 0, ready: 0, bands: links.length, locks: 0 };
  if (layout.rooms.length) {
    const xs = layout.rooms.map((r) => r.x),
      zs = layout.rooms.map((r) => r.z);
    const left = Math.min(...xs) - 8.6,
      right = Math.max(...xs) + 8.6,
      back = Math.min(...zs) - 6.6,
      front = Math.max(...zs) + 6.6;
    box((left + right) / 2, -0.23, (front + back) / 2, right - left, 0.32, front - back, c.panel);
    for (const x of new Set(xs))
      if (x + 9 < right)
        box(x + 8.75, -0.06, (front + back) / 2, 1.6, 0.04, front - back, c.canvas);
    for (const z of new Set(zs))
      if (z + 7 < front)
        box((left + right) / 2, -0.055, z + 6.75, right - left, 0.04, 1.6, c.canvas);
  }
  for (const { x, z } of layout.rooms) {
    box(x, -0.045, z, 15.8, 0.09, 11.8, c.raised);
    for (const sign of [-1, 1]) {
      box(x + sign * 4.6, 0.56, z - 5.86, 6.6, 1.12, 0.17, c.wall);
      box(x - 7.84, 0.56, z + sign * 3.6, 0.17, 1.12, 4.6, c.wall);
      box(x + sign * 1.3, 0.68, z - 5.86, 0.2, 1.36, 0.25, c.muted);
      box(x - 7.84, 0.68, z + sign * 1.3, 0.25, 1.36, 0.2, c.muted);
    }
    box(x, 0.01, z - 5.78, 2.6, 0.02, 0.32, c.wall);
    box(x - 7.76, 0.01, z, 0.32, 0.02, 2.6, c.wall);
  }
  for (const [x, z, u, v, s] of links)
    box(
      (x + u) / 2,
      0.024,
      (z + v) / 2,
      Math.hypot(u - x, v - z),
      0.004,
      0.18 * s,
      c.muted,
      Math.atan2(z - v, u - x),
    );
  for (const { x, z, kind, locked, ready, screens, scale: s } of layout.desks) {
    const part = (
      dx: number,
      y: number,
      dz: number,
      w: number,
      h: number,
      d: number,
      color: number,
    ) => box(x + dx * s, y * s, z + dz * s, w * s, h * s, d * s, color);
    const command = kind === "command",
      studio = kind === "studio";
    part(0, 0.008, 0, 4.48, 0.016, 3.22, command ? c.wall : c.canvas);
    if (command) {
      part(0, 0.28, -1.42, 3.65, 0.56, 0.35, c.raised);
      for (const side of [-1, 1]) {
        part(0, 0.018, side * 1.56, 4.4, 0.004, 0.06, c.muted);
        part(side * 2.17, 0.018, 0, 0.06, 0.004, 3.08, c.muted);
      }
    }
    for (const side of [-1, 1]) part(side * 1.4, 0.39, 0.24, 0.18, 0.78, 0.78, c.wall);
    part(0, 0.8, 0.43, command ? 4 : 3.5, 0.13, studio ? 1.15 : 0.7, c.muted);
    if (kind === "worktree") part(0, 0.92, 0.82, 3.7, 0.32, 0.09, c.wall);
    const n = screens ?? (command ? 3 : 1);
    if (screens) counts.screens += screens;
    for (let i = 0; i < n; i++) {
      const dx = ((i - (n - 1) / 2) * 3.5) / n,
        w = Math.min(1.15, 3.1 / n),
        dz = command ? -1.42 : 0.69,
        y = command ? 1.48 : 1.21;
      part(dx, y - 0.25, dz, 0.1, 0.48, 0.12, c.wall);
      part(dx, y, dz, w, command ? 0.76 : 0.5, 0.1, c.panel);
      part(dx, y, dz + 0.06, w * 0.87, command ? 0.6 : 0.38, 0.04, c.light);
      if (screens && i > 0) part(dx - 1.75 / n, 0.65, 0.08, 0.05, 1.3, 1.42, c.wall);
    }
    if (studio) {
      part(0, 0.26, 1.08, 3.4, 0.5, 0.64, c.wall);
      part(0, 0.5, 0.8, 3.4, 0.8, 0.14, c.muted);
      if (locked) {
        counts.locks++;
        part(0, 0.56, 1.54, 3.72, 0.13, 0.12, c.amber);
        for (const side of [-1, 1]) part(side * 1.82, 0.3, 1.54, 0.14, 0.6, 0.14, c.wall);
      }
    }
    if (screens) {
      for (const side of [-1, 1]) part(side * 1.9, 0.69, -0.1, 0.1, 1.38, 2.32, c.wall);
      if (ready) {
        counts.ready++;
        part(0, 1.62, -1.22, 3.88, 0.22, 0.25, c.success);
        part(0, 1.88, -1.22, 0.36, 0.36, 0.36, c.success);
      }
    }
  }
  const mesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(),
    new THREE.MeshLambertMaterial(),
    blocks.length,
  );
  fillInstances(mesh, blocks);
  return { mesh, counts, dispose: () => releaseBatch(mesh) };
}

// 状態とカーソルの変化は既存バッファへ書き込む。容量不足のときだけ拡張する。
export function createOfficeMeshes(scene: THREE.Scene, c = officePalette()) {
  let key = "",
    furniture: ReturnType<typeof buildFurniture> | undefined,
    rebuilds = 0;
  const batches = new Map<
    string,
    THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>
  >();
  function batch(
    name: string,
    parts: Part[],
    geometry: () => THREE.BufferGeometry,
    capacity = parts.length,
  ) {
    const needed = Math.max(1, parts.length, capacity);
    let mesh = batches.get(name);
    if (!mesh || mesh.instanceMatrix.count < needed) {
      if (mesh) releaseBatch(mesh);
      mesh = new THREE.InstancedMesh(
        geometry(),
        new THREE.MeshBasicMaterial(),
        THREE.MathUtils.ceilPowerOfTwo(needed),
      );
      batches.set(name, mesh);
      scene.add(mesh);
    }
    fillInstances(mesh, parts);
    return mesh;
  }
  const orbPeople: Person[] = [];
  function cursors(layout: Layout, selected: string | null, near?: string | null) {
    const rings: Part[] = [];
    for (const a of layout.people) {
      if (!a.threadId) continue;
      const ring = (radius: number, color: number) =>
        rings.push([a.x, 0.032, a.z, radius * a.scale, 1, radius * a.scale, color]);
      if (a.threadId === selected) ring(0.88, c.accent);
      if (a.threadId === near) ring(0.71, c.accent);
      if (a.state.state !== "idle") ring(0.54, tones[a.state.state]);
    }
    batch(
      "rings",
      rings,
      () => new THREE.RingGeometry(0.9, 1, 40).rotateX(-Math.PI / 2),
      layout.people.length + 2,
    );
  }
  const tones = {
    needs_human: c.amber,
    error: c.danger,
    running: c.accent,
    completed: c.success,
    celebrating: c.success,
    waiting_lock: c.muted,
    queued: c.wall,
    idle: c.wall,
  };
  function update(layout: Layout, selected: string | null, near?: string | null) {
    const links = reviewLinks(layout);
    const next = JSON.stringify([
      layout.rooms.map((r) => [r.id, r.x, r.z]),
      layout.desks.map((d) => [d.id, d.x, d.z, d.scale, d.kind, d.locked, d.ready, d.screens]),
      links,
    ]);
    if (next !== key) {
      furniture?.dispose();
      furniture = buildFurniture(layout, c, links);
      scene.add(furniture.mesh);
      key = next;
      rebuilds++;
    }
    const bars: Part[] = [],
      orbs: Part[] = [];
    orbPeople.length = 0;
    const levels = new Map<string, number>();
    for (const a of layout.people) {
      if (!a.threadId) continue;
      const { x, z, scale: s } = a,
        state = a.state.state,
        color = tones[state];
      const level =
        state === "needs_human"
          ? 3
          : state === "error"
            ? 2
            : state === "idle" || state === "completed"
              ? 0
              : 1;
      levels.set(a.projectId, Math.max(level, levels.get(a.projectId) ?? 0));
      if (!a.full) {
        orbPeople.push(a);
        orbs.push([x, 1.35 * s, z, 0.4 * s, 0.4 * s, 0.4 * s, familyColor[a.slot]]);
      } else if (state !== "waiting_lock") {
        bars.push(
          [x, 0.3 * s, z, 0.24 * s, 0.6 * s, 0.24 * s, c.raised],
          [x, 0.5 * s, z, 0.64 * s, 0.12 * s, 0.56 * s, c.wall],
          [x, 0.75 * s, z - 0.23 * s, 0.62 * s, 0.56 * s, 0.1 * s, c.wall],
        );
      }
      const mark = (y: number, w: number, h: number) =>
        bars.push([x, y * s, z, w * s, h * s, w * s, color]);
      if (state === "needs_human") {
        mark(2.18, 0.16, 0.62);
        mark(2.51, 0.34, 0.16);
      } else if (state === "error") {
        mark(2.34, 0.23, 0.45);
        mark(1.95, 0.19, 0.17);
      } else if (state === "running") mark(2, 0.17, 0.17);
      else if (state === "completed" || state === "celebrating") mark(2, 0.38, 0.1);
    }
    for (const { id, x, z } of layout.rooms) {
      const level = levels.get(id) ?? 0,
        color = [c.raised, c.muted, c.danger, c.amber][level] ?? c.wall;
      for (const side of [-1, 1]) {
        bars.push(
          [x + side * 4.6, 0.009, z + 5.84 * side, 6.6, 0.018, 0.09, color],
          [x + side * 4.6, 0.009, z - 5.84 * side, 6.6, 0.018, 0.09, color],
          [x + 7.82 * side, 0.009, z, 0.09, 0.018, 11.7, color],
        );
      }
      if (level >= 2)
        bars.push(
          [x + 7, 1, z - 5, 0.12, 2, 0.12, c.wall],
          [x + 7, 2, z - 5, 0.45, level === 3 ? 0.75 : 0.36, 0.45, color],
        );
    }
    batch(
      "bars",
      bars,
      () => new THREE.BoxGeometry(),
      layout.people.length * 5 + layout.rooms.length * 8,
    );
    const orbMesh = batch(
      "orbs",
      orbs,
      () => new THREE.SphereGeometry(1, 16, 10),
      layout.people.length,
    );
    cursors(layout, selected, near);
    return { orbMesh, orbPeople };
  }
  return {
    update,
    cursors,
    stats: () => ({ furnitureRebuilds: rebuilds, ...furniture?.counts }),
    dispose() {
      furniture?.dispose();
      for (const mesh of batches.values()) releaseBatch(mesh);
      batches.clear();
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
  const palette = officePalette(canvas);
  const meshes = createOfficeMeshes(scene, palette);
  scene.background = new THREE.Color(palette.well);
  const sun = new THREE.DirectionalLight(palette.light, 2.1);
  sun.position.set(4, 10, 7);
  scene.add(sun, new THREE.HemisphereLight(palette.light, palette.muted, 1.85));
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
  const reduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  let walking = 0,
    walkDuration = 0;
  function walk(x: number, z: number) {
    from.copy(you);
    to.set(x, z);
    const distance = from.distanceTo(to);
    if (distance) youHeading = Math.atan2(x - from.x, z - from.y);
    walkDuration = walking = reduced() ? 0 : Math.min(duration, (distance * 1000) / 6.5);
    if (!walking) you.copy(to);
    labelsDirty = true;
  }
  let manualYou = false,
    youHeading = 0.48;
  const bounds = new THREE.Box2();
  const marker = new THREE.Group();
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.55, 32),
    new THREE.MeshBasicMaterial({ color: palette.well, transparent: true, opacity: 0.32 }),
  );
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.55, 0.64, 32),
    new THREE.MeshBasicMaterial({ color: palette.amber }),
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
          overviewAll = false;
          goal.x = you.x;
          goal.y = you.y;
        } else {
          // 画面の外へ進む軸だけ追従し、中央へ戻る動きは妨げない。
          if ((px1 > 0.68 && px1 > px0) || (px1 < -0.68 && px1 < px0)) {
            const h = (dx - dz) / 2;
            manualCamera = true;
            overviewAll = false;
            goal.x += h;
            goal.y -= h;
          }
          if ((py1 > 0.68 && py1 > py0) || (py1 < -0.68 && py1 < py0)) {
            const v = (dx + dz) / 2;
            manualCamera = true;
            overviewAll = false;
            goal.x += v;
            goal.y += v;
          }
        }
      }
    } else if (walking > 0) {
      walking = Math.max(0, walking - ms);
      you.lerpVectors(from, to, ease(1 - walking / walkDuration));
    }
    marker.position.set(you.x, YOU_MARKER_Y, you.y);
  }
  let input: StageInput | undefined;
  let office: Layout = { rooms: [], desks: [], people: [], rowCounts: new Map() };
  let furniture: ReturnType<typeof meshes.update> | undefined;
  let width = 1,
    height = 1;
  let running = false;
  let transition = 0;
  let initialized = false;
  let manualCamera = false;

  let bottomInset = 76;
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

  let overviewAll = false;
  function focusAll() {
    fitRooms(true);
  }
  function focus() {
    fitRooms(false);
  }
  function fitRooms(all: boolean) {
    overviewAll = all;
    preserve = false;
    manualCamera = false;
    keepSelectionVisible = false;
    const selected = office.rooms.find((r) => r.id === input?.focusedProjectId);
    const rooms = !all && selected ? [selected] : office.rooms;
    const bounds = new THREE.Box2();
    for (const room of rooms) bounds.expandByPoint(new THREE.Vector2(room.x, room.z));
    const center = bounds.getCenter(new THREE.Vector2());
    const size = bounds.getSize(new THREE.Vector2());
    const span = size.x + size.y + ROOM_WIDTH + ROOM_DEPTH;
    goal.set(
      center.x,
      center.y,
      Math.max(0.15, Math.min(width / (span * 0.76), height / (span * 0.44 + 3.5))),
    );
    if (!initialized) view.copy(goal);
    initialized = true;
    loop.refresh();
  }
  let proximate: SpaceTarget | null = null;
  let destination: SpaceTarget | null = null;
  let preserve = false;
  let keepSelectionVisible = false;
  const sizes = new Map<string, { w: number; h: number }>();
  // 次の描画より先に Enter を受けても移動先を開く。
  function publishProximity(target: SpaceTarget | null) {
    proximate = target;
    meshes.cursors(office, input?.selectedThreadId ?? null, target?.threadId);
    input?.onProximity?.(target);
  }
  function jump(target: SpaceTarget) {
    const room = office.rooms.find((r) => r.id === target.projectId);
    const person = target.threadId
      ? office.people.find(
          (a) => a.projectId === target.projectId && a.threadId === target.threadId,
        )
      : undefined;
    if (!room || (target.threadId && !person)) return;
    overviewAll = keepSelectionVisible = preserve = false;
    const booth = target.arenaId
      ? office.desks.find((d) => d.projectId === target.projectId && d.arenaId === target.arenaId)
      : undefined;
    const center = booth ?? person ?? room;
    clearArrows();
    manualYou = manualCamera = true;
    destination = target.arenaId && !booth ? { projectId: room.id, threadId: null } : target;
    publishProximity(destination);
    if (booth) walk(booth.x + 2.13 * booth.scale, booth.z + 0.65 * booth.scale);
    else if (person) walk(person.x, person.z + 1.9 * person.scale);
    else walk(room.x + 2.1, room.z + 1.4);
    goal.set(center.x, center.z, Math.max(view.z, Math.min(width / 12, height / 10)));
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
    if (overviewAll) return focusAll();
    // パネル開閉で表示領域が変わっても、手動操作後は中心と倍率を維持する。
    if (keepSelectionVisible && !manualYou) revealSelection();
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
      const padX = width > 2 * (w + 8) ? 8 : 0;
      const padY = height - bottomInset > 2 * h + 16 ? 8 : 0;
      const left = w + padX,
        right = width - w - padX,
        top = h + padY,
        bottom = height - h - bottomInset;
      const overlaps = () =>
        occupied.some((b) => Math.abs(b.x - px) < w + b.w + 3 && Math.abs(b.y - py) < h + b.h + 3);
      if (important && Math.abs(pixel.x) < 1.15 && Math.abs(pixel.y) < 1.15) {
        px = THREE.MathUtils.clamp(px, left, right);
        py = THREE.MathUtils.clamp(py, top, bottom);
        const base = py;
        for (let i = 1; i <= 30 && overlaps(); i++) {
          const y = base + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * (2 * h + 4);
          if (y >= top && y <= bottom) py = y;
        }
      }
      const hide =
        camera.zoom < minZoom || px < left || py < top || px > right || py > bottom || overlaps();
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
        3.25 * a.scale,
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
      if (reduced()) view.copy(goal);
      else {
        // 正投影の画面座標は (位置 − 中心) × 倍率。中心と倍率の積を線形補間する。
        const t = 1 - Math.exp(-ms / 130);
        const zoom = THREE.MathUtils.lerp(view.z, goal.z, t);
        view.lerp(goal, (t * goal.z) / zoom);
        view.z = zoom;
      }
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
      if (!walking && !destination?.threadId && !destination?.arenaId) destination = null;
      const next =
        destination ??
        (walking
          ? proximate
          : resolveSpaceProximity(proximate, { x: you.x, z: you.y }, office.people, office.rooms));
      if (
        next?.projectId !== proximate?.projectId ||
        next?.threadId !== proximate?.threadId ||
        next?.arenaId !== proximate?.arenaId
      )
        publishProximity(next);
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
      (destination?.arenaId &&
        !layout.desks.some(
          (d) => d.arenaId === destination?.arenaId && d.projectId === destination?.projectId,
        )) ||
      (destination?.threadId &&
        !layout.people.some(
          (a) => a.threadId === destination?.threadId && a.projectId === destination?.projectId,
        ))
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
      input?.selectedArenaId !== next.selectedArenaId ||
      input?.selectedThreadId !== next.selectedThreadId ||
      explicitSelect;
    const pointer =
      initialized &&
      office.rooms.length > 0 &&
      next.selectionOrigin === "pointer" &&
      !!next.focusedProjectId;
    if (selected) {
      keepSelectionVisible = pointer;
      preserve = next.selectionOrigin === "proximity";
      if (preserve) manualYou = manualCamera = true;
      else
        destination = visitor
          ? {
              projectId: visitor.projectId,
              arenaId:
                !next.selectedThreadId &&
                next.selectedArenaId &&
                layout.desks.some(
                  (d) => d.projectId === visitor.projectId && d.arenaId === next.selectedArenaId,
                )
                  ? next.selectedArenaId
                  : null,
              threadId: layout.people.some(
                (a) => a.threadId === next.selectedThreadId && a.projectId === visitor.projectId,
              )
                ? next.selectedThreadId
                : null,
            }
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
        walk(visitor.x, visitor.z);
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
    furniture = meshes.update(layout, next.selectedThreadId, proximate?.threadId);
    if (overviewAll) focusAll();
    else if (selected && pointer) {
      revealSelection();
      if (keepSelectionVisible) manualCamera = true;
      loop.refresh();
    } else if (refocus && !preserve && (selected || !manualYou)) focus();
    else loop.refresh();
  }

  function scaleGoal(factor: number) {
    overviewAll = keepSelectionVisible = preserve = false;
    manualCamera = true;
    goal.z = THREE.MathUtils.clamp(goal.z * factor, 0.15, 220);
  }
  function zoom(factor: number) {
    scaleGoal(factor);
    loop.refresh();
  }
  function manualPan(dx: number, dy: number) {
    overviewAll = keepSelectionVisible = preserve = false;
    pan(dx, dy);
  }
  function pan(dx: number, dy: number) {
    manualCamera = true;
    goal.x -= (dx + dy * Math.sqrt(3)) / (Math.SQRT2 * goal.z);
    goal.y += (dx - dy * Math.sqrt(3)) / (Math.SQRT2 * goal.z);
    loop.refresh();
  }
  const targetCamera = camera.clone();
  function goalCamera() {
    targetCamera.copy(camera);
    const center = new THREE.Vector3(goal.x, 0.7, goal.y);
    targetCamera.position.copy(center).addScaledVector(direction, 1800);
    targetCamera.lookAt(center);
    targetCamera.zoom = goal.z;
    targetCamera.updateProjectionMatrix();
    targetCamera.updateMatrixWorld();
    return targetCamera;
  }
  function revealSelection() {
    const a =
      office.people.find((p) => p.threadId && p.threadId === input?.selectedThreadId) ??
      office.desks.find((d) => d.arenaId && d.arenaId === input?.selectedArenaId) ??
      office.rooms.find((room) => room.id === input?.focusedProjectId);
    if (!a) return;
    pixel.set(a.x, "scale" in a ? 0.85 * a.scale : 0.7, a.z).project(goalCamera());
    if (!("scale" in a) && !manualCamera) {
      const span = (ROOM_WIDTH + ROOM_DEPTH) * goal.z;
      if (
        Math.abs(pixel.x) > 1 + span / (Math.SQRT2 * width) ||
        Math.abs(pixel.y) > 1 + span / (Math.sqrt(6) * height)
      ) {
        focus();
        return;
      }
    }
    const dx = ((pixel.x - THREE.MathUtils.clamp(pixel.x, -0.78, 0.78)) * width) / 2;
    const dy = ((pixel.y - THREE.MathUtils.clamp(pixel.y, -0.74, 0.74)) * height) / 2;
    if (dx || dy) pan(-dx, dy);
  }
  const ray = new THREE.Raycaster(),
    plane = new THREE.Plane(new THREE.Vector3(0, 1, 0));
  function aim(x: number, y: number, cam = camera) {
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(
      new THREE.Vector2(((x - rect.left) * 2) / width - 1, 1 - ((y - rect.top) * 2) / height),
      cam,
    );
  }
  function anchoredZoom(factor: number, start: THREE.Vector2, end = start) {
    aim(start.x, start.y, goalCamera());
    const before = ray.ray.intersectPlane(plane, new THREE.Vector3());
    scaleGoal(factor);
    aim(end.x, end.y, goalCamera());
    const after = ray.ray.intersectPlane(plane, new THREE.Vector3());
    if (before && after) {
      goal.x += before.x - after.x;
      goal.y += before.z - after.z;
    }
    loop.refresh();
  }
  const box = new THREE.Box3(),
    hit = new THREE.Vector3();
  function boxDistance(a: Position & { scale: number }, w: number, h: number, depth: number) {
    const { x, z, scale: s } = a;
    box.min.set(x - w * s, 0, z - depth * s);
    box.max.set(x + w * s, h * s, z + depth * s);
    return ray.ray.intersectBox(box, hit) ? hit.distanceTo(ray.ray.origin) : Infinity;
  }
  function pick(event: PointerEvent, hover = false) {
    if (!input || !furniture) return;
    aim(event.clientX, event.clientY);
    let agent: Person | undefined;
    let nearest = Infinity;
    if (!hover) {
      const orb = ray.intersectObject(furniture.orbMesh)[0];
      agent = furniture.orbPeople[orb?.instanceId ?? -1];
      if (agent?.threadId) nearest = orb?.distance ?? Infinity;
      for (const { person, rig } of occupants.values()) {
        if (!rig || !person.threadId) continue;
        const mesh = ray.intersectObject(rig.vrm.scene)[0];
        if (mesh && mesh.distance < nearest) {
          agent = person;
          nearest = mesh.distance;
        }
      }
    }
    for (const a of office.people) {
      if (!a.threadId) continue;
      const distance = boxDistance(a, 0.5, 1.65, 0.5);
      if (distance < nearest) {
        agent = a;
        nearest = distance;
      }
    }
    if (agent?.threadId) return hover ? true : input.onSelectAgent(agent.projectId, agent.threadId);
    let desk: Desk | undefined;
    for (const d of office.desks) {
      const distance = boxDistance(d, 2.24, 1.55, 1.61);
      if (distance < nearest) {
        desk = d;
        nearest = distance;
      }
    }
    if (desk?.arenaId) return hover ? true : input.onSelectBooth?.(desk.projectId, desk.arenaId);
    if (desk) {
      ray.ray.at(nearest, hit);
      let best = Infinity;
      for (const a of office.people) {
        if (!a.threadId || a.deskId !== desk.id) continue;
        const distance = (a.x - hit.x) ** 2 + (a.z - hit.z) ** 2;
        if (distance < best) {
          best = distance;
          agent = a;
        }
      }
      if (agent?.threadId)
        return hover ? true : input.onSelectAgent(agent.projectId, agent.threadId);
    }
    if (hover) return false;
    const ground = desk
      ? { x: desk.x, z: desk.z + 1.9 * desk.scale }
      : ray.ray.intersectPlane(plane, hit);
    if (!ground || !bounds.containsPoint(new THREE.Vector2(ground.x, ground.z))) return;
    clearArrows();
    manualYou = true;
    // 床から推定した対象は歩行中だけ維持し、到着後は現在位置で判定する。
    destination = null;
    publishProximity(resolveSpaceProximity(proximate, ground, office.people, office.rooms));
    walk(ground.x, ground.z);
    canvas.focus({ preventScroll: true });
    loop.refresh();
  }
  const pointers = new Map<number, THREE.Vector2>();
  let suppressTap = false,
    dragged = false;
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      if (!pointers.size) dragged = suppressTap = false;
      else suppressTap = true;
      pointers.set(e.pointerId, new THREE.Vector2(e.clientX, e.clientY));
    },
    { signal },
  );
  canvas.addEventListener(
    "pointermove",
    (e) => {
      if (!pointers.size) {
        canvas.style.cursor = pick(e, true) ? "pointer" : "grab";
        return;
      }
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const point = new THREE.Vector2(e.clientX, e.clientY);
      if (!dragged && pointers.size === 1 && prev.distanceTo(point) <= 4) return;
      suppressTap = dragged = true;
      canvas.style.cursor = "grabbing";
      const other = [...pointers.values()].find((p) => p !== prev);
      if (other)
        anchoredZoom(
          point.distanceTo(other) / Math.max(1, prev.distanceTo(other)),
          prev.clone().lerp(other, 0.5),
          point.clone().lerp(other, 0.5),
        );
      else manualPan(point.x - prev.x, point.y - prev.y);
      prev.copy(point);
    },
    { signal },
  );
  function release(e: PointerEvent) {
    const start = pointers.get(e.pointerId);
    if (!start) return;
    if (e.type !== "pointerup" || Math.hypot(start.x - e.clientX, start.y - e.clientY) > 4)
      suppressTap = true;
    pointers.delete(e.pointerId);
    if (!pointers.size) {
      canvas.style.cursor = "grab";
      if (!suppressTap) pick(e);
    }
  }
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
    canvas.addEventListener(type, release, { signal });
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      anchoredZoom(
        Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)),
        new THREE.Vector2(e.clientX, e.clientY),
      );
    },
    { passive: false, signal },
  );
  function directoryFocused(target: EventTarget | null) {
    return [target, document.activeElement].some(
      (el) => el instanceof Element && el.closest("[data-space-open-directory]"),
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
      if (hasKeys() && (excludedForShortcuts(canvas, e.target) || directoryFocused(e.target)))
        stopKeys();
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
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        excludedForShortcuts(canvas, e.target)
      )
        return;
      if (e.key === "/" || e.key.toLowerCase() === "n") {
        if (e.repeat) return;
        e.preventDefault();
        if (e.key === "/") input.onOpenDirectory?.();
        else input.onAttention?.(e.shiftKey ? -1 : 1);
        return;
      }
      if (!office.rooms.length) return;
      if (document.activeElement === canvas && e.key === "Enter") {
        e.preventDefault();
        if (!e.repeat) input.onInspect?.();
        return;
      }
      const arrow = arrows.get(e.key);
      if (arrow && directoryFocused(e.target)) return;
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
            manualPan(65, 0);
            break;
          case "ArrowRight":
            manualPan(-65, 0);
            break;
          case "ArrowUp":
            manualPan(0, 65);
            break;
          case "ArrowDown":
            manualPan(0, -65);
            break;
          case "+":
          case "=":
            zoom(1.25);
            break;
          case "-":
            zoom(0.8);
            break;
          case "Home":
            if (e.shiftKey && office.rooms.length > 1) focusAll();
            else focus();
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
    meshes.dispose();
    for (const mesh of [shadow, ring]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    scene.clear();
    renderer.dispose();
  }
  return {
    setBottomInset(px: number) {
      if (bottomInset === px) return;
      bottomInset = px;
      labelsDirty = true;
      loop.refresh();
    },
    getView: (): StageView => ({
      youX: you.x,
      youZ: you.y,
      goalX: goal.x,
      goalY: goal.y,
      zoom: goal.z,
    }),
    restoreView(v: StageView) {
      clearArrows();
      walking = 0;
      destination = null;
      proximate = null;
      input?.onProximity?.(null);
      manualYou = manualCamera = true;
      overviewAll = keepSelectionVisible = preserve = false;
      you.set(v.youX, v.youZ);
      view.copy(goal.set(v.goalX, v.goalY, v.zoom));
      labelsDirty = true;
      loop.refresh();
    },
    update,
    jump,
    zoom,
    focus,
    focusAll,
    dispose,
    stats: () => ({ ...meshes.stats(), ...renderer.info.memory }),
  };
}
