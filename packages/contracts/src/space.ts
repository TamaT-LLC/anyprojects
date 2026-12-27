import type { ArenaStatus, Project, ProjectRepository, ProjectThreadSummary } from "./domain.js";
import type { EngineId } from "./engines.js";
import { inferModelFamily, type ModelFamily } from "./routing.js";

export const SPACE_AVATAR_SLOTS = ["anthropic", "openai", "google", "xai", "you"] as const;
export const MAX_SPACE_FULL_AVATARS = 10;
export const MAX_VRM_ASSET_BYTES = 50 * 1024 * 1024;
export const MAX_VRM_TOTAL_QUOTA_BYTES = 500 * 1024 * 1024;
export const MAX_VRM_ASSET_COUNT = 20;
export const SPACE_TRANSITION_DURATION_MS = 1500;

export type SpaceRepositorySummary = Pick<ProjectRepository, "id" | "projectId" | "kind">;
export interface SpaceArenaSummary {
  readonly id: string;
  readonly projectId: string;
  readonly status: ArenaStatus;
  readonly candidateThreadIds: readonly string[];
}
export interface SpaceFolderLockEntry {
  readonly held: boolean;
  readonly ownerThreadId?: string | null;
  readonly waitingThreadIds?: readonly string[];
}

export function resolveSpaceAvatarSlot(
  engine: EngineId,
  model?: string | null,
  modelFamily?: ModelFamily | null,
  variants: Readonly<Record<string, string>> = {},
) {
  return model && Object.hasOwn(variants, model)
    ? (variants[model] ?? modelFamily ?? inferModelFamily(engine, model))
    : (modelFamily ?? inferModelFamily(engine, model));
}

type Slots = Readonly<Record<string, number>>;
export function assignStableSpaceSlots(
  previousById: Slots,
  activeOrderedIds: readonly string[],
): Slots {
  const result: Record<string, number> = Object.create(null);
  const used = new Set<number>();
  for (const id of activeOrderedIds) {
    const slot = previousById[id];
    if (typeof slot === "number" && Number.isSafeInteger(slot) && slot >= 0 && !used.has(slot)) {
      result[id] = slot;
      used.add(slot);
    }
  }
  let next = 0;
  for (const id of activeOrderedIds) {
    if (result[id] !== undefined) continue;
    while (used.has(next)) next++;
    result[id] = next++;
  }
  return result;
}

export function projectFolderLocksForClient(input: {
  repositories: readonly ProjectRepository[];
  activeProjectIds: ReadonlySet<string>;
  visibleRepoIds: ReadonlySet<string>;
  visibleThreadIds: ReadonlySet<string>;
  locks: ReadonlyMap<string, { ownerThreadId: string | null; waitingThreadIds: readonly string[] }>;
  authScope: "local" | "full" | "supervisor";
}) {
  const entries: Record<string, SpaceFolderLockEntry> = Object.create(null);
  for (const repo of input.repositories) {
    if (
      repo.kind !== "folder" ||
      !input.activeProjectIds.has(repo.projectId) ||
      !input.visibleRepoIds.has(repo.id)
    )
      continue;
    const lock = input.locks.get(repo.rootPath);
    if (!lock) continue;
    const held = lock.ownerThreadId !== null;
    entries[repo.id] =
      input.authScope === "supervisor"
        ? { held }
        : {
            held,
            ownerThreadId:
              lock.ownerThreadId && input.visibleThreadIds.has(lock.ownerThreadId)
                ? lock.ownerThreadId
                : null,
            waitingThreadIds: lock.waitingThreadIds.filter((id) => input.visibleThreadIds.has(id)),
          };
  }
  return entries;
}

