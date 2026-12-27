import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildSpaceFloorViewModel,
  type ProjectThreadSummary,
  SPACE_AVATAR_SLOTS,
} from "@anyprojects/contracts";
import * as THREE from "three";
import { build } from "vite";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { getBundledVrmBinary } from "../src/space/bundled-vrm-assets.js";
import {
  createOfficeMeshes,
  createSpaceAvatarPool,
  createSpaceLoadingManager,
  createSpaceLoop,
  decodeSpaceTexture,
  layoutSpaceOffice,
  loadSpaceMotion,
  spacePixelRatio,
  YOU_MARKER_Y,
} from "../src/space/vrm-stage-runtime.js";

import { loadSpaceMotion as loadMode, saveSpaceMotion } from "../src/ui-session-storage.js";

afterEach(() => vi.unstubAllGlobals());

it("動きの軽減より Host ごとの保存値を優先する", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => values.get(k),
    setItem: (k: string, v: string) => values.set(k, v),
  });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
  expect(loadMode("a")).toBe("eco");
  saveSpaceMotion("a", "live");
  expect(loadMode("a")).toBe("live");
  expect(loadMode("b")).toBe("eco");
});

it("全5枠に5つの VRMA をリターゲットし、着席中は SpringBone を更新しない", async () => {
  const pool = createSpaceAvatarPool();
  onTestFinished(() => pool.dispose());
  for (const slot of SPACE_AVATAR_SLOTS) {
    const { vrm, mixer, clips, pose } = await pool.retain(slot);
    const head = vrm.humanoid.getRawBoneNode("head");
    expect(head).toBeTruthy();
    const spring = vi.fn();
    Object.defineProperty(vrm, "springBoneManager", { value: { update: spring } });
    for (const name of ["typing", "idle", "hand_raise", "celebrate", "walk"] as const) {
      expect(loadSpaceMotion(name)).toBe(loadSpaceMotion(name));
      const clip = clips.get(name);
      expect(clip).toBeInstanceOf(THREE.AnimationClip);
      expect(clip?.validate()).toBe(true);
      expect(clip?.tracks.length).toBeGreaterThan(2);
      const seated = name !== "walk";
      pose(name, 0.1, { seated, review: false });
      expect(mixer.time).toBeGreaterThan(0);
      expect(head?.quaternion.equals(new THREE.Quaternion())).toBe(false);
      if (seated) {
        pose(name, 0.1, { seated, review: true });
        expect(spring).not.toHaveBeenCalled();
      }
    }
    expect(spring).toHaveBeenCalledOnce();
    pose("idle", 0.1, { seated: false, review: false });
    expect(spring).toHaveBeenCalledTimes(2);
  }
});

it("すべての URL を拒否し CAS の検査不合格バイナリを描画しない", async () => {
  const manager = createSpaceLoadingManager();
  for (const url of [
    "https://example.com",
    "http://localhost",
    "file:///x",
    "data:,x",
    "blob:x",
    "./x",
    "//x",
    "/x",
    "",
  ]) {
    expect(() => manager.resolveURL(url)).toThrow("blocked");
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("bad")),
  );
  const pool = createSpaceAvatarPool({ url: "http://localhost/api/space/avatars", headers: {} });
  await expect(
    pool.retain("you", {
      id: "id",
      sha256: "a".repeat(64),
      byteLength: 3,
      name: "bad.vrm",
      createdAt: 0,
      vrmVersion: "1.0",
    }),
  ).rejects.toThrow("Invalid VRM");
  expect(pool.usedBytes()).toBe(0);
  pool.dispose();
});

function stubTextures() {
  const bitmap = { width: 2048, height: 1024, close: vi.fn() };
  const drawImage = vi.fn();
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => bitmap),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext() {
        return { drawImage };
      }
    },
  );
  return { bitmap, drawImage };
}

it("画像を縦横比を保って縮小し、失敗時もビットマップを閉じる", async () => {
  const { bitmap, drawImage } = stubTextures();
  const image = await decodeSpaceTexture(new Blob());
  expect([image.width, image.height]).toEqual([512, 256]);
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 512, 256);
  drawImage.mockImplementationOnce(() => {
    throw Error("decode");
  });
  vi.stubGlobal("OffscreenCanvas", undefined);
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage }) }) });
  await expect(decodeSpaceTexture(new Blob())).rejects.toThrow("decode");
  expect(bitmap.close).toHaveBeenCalledTimes(2);
});

function bundledGlb() {
  const bytes = getBundledVrmBinary("openai");
  const offset = 20 + new DataView(bytes.buffer).getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, offset)));
  const data = Buffer.from(bytes.subarray(offset + 8));
  function encode(binary = data) {
    json.buffers[0].byteLength = binary.length;
    const body = Buffer.from(JSON.stringify(json));
    const padded = Math.ceil(body.length / 4) * 4;
    const result = Buffer.alloc(28 + padded + binary.length, 32);
    result.set(bytes.subarray(0, 20));
    result.writeUInt32LE(result.length, 8);
    result.writeUInt32LE(padded, 12);
    result.set(body, 20);
    result.writeUInt32LE(binary.length, 20 + padded);
    result.writeUInt32LE(0x004e4942, 24 + padded);
    result.set(binary, 28 + padded);
    return result;
  }
  return { json, data, encode };
}

function legacyAvatar() {
  const { json, encode } = bundledGlb();
  const bones = json.extensions.VRMC_vrm.humanoid.humanBones;
  // 同梱モデルの骨格とメッシュをともに VRM 0.x の正面 (-Z) へ向ける。
  for (const index of json.scenes[0].nodes) json.nodes[index].rotation = [0, 1, 0, 0];
  json.extensionsUsed = ["VRM"];
  json.extensions = {
    VRM: {
      specVersion: "0.0",
      meta: { title: "Space", author: "AnyProjects", version: "1" },
      humanoid: {
        humanBones: Object.keys(bones).map((bone) => ({ bone, node: bones[bone].node })),
      },
    },
  };
  return encode();
}

it.each(["1", "0"])(
  "VRM %s の着席時は左右の膝が腰の前、足が膝の下にあり、頷くと下を向く",
  async (version) => {
    const bytes = version === "0" ? legacyAvatar() : getBundledVrmBinary("openai");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(bytes))),
    );
    const pool = createSpaceAvatarPool({ url: "http://localhost/api/space/avatars", headers: {} });
    onTestFinished(() => pool.dispose());
    const { vrm, pose } = await pool.retain("openai", {
      id: "rig",
      name: "rig.vrm",
      byteLength: bytes.length,
      sha256: "c".repeat(64),
      createdAt: 0,
      vrmVersion: version === "0" ? "0.x" : "1.0",
    });
    expect(vrm.meta.metaVersion).toBe(version);
    const chair = new THREE.Group();
    chair.position.set(3, 1, -5);
    chair.rotation.y = Math.PI / 3;
    chair.add(vrm.scene);
    chair.updateMatrixWorld(true);
    const forward = chair.getWorldDirection(new THREE.Vector3());
    pose("idle", 0.2, { seated: true, review: true });
    const raw = (name: Parameters<typeof vrm.humanoid.getRawBoneNode>[0]) => {
      const node = vrm.humanoid.getRawBoneNode(name);
      if (!node) throw Error(name);
      return node;
    };
    const hips = new THREE.Vector3().setFromMatrixPosition(raw("hips").matrixWorld);
    for (const side of ["left", "right"] as const) {
      const knee = new THREE.Vector3().setFromMatrixPosition(raw(`${side}LowerLeg`).matrixWorld);
      const foot = new THREE.Vector3().setFromMatrixPosition(raw(`${side}Foot`).matrixWorld);
      expect(knee.clone().sub(hips).dot(forward)).toBeGreaterThan(0.2);
      expect(foot.y).toBeLessThan(knee.y);
    }
    expect(raw("head").getWorldDirection(new THREE.Vector3()).y).toBeLessThan(-0.05);
  },
);

// 同梱 GLB に埋め込み画像と材質の参照を加え、実ローダーで共有を検査する。
function texturedAvatar(textureCount = 1) {
  const { json, data, encode } = bundledGlb();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cWZkAAAAASUVORK5CYII=",
    "base64",
  );
  json.images = [{ bufferView: json.bufferViews.length, mimeType: "image/png" }];
  json.textures = Array.from({ length: textureCount }, (_, sampler) => ({ source: 0, sampler }));
  json.samplers = json.textures.map(() => ({}));
  for (let i = 1; i < textureCount; i++) {
    const material =
      json.materials.push({ pbrMetallicRoughness: { baseColorTexture: { index: i } } }) - 1;
    const primitives = json.meshes[0].primitives;
    primitives.push({ ...primitives[0], material });
  }
  json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
  json.bufferViews.push({ buffer: 0, byteOffset: data.length, byteLength: png.length });
  return encode(Buffer.concat([data, png]));
}

it("CAS を1度取得し、独立した VRM 間で geometry と texture の最終参照まで共有する", async () => {
  const { bitmap } = stubTextures();
  const bytes = texturedAvatar();
  const fetchMock = vi.fn(async () => new Response(bytes));
  vi.stubGlobal("fetch", fetchMock);
  const target = { url: "http://localhost/api/space/avatars", headers: { Authorization: "local" } };
  const pool = createSpaceAvatarPool(target);
  const asset = {
    id: "a",
    name: "test.vrm",
    sha256: "b".repeat(64),
    createdAt: 0,
    byteLength: bytes.length,
    vrmVersion: "1.0",
  };
  const [a, b] = await Promise.all([pool.retain("google", asset), pool.retain("xai", asset)]);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(bitmap.close).toHaveBeenCalledOnce();
  function skin(root: THREE.Object3D) {
    const mesh = root.getObjectByProperty("type", "SkinnedMesh");
    if (!(mesh instanceof THREE.SkinnedMesh)) throw Error("skin");
    return mesh;
  }
  const first = skin(a.vrm.scene),
    second = skin(b.vrm.scene);
  expect(a.vrm).not.toBe(b.vrm);
  expect(a.mixer).not.toBe(b.mixer);
  expect(first.skeleton).not.toBe(second.skeleton);
  expect(first.geometry).toBe(second.geometry);
  expect(first.material).not.toBe(second.material);
  expect(first.material.map).toBeInstanceOf(THREE.Texture);
  expect(first.material.map).toBe(second.material.map);
  const geometry = vi.spyOn(first.geometry, "dispose");
  const texture = vi.spyOn(first.material.map, "dispose");
  a.release();
  a.release();
  expect(geometry).not.toHaveBeenCalled();
  expect(texture).not.toHaveBeenCalled();
  expect(pool.usedBytes()).toBeGreaterThan(0);
  pool.dispose();
  expect(geometry).toHaveBeenCalledOnce();
  expect(texture).toHaveBeenCalledOnce();
  expect(pool.usedBytes()).toBe(0);
});

