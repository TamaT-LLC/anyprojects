import { describe, expect, it } from "vitest";
import type { ProjectThreadSummary } from "./domain.js";
import {
  assignStableSpaceSlots,
  buildSpaceFloorViewModel,
  canAccessLocalSpaceAvatars,
  canExecuteSpaceDrawerAction,
  projectFolderLocksForClient,
  resolveSpaceAvatarSlot,
  shouldRunSpaceRenderLoop,
  validateVrmGlbBinary,
} from "./space.js";

const base = {
  asset: { version: "2.0" },
  nodes: [{}, {}],
  extensions: {
    VRMC_vrm: {
      specVersion: "1.0",
      humanoid: { humanBones: { hips: { node: 0 }, head: { node: 1 } } },
    },
  },
  buffers: [{ byteLength: 12 }],
  bufferViews: [{ buffer: 0, byteLength: 12 }],
  accessors: [{ type: "VEC3", componentType: 5126, bufferView: 0, count: 1 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
};
function glb(changes: Record<string, unknown> = {}, bin = new Uint8Array(12)) {
  const json = new TextEncoder().encode(JSON.stringify({ ...base, ...changes }));
  const size = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(20 + size + (bin.length ? 8 + bin.length : 0));
  const view = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, size, 0x4e4f534a].forEach((v, i) => {
    view.setUint32(i * 4, v, true);
  });
  bytes.fill(32, 20, 20 + size);
  bytes.set(json, 20);
  if (bin.length) {
    view.setUint32(20 + size, bin.length, true);
    view.setUint32(24 + size, 0x004e4942, true);
    bytes.set(bin, 28 + size);
  }
  return bytes;
}
describe("VRM", () => {
  it("reads both humanoid encodings and nonzero offsets", () => {
    const bytes = glb();
    const padded = new Uint8Array(bytes.length + 1);
    padded.set(bytes, 1);
    expect(validateVrmGlbBinary(padded.subarray(1))).toBe(true);
    expect(
      validateVrmGlbBinary(
        glb({
          extensions: {
            VRM: {
              humanoid: {
                humanBones: [
                  { bone: "hips", node: 0 },
                  { bone: "head", node: 1 },
                ],
              },
            },
          },
        }),
      ),
    ).toBe(true);
  });
  it.each(["http://a", "https://a", "file:///a", "../a", "data:,a", "blob:a", "", null])(
    "blocks URI %s",
    (uri) => {
      expect(validateVrmGlbBinary(glb({ buffers: [{ byteLength: 12, uri }] }))).toBe(false);
      expect(validateVrmGlbBinary(glb({ images: [{ uri }] }))).toBe(false);
    },
  );
  it.each([0, 4, 8, 12, 16, 20, -16, -20])("rejects corruption at %i", (pos) => {
    const bytes = glb();
    const i = pos < 0 ? bytes.length + pos : pos;
    bytes[i] = (bytes[i] ?? 0) ^ 1;
    expect(validateVrmGlbBinary(bytes)).toBe(false);
  });
  it("checks truncation, trailing data and mandatory BIN", () => {
    const bytes = glb();
    expect(validateVrmGlbBinary(bytes.slice(0, 19))).toBe(false);
    expect(validateVrmGlbBinary(glb({}, new Uint8Array()))).toBe(false);
    const extra = new Uint8Array(bytes.length + 4);
    extra.set(bytes);
    new DataView(extra.buffer).setUint32(8, extra.length, true);
    expect(validateVrmGlbBinary(extra)).toBe(false);
  });
  it.each([
    { extensions: {} },
    { extensions: { VRMC_vrm: { ...base.extensions.VRMC_vrm, specVersion: "2.0" } } },
    { extensions: { ...base.extensions, EXT_meshopt_compression: {} } },
    { nodes: [{}] },
    { buffers: [{}, {}] },
    { bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 12 }] },
    { accessors: [{ ...base.accessors[0], count: 2 }] },
    { accessors: [{ ...base.accessors[0], bufferView: 1 }] },
    { extras: { constructor: {} } },
    { extras: Array.from({ length: 70 }).reduce<unknown>((v) => [v], 0) },
  ])("rejects invalid metadata %#", (changes) =>
    expect(validateVrmGlbBinary(glb(changes))).toBe(false),
  );
  it("enforces geometry and asset budgets", () => {
    for (const limits of [{ maxBytes: 20 }, { maxPrimitives: 0 }, { maxVertices: 0 }])
      expect(validateVrmGlbBinary(glb(), limits)).toBe(false);
    expect(validateVrmGlbBinary(glb({ skins: [{ joints: [0, 1] }] }), { maxJoints: 1 })).toBe(
      false,
    );
  });
  it("reads dimensions inside the image view", () => {
    const bin = new Uint8Array(24);
    const data = new DataView(bin.buffer);
    [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, 4096, 1].forEach((v, i) => {
      data.setUint32(i * 4, v);
    });
    const bytes = glb(
      {
        buffers: [{ byteLength: 24 }],
        bufferViews: [{ buffer: 0, byteLength: 24 }],
        images: [{ bufferView: 0, mimeType: "image/png" }],
        textures: [{ source: 0 }],
      },
      bin,
    );
    expect(validateVrmGlbBinary(bytes)).toBe(true);
    expect(validateVrmGlbBinary(bytes, { maxImageDimension: 512 })).toBe(false);
    expect(validateVrmGlbBinary(bytes, { maxTextures: 0 })).toBe(false);
  });
});
it("matches drawer items across A B A", () => {
  const s = {
    hostId: "h",
    itemHostId: "h",
    loadedProjectId: "A",
    targetProjectId: "A",
    itemProjectId: "A",
    selectedThreadId: "t",
    itemThreadId: "t",
    activeSubGen: 3,
    latestReqGen: 3,
    itemGen: 3,
  };
  expect(canExecuteSpaceDrawerAction(s)).toBe(true);
  for (const mismatch of [
    { loadedProjectId: "B" },
    { itemGen: 1 },
    { activeSubGen: 1 },
    { itemProjectId: "B" },
    { itemThreadId: "x" },
    { itemHostId: "x" },
  ])
    expect(canExecuteSpaceDrawerAction({ ...s, ...mismatch })).toBe(false);
});
it("sleeps on idle, eco and hidden", () => {
  const s = {
    visible: true,
    documentHidden: false,
    motionMode: "live",
    hasCameraMotion: false,
    hasActiveTransition: false,
    hasRunningOrAttentionAgent: true,
  } as const;
  expect(shouldRunSpaceRenderLoop(s)).toBe(true);
  expect(shouldRunSpaceRenderLoop({ ...s, hasRunningOrAttentionAgent: false })).toBe(false);
  const eco = { ...s, motionMode: "eco" } as const;
  expect(shouldRunSpaceRenderLoop(eco)).toBe(false);
  expect(shouldRunSpaceRenderLoop({ ...eco, hasActiveTransition: true })).toBe(true);
  expect(shouldRunSpaceRenderLoop({ ...eco, hasCameraMotion: true, documentHidden: true })).toBe(
    false,
  );
});
it("restricts custom models and resolves variants first", () => {
  expect(canAccessLocalSpaceAvatars({ mode: "remote" })).toBe(false);
  expect(canAccessLocalSpaceAvatars({ mode: "local" })).toBe(true);
  expect(resolveSpaceAvatarSlot("codex", "m", "google", { m: "variant" })).toBe("variant");
  expect(resolveSpaceAvatarSlot("codex", "m", "google")).toBe("google");
  expect(resolveSpaceAvatarSlot("codex")).toBe("openai");
});
it("projects simultaneous hold A and wait B without paths", () => {
  const input = {
    repositories: ["A", "B", "C", "D"].map((id) => ({
      id,
      projectId: id,
      kind: "folder" as const,
      rootPath: `/private/${id}`,
      isPrimary: true,
      defaultBaseBranch: "",
      sharedWrite: true,
    })),
    activeProjectIds: new Set(["A", "B", "C"]),
    visibleRepoIds: new Set(["A", "B", "D"]),
    visibleThreadIds: new Set(["t"]),
    locks: new Map(
      ["A", "B", "C", "D"].map((id) => [
        `/private/${id}`,
        {
          ownerThreadId: id === "A" ? "t" : "hidden",
          waitingThreadIds: id === "B" ? ["t", "hidden"] : [],
        },
      ]),
    ),
  };
  expect(projectFolderLocksForClient({ ...input, authScope: "full" })).toEqual({
    A: { held: true, ownerThreadId: "t", waitingThreadIds: [] },
    B: { held: true, ownerThreadId: null, waitingThreadIds: ["t"] },
  });
  expect(projectFolderLocksForClient({ ...input, authScope: "supervisor" })).toEqual({
    A: { held: true },
    B: { held: true },
  });
});
it("keeps sibling slots, attaches reviewers and budgets YOU", () => {
  expect(assignStableSpaceSlots({ a: 0, b: 1, c: 2 }, ["d", "c", "a"])).toEqual({
    a: 0,
    c: 2,
    d: 1,
  });
  const thread = (id: string): ProjectThreadSummary => ({
    id,
    projectId: "p",
    role: "worker",
    origin: "spawned",
    title: id,
    preferredEngine: "codex",
    status: "idle",
    remindAt: null,
    pendingPermissionCount: 0,
    conflictCount: 0,
    updatedAt: 0,
  });
  const input = {
    projects: [{ id: "p", name: "P" }],
    threadSummaries: [
      thread("a"),
      thread("b"),
      { ...thread("r"), reviewOfThreadId: "b" },
      { ...thread("c"), repoId: "f" },
      thread("d"),
    ],
    repositorySummaries: [{ id: "f", projectId: "p", kind: "folder" }],
    arenaSummaries: [{ id: "g", projectId: "p", status: "ready", candidateThreadIds: ["d"] }],
    folderLocksByRepoId: { f: { held: true } },
    focusedProjectId: "p",
    selectedThreadId: "b",
    maxFullAvatars: 2,
  } as const;
  const first = buildSpaceFloorViewModel(input);
  const next = buildSpaceFloorViewModel({
    ...input,
    previousSlots: first.slots,
    threadSummaries: input.threadSummaries.slice(1),
  });
  expect(next.you?.threadId).toBe("b");
  expect(next.rooms[0]?.worktreeDesks[0]).toMatchObject({
    index: first.rooms[0]?.worktreeDesks[1]?.index,
    lod: "full",
    reviewers: [{ threadId: "r", lod: "orb" }],
  });
  expect(next.rooms[0]?.booths[0]?.candidates[0]?.threadId).toBe("d");
  expect(next.rooms[0]?.folderStudios[0]?.lock.held).toBe(true);
});