type SpaceSlots = { rooms: Slots; desks: Readonly<Record<string, Slots>> };
export function buildSpaceFloorViewModel(input: {
  projects: readonly Pick<Project, "id" | "name" | "library">[];
  threadSummaries: readonly ProjectThreadSummary[];
  repositorySummaries: readonly SpaceRepositorySummary[];
  arenaSummaries: readonly SpaceArenaSummary[];
  folderLocksByRepoId: Readonly<Record<string, SpaceFolderLockEntry>>;
  focusedProjectId: string | null;
  selectedThreadId: string | null;
  maxFullAvatars?: number;
  previousShelvedIds?: ReadonlySet<string>;
  previousSlots?: SpaceSlots;
  variants?: Readonly<Record<string, string>>;
}) {
  const projects = input.projects.filter((p) => !p.library || p.library.status === "active");
  const slots = assignStableSpaceSlots(
    input.previousSlots?.rooms ?? {},
    projects.map((p) => p.id),
  );
  const desks: Record<string, Slots> = Object.create(null);
  const threads = input.threadSummaries.filter(
    (t) =>
      slots[t.projectId] !== undefined &&
      t.status !== "archived" &&
      (!t.library || t.library.status === "active"),
  );
  const focused = input.focusedProjectId;
  const you =
    focused && slots[focused] !== undefined
      ? {
          projectId: focused,
          threadId:
            threads.find((t) => t.projectId === focused && t.id === input.selectedThreadId)?.id ??
            null,
          slot: "you" as const,
        }
      : null;
  const attention = (t: ProjectThreadSummary) => classifySpaceAttention(t) !== null;
  const priority = (t: ProjectThreadSummary) =>
    t.id === you?.threadId
      ? 0
      : attention(t)
        ? 1
        : t.status === "running"
          ? 2
          : t.projectId === focused
            ? 3
            : 4;
  const budget = Math.min(
    MAX_SPACE_FULL_AVATARS,
    Math.max(0, Math.floor(input.maxFullAvatars ?? MAX_SPACE_FULL_AVATARS)),
  );
  const shelvedIds = new Set<string>();
  const locked = new Set(
    Object.values(input.folderLocksByRepoId).flatMap((l) => [
      l.ownerThreadId,
      ...(l.waitingThreadIds ?? []),
    ]),
  );
  const plans = projects.map((p) => {
    const local = threads.filter((t) => t.projectId === p.id);
    const repos = input.repositorySummaries.filter((r) => r.projectId === p.id);
    const studios = repos.filter((r) => r.kind === "folder");
    const byId = new Map(local.map((t) => [t.id, t]));
    const candidates = new Set<string>();
    const booths = input.arenaSummaries
      .filter((a) => a.projectId === p.id && (a.status === "running" || a.status === "ready"))
      .map((a) => ({
        id: a.id,
        candidates: a.candidateThreadIds.flatMap((id) => {
          const t = byId.get(id);
          if (!t || candidates.has(id)) return [];
          candidates.add(id);
          return [t];
        }),
      }));
    const occupants = local.filter((t) => !candidates.has(t.id));
    const reviewers = new Map<string, ProjectThreadSummary[]>();
    const attached = new Set<string>();
    for (const t of occupants) {
      if (!t.reviewOfThreadId || candidates.has(t.reviewOfThreadId) || t.role !== "worker")
        continue;
      const subject = byId.get(t.reviewOfThreadId);
      if (!subject || subject.reviewOfThreadId) continue;
      const group = reviewers.get(subject.id) ?? [];
      group.push(t);
      reviewers.set(subject.id, group);
      attached.add(t.id);
    }
    const paired = (t: ProjectThreadSummary) => attached.has(t.id);
    const standalone = occupants.filter(
      (t) => t.role !== "coordinator" && !paired(t) && !studios.some((s) => s.id === t.repoId),
    );
    const eligible = standalone.filter(
      (t) =>
        !reviewers.has(t.id) &&
        !attention(t) &&
        !locked.has(t.id) &&
        (t.id !== input.selectedThreadId ||
          input.previousSlots?.desks[p.id]?.[`thread:${t.id}`] === undefined),
    );
    const completed: ProjectThreadSummary[] = [];
    let excess = studios.length + standalone.length + booths.length - 8;
    for (const t of eligible) {
      if (
        (t.role === "chat" && (t.status === "idle" || t.status === "completed")) ||
        (t.role === "worker" && t.status === "completed" && input.previousShelvedIds?.has(t.id))
      ) {
        shelvedIds.add(t.id);
        excess--;
      } else if (t.role === "worker" && t.status === "completed") completed.push(t);
    }
    completed.sort(
      (a, b) =>
        Number(a.conflictCount > 0) - Number(b.conflictCount > 0) ||
        a.updatedAt - b.updatedAt ||
        a.id.localeCompare(b.id),
    );
    for (const t of completed.slice(0, Math.max(0, excess))) shelvedIds.add(t.id);
    const workers = standalone.filter((t) => !shelvedIds.has(t.id));
    return { p, local, studios, booths, occupants, reviewers, paired, standalone, workers };
  });
  const full = new Set(
    threads
      .filter((t) => !shelvedIds.has(t.id))
      .sort((a, b) => priority(a) - priority(b))
      .slice(0, Math.max(0, budget - Number(!!you)))
      .map((t) => t.id),
  );
  const avatar = (t: ProjectThreadSummary) => ({
    threadId: t.id,
    slot: resolveSpaceAvatarSlot(
      t.preferredEngine,
      t.executionModel,
      t.modelFamily,
      input.variants,
    ),
    lod: full.has(t.id) ? "full" : "orb",
  });
  const rooms = plans.map(
    ({ p, local, studios, booths, occupants, reviewers, paired, standalone, workers }) => {
      const shelved = standalone
        .filter((t) => shelvedIds.has(t.id))
        .map((t) => ({ ...avatar(t), lod: "orb" as const }));
      const keys = [
        ...studios.map((r) => `folder:${r.id}`),
        ...workers.map((t) => `thread:${t.id}`),
        ...booths.map((a) => `arena:${a.id}`),
      ];
      const indices = assignStableSpaceSlots(input.previousSlots?.desks[p.id] ?? {}, keys);
      desks[p.id] = indices;
      const seat = (t: ProjectThreadSummary) => ({
        ...avatar(t),
        reviewers: (reviewers.get(t.id) ?? []).map(avatar),
      });
      const index = slots[p.id] ?? 0;
      return {
        projectId: p.id,
        name: p.name,
        index,
        x: index % 4,
        y: Math.floor(index / 4),
        shelved,
        beacon: local.some(attention),
        commandDesk: occupants.filter((t) => t.role === "coordinator").map(seat),
        worktreeDesks: workers.map((t) => ({
          ...seat(t),
          repoId: t.repoId,
          index: indices[`thread:${t.id}`],
        })),
        folderStudios: studios.map((r) => ({
          repoId: r.id,
          index: indices[`folder:${r.id}`],
          lock: input.folderLocksByRepoId[r.id] ?? { held: false },
          agents: occupants
            .filter((t) => t.role !== "coordinator" && t.repoId === r.id && !paired(t))
            .map(seat),
        })),
        booths: booths.map((b) => ({
          ...b,
          candidates: b.candidates.map(avatar),
          index: indices[`arena:${b.id}`],
        })),
      };
    },
  );
  return {
    rooms,
    shelvedIds: shelvedIds as ReadonlySet<string>,
    you: you ? { ...you, lod: budget > 0 ? "full" : "orb" } : null,
    slots: { rooms: slots, desks },
  };
}