it("GPU 予算を超えるモデルを登録せず、同梱素体への切替余地を残す", async () => {
  const { bitmap } = stubTextures();
  bitmap.height = bitmap.width;
  const bytes = texturedAvatar(20);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(bytes)),
  );
  const pool = createSpaceAvatarPool({ url: "http://localhost/api/space/avatars", headers: {} });
  await expect(
    pool.retain("google", {
      id: "a",
      byteLength: bytes.length,
      sha256: "a".repeat(64),
      name: "large.vrm",
      createdAt: 0,
      vrmVersion: "1.0",
    }),
  ).rejects.toThrow("budget");
  expect(pool.usedBytes()).toBe(0);
  await pool.retain("google");
  expect(pool.usedBytes()).toBeLessThan(36 * 1024 * 1024);
  pool.dispose();
});

it("停止条件は予約済み rAF も破棄し、Live では描画間隔とピクセル数を制限する", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let n = 0;
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    frames.set(++n, f);
    return n;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const state = {
    visible: true,
    documentHidden: false,
    motionMode: "live" as "live" | "eco",
    hasCameraMotion: false,
    hasActiveTransition: false,
    hasRunningOrAttentionAgent: false,
  };
  const draw = vi.fn();
  const loop = createSpaceLoop(() => state, draw);
  loop.refresh();
  expect(frames.size).toBe(0);
  state.hasRunningOrAttentionAgent = true;
  loop.refresh();
  draw.mockClear();
  for (const time of [0, 16, 33, 50, 67]) {
    const next = frames.get(n);
    frames.delete(n);
    next?.(time);
  }
  expect(draw).toHaveBeenCalledTimes(3);
  state.documentHidden = true;
  loop.refresh();
  expect(frames.size).toBe(0);
  state.documentHidden = false;
  state.motionMode = "eco";
  loop.refresh();
  expect(frames.size).toBe(0);
  state.hasActiveTransition = true;
  loop.refresh();
  expect(frames.size).toBe(1);
  state.visible = false;
  loop.refresh();
  expect(frames.size).toBe(0);
  state.visible = true;
  loop.refresh();
  loop.dispose();
  expect(frames.size).toBe(0);
  for (const width of [1024, 3840, 5120]) {
    const dpr = spacePixelRatio(width, 2880, 3);
    expect(dpr).toBeLessThanOrEqual(1.5);
    expect(width * dpr * 2880 * dpr).toBeLessThanOrEqual(1920 * 1080 * 1.5 + 0.001);
  }
});

import {
  buildSpaceAttentionQueue,
  cycleAttention,
  deriveSpaceAgentState,
  resolveSpaceProximity,
} from "../src/components/space/space-meta.js";

it("近接判定は出入りと担当者切替に余裕を持たせ、通路では部屋を保つ", () => {
  const room = { id: "p", x: 0, z: 0 },
    target = { projectId: "p", threadId: "a" };
  const a = { ...target, x: 0, z: 0, scale: 1 };
  const resolve = (x: number, prev: typeof target | null, people = [a]) =>
    resolveSpaceProximity(prev, { x, z: 0 }, people, [room]);
  expect(resolve(2.6, null)).toEqual(target);
  expect(resolve(2.61, null)?.threadId).toBeNull();
  expect(resolve(3, target)).toEqual(target);
  expect(resolve(3.01, target)?.threadId).toBeNull();
  const pair = [a, { ...a, x: 2, threadId: "b" }];
  expect(resolve(1.17, target, pair)).toEqual(target);
  expect(resolve(1.18, target, pair)?.threadId).toBe("b");
  expect(resolve(14, target)?.projectId).toBe("p");
  expect(resolve(14.01, target)).toBeNull();
  const corridor = (x: number) =>
    resolveSpaceProximity(target, { x, z: 6.6 }, [], [room, { id: "q", x: 17.5, z: 0 }]);
  expect(corridor(9)?.projectId).toBe("p");
  expect(corridor(17.5)).toBeNull();
});
it("特権、承認、質問、エラーの順に両方向へ循環し、順番待ちは静止する", () => {
  const { floor, summariesById: s } = snapshot();
  if (!s.orb0 || !s.code || !s.lead || !s.ask || !s.two)
    throw new Error("テスト用の担当者が不足しています");
  Object.assign(s.orb0, { pendingPrivilegedCount: 1 });
  Object.assign(s.code, { pendingElicitationCount: 1 });
  Object.assign(s.lead, { interruptedByRestart: true });
  const queue = buildSpaceAttentionQueue(floor, s);
  expect(queue.map((a) => a.threadId)).toEqual(["orb0", "ask", "code", "lead"]);
  const resolved = queue.filter((a) => a.threadId !== "ask");
  expect(cycleAttention(resolved, "ask", 1, 1)?.threadId).toBe("code");
  expect(cycleAttention(resolved, "ask", -1, 1)?.threadId).toBe("orb0");
  Object.assign(s.two, { role: "worker", status: "needs_input" });
  expect(buildSpaceAttentionQueue(floor, s).map((a) => a.priority)).toEqual([0, 1, 2, 3, 4]);
  expect(cycleAttention(queue, "lead")?.threadId).toBe("orb0");
  expect(cycleAttention(queue, "orb0", -1)?.threadId).toBe("lead");
  expect(deriveSpaceAgentState(s.ask, {}, 0)).toMatchObject({
    tone: "privileged",
    isPrivileged: false,
  });
  expect(deriveSpaceAgentState({ ...s.two, status: "queued" }, {}, 0)).toMatchObject({
    state: "queued",
    motion: "idle",
  });
});
function snapshot(executionModel = "codex-dev") {
  function worker(id: string, fields: Partial<ProjectThreadSummary> = {}): ProjectThreadSummary {
    return {
      id,
      projectId: "p",
      title: id,
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      status: "running",
      pendingPermissionCount: 0,
      remindAt: null,
      conflictCount: 0,
      updatedAt: 0,
      ...fields,
    };
  }
  const threads = [
    worker("lead", { role: "coordinator", modelFamily: "google" }),
    worker("code", { executionModel, worktreeBranch: " feat/search " }),
    worker("review", { modelFamily: "anthropic", reviewOfThreadId: "code" }),
    worker("writer", { repoId: "folder", modelFamily: "xai" }),
    worker("queue", { repoId: "folder" }),
    worker("ask", { pendingPermissionCount: 1, modelFamily: "anthropic" }),
    worker("one"),
    worker("two", { modelFamily: "google" }),
    ...Array.from({ length: 5 }, (_, i) => worker(`orb${i}`, { projectId: "q", status: "idle" })),
  ];
  const focusedProjectId = "p",
    selectedThreadId = "lead";
  const floor = buildSpaceFloorViewModel({
    variants: { "codex-dev": "a26a47fc-b82d-47a2-b83a-d7d65a127994" },
    projects: [
      { id: "p", name: "Studio" },
      { id: "q", name: "Tools" },
    ],
    threadSummaries: threads,
    repositorySummaries: [{ id: "folder", kind: "folder", projectId: "p" }],
    folderLocksByRepoId: {
      folder: { held: true, ownerThreadId: "writer", waitingThreadIds: ["queue"] },
    },
    arenaSummaries: [
      { id: "ab", projectId: "p", candidateThreadIds: ["one", "two"], status: "ready" },
    ],
    focusedProjectId,
    selectedThreadId,
  });
  return {
    floor,
    focusedProjectId,
    selectedThreadId,
    locale: "en" as const,
    motionMode: "eco" as const,
    summariesById: Object.fromEntries(threads.map((t) => [t.id, t])),
  };
}

it("Command Desk と5人席の床よりレビュー帯、YOU、状態リングが高い", () => {
  const input = snapshot();
  const pair = input.floor.rooms[0]?.worktreeDesks.find((d) => d.threadId === "code");
  if (!pair?.reviewers[0]) throw Error("review");
  for (let i = 0; i < 3; i++) pair.reviewers.push({ ...pair.reviewers[0], threadId: `extra${i}` });
  const layout = layoutSpaceOffice({ ...input, onSelectRoom: vi.fn(), onSelectAgent: vi.fn() });
  expect(layout.people.find((a) => a.id === "review")?.scale).toBeCloseTo(0.6);
  const scene = new THREE.Scene(),
    meshes = createOfficeMeshes(scene);
  meshes.update(layout, "lead", "review");
  const mats: number[] = [],
    bands: number[] = [],
    rings: number[] = [];
  for (const mesh of scene.children) {
    if (!(mesh instanceof THREE.InstancedMesh)) continue;
    expect(mesh.count).toBeLessThanOrEqual(mesh.instanceMatrix.count);
    for (let i = 0; i < mesh.count; i++) {
      const m = new THREE.Matrix4();
      mesh.getMatrixAt(i, m);
      const y = m.elements[13],
        h = m.elements[5];
      if (mesh.geometry instanceof THREE.RingGeometry) rings.push(y);
      else if (mesh.geometry instanceof THREE.BoxGeometry) {
        if (Math.abs(m.elements[0] - 4.48) < 0.001) mats.push(y + h / 2);
        if (Math.abs(Math.hypot(m.elements[8], m.elements[10]) - 0.18 * 0.6) < 0.001)
          bands.push(y + h / 2);
      }
    }
  }
  expect(mats).toHaveLength(layout.desks.length);
  expect(Math.max(...mats)).toBeLessThanOrEqual(0.02);
  expect(bands).toHaveLength(1);
  expect(Math.min(...bands)).toBeGreaterThan(Math.max(...mats));
  expect(Math.max(...bands)).toBeLessThan(YOU_MARKER_Y);
  expect(rings.length).toBeGreaterThan(2);
  expect(Math.min(...rings)).toBeGreaterThan(YOU_MARKER_Y);
  meshes.dispose();
});

it("選択・近接・状態更新は家具を維持し、Compare と施錠の変更だけを反映する", () => {
  const input = {
    ...snapshot(),
    onSelectRoom: vi.fn(),
    onSelectAgent: vi.fn(),
    readyArenas: new Set(["ab"]),
  };
  const scene = new THREE.Scene(),
    meshes = createOfficeMeshes(scene);
  const project = () => layoutSpaceOffice(input);
  meshes.update(project(), null);
  expect(meshes.stats()).toMatchObject({
    furnitureRebuilds: 1,
    screens: 2,
    ready: 1,
    bands: 1,
    locks: 1,
  });
  const original = [...scene.children];
  for (const status of ["idle", "needs_input", "failed", "completed"] as const) {
    const t = input.summariesById.code;
    if (!t) throw Error("code");
    input.summariesById.code = { ...t, status };
    meshes.update(project(), "code", "review");
    meshes.cursors(project(), null, "lead");
    for (const [index, mesh] of original.entries()) expect(scene.children[index]).toBe(mesh);
    expect(meshes.stats().furnitureRebuilds).toBe(1);
  }
  const booth = input.floor.rooms[0]?.booths[0],
    studio = input.floor.rooms[0]?.folderStudios[0];
  if (!booth?.candidates[0] || !studio) throw Error("fixture");
  booth.candidates.push({ ...booth.candidates[0], threadId: "third" });
  meshes.update(project(), null);
  expect(meshes.stats()).toMatchObject({ screens: 3, furnitureRebuilds: 2 });
  const unlocked = project();
  const desk = unlocked.desks.find((d) => d.kind === "studio");
  if (!desk) throw Error("studio");
  desk.locked = false;
  const compare = unlocked.desks.find((d) => d.kind === "booth");
  if (!compare) throw Error("compare");
  compare.ready = false;
  meshes.update(unlocked, null);
  expect(meshes.stats()).toMatchObject({ locks: 0, ready: 0, furnitureRebuilds: 3 });
  meshes.dispose();
  expect(scene.children).toHaveLength(0);
});