describe("VRM の共有資源と拡張", () => {
  it.each([
    "KHR_meshopt_compression",
    "EXT_meshopt_compression",
    "KHR_draco_mesh_compression",
    "KHR_texture_basisu",
    "EXT_texture_webp",
    "VENDOR_unknown",
  ])("未対応の %s を宣言と入れ子の両方で拒否する", (name) => {
    for (const changes of [
      { extensionsRequired: [name] },
      { extensionsUsed: [name] },
      { materials: [{ extensions: { [name]: {} } }] },
    ])
      expect(validateVrmGlbBinary(glb(changes))).toBe(false);
  });
  it("許可した拡張内でも URI を拒否する", () => {
    const name = "VRMC_materials_mtoon";
    const model = (payload: object) =>
      glb({
        extensionsUsed: [name],
        extensionsRequired: [name],
        materials: [{ extensions: { [name]: payload } }],
      });
    expect(validateVrmGlbBinary(model({}))).toBe(true);
    expect(validateVrmGlbBinary(model({ nested: { uri: "a" } }))).toBe(false);
  });
  it("4個の skin で200関節を共有できるが、合計超過と同一 skin 内の重複は拒否する", () => {
    const nodes = Array.from({ length: 257 }, () => ({}));
    const joints = Array.from({ length: 200 }, (_, i) => i);
    const meshes = Array.from({ length: 4 }, () => base.meshes[0]);
    const model = (last: number[]) =>
      glb({ nodes, meshes, skins: [{ joints }, { joints }, { joints }, { joints: last }] });
    expect(validateVrmGlbBinary(model(joints))).toBe(true);
    expect(validateVrmGlbBinary(model(joints.map((i) => i + 57)))).toBe(false);
    expect(validateVrmGlbBinary(model([1, 1]))).toBe(false);
  });
  it("POSITION は共有可能でプリミティブは個別に数える", () => {
    const model = (second: number) =>
      glb({
        accessors: [...base.accessors, ...base.accessors],
        meshes: [{ primitives: [0, second].map((POSITION) => ({ attributes: { POSITION } })) }],
      });
    expect(validateVrmGlbBinary(model(0), { maxVertices: 1 })).toBe(true);
    expect(validateVrmGlbBinary(model(0), { maxPrimitives: 1 })).toBe(false);
    expect(validateVrmGlbBinary(model(1), { maxVertices: 1 })).toBe(false);
  });
});