export function canExecuteSpaceDrawerAction(s: {
  hostId: string;
  itemHostId: string;
  loadedProjectId: string | null;
  targetProjectId: string;
  itemProjectId: string;
  selectedThreadId: string;
  itemThreadId: string;
  activeSubGen: number;
  latestReqGen: number;
  itemGen: number;
}) {
  return (
    s.hostId === s.itemHostId &&
    s.loadedProjectId === s.targetProjectId &&
    s.itemProjectId === s.targetProjectId &&
    s.selectedThreadId === s.itemThreadId &&
    s.activeSubGen === s.latestReqGen &&
    s.itemGen === s.latestReqGen
  );
}
export function shouldRunSpaceRenderLoop(s: {
  visible: boolean;
  documentHidden: boolean;
  motionMode: "live" | "eco";
  hasCameraMotion: boolean;
  hasActiveTransition: boolean;
  hasRunningOrAttentionAgent: boolean;
}) {
  return (
    s.visible &&
    !s.documentHidden &&
    (s.hasCameraMotion ||
      s.hasActiveTransition ||
      (s.motionMode === "live" && s.hasRunningOrAttentionAgent))
  );
}
export function canAccessLocalSpaceAvatars(authContext: { mode: string }) {
  return authContext.mode === "local";
}

const defaultLimits = {
  maxBytes: MAX_VRM_ASSET_BYTES,
  maxJsonBytes: 4 * 1024 * 1024,
  maxPrimitives: 512,
  maxVertices: 300000,
  maxJoints: 256,
  maxTextures: 64,
  maxImageDimension: 4096,
};
type JsonObject = Record<string, unknown>;
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid VRM");
}
function object(value: unknown): JsonObject {
  requireValid(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as JsonObject;
}
function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  requireValid(Array.isArray(value));
  return value;
}
function integer(value: unknown, min = 0) {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value >= min);
  return value;
}
function offset(value: unknown) {
  return value === undefined ? 0 : integer(value);
}
function at<T>(items: readonly T[], index: unknown): T {
  const item = items[integer(index)];
  requireValid(item !== undefined);
  return item;
}

const ALLOWED_VRM_GLTF_EXTENSIONS = new Set([
  "VRM",
  "VRMC_vrm",
  "VRMC_springBone",
  "VRMC_materials_mtoon",
  "VRMC_materials_hdr_emissiveMultiplier",
  "VRMC_node_constraint",
  "KHR_materials_unlit",
  "KHR_materials_emissive_strength",
  "KHR_texture_transform",
  "KHR_materials_ior",
  "KHR_materials_specular",
  "KHR_materials_transmission",
  "KHR_materials_volume",
  "KHR_materials_clearcoat",
  "KHR_materials_sheen",
]);