it("未選択でも先頭の部屋に YOU の枠を確保する", () => {
  const input = snapshot();
  const { people } = layoutSpaceOffice({
    ...input,
    focusedProjectId: null,
    selectedThreadId: null,
    floor: { ...input.floor, you: null, rooms: [...input.floor.rooms].reverse() },
    onSelectRoom: vi.fn(),
    onSelectAgent: vi.fn(),
  });
  expect(people.filter((a) => a.full)).toHaveLength(10);
  expect(people.find((a) => a.id === "@you")).toMatchObject({ projectId: "p", full: true });
});

it("YOU を含め10体までに制限し、レビューとソファを配置し、モデル指定を優先する", () => {
  const asset = {
    id: "a26a47fc-b82d-47a2-b83a-d7d65a127994",
    sha256: "a".repeat(64),
    name: "model.vrm",
    byteLength: 4,
    vrmVersion: "1.0",
    createdAt: 0,
  };
  // 未正規化の投影でファミリー枠になっていても、描画時はモデル割り当てを優先する。
  const { people, desks } = layoutSpaceOffice({
    ...snapshot(" codex-dev "),
    onSelectRoom: vi.fn(),
    onSelectAgent: vi.fn(),
    avatarState: {
      slots: { openai: "family" },
      assets: [asset, { ...asset, id: "family" }],
      variants: { "codex-dev": asset.id },
    },
  });
  expect(people.filter((a) => a.full)).toHaveLength(10);
  expect(people.filter((a) => !a.full)).toHaveLength(4);
  const person = (id: string) => people.find((a) => a.id === id);
  expect(person("@you")?.full).toBe(true);
  expect(person("code")?.slot).toBe("openai");
  expect(person("code")?.asset?.id).toBe(asset.id);
  expect(person("review")?.z).toBe(person("code")?.z);
  expect(person("review")?.x).not.toBe(person("code")?.x);
  expect(person("queue")?.state.state).toBe("waiting_lock");
  expect(person("queue")?.z).not.toBe(person("writer")?.z);
  expect(desks.find((d) => d.kind === "studio")?.locked).toBe(true);
  expect(people.filter((a) => a.id === "one")).toHaveLength(1);
});

it("末尾のデスクを外しても残る座標を維持し、追加フォルダの待機者を二重表示しない", () => {
  const input = { ...snapshot(), onSelectRoom: vi.fn(), onSelectAgent: vi.fn() };
  const room = input.floor.rooms[0],
    studio = room?.folderStudios[0],
    desk = room?.worktreeDesks[0];
  if (!room || !studio || !desk) throw Error("room");
  room.worktreeDesks.push({ ...desk, index: 10, threadId: "tail", reviewers: [] });
  studio.lock = { held: true, waitingThreadIds: ["queue", "code"] };
  const before = layoutSpaceOffice(input);
  room.worktreeDesks.pop();
  const after = layoutSpaceOffice(input, before.rowCounts);
  expect(after.desks).toEqual(before.desks.filter((d) => d.id !== "p:11"));
  const [code, ...rest] = after.people.filter((a) => a.id === "code");
  expect(rest).toHaveLength(0);
  expect(code?.deskId).toBe(after.desks.find((d) => d.kind === "studio")?.id);
  expect(code?.state.state).toBe("waiting_lock");
});