function inspectJson(value: unknown, depth = 0) {
  requireValid(depth <= 64);
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    requireValid(!["uri", "__proto__", "prototype", "constructor"].includes(key));
    if (key === "extensions") {
      for (const [name, payload] of Object.entries(object(child))) {
        requireValid(ALLOWED_VRM_GLTF_EXTENSIONS.has(name));
        object(payload);
      }
    }
    if (depth === 0 && (key === "extensionsRequired" || key === "extensionsUsed")) {
      for (const name of list(child))
        requireValid(typeof name === "string" && ALLOWED_VRM_GLTF_EXTENSIONS.has(name));
    }
    inspectJson(child, depth + 1);
  }
}

function imageSize(view: DataView, mime: unknown) {
  if (mime === "image/png") {
    requireValid(
      view.getUint32(0) === 0x89504e47 &&
        view.getUint32(4) === 0x0d0a1a0a &&
        view.getUint32(8) === 13 &&
        view.getUint32(12) === 0x49484452,
    );
    return [view.getUint32(16), view.getUint32(20)];
  }
  requireValid(mime === "image/jpeg" && view.getUint16(0) === 0xffd8);
  for (let i = 2; i < view.byteLength; ) {
    requireValid(view.getUint8(i++) === 255);
    while (view.getUint8(i) === 255) i++;
    const tag = view.getUint8(i++);
    const size = view.getUint16(i);
    requireValid(size >= 2 && i + size <= view.byteLength);
    if ([192, 193, 194].includes(tag)) {
      requireValid(size >= 8);
      return [view.getUint16(i + 3), view.getUint16(i + 5)];
    }
    requireValid(tag >= 224 || [196, 219, 221].includes(tag));
    i += size;
  }
  throw new Error("Missing JPEG dimensions");
}

function checkHumanoid(root: JsonObject) {
  const ext = object(root.extensions);
  const nodes = list(root.nodes);
  const indices = new Set<number>();
  const modern = ext.VRMC_vrm !== undefined;
  requireValid(modern !== (ext.VRM !== undefined));
  const vrm = object(modern ? ext.VRMC_vrm : ext.VRM);
  if (vrm.specVersion !== undefined) {
    requireValid(
      modern
        ? vrm.specVersion === "1.0"
        : typeof vrm.specVersion === "string" && /^0\.\d+$/.test(vrm.specVersion),
    );
  }
  const bones = object(vrm.humanoid).humanBones;
  for (const key of ["hips", "head"]) {
    const bone = modern
      ? object(bones)[key]
      : list(bones).find((entry) => object(entry).bone === key);
    const index = integer(object(bone).node);
    object(at(nodes, index));
    indices.add(index);
  }
  requireValid(indices.size === 2);
}

function checkPayload(root: JsonObject, bin: Uint8Array | undefined, limits: typeof defaultLimits) {
  requireValid(object(root.asset).version === "2.0");
  checkHumanoid(root);
  const buffers = list(root.buffers);
  requireValid(buffers.length === (bin ? 1 : 0));
  const length = bin ? integer(object(buffers[0]).byteLength, 1) : 0;
  if (bin) requireValid(length <= bin.length && bin.length - length < 4);
  const views = list(root.bufferViews).map((value) => {
    const v = object(value);
    const start = offset(v.byteOffset),
      size = integer(v.byteLength, 1);
    requireValid(v.buffer === 0 && size <= length - start);
    const stride = offset(v.byteStride);
    if (v.byteStride !== undefined) requireValid(stride >= 4 && stride <= 252 && stride % 4 === 0);
    return { start, size, stride };
  });
  const widths = new Map([
    [5120, 1],
    [5121, 1],
    [5122, 2],
    [5123, 2],
    [5125, 4],
    [5126, 4],
  ]);
  const shapes = new Map([
    ["SCALAR", 1],
    ["VEC2", 2],
    ["VEC3", 3],
    ["VEC4", 4],
    ["MAT2", 4],
    ["MAT3", 9],
    ["MAT4", 16],
  ]);
  const accessors = list(root.accessors).map((value) => {
    const a = object(value);
    requireValid(a.sparse === undefined && typeof a.type === "string");
    const v = at(views, a.bufferView),
      count = integer(a.count, 1),
      start = offset(a.byteOffset);
    const width = widths.get(integer(a.componentType)),
      components = shapes.get(a.type);
    requireValid(width && components);
    const n = Math.sqrt(components);
    const bytes = a.type.startsWith("MAT")
      ? n * Math.ceil((n * width) / 4) * 4
      : width * components;
    const stride = v.stride || bytes;
    requireValid(
      stride >= bytes &&
        (v.start + start) % width === 0 &&
        start + bytes + (count - 1) * stride <= v.size,
    );
    return count;
  });
  let primitives = 0,
    vertices = 0;
  const positions = new Set<number>();
  const joints = new Set<number>();
  for (const mesh of list(root.meshes)) {
    for (const primitive of list(object(mesh).primitives)) {
      const p = object(primitive),
        attrs = object(p.attributes);
      const position = integer(attrs.POSITION);
      const count = at(accessors, position);
      requireValid(count <= limits.maxVertices);
      if (!positions.has(position)) {
        positions.add(position);
        vertices += count;
      }
      requireValid(++primitives <= limits.maxPrimitives && vertices <= limits.maxVertices);
      for (const id of Object.values(attrs)) at(accessors, id);
      if (p.indices !== undefined) at(accessors, p.indices);
      for (const target of list(p.targets))
        for (const id of Object.values(object(target))) at(accessors, id);
    }
  }
  for (const skin of list(root.skins)) {
    const ids = list(object(skin).joints);
    requireValid(ids.length <= limits.maxJoints && new Set(ids).size === ids.length);
    for (const id of ids) {
      object(at(list(root.nodes), id));
      joints.add(integer(id));
      requireValid(joints.size <= limits.maxJoints);
    }
  }
  const images = list(root.images),
    textures = list(root.textures);
  requireValid(images.length <= limits.maxTextures && textures.length <= limits.maxTextures);
  for (const texture of textures) at(images, object(texture).source);
  for (const image of images) {
    const info = object(image),
      v = at(views, info.bufferView);
    requireValid(bin);
    const dimensions = imageSize(
      new DataView(bin.buffer, bin.byteOffset + v.start, v.size),
      info.mimeType,
    );
    requireValid(dimensions.every((d) => d > 0 && d <= limits.maxImageDimension));
  }
}

/** バイナリ取込時の事前検査。未対応の疎アクセサや画像形式は拒否する。 */
export function validateVrmGlbBinary(
  bytes: Uint8Array,
  limits: Partial<typeof defaultLimits> = {},
): boolean {
  return validatedVrmVersion(bytes, limits) !== null;
}
export function validatedVrmVersion(
  bytes: Uint8Array,
  limits: Partial<typeof defaultLimits> = {},
): "1.0" | "0.x" | null {
  try {
    const policy = { ...defaultLimits, ...limits };
    for (const key of Object.keys(defaultLimits) as (keyof typeof defaultLimits)[])
      requireValid(integer(policy[key]) <= defaultLimits[key]);
    requireValid(bytes.length >= 20 && bytes.length <= policy.maxBytes);
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = (i: number) => data.getUint32(i, true);
    requireValid(word(0) === 0x46546c67 && word(4) === 2 && word(8) === bytes.length);
    let cursor = 12;
    function chunk(type: number) {
      const size = word(cursor);
      requireValid(word(cursor + 4) === type && size > 0 && size % 4 === 0);
      cursor += 8 + size;
      requireValid(cursor <= bytes.length);
      return bytes.subarray(cursor - size, cursor);
    }
    const json = chunk(0x4e4f534a);
    requireValid(json.length <= policy.maxJsonBytes);
    const bin = cursor === bytes.length ? undefined : chunk(0x004e4942);
    requireValid(cursor === bytes.length);
    const root = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)));
    inspectJson(root);
    checkPayload(root, bin, policy);
    return object(root.extensions).VRMC_vrm !== undefined ? "1.0" : "0.x";
  } catch {
    return null;
  }
}

export function classifySpaceAttention(
  t: Pick<
    ProjectThreadSummary,
    | "role"
    | "status"
    | "pendingPermissionCount"
    | "pendingPrivilegedCount"
    | "pendingElicitationCount"
    | "pendingInteractiveCount"
    | "interruptedByRestart"
  >,
): "needs_human" | "needs_review" | null {
  if (
    (t.pendingPrivilegedCount ?? 0) > 0 ||
    t.pendingPermissionCount > 0 ||
    (t.pendingElicitationCount ?? 0) > 0 ||
    (t.pendingInteractiveCount ?? 0) > 0 ||
    t.status === "awaiting_permission" ||
    (t.status === "needs_input" && t.role !== "worker")
  )
    return "needs_human";
  if (
    t.status === "needs_input" ||
    t.status === "blocked" ||
    t.status === "failed" ||
    t.interruptedByRestart
  )
    return "needs_review";
  return null;
}