const chrome = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((path) => path && existsSync(path));
it("共通スタイルに Space 専用の属性セレクターを追加しない", async () => {
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  expect(css.match(/\[data-space-[\w-]+/g)).toBeNull();
});

const fixture = `
import {render} from "solid-js/web";
import {createSignal} from "solid-js";
import {SpaceAvatarSettingsDialog} from "./components/space/SpaceAvatarSettingsDialog";
import {WorkspaceHeader,createWorkspacePanels} from "./components/WorkspaceHeader";
import {createStore} from "solid-js/store";
import {SpaceThreadDrawer} from "./components/space/SpaceThreadDrawer";
import {setLocalePreference} from "./i18n/index";
import {Space3DStage} from "./components/space/Space3DStage";import {Space2DFloor} from "./components/space/Space2DFloor";
import {getBundledVrmBinary} from "./space/bundled-vrm-assets";
import {spaceMainProps} from "./components/space/space-view";
import "./styles.css";
const initial=${JSON.stringify(snapshot())};
initial.floor.shelvedIds=new Set(initial.floor.rooms.flatMap(r=>r.shelved.map(a=>a.threadId)));
const visual=location.hash.slice(1),ja=visual.endsWith("-ja");
let readView,restore,latestReqGen=0;let pairTarget=null;const [jump,setJump]=createSignal(visual==="startup"?{projectId:"p",threadId:"ask"}:undefined);
const [opened,setOpened]=createSignal(false);
if(visual.includes("-")){
if(visual.startsWith("drawer"))initial.summariesById.lead.pendingInteractiveCount=1;initial.readyArenas=new Set(["ab"]);initial.locale=ja?"ja":"en";setLocalePreference(initial.locale);
const titles=ja?["リリース計画","検索の高速化","変更のレビュー","索引を更新","入力を検証","配色を確認","カード表示","リスト表示"]:["Release plan","Optimize search","Review patch","Update index","Validate input","Check contrast","Card view","List view"];
Object.values(initial.summariesById).forEach((t,i)=>{t.title=titles[i]||"API "+i});
const booth=initial.floor.rooms[0].booths[0];
booth.candidates.push({...booth.candidates[0],threadId:"third"});
initial.summariesById.third={...initial.summariesById.one,id:"third",title:"API"};
initial.summariesById.writer.status="failed";initial.summariesById.review.status="completed";
if(visual.startsWith("overview")){
initial.floor.you=null;initial.focusedProjectId=null;initial.selectedThreadId=null;initial.summariesById.orb0.status="failed";
}else initial.floor.rooms=initial.floor.rooms.slice(0,1);
}
const [projection,setProjection]=createSignal(initial), [avatars,setAvatars]=createSignal(null);
const [local,setLocal]=createSignal(false), [open,setOpen]=createSignal(false);
const [saved,setSaved]=createSignal(null), [host,setHost]=createSignal("a");
const target={url:"http://localhost/api/space/avatars",headers:{Authorization:"fixture"}};
const get=s=>document.querySelector(s);
function assert(ok,msg){if(!ok) throw Error(msg)}
const wait=async (ok,reason)=>{
  for(let i=0;i<300;i++){
    if(ok())return;
    await new Promise(r=>setTimeout(r,10));
  }
  throw Error(reason+" calls="+calls.join()+" busy="+get("dialog [aria-busy]")?.ariaBusy+" error="+get("dialog [role=alert]")?.textContent);
};
const changes=[], calls=[];
let selected="",fallback="",renders=0,deletes=0;
let resizeCanvas,resizeHud;
const NativeObserver=window.ResizeObserver;
window.ResizeObserver=class extends NativeObserver {
  constructor(callback){super(callback);this.notify=callback}
  observe(el,options){
    if(el.matches("[data-space-floor] canvas"))resizeCanvas=this.notify;
    if(el.matches("[data-space-hud]"))resizeHud=this.notify;
    super.observe(el,options);
  }
};
const api=WebGL2RenderingContext.prototype;
for (const key of ["drawElements","deleteBuffer"]) {
  const original=api[key];
  api[key]=function(...args){
    if(key==="drawElements") renders++;else deletes++;
    return original.apply(this,args);
  }
}
const dispose=render(()=><>
  <Space3DStage takeStageView={()=>{const value=restore;restore=null;return value}} bindStageView={read=>readView=read} onSelectBooth={(p,id)=>{latestReqGen++;selected=id;if(visual==="directory")setOpened(true)}} jumpTarget={jump} drawerOpen={opened} onAttention={step=>setJump({projectId:"p",threadId:pairTarget??(step===1?"ask":"lead")})} {...projection()} hostId={host()} avatarTarget={target} avatarState={avatars()} onWebGlFallback={r=>fallback=r}
    onSelectRoom={id=>{latestReqGen++;selected=id}} onSelectAgent={(p,t)=>{latestReqGen++;selected=t;if(pairTarget)setProjection(prev=>({...prev,selectedThreadId:t,floor:{...prev.floor,you:{...prev.floor.you,threadId:t}}}))}}/>
  <SpaceAvatarSettingsDialog modelSuggestions={["codex-dev","gemini-pro"]} locale={initial.locale} open={open()} onClose={()=>setOpen(false)}
    authContext={{mode:local()?"local":"remote"}} avatarTarget={target}
    onStateChange={s=>{changes.push(s);setSaved(s)}}/>
</>,get("#root"));
function checkCamera(canvas){
  const frame=window.requestAnimationFrame;
  let next,now=0;
  // リサイズとカメラの減衰だけをフレーム単位で進める。
  window.requestAnimationFrame=fn=>{next=fn;return 1};
  const settle=()=>{
    for(let i=0;i<3 && next;i++){
      const tick=next;
      next=undefined;
      tick(now+=3000);
    }
    assert(!next,"camera did not settle");
  };
  const key=key=>canvas.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,shiftKey:key==="ArrowRight"}));
  // 札は文字幅や HUD との衝突で移動するため、カメラの中心と倍率を直接比較する。
  const position=()=>{const {goalX,goalY,zoom}=readView();return [goalX,goalY,zoom]};
  const same=(a,b)=>a.every((v,i)=>v===b[i]);
  try {
    key("Home");settle();
    const home=position();
    const original=readView(),generation=latestReqGen
    get("[data-space-all-rooms]").click();settle()
    const all=readView()
    assert(all.zoom<original.zoom&&all.youX===original.youX&&all.youZ===original.youZ&&generation===latestReqGen,"overview moved YOU")
    canvas.style.width="35%";resizeCanvas();settle()
    assert(readView().zoom<all.zoom,"overview resize")
    canvas.style.removeProperty("width");resizeCanvas();settle()
    key("Home");settle()
    canvas.dispatchEvent(new KeyboardEvent("keydown",{key:"Home",shiftKey:true,bubbles:true}));settle()
    assert(readView().zoom===all.zoom&&latestReqGen===generation,"Shift+Home")
    key("Home");settle()
    for(const command of ["ArrowRight","+"]){
      key(command);
      settle();
      const manual=position(),width=canvas.width;
      assert(!same(home,manual),"camera did not move "+command);
      canvas.style.width="80%";
      resizeCanvas();
      settle();
      assert(canvas.width<width && same(manual,position()),"resize reset camera "+command);
      key("Home");
      settle();
      assert(!same(manual,position()),"Home did not recenter");
      canvas.style.removeProperty("width");
      resizeCanvas();
      settle();
      assert(canvas.width===width&&same(home,position()),"resize after Home must fit the room");
    }
    get("[data-space-all-rooms]").click();settle()
    const center=readView()
    canvas.focus()
    canvas.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}))
    for(let i=0;i<160&&next&&readView().goalX===center.goalX;i++){
      const fn=next;next=undefined;fn(now+=100)
    }
    canvas.dispatchEvent(new KeyboardEvent("keyup",{key:"ArrowRight",bubbles:true}))
    settle()
    const edge=readView()
    assert(edge.goalX>center.goalX,"edge pan "+JSON.stringify(edge))
    setProjection(structuredClone(projection()));settle()
    assert(readView().goalX===edge.goalX&&readView().goalY===edge.goalY,"edge camera reset")
  } finally {
    window.requestAnimationFrame=frame;
  }
}
function checkYouWalk(){
  const frame=window.requestAnimationFrame,cancel=window.cancelAnimationFrame;
  window.cancelAnimationFrame=()=>{next=undefined};
  let next,now=0;
  window.requestAnimationFrame=fn=>{next=fn;return 1};
  const tick=(elapsed=50)=>{
    const fn=next;
    next=undefined;
    fn(now+=elapsed);
  };
  const settle=()=>{
    // 入力中の検査だけ細かく刻み、終点確認では SwiftShader の中間描画を省く。
    let frames=0;while(next&&frames<40){tick(3000);frames++}
    assert(frames<=6,"excessive settle frames "+frames);
    assert(!next,"walk did not settle");
  };
  const room=get('[data-space-project-id="p"]'),lead=get('[data-space-thread-id="lead"]');
  const pos=(el=get('[data-space-you="true"]'))=>{
    assert(el.dataset.spaceYou||getComputedStyle(el).visibility==="visible","hidden "+el.textContent);
    const {x,y,width,height}=el.getBoundingClientRect();
    return [Math.round(x+width/2),Math.round(y+height/2)];
  };
  const send=(type,key,opts={})=>document.activeElement.dispatchEvent(new KeyboardEvent(type,{key,bubbles:true,cancelable:true,...opts}));
  const tap=key=>{send("keydown",key);send("keyup",key);settle()};
  try{
    room.focus();
    const start=pos(),desk=pos(lead);
    if(location.hash==="#walk"){
      send("keydown","ArrowDown");
      for(let i=0;i<11;i++)tick();
      return;
    }
    tap("ArrowRight");
    assert(document.activeElement===get("canvas"),"stale focus");const right=pos();
    assert(right[0]-start[0]>8 && Math.abs(right[1]-start[1])<4,"right "+start+" "+right);
    tap("ArrowUp");
    const up=pos();
    assert(right[1]-up[1]>8 && Math.abs(right[0]-up[0])<4,"up "+right+" "+up);
    assert(String(desk)===String(pos(lead)),"desk shifted");
    const updated=structuredClone(projection());
    updated.summariesById.lead.title+="!";
    setProjection(updated);
    settle();
    assert(String(up)===String(pos()),"background snap "+JSON.stringify([up,pos(),readView()]));
    get("[data-space-open-directory]").focus();
    tap("ArrowDown");
    assert(String(up)===String(pos()),"directory moved YOU");
    room.focus();
    const dialog=document.createElement("dialog");
    document.body.append(dialog);
    dialog.open=true;
    tap("ArrowDown");
    dialog.remove();
    assert(String(up)===String(pos()),"dialog moved YOU");
    lead.click();
    settle();
    assert(String(start)===String(pos()),"reselect missed desk");
    for(const [key,stop] of [
      ["ArrowRight",()=>send("keydown","Meta",{metaKey:true})],
      ["ArrowLeft",()=>window.dispatchEvent(new Event("blur"))]
    ]){
      const before=pos();
      send("keydown",key);
      tick();tick();
      const moved=pos();
      assert(next && Math.abs(moved[0]-before[0])>4,"hold "+key);
      stop();
      assert(!next && String(pos())===String(moved),"stuck "+key);
    }
    send("keydown","ArrowLeft");
    send("keydown","ArrowRight");
    assert(!next,"opposing arrows");
    send("keyup","ArrowLeft");
    tick();tick();
    assert(next && pos()[0]>start[0]+4,"resume held arrow");
    send("keyup","ArrowRight");
    settle();
    for(const [id,nav] of [["ap-right",false],["ap-left",false],["ap-left",true]]){
      const panel=document.createElement("div"),button=document.createElement("button");
      panel.id=id;
      if(nav)button.dataset.spaceNav="true";
      panel.append(button);
      document.body.append(panel);
      button.focus();
      const before=pos();
      tap("ArrowDown");
      assert(nav?pos()[1]>before[1]+8:String(before)===String(pos()),"focus "+id+nav);
      panel.remove();
    }
    room.focus();
    lead.click();
    settle();
    const panLeft=n=>{
      for(let i=0;i<n;i++)send("keydown","ArrowLeft",{shiftKey:true});
      settle();
    };
    panLeft(6);
    const edge=pos(lead)[0];
    tap("ArrowRight");
    const followed=pos(lead)[0],outside=pos()[0];
    assert(followed<edge-8 && outside<innerWidth,"outward follow");
    tap("ArrowLeft");
    assert(pos()[0]<outside-8 && Math.abs(pos(lead)[0]-followed)<1,"inward follow");
    lead.click();
    settle();
    assert(Math.abs(pos(lead)[0]-followed)<1,"visible selection shifted camera");
    tap("Home");
    assert(String(start)===String(pos()) && String(desk)===String(pos(lead)),"recenter "+[start,pos(),desk,pos(lead)]);
    panLeft(12);
    tap("ArrowRight");
    assert(Math.abs(pos()[0]-innerWidth/2)<40,"offscreen recovery");
    lead.click();
    settle();
    // ジャンプとズームを同じ仮想時計で完走させ、後続の GPU 検証にフレームを残さない。
    get("canvas").focus();
    tap("ArrowRight");
    const walked=pos(),before=pos(lead);
    tap("Enter");
    assert(String(walked)===String(pos())&&String(before)===String(pos(lead))&&selected==="lead","inspect moved YOU or camera");
    get("[data-space-open-directory]").focus()
    send("keydown","n");
    const dock=()=>get("[data-space-context-dock]")?.innerText;
    assert(dock()?.includes("ask")&&selected==="lead","jump changed selection");
    send("keydown","Enter");
    assert(selected==="ask","Enter before first animation frame");
    settle();
    assert(get('[data-space-thread-id="ask"]').style.visibility==="visible","YOU hid target");
    const atDesk=pos(),camera=pos(lead);
    tap("Enter");
    assert(selected==="ask"&&String(atDesk)===String(pos())&&String(camera)===String(pos(lead)),"jump inspect");
    get("canvas").blur();send("keydown","N",{shiftKey:true});
    settle();
    assert(dock()?.includes("lead")&&selected==="ask","previous");
    setOpened(true);
    const panel=document.createElement("aside");
    panel.id="ap-right";panel.tabIndex=-1;panel.innerHTML="<button>Approve</button>";document.body.append(panel);
    assert(dock().includes("Focus drawer"),"expanded dock")
tap("Enter");assert(document.activeElement===panel,"decision focus");
panel.insertAdjacentHTML("beforeend","<textarea data-space-reply-input></textarea>")
get("canvas").focus();tap("Enter");assert(document.activeElement===panel.lastChild,"reply focus")
panel.remove();setOpened(false);
    for(const id of ["code","one"]){
pairTarget=id;
get('[data-space-thread-id="'+id+'"]').click();settle();
assert(dock().includes(id),"click drift "+id+" "+dock());
lead.click();settle();get("canvas").focus();tap("n");
assert(dock().includes(id),"jump drift "+id+" "+dock());
}
lead.click();settle();setJump(undefined);pairTarget=null;
const prior=projection()
get("[data-space-open-directory]").click()
const search=get("[data-space-directory-search]")
search.value="Compare";search.dispatchEvent(new Event("input",{bubbles:true}))
search.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))
assert(selected==="ab","direct booth open")
setProjection({...prior,selectedThreadId:null,selectedArenaId:"ab",floor:{...prior.floor,you:{...prior.floor.you,threadId:null}}})
setOpened(true);settle()
const generation=latestReqGen
panel.replaceChildren();document.body.append(panel)
assert(!dock().includes("Compare")&&dock().includes("Focus drawer"),"direct booth arrival "+dock())
get("canvas").focus();tap("Enter")
assert(latestReqGen===generation&&document.activeElement===panel,"direct booth subscription")
panel.remove();setOpened(false);setProjection(prior);settle()
get("[data-space-open-directory]").click()
get('[data-space-directory-locate="ab"]').click();settle()
assert(dock().includes("Compare"),"locate before walk")
get("canvas").focus();tap("ArrowDown")
assert(!dock().includes("Compare"),"stale arena proximity "+dock())
  }finally{window.requestAnimationFrame=frame;window.cancelAnimationFrame=cancel}
}
function checkProjection(){
  get("[data-space-open-directory]").focus()
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"/"}))
  const field=get("[data-space-directory-search]")
  const oldGen=latestReqGen
  field.value=get('[data-space-directory-open="ab"] .font-medium').textContent
  field.dispatchEvent(new Event("input",{bubbles:true}))
  const active=get('[data-space-directory-open][aria-selected="true"]')
  assert(active.style.borderColor==="var(--accent-fg)"&&active.style.background==="var(--accent-surface)","directory highlight")
  field.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",shiftKey:true,bubbles:true,cancelable:true}))
  assert(latestReqGen===oldGen&&get("[data-space-context-dock]").textContent.includes("Compare"),"booth locate")
  get("canvas").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))
  assert(selected==="ab"&&latestReqGen===oldGen+1,"booth Enter")
  const generation=latestReqGen;
  const original=projection()
  const drawer=document.createElement("aside")
  drawer.id="ap-right";drawer.tabIndex=-1;document.body.append(drawer)
  setProjection({...original,selectedThreadId:null,selectedArenaId:"ab"})
  const dock=get("[data-space-context-dock]")
  const open=dock.querySelector("[data-space-dock-open]")
  open.focus()
  setOpened(true)
  assert(document.activeElement===open,"compact dock lost focus")
  assert(dock.innerText.includes("Focus drawer")&&!dock.querySelector("strong"),"compact booth")
  const hud=get("[data-space-hud]"),find=get("[data-space-open-directory]"),zoom=get("[data-space-all-rooms]")
  hud.style.width="420px";resizeHud()
  assert(hud.offsetHeight<=100&&dock.offsetTop<find.offsetTop&&Math.abs(find.getBoundingClientRect().top-zoom.getBoundingClientRect().top)<2,"stacked HUD")
  assert(open.classList.contains("w-full")&&open.offsetWidth>=dock.clientWidth-1,"stacked action width")
  const clear=getComputedStyle(dock.firstElementChild).backgroundColor
  const singleFrame=()=>{
    for(let el=open.parentElement;el&&dock.contains(el);el=el.parentElement){
      const style=getComputedStyle(el)
      assert(style.contain==="none"&&style.overflow==="visible","dock focus clip "+el.className)
    }
    const style=getComputedStyle(dock)
    return style.borderTopColor===clear&&style.backgroundColor===clear&&style.boxShadow==="none"
  }
  assert(singleFrame(),"stacked dock frame "+dock.style.cssText)
  hud.style.width="620px";resizeHud()
  assert(singleFrame()&&!open.classList.contains("w-full"),"wide dock frame")
  assert(hud.offsetHeight<=52&&dock.offsetLeft>find.offsetLeft&&Math.abs(dock.getBoundingClientRect().top-find.getBoundingClientRect().top)<14,"wide HUD")
  hud.style.removeProperty("width");resizeHud()
  get("canvas").focus()
  get("canvas").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))
  assert(latestReqGen===generation&&document.activeElement===drawer,"booth re-opened")
  open.focus()
  drawer.remove();setOpened(false)
  assert(document.activeElement===open,"expanded dock lost focus")
  assert(getComputedStyle(dock.querySelector(".ap-ui-body")).contain!=="none","dock containment not restored")
  for(const locale of ["ja","en"]){
    setProjection(prev=>({...prev,locale}))
    assert(find.textContent.includes(locale==="ja"?"検索":"Find"),"HUD locale "+locale)
    for(const width of [580,616]){
      hud.style.width=width+"px";resizeHud()
      assert(dock.querySelector("strong")&&dock.offsetLeft>find.offsetLeft&&zoom.getBoundingClientRect().left>dock.getBoundingClientRect().left&&Math.abs(find.getBoundingClientRect().top-zoom.getBoundingClientRect().top)<14,"full HUD "+locale+" "+width+" "+[find.offsetWidth,dock.offsetWidth,zoom.parentElement.offsetWidth])
    }
  }
  hud.style.removeProperty("width");resizeHud()
  setProjection(original)
  const withFilters=structuredClone(projection());
  withFilters.readyArenas=new Set(["ab"]);
  withFilters.summariesById.code.conflictCount=1;
  setProjection(withFilters);
  get("[data-space-open-directory]").click();
  const search=get("dialog[open] [data-space-directory-search]");
  assert(search&&get("dialog[open]").textContent.includes("Codex"),"directory family");
  for(const f of ["attention","ready","conflicts","waiting","all"]){
    const chip=get('[data-space-directory-filter="'+f+'"]');
    chip.click();
    assert(chip.getAttribute("aria-pressed")==="true","filter "+f);
    const result={attention:"ask",ready:"ab",conflicts:"code",waiting:"queue",all:"lead"}[f];
    assert(get('[data-space-directory-open="'+result+'"]'),"missing "+f);
    if(f!=="all")assert(!get('[data-space-directory-open="lead"]'),"unexpected lead "+f);
  }
  search.value="CoDeX";search.dispatchEvent(new Event("input",{bubbles:true}));
  get('[data-space-directory-locate="code"]').click();
  assert(!get("dialog[open]")&&latestReqGen===generation,"Locate subscribed");
  get("[data-space-open-directory]").click();
  get('[data-space-directory-open="lead"]').click();
  assert(latestReqGen===generation+1&&selected==="lead","Open missed subscription");
  assert(!get("[data-space-floor]").outerHTML.includes("a26a47fc-b82d-47a2-b83a-d7d65a127994"),"HUD asset ID");
  const room=get('[data-space-project-id="p"]'),agent=get('[data-space-thread-id="lead"]');
  const studio=get('[data-space-zone="studio"]'),lock=get("[data-space-folder-locked]");
  const select=get("[data-space-open-directory]");
  const nodes=()=>Array.from(document.querySelectorAll("[data-space-floor] :is(button, select, optgroup, option, [data-space-zone])"));
  const before=nodes();
  for(const focused of [agent,room,select]){
    focused.focus();
    assert(document.activeElement===focused,"cannot focus overlay");
    const next=structuredClone(projection());
    next.floor.rooms[0].name+="!";
    next.summariesById.lead.title+="!";
    const studioState=next.floor.rooms[0].folderStudios[0].lock;
    studioState.held=!studioState.held;
    setProjection(next);
    const after=nodes();
    assert(before.length===after.length && before.every((el,i)=>el===after[i]),"HUD node replaced");
    assert(document.activeElement===focused,"HUD lost focus");
    assert(studio.contains(lock) && lock.dataset.spaceFolderLocked===String(studioState.held),"desk label stale");
    assert(room.textContent.includes(next.floor.rooms[0].name) && agent.textContent.includes(next.summariesById.lead.title),"HUD stale");
  }
}
async function checkFallback(advanceFrame){
  const notice=()=>get('[data-space-avatar-fallback-notice="true"]');
  const bytes=getBundledVrmBinary("google");
  const large=Uint8Array.from(atob("${texturedAvatar(20).toString("base64")}"),c=>c.charCodeAt(0));
  const asset=(id)=>({id,name:id+".vrm",sha256:id.repeat(64),byteLength:id==="c"?large.length:bytes.length,vrmVersion:"1.0",createdAt:0});
  const state=(id,overBudget=false)=>({
    assets:overBudget?[asset(id),asset("c")]:[asset(id)],
    slots:overBudget?{xai:"c"}:{},variants:{"codex-dev":id}
  });
  const requests=[];
  window.fetch=async url=>{
    const hash=new URL(url).searchParams.get("sha256");
    requests.push(hash);
    if(hash===asset("c").sha256)return new Response(large);
    return hash===asset("b").sha256?new Response(bytes):new Response(null,{status:404});
  };
  assert(!notice(),"unexpected fallback");
  setAvatars(state("a"));
  await wait(notice,"missing custom avatar warning");
  assert(notice().dataset.tone==="caution" && notice().getAttribute("role")==="status" && notice().innerText.includes("bundled"),"fallback status");
  assert(!fallback && requests[0]===asset("a").sha256,"custom fallback disabled WebGL");
  get('[data-space-thread-id="code"]').click();
  assert(selected==="code","fallback blocked selection");
  if(location.hash==="#fallback")return;
  // 20 枚のテクスチャで予算を超えた席と、取得に失敗した席の通知を別々に解消する。
  const decode=window.createImageBitmap;
  const image=new OffscreenCanvas(512,512);
  image.getContext("2d");
  window.createImageBitmap=async()=>image.transferToImageBitmap();
  try {
    setAvatars(state("a",true));
    await wait(()=>notice()?.innerText.includes("GPU"),"missing GPU budget warning");
  } finally {
    window.createImageBitmap=decode;
  }
  assert(notice().innerText.includes("could not be loaded"),"lost load warning");
  const previous=renders;
  setAvatars(state("b",true));
  await wait(()=>requests.includes(asset("b").sha256),"missing replacement request");
  advanceFrame();
  assert(renders>previous,"missing replacement render");
  assert(notice()?.innerText.includes("GPU") && !notice().innerText.includes("could not be loaded"),"stale fallback reason");
  setAvatars(state("b"));
  assert(!notice(),"stale fallback after replacement");
  setAvatars(state("a"));
  await wait(notice,"missing fallback after reassignment");
  setAvatars(null);
  assert(!notice() && !fallback,"stale fallback after reset");
}
function checkAssignments(){
 const labels=[...document.querySelectorAll("[data-space-slot] button[aria-label]")].map(b=>b.ariaLabel);
 for(const name of ["Claude","Codex","Gemini","Grok","YOU"])assert(labels.includes(ja?name+" 用の .vrm をアップロード":"Upload .vrm for "+name),"upload "+name);
 assert(get("[data-space-variant] button").innerText===(ja?"解除":"Unassign"),"unassign");
}
async function run(){
 if(visual==="mobile"){
   dispose()
   const [spaceOpen,setSpaceOpen]=createSignal(true)
   render(()=><div class="ap-root flex flex-col">
     <div class="ap-workspace">
       <main class="ap-main" {...spaceMainProps(spaceOpen())}><Space2DFloor {...projection()}/></main>
       <div class="ap-backdrop"/>
       <aside id="ap-right" class="ap-inspector"/>
     </div>
     <nav class="ap-mobile-nav"/>
   </div>,get("#root"))
   const main=get(".ap-main"),right=get("#ap-right"),bar=get("[data-space-toolbar]")
   assert(innerWidth===390&&getComputedStyle(main).isolation==="isolate","mobile isolation")
   setSpaceOpen(false)
   assert(getComputedStyle(main).isolation==="auto","non-Space isolation")
   setSpaceOpen(true)
   const rect=bar.getBoundingClientRect()
   const hit=()=>document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)
   assert(right.contains(hit()),"toolbar above inspector")
   right.remove()
   get(".ap-backdrop").remove()
   assert(bar.contains(hit()),"toolbar hit point invalid")
   get("[data-space-open-directory]").click()
   const dialog=get("dialog[open]")
   assert(dialog.matches(":modal"),"directory modal")
   return
 }
 if(visual.startsWith("floor-")||visual.startsWith("find-")){
 dispose()
 render(()=><Space2DFloor {...projection()}/>,get("#root"))
 if(visual.startsWith("find-"))get("[data-space-open-directory]").click()
 await new Promise(resolve=>requestAnimationFrame(resolve))
 return
 }
  // 同じタスク内で操作して動的 import の解決より先にクリックする。
  if(visual==="directory"){
    assert(!readView,"runtime already loaded");
    get("[data-space-open-directory]").click();
    get('[data-space-directory-open="ab"]').click();
    const boothOpened=opened()&&selected==="ab"&&latestReqGen===1;
    const generation=latestReqGen;
    get("[data-space-open-directory]").click();
    get('[data-space-directory-locate="ask"]').click();
    assert(!readView&&!get("dialog[open]"),"startup directory");
    await wait(()=>renders>=24||fallback,"startup render");
    const located=get("[data-space-context-dock]")?.innerText.includes("ask");
    assert(boothOpened&&located,"startup booth="+boothOpened+" locate="+located);
    assert(latestReqGen===generation&&selected==="ab"&&opened(),"Locate changed subscription or drawer");
    get("[data-space-open-directory]").focus();
    setProjection(structuredClone(projection()));
    assert(document.activeElement===get("[data-space-open-directory]")&&latestReqGen===1,"startup replay");
    return;
  }
  await wait(()=>renders>=24 || fallback,"VRM render");
  assert(!fallback,"fallback "+fallback);
  if(visual.startsWith("dialog")){
 window.fetch=async()=>Response.json({ok:true,slots:{openai:"a",google:"b"},variants:{"codex-dev":"a"},assets:["a","b"].map((id,i)=>({id,name:i?"Iris.vrm":"Nova.vrm",byteLength:3400000,vrmVersion:"1.0"}))});
 setLocal(true);setOpen(true);await wait(()=>saved(),"dialog");checkAssignments();get("dialog input[list]").focus();return;
 }
 if(visual==="startup"){
    assert(!selected&&get("[data-space-context-dock]")?.innerText.includes("ask"),"pending jump lost");
    assert(document.activeElement===get("canvas"),"pending jump focus");
    get("[data-space-open-directory]").focus();
    setProjection(structuredClone(projection()));
    assert(document.activeElement===get("[data-space-open-directory]"),"jump replayed");
    return;
  }
  const canvas=get("canvas"),gl=canvas.getContext("webgl2");
  assert(gl && !gl.getContextAttributes().antialias && gl.getError()===gl.NO_ERROR,"WebGL");
  assert(!/Approve|Deny/.test(document.body.innerText),"approval");
assert(!document.body.textContent.includes("Worktree")&&get('[data-space-zone="worktree"]')?.textContent==="feat/search","worktree labels")
if(visual==="hud"){
 setJump({projectId:"p",threadId:"code"})
 assert(get("[data-space-context-dock]").innerText.includes(" · feat/search"),"branch separator")
 const hud=get("[data-space-hud]")
 hud.style.width="420px"
 hud.style.minHeight="40%"
 await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
 const plates=[...document.querySelectorAll("[data-space-thread-id]")].filter(el=>el.style.visibility==="visible")
 const canvasRect=canvas.getBoundingClientRect()
 for(const plate of plates){
   const plateRect=plate.getBoundingClientRect()
   assert(plateRect.left>=canvasRect.left+7.5&&plateRect.right<=canvasRect.right-7.5&&plateRect.top>=canvasRect.top+7.5,"nameplate inset "+plate.dataset.spaceThreadId)
 }
 assert(hud.offsetHeight>76&&plates.length&&plates.every(el=>el.getBoundingClientRect().bottom<=hud.getBoundingClientRect().top-7),"wrapped HUD overlap")
 return
}
if(visual==="spatial"){
const rect=canvas.getBoundingClientRect();
const start=readView();
const project=(x,z,y=0)=>{
const v=readView(),dx=x-v.goalX,dz=z-v.goalY;
return {clientX:rect.left+rect.width/2+(dx-dz)*v.zoom/Math.SQRT2,clientY:rect.top+rect.height/2+(dx+dz-2*(y-.7))*v.zoom/Math.sqrt(6)};
};
canvas.setPointerCapture=()=>{};
const pointer=(type,point,pointerId=1)=>canvas.dispatchEvent(new PointerEvent("pointer"+type,{...point,pointerId}));
const tap=p=>{pointer("down",p);pointer("up",p)};
const frame=window.requestAnimationFrame;
let next,now=0;
window.requestAnimationFrame=fn=>{next=fn;return 1};
const settle=()=>{let count=0;while(next&&count++<8){const fn=next;next=null;fn(now+=3000)}assert(!next,"idle");};
try{
const x=start.goalX,z=start.goalY;
const floor=project(x+7.7,z+4);
pointer("move",floor);assert(!next&&canvas.style.cursor==="grab","idle hover");
pointer("down",floor);pointer("down",floor,2);pointer("up",floor,2);pointer("up",floor);
pointer("down",floor);pointer("cancel",floor);pointer("up",floor);
assert(!next&&!selected,"cancelled tap");
tap(floor);settle();
const at=(a,b)=>Math.hypot(readView().youX-a,readView().youZ-b)<.08;
assert(at(x+7.7,z+4)&&latestReqGen===0&&!selected&&projection().selectedThreadId==="lead"&&get("[data-space-dock-open]"),"floor "+JSON.stringify(readView()));
// lead の名札と同じ投影位置にある床を基準にする。
const anchor=project(x-3.25,z-3.87);
const labelY=()=>{const r=get('[data-space-thread-id="lead"]').getBoundingClientRect();return r.y+r.height/2};
const beforeZoom=labelY();
canvas.dispatchEvent(new WheelEvent("wheel",{...anchor,deltaY:-460}));
for(const elapsed of [40,90]){
  const tick=next;next=null;tick(now+=elapsed);
  assert(Math.abs(labelY()-beforeZoom)<1,"zoom drift "+labelY()+" "+beforeZoom);
}
settle();
const fixed=project(x-3.25,z-3.87);
assert(Math.hypot(anchor.clientX-fixed.clientX,anchor.clientY-fixed.clientY)<1&&readView().zoom>start.zoom,"wheel anchor");
const zoom=readView().zoom;
const desk=project(x-1.8,z+.8,1.55);
pointer("move",desk);assert(!next&&canvas.style.cursor==="pointer","desk hover");
pairTarget="lead";tap(desk);settle();
assert(selected==="lead"&&readView().zoom===zoom,"monitor "+selected);
const index=initial.floor.rooms[0].booths[0].index;
const slot=index>=4?index+1:index;
tap(project(x+(slot%3-1)*4.9-1.85,z+(Math.floor(slot/3)-1)*3.7+1.4,1.55));settle();
assert(selected==="ab","booth "+selected);
window.matchMedia=()=>({matches:true});
tap(project(x+7.7,z+3));
assert(at(x+7.7,z+3),"instant walk");
settle();
const left=project(x-1,z),right=project(x+1,z),out=project(x+2,z);
pointer("down",left);pointer("down",right,2);pointer("move",out,2);
pointer("up",out,2);pointer("up",left);settle();
assert(readView().zoom>zoom&&at(x+7.7,z+3)&&selected==="ab","pinch release");
const mid=project(x,z);
assert(Math.abs(mid.clientX-(left.clientX+out.clientX)/2)<2,"pinch midpoint");
restore=start;
setProjection(structuredClone(projection()));settle();
assert(JSON.stringify(readView())===JSON.stringify(start),"restore view");
// 選択直後は Drawer の幅に合わせ、手動パン後は視点を優先する。
const drag=()=>{
  const from={clientX:20,clientY:200},to={clientX:rect.width*.85,clientY:200};
  pointer("down",from);pointer("move",to);pointer("up",to);settle();
};
for(const mode of ["drag","keyboard"]){
  drag();
  const away=readView();
  get('[data-space-thread-id="lead"]').click();settle();
  const revealed=readView();
  assert(revealed.goalX>away.goalX,"selection did not reveal agent");
  canvas.style.width="60%";resizeCanvas();settle();
  const narrow=readView();
  assert(narrow.goalX>revealed.goalX,"drawer did not reveal agent");
  if(mode==="drag")drag();
  else{
    for(let i=0;i<12;i++)canvas.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",shiftKey:true,bubbles:true}));
    settle();
  }
  const manual=readView();
  assert(manual.goalX<revealed.goalX,"manual pan "+mode);
  canvas.style.removeProperty("width");resizeCanvas();settle();
  assert(JSON.stringify(readView())===JSON.stringify(manual),"drawer reset "+mode);
}
window.matchMedia=()=>({matches:false});
restore=start;
const sparse=structuredClone(initial);
const room=sparse.floor.rooms[0];
room.worktreeDesks=[];room.booths=[];room.folderStudios=[];
setProjection(sparse);settle();
const enter=()=>canvas.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
for(const action of ["drag","zoom"]){
tap(project(x+2.4,z-.62));settle();
assert(get("[data-space-context-dock]").innerText.includes("lead"),"near lead");
const previous=latestReqGen;
tap(floor);
assert(next&&latestReqGen===previous,"floor subscription");
enter();
assert(selected==="p","stale Enter "+selected);settle();
canvas.style.width="60%";resizeCanvas();settle();
if(action==="drag")drag();
else{
  const bounds=canvas.getBoundingClientRect();
  canvas.dispatchEvent(new WheelEvent("wheel",{clientX:bounds.left+5,clientY:bounds.top+5,deltaY:-900}));
  settle();
}
const dockPan=readView();
canvas.style.removeProperty("width");resizeCanvas();settle();
assert(JSON.stringify(readView())===JSON.stringify(dockPan),"dock resize reset "+action);
restore=start;setProjection(structuredClone(sparse));settle();
}
tap(project(x+2.4,z-.62));settle();
const moved=structuredClone(sparse);
moved.floor.rooms[0].worktreeDesks=[{...moved.floor.rooms[0].commandDesk[0],index:0}];
moved.floor.rooms[0].commandDesk=[];
setProjection(moved);settle();
assert(get('[data-space-thread-id="lead"]')&&!get("[data-space-context-dock]").innerText.includes("lead"),"stale arrival");
enter();assert(selected==="p","moved agent "+selected);
const shelved=structuredClone(moved);
const shelfRoom=shelved.floor.rooms[0];
for(const id of ["done1","done2"]){
  shelved.summariesById[id]={...initial.summariesById.code,id,title:id,status:"completed"};
  shelfRoom.shelved.push({threadId:id,slot:"openai",lod:"orb"});
  shelved.floor.shelvedIds.add(id);
}
shelved.selectedThreadId="done1";
shelved.floor.you.threadId="done1";
setProjection(shelved);settle();
const roomDock=get("[data-space-context-dock]")?.innerText;
assert(roomDock?.includes(shelfRoom.name)&&roomDock.includes("Open room · Enter"),"shelved selection missed room "+roomDock);
assert(!/Completed|NaN|undefined/.test(roomDock)&&/Running|Attention|Idle/.test(roomDock),"room counts "+roomDock);
get("[data-space-open-directory]").click()
assert(get('[data-space-directory-open="done1"]')&&!get('[data-space-directory-locate="done1"]'),"shelf locate")
get("dialog[open]").close();get("canvas").focus();
selected="";enter();assert(selected==="p","shelved Enter opened "+selected);
}finally{window.requestAnimationFrame=frame}
return;
}
  if(!visual||visual.startsWith("drawer")){
      const t={...initial.summariesById.lead,pendingInteractiveCount:1};
      const msg={id:"msg",kind:"message",role:"assistant",threadId:"lead",turnId:"turn",status:"complete",text:ja?"### 検証結果\\n**12 件**のテストが通りました。\\n- 検索結果を確認\\n- 配色を確認":"### Verification results\\n**12 tests** passed.\\n- Check search results\\n- Review contrast"};
      const tools=Array.from({length:16},(_,i)=>({kind:"toolCall",id:"tool"+i,threadId:"lead",status:"completed",toolName:"test"}));
      const items=[msg,{...msg,id:"note",role:"thought"},...tools];
      const [state,update]=createStore({projects:{p:{name:initial.floor.rooms[0].name}},latestTurnIdByThread:{},turns:{},threadSummaries:{lead:t},spaceFolderLocksByRepoId:{},threads:{lead:t},repositories:{},arenas:{},worktrees:{},timeline:{lead:items.map(i=>i.id)},items:Object.fromEntries(items.map(i=>[i.id,i])),elicitations:{},permissions:{},privilegedCommands:{}});
      const panel=document.createElement("aside");panel.id="ap-right";panel.className="p-4";panel.style.cssText="width:380px;background:var(--bg-panel)";
      if(visual){setOpened(true);document.body.style.display="flex";get("#root").style.flex="1"}
      document.body.append(panel);
      const [ready,setReady]=createSignal(true),[draft,setDraft]=createSignal("");
if(!visual){
 panel.id="ap-panel-content";panel.style.padding="14px";panel.style.height="420px";panel.style.overflow="auto"
 update("threadSummaries","lead","pendingInteractiveCount",0)
 update("permissions","req",{id:"req",threadId:"lead",turnId:"turn",status:"pending",toolKind:"execute",toolName:"shell",inputSummary:"echo command ".repeat(300),createdAt:Date.now()})
 update("items","msg","text",msg.text+" content".repeat(300))
}
let resolved=""
const closeDrawer=render(()=><SpaceThreadDrawer onResolvePermission={id=>resolved=id} getDraft={draft} setDraft={(_,v)=>setDraft(v)} hasAttachments={()=>false} canSendPrompt={()=>true} space={{queue:()=>[],floor:()=>initial.floor,stamp:()=>ready()&&({itemThreadId:"lead",itemProjectId:"p",itemGen:1}),canAct:()=>true,selectedThreadId:()=>"lead",targetProjectId:()=>"p",latestReqGen:()=>1,activeSubGen:()=>1}} store={{state,circuitNowMs:Date.now,isCommandAllowed:()=>true}}/>,panel);
if(!visual){
 await Promise.resolve()
 const zone=get("[data-space-decision-zone]")
 assert(zone.childElementCount&&!get("[data-space-stop-reason]")&&panel.querySelectorAll("[data-space-open-full-thread]").length===1,"permission duplicate")
 const top=get("[data-space-drawer-topbar]"),replyBar=get("[data-space-reply-bar]")
 const rect=el=>el.getBoundingClientRect()
 assert(panel.scrollTop>0&&Math.abs(rect(zone).top-rect(top).bottom-8)<=1,"decision alignment "+[rect(zone).top,rect(top).bottom])
 for(const pad of [14,10]){
 panel.style.padding=pad+"px"
 await wait(()=>replyBar.style.paddingBottom===pad+"px","padding sync")
 assert(rect(top).top===rect(panel).top&&rect(replyBar).bottom===rect(panel).bottom,"sticky gap "+[rect(top).top-rect(panel).top,rect(panel).bottom-rect(replyBar).bottom])
 assert(panel.style.scrollPaddingTop===top.offsetHeight+8+"px"&&panel.style.scrollPaddingBottom===replyBar.offsetHeight+8+"px","scroll padding")
 }
 panel.style.padding="14px";panel.style.height="170px"
 await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
 const approve=[...zone.querySelectorAll("button")].find(b=>["Approve","承認"].includes(b.textContent.trim()))
 assert(approve,"missing approve "+[...zone.querySelectorAll("button")].map(b=>b.textContent))
 approve.scrollIntoView({block:"center"})
 const box=rect(approve),hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)
 assert(approve.contains(hit),"covered approval "+[top.offsetHeight,replyBar.offsetHeight,panel.clientHeight,hit?.tagName])
 hit.click()
 assert(resolved==="req"&&!panel.style.scrollPaddingTop&&!panel.style.scrollPaddingBottom,"short drawer action")
 panel.style.height="420px"
 await wait(()=>panel.style.scrollPaddingTop===top.offsetHeight+8+"px"&&panel.style.scrollPaddingBottom===replyBar.offsetHeight+8+"px","restore sticky bars")
 panel.scrollTop=zone.offsetTop-panel.offsetTop-top.offsetHeight-8
 assert(rect(top).top===rect(panel).top&&rect(replyBar).bottom===rect(panel).bottom,"restore sticky edges")
 panel.scrollTop=54;panel.dispatchEvent(new Event("scroll"))
 setReady(false);setReady(true);await Promise.resolve()
 assert(panel.scrollTop===54,"reconnect scroll "+panel.scrollTop)
 update("permissions","req",undefined);update("threadSummaries","lead","pendingInteractiveCount",1)
}
      assert(get("[data-space-stop-reason]")&&get("[data-space-timeline] .ap-md-heading")&&panel.querySelectorAll("details").length>=2,"drawer groups");
    if(!visual){
const reply=get("[data-space-reply-input]");
reply.focus();reply.value="draft";reply.dispatchEvent(new Event("input",{bubbles:true}));
const expanded=[...panel.querySelectorAll("details")];expanded.forEach(el=>el.open=true);
update("items","msg","text","Updated");
update("items","next",{...msg,id:"next",status:"streaming"});
update("timeline","lead",ids=>[...ids,"next"]);
assert(expanded.every(el=>el.isConnected&&el.open)&&get('[data-space-message="next"]'),"details remounted");
setReady(false);
assert(document.activeElement===reply&&reply.value==="draft"&&get("[data-space-reply-send]").disabled,"reply lost on sync");
setReady(true);
assert(document.activeElement===reply&&reply.value==="draft"&&!get("[data-space-reply-send]").disabled,"reply lost after sync");
closeDrawer();
assert(!panel.style.scrollPaddingTop&&!panel.style.scrollPaddingBottom,"scroll padding cleanup")
update("threadSummaries","lead","pendingInteractiveCount",0)
const closeLatest=render(()=><SpaceThreadDrawer getDraft={()=>""} hasAttachments={()=>false} canSendPrompt={()=>true} space={{queue:()=>[],floor:()=>initial.floor,stamp:()=>({itemThreadId:"lead",itemProjectId:"p",itemGen:2}),canAct:()=>true,selectedThreadId:()=>"lead",targetProjectId:()=>"p",latestReqGen:()=>2,activeSubGen:()=>2}} store={{state}}/>,panel)
await Promise.resolve()
assert(panel.scrollTop>0&&panel.scrollHeight-panel.scrollTop-panel.clientHeight<=1,"latest message scroll")
closeLatest()
const [revision,bump]=createSignal(0);
const rosterFloor=()=>({...initial.floor,shelvedIds:new Set(["chat"]),rooms:[{...initial.floor.rooms[0],name:String(revision()),booths:[],shelved:[{threadId:"chat",slot:"openai",lod:"orb"}]}]});
update("threadSummaries","chat",{...t,id:"chat",role:"chat",status:"idle"});
update("threadSummaries","code",initial.summariesById.code);
const [rosterSelection,selectRoster]=createSignal("lead")
const [attention,setAttention]=createSignal([{threadId:"chat"}])
const disposeRoster=render(()=><SpaceThreadDrawer getDraft={()=>""} hasAttachments={()=>false} canSendPrompt={()=>false} space={{queue:attention,nextAttention:()=>selectRoster("chat"),floor:rosterFloor,stamp:()=>undefined,selectedThreadId:rosterSelection,select:(_,tid)=>selectRoster(tid),selectedArenaId:()=>null,syncing:()=>false,targetProjectId:()=>"p",latestReqGen:()=>1,activeSubGen:()=>1}} store={{state}}/>,panel);
panel.style.height="200px"
const spacer=document.createElement("div")
spacer.style.height="600px"
panel.append(spacer)
panel.scrollTop=120
assert(panel.scrollTop>0,"thread scroll setup")
get("[data-space-back-to-roster]").click()
await Promise.resolve()
assert(panel.scrollTop===0&&document.activeElement.dataset.spaceRosterThread==="lead","top roster return")
assert(panel.querySelector("[data-space-drawer-topbar]").style.borderBottom,"roster divider")
spacer.remove()
selectRoster("chat")
get("[data-space-back-to-roster]").click()
await Promise.resolve()
const shelf=panel.querySelector("details"),chat=panel.querySelector('[data-space-roster-thread="chat"]');
assert(shelf.open&&document.activeElement===chat,"roster return focus");
assert(panel.scrollTop>0&&chat.getBoundingClientRect().bottom<=panel.getBoundingClientRect().bottom+1,"shelved agent visible")
setAttention([])
assert(rosterSelection()===null&&panel.querySelector("[data-space-drawer-topbar]")===null&&panel.style.scrollPaddingTop==="","empty roster top bar")
setAttention([{threadId:"chat"}])
shelf.open=true;chat.focus();
update("threadSummaries","lead","title","changed");bump(1);
assert(shelf.open&&document.activeElement===chat,"roster shelf focus lost");
panel.id="ap-right"
const nextButton=get("[data-space-drawer-next-attention]")
nextButton.focus();nextButton.click()
await Promise.resolve()
assert(!nextButton.isConnected&&panel.contains(document.activeElement)&&document.activeElement===get("[data-space-back-to-roster]"),"last attention focus escaped")
disposeRoster();panel.remove();
}
}
if(visual.includes("-")){
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    if(visual.startsWith("close")){
      canvas.focus();
      canvas.dispatchEvent(new KeyboardEvent("keydown",{key:"+",bubbles:true}));
      for(let i=0;i<8;i++)await new Promise(resolve=>requestAnimationFrame(resolve));
    }
    assert(get("[data-space-context-dock]"),"dock");
    if(visual.startsWith("overview"))for(const id of ["ask","orb0"]){
      const el=get('[data-space-thread-id="'+id+'"]');
      const room=get('[data-space-project-id="'+(id==="ask"?"p":"q")+'"]');
      assert(el.style.visibility==="visible"||room.style.visibility==="visible"&&room.textContent.includes(ja?"要対応":"Attention"),"attention hidden");
    }
    return;
  }
  get('[data-space-thread-id="review"]').click();
  assert(selected==="review","agent");
  get('[data-space-project-id="p"]').click();
  assert(selected==="p","room");
  if(location.hash==="#stage")return;
  const narrow=document.createElement("main");
  narrow.style.width="420px";document.body.append(narrow);
  let panels;const closeHeader=render(()=>{panels=createWorkspacePanels();return <WorkspaceHeader connected focusedProjectName="Studio" panels={panels} space={{open:()=>true,queue:()=>[1],effectiveRenderer:()=>"3d",motion:()=>"eco"}}/>},narrow);
  panels.open("right"); assert(panels.right(),"drawer starts open");
  const view=narrow.querySelector("details[data-space-view-menu]");
  assert(view&&!view.open,"View starts closed");
  view.querySelector("summary[data-space-view-trigger]").click();
  assert(view.open,"View opens");
  for(const selector of ["data-space-next-attention","data-space-open-avatars","data-space-renderer-mode","data-space-motion-mode","data-open-details","data-exit-space"]){
    const button=narrow.querySelector("["+selector+"]");
    assert(button.offsetWidth>0&&button.getBoundingClientRect().right<=narrow.getBoundingClientRect().right+1,"narrow "+selector);
  }
  const nav=narrow.querySelector("nav"),header=nav.closest("header")
  assert(Math.abs(nav.getBoundingClientRect().right-header.getBoundingClientRect().right+parseFloat(getComputedStyle(header).paddingRight))<=1,"details alignment")
  const trigger=view.querySelector("summary");
  assert(trigger.offsetHeight===narrow.querySelector("[data-space-next-attention]").offsetHeight,"aligned View");
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",cancelable:true}));
  assert(!view.open&&panels.right()&&document.activeElement===trigger,"Escape closes only View");
  trigger.click();
  narrow.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));
  assert(!view.open&&panels.right(),"outside dismisses View");
  closeHeader();narrow.remove();
  checkYouWalk();
  if(location.hash==="#walk")return;
  checkCamera(canvas);
  const frame=window.requestAnimationFrame,cancel=window.cancelAnimationFrame;
  // SwiftShader の実時間に依存せず、差し替え要求後に予約済みの描画だけを進める。
  const restoreFrames=()=>{
    window.requestAnimationFrame=frame;
    window.cancelAnimationFrame=cancel;
  };
  const pending=new Map();
  let id=0;
  window.requestAnimationFrame=fn=>{pending.set(++id,fn);return id};
  window.cancelAnimationFrame=key=>pending.delete(key);
  try {
    checkProjection();
    await checkFallback(()=>{
      restoreFrames();
      const now=performance.now();
      for(const fn of pending.values())fn(now);
    });
  } finally {
    restoreFrames();
  }
  if(location.hash==="#fallback")return;
  const previous=renders;
  setHost("b");
  await wait(()=>renders>previous && deletes>0,"host switch");
  const before=deletes;
  const lost=new Event("webglcontextlost",{cancelable:true});
  canvas.dispatchEvent(lost);
  assert(lost.defaultPrevented && fallback==="webglcontextlost" && deletes>before,"context disposal");
  let db={assets:[],slots:{},variants:{}};
  window.fetch=async(url,opts)=>{
    const u=new URL(url);
    assert(u.pathname==="/api/space/avatars" && opts.headers.get("Authorization")==="fixture","target");
    calls.push(opts.method);
    const q=u.searchParams;
    if(opts.method==="GET")return Response.json({ok:true,...db});
    if(opts.method==="POST"){
      const id=q.get("slot");
      assert(opts.body instanceof ArrayBuffer && q.get("name")==="demo.vrm","raw file");
      db.assets.push({id,name:id+".vrm",byteLength:opts.body.byteLength,vrmVersion:"1.0"});
      db.slots[id]=id;
    }else if(opts.method==="PUT"){
      const {slot,modelId,assetId}=JSON.parse(opts.body);
      const record=slot?db.slots:db.variants;
      if(assetId===null)delete record[slot??modelId];else record[slot??modelId]=assetId;
    }else if(opts.method==="DELETE"){
      const id=q.get("id");
      db.assets=db.assets.filter(a=>a.id!==id);
      for (const record of [db.variants,db.slots])for(const k of Object.keys(record))if(record[k]===id)delete record[k];
    }
    return Response.json({ok:true,state:db});
  };
  setOpen(true);
  assert(get("dialog").open && !get("dialog input") && !calls.length && get("dialog").innerText.includes("host computer"),"remote");
  setLocal(true);
  await wait(()=>saved(),"GET");
  assert(document.querySelectorAll("[data-space-slot]").length===5,"slots");
  const slot=s=>get('[data-space-slot="'+s+'"]');
  const card=slot("anthropic");
 assert(!card.innerText.includes("anthropic")&&card.querySelector("input.sr-only"),"human labels");
 card.dispatchEvent(new DragEvent("dragover",{bubbles:true,cancelable:true}));
 card.dispatchEvent(new DragEvent("dragleave",{bubbles:true,relatedTarget:card.querySelector("strong")}));
 assert(card.style.background.includes("--accent-surface"),"child dragleave");
 card.dispatchEvent(new DragEvent("dragleave",{bubbles:true}));
 assert(!card.style.background,"leave");
 assert(get("dialog input[list]").list.options[1].value==="gemini-pro","suggestions");
  const transfer=bytes=>{
    const dataTransfer=new DataTransfer();
    dataTransfer.items.add(new File([bytes],"demo.vrm"));
    return dataTransfer;
  };
  const drop=bytes=>slot("openai").dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:transfer(bytes)}));
  drop("bad glb");
  await wait(()=>get("dialog [role=alert]"),"invalid");
  assert(calls.length===1,"invalid uploaded");
  drop(getBundledVrmBinary("openai"));
  await wait(()=>saved().slots.openai,"drop");
  const file=slot("google").querySelector("input");
  file.files=transfer(getBundledVrmBinary("google")).files;
  file.dispatchEvent(new Event("change",{bubbles:true}));
  await wait(()=>saved().slots.google,"file");
  function change(el,value,type="change"){
    el.value=value;el.dispatchEvent(new Event(type,{bubbles:true}));
  }
  change(slot("xai").querySelector("select"),"openai");
  await wait(()=>saved().slots.xai==="openai","reuse");
  change(get("dialog input[maxlength]"),"codex-dev","input");
  change(get("dialog select[aria-label='Avatar for model']"),"google");
  get("dialog button[data-variant=primary]").click();
  await wait(()=>saved().variants["codex-dev"]==="google","model");
  assert(get("[data-space-asset=google]").innerText.includes("codex-dev"),"variant usage");
  checkAssignments();
  if(location.hash==="#dialog")return;
  get("[data-space-variant] button").click();
  await wait(()=>!saved().variants["codex-dev"],"remove model");
  slot("google").querySelector("button").click();
  await wait(()=>!saved().slots.google,"reset");
  const unused=get("[data-space-asset=google]");
  assert(unused.innerText.includes("Unused"),"unused badge");
  unused.querySelector("button").click();
  assert(unused.innerText.includes("Delete this file?")&&!unused.innerText.includes("assignments"),"unused confirmation");
  unused.querySelector("button").click();
  get("[data-space-asset=openai] button").click();
  assert(get("[data-space-asset=openai]").innerText.includes("Codex, Grok"),"delete impact");
  get("[data-space-asset=openai] button[data-variant=danger]").click();
  await wait(()=>!saved().slots.xai && saved().assets.length===1,"delete");
  assert(changes.length===8 && calls.join()==="GET,POST,POST,PUT,PUT,PUT,PUT,DELETE","requests");
  setLocal(false);
  assert(!get("dialog input") && !get("dialog").innerText.includes("google.vrm"),"remote after local");
  dispose();
  document.body.textContent="space passed";
}
run().then(
  ()=>window.spaceResult(location.hash || document.body.outerHTML),
  e=>window.spaceResult(e.stack || String(e))
);
`;

interface ChromeMessage {
  id?: number;
  result?: { targetId?: string; sessionId?: string; data?: string; errorText?: string };
  method?: string;
  params?: { name?: string; payload?: string };
  error?: { message: string };
}

// 仮想時計は File.arrayBuffer() の実際の読み込みより先に進む。
// CDP の非公開パイプで完了通知を受け取り、実時間の上限は Chrome プロセスに設ける。
async function runChrome(executable: string, args: string[], url: string, screenshot?: string) {
  const child = spawn(executable, [...args, "--remote-debugging-pipe", "about:blank"], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const input = child.stdio[3];
  const output = child.stdio[4];
  if (!input || !("write" in input) || !output || !("setEncoding" in output))
    throw new Error("Chrome CDP パイプを開けません");
  child.on("error", (error) => output.destroy(error));
  input.on("error", (error) => output.destroy(error));
  const stream = output.setEncoding("utf8")[Symbol.asyncIterator]();
  let buffer = "";
  let id = 0;
  let sessionId: string | undefined;
  const send = (method: string, params: Record<string, unknown> = {}) => {
    input.write(`${JSON.stringify({ id: ++id, method, params, sessionId })}\0`);
    return id;
  };
  async function receive(matches: (message: ChromeMessage) => boolean) {
    while (true) {
      const end = buffer.indexOf("\0");
      if (end === -1) {
        const chunk = await stream.next();
        if (chunk.done) throw new Error("試験完了前に Chrome が終了しました");
        buffer += chunk.value;
        continue;
      }
      const message: ChromeMessage = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.error) throw new Error(message.error.message);
      if (matches(message)) return message;
    }
  }
  async function call(method: string, params?: Record<string, unknown>) {
    const request = send(method, params);
    return (await receive((m) => m.id === request)).result;
  }
  try {
    const target = await call("Target.createTarget", { url: "about:blank" });
    const attached = await call("Target.attachToTarget", {
      targetId: target?.targetId,
      flatten: true,
    });
    sessionId = attached?.sessionId;
    if (!sessionId) throw new Error("Chrome のテストページに接続できません");
    await call("Runtime.enable");
    await call("Runtime.addBinding", { name: "spaceResult" });
    if (new URL(url).hash === "#mobile")
      await call("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 1,
        mobile: false,
      });
    send("Page.navigate", { url });
    const done = await receive((m) => {
      if (m.result?.errorText) throw new Error(m.result.errorText);
      return m.method === "Runtime.bindingCalled" && m.params?.name === "spaceResult";
    });
    expect(done.params?.payload).toBe(new URL(url).hash || "<body>space passed</body>");
    if (screenshot) {
      const image = await call("Page.captureScreenshot", { format: "png" });
      if (!image?.data) throw new Error("スクリーンショットを取得できません");
      await writeFile(screenshot, Buffer.from(image.data, "base64"));
    }
  } finally {
    sessionId = undefined;
    if (input.writable) send("Browser.close");
    await exited;
    input.destroy();
    output.destroy();
  }
}

it.skipIf(!chrome)(
  "Chrome の file:// で HUD の DOM とフォーカス、代替通知、GPU 解放、アバター設定を検証する",
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), "space-stage-"));
    onTestFinished(() => rm(tmp, { recursive: true, force: true, maxRetries: 3 }));
    const root = fileURLToPath(new URL("../", import.meta.url));
    const input = join(root, "src/space-stage-fixture.tsx");
    const result = await build({
      root,
      base: "./",
      logLevel: "error",
      publicDir: false,
      plugins: [
        {
          name: "stage-test",
          resolveId(id) {
            if (id === input) return id;
          },
          load(id) {
            if (id === input) return fixture;
          },
        },
      ],
      build: { outDir: join(tmp, "dist"), sourcemap: false, rollupOptions: { input } },
    });
    if (Array.isArray(result) || !("output" in result)) throw Error("bundle");
    const entry = result.output.find((c) => c.type === "chunk" && c.isEntry);
    if (entry?.type !== "chunk") throw Error("entry");
    const eager = new Set([entry.fileName]);
    for (const fileName of eager) {
      const chunk = result.output.find((c) => c.fileName === fileName);
      if (chunk?.type !== "chunk") throw Error("chunk");
      for (const name of chunk.imports) eager.add(name);
      expect(chunk.moduleIds.filter((id) => /\/(three|@pixiv)\//.test(id))).toEqual([]);
    }
    expect(entry.dynamicImports.length).toBeGreaterThan(0);
    const html = join(tmp, "dist/index.html");
    const css = result.output
      .filter((c) => c.fileName.endsWith(".css"))
      .map((c) => `<link rel="stylesheet" href="./${c.fileName}">`)
      .join("");
    await writeFile(
      html,
      `<!doctype html><meta charset=utf-8>${css}<div id="root"></div><script>window.onerror=m=>window.spaceResult(String(m))</script><script type="module" src="./${entry.fileName}"></script>`,
    );
    const args = [
      "--headless",
      "--no-first-run",
      "--disable-background-networking",
      "--allow-file-access-from-files",
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--window-size=1280,900",
      `--user-data-dir=${join(tmp, "profile")}`,
    ];
    const url = pathToFileURL(html).href;
    await runChrome(chrome ?? "", args, `${url}#mobile`);
    await runChrome(chrome ?? "", args, `${url}#directory`);
    await runChrome(chrome ?? "", args, `${url}#spatial`);
    await runChrome(chrome ?? "", args, `${url}#hud`);
    await runChrome(chrome ?? "", args, url);
    await runChrome(chrome ?? "", args, `${url}#startup`);
    const screenshots =
      process.env.SPACE_SCREENSHOTS === "1"
        ? fileURLToPath(new URL("../../../out/space/", import.meta.url))
        : process.env.SPACE_SCREENSHOTS;
    if (screenshots) await mkdir(screenshots, { recursive: true });
    if (screenshots)
      for (const name of [
        "floor-en",
        "floor-ja",
        "find-en",
        "find-ja",
        "dialog-en",
        "dialog-ja",
        "close-en",
        "overview-en",
        "drawer-en",
        "close-ja",
        "overview-ja",
        "drawer-ja",
      ]) {
        await runChrome(chrome ?? "", args, `${url}#${name}`, join(screenshots, `${name}.png`));
        if (name.startsWith("floor-") || name.startsWith("close-"))
          await runChrome(
            chrome ?? "",
            args.map((arg) => (arg.startsWith("--window-size=") ? "--window-size=800,900" : arg)),
            `${url}#${name}`,
            join(screenshots, `${name}-800.png`),
          );
      }
  },
  300_000,
);
