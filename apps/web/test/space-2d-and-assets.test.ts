import { fileURLToPath } from "node:url";
import {
  buildSpaceFloorViewModel,
  type ProjectThreadSummary,
  SPACE_AVATAR_SLOTS,
  validateVrmGlbBinary,
} from "@anyprojects/contracts";
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it } from "vitest";
import { deriveSpaceAgentState } from "../src/components/space/space-meta.js";
import { getBundledVrmaBinary, getBundledVrmBinary } from "../src/space/bundled-vrm-assets.js";

function parse(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const read = (offset: number) => view.getUint32(offset, true);
  expect([read(0), read(4), read(8), read(16)]).toEqual([0x46546c67, 2, bytes.length, 0x4e4f534a]);
  const end = 20 + read(12);
  expect(end % 4).toBe(0);
  expect(read(end + 4)).toBe(0x004e4942);
  expect(read(end) % 4).toBe(0);
  expect(end + 8 + read(end)).toBe(bytes.length);
  return {
    json: JSON.parse(new TextDecoder().decode(bytes.subarray(20, end))),
    start: end + 8,
    view,
  };
}
it("5枠の自作モデルを検証し再利用する", () => {
  const models = SPACE_AVATAR_SLOTS.map((slot) => {
    const bytes = getBundledVrmBinary(slot);
    expect(bytes).toBe(getBundledVrmBinary(slot));
    expect(bytes.length).toBeLessThanOrEqual(32768);
    expect(validateVrmGlbBinary(bytes)).toBe(true);
    const { json } = parse(bytes);
    expect(json.extensions.VRMC_vrm.meta.licenseUrl).toBe("https://vrm.dev/licenses/1.0/");
    expect(json.extensions.VRMC_vrm.specVersion).toBe("1.0");
    expect(json.skins[0].joints).toHaveLength(17);
    return Buffer.from(bytes).toString("base64");
  });
  expect(new Set(models).size).toBe(5);
});
it.each(["typing", "hand_raise", "walk", "celebrate", "idle"] as const)(
  "%s のボーンと回転を検証する",
  (motion) => {
    const bytes = getBundledVrmaBinary(motion);
    expect(bytes).toBe(getBundledVrmaBinary(motion));
    expect(bytes.length).toBeLessThanOrEqual(16384);
    const { json, start, view } = parse(bytes);
    const ext = json.extensions.VRMC_vrm_animation;
    expect(ext.specVersion).toBe("1.0");
    const bones = ext.humanoid.humanBones;
    expect(Object.keys(bones)).toHaveLength(17);
    for (const key of Object.keys(bones)) expect(json.nodes[bones[key].node].name).toBe(key);
    const anim = json.animations[0];
    expect(anim.channels.length).toBeGreaterThan(2);
    for (const { target, sampler } of anim.channels) {
      const a = json.accessors[anim.samplers[sampler].output];
      expect(a.componentType).toBe(5126);
      if (target.path === "translation") {
        expect(target.node).toBe(bones.hips.node);
        expect(a.type).toBe("VEC3");
        continue;
      }
      expect(a.type).toBe("VEC4");
      const base = start + json.bufferViews[a.bufferView].byteOffset;
      for (let i = 0; i < a.count; i++)
        expect(
          Math.hypot(...[0, 4, 8, 12].map((off) => view.getFloat32(base + i * 16 + off, true))),
        ).toBeCloseTo(1, 5);
    }
  },
);
function worker(id: string, fields: Partial<ProjectThreadSummary> = {}): ProjectThreadSummary {
  return {
    id,
    title: id,
    projectId: "p",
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
const locks = { folder: { held: true, ownerThreadId: "writer", waitingThreadIds: ["queue"] } };
it("要対応、異常、待機、実行、完了の順に判定する", () => {
  const state = (fields: Partial<ProjectThreadSummary>) =>
    deriveSpaceAgentState(worker("queue", fields), locks, 10).state;
  expect(state({ status: "failed", pendingInteractiveCount: 1 })).toBe("needs_human");
  expect(state({ interruptedByRestart: true })).toBe("error");
  expect(state({})).toBe("waiting_lock");
  expect(deriveSpaceAgentState(worker("w"), {}, 10).motion).toBe("typing");
  const done = worker("w", { status: "completed" });
  expect(deriveSpaceAgentState(done, {}, 9, { w: 10 }).state).toBe("celebrating");
  expect(deriveSpaceAgentState(done, {}, 10, { w: 10 }).state).toBe("idle");
});
it("複数の部屋、レビュー、ロック待機、Compare を日英で表示する", async () => {
  const server = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [solidPlugin({ ssr: true })],
  });
  try {
    const { Space2DFloor } = await server.ssrLoadModule("/src/components/space/Space2DFloor.tsx");
    const threadSummaries = [
      worker("lead", { role: "coordinator" }),
      worker("extra", { pendingPermissionCount: 1 }),
      worker("code"),
      worker("review", { reviewOfThreadId: "code", modelFamily: "anthropic" }),
      worker("writer", { repoId: "folder" }),
      worker("queue", { repoId: "folder" }),
      worker("one", { projectId: "q" }),
      worker("two", { projectId: "q" }),
    ];
    const floor = buildSpaceFloorViewModel({
      projects: [
        { id: "p", name: "Alpha" },
        { id: "q", name: "Beta" },
      ],
      threadSummaries,
      repositorySummaries: [{ id: "folder", kind: "folder", projectId: "p" }],
      arenaSummaries: [
        { id: "arena", projectId: "q", status: "running", candidateThreadIds: ["one", "two"] },
      ],
      focusedProjectId: "p",
      selectedThreadId: "code",
      folderLocksByRepoId: locks,
      previousSlots: {
        rooms: { p: 0, q: 3 },
        desks: { p: { "thread:extra": 2, "thread:code": 0 } },
      },
    });
    for (const locale of ["en", "ja"]) {
      const html = renderToString(() =>
        Space2DFloor({
          floor: { ...floor, rooms: [...floor.rooms].reverse() },
          locale,
          summariesById: Object.fromEntries(threadSummaries.map((t) => [t.id, t])),
          focusedProjectId: "p",
          selectedThreadId: "code",
        }),
      );
      for (const token of [
        'data-space-floor="true"',
        'data-space-renderer="2d"',
        'data-space-beacon="true"',
        'data-space-folder-locked="true"',
        'data-space-review-of="code"',
        "Claude",
        "Codex",
        "Coordinator",
        locale === "ja" ? "待機ソファ" : "Waiting Sofa",
        locale === "ja" ? "ロック中" : "LOCKED (1 writer)",
      ])
        expect(html).toContain(token);
      const empty = renderToString(() =>
        Space2DFloor({
          locale,
          floor: { ...floor, rooms: [], you: null },
          summariesById: {},
          selectedThreadId: null,
          focusedProjectId: null,
        }),
      );
      expect(empty).toContain(
        locale === "ja" ? "アクティブなプロジェクトはありません。" : "No active projects.",
      );
      expect(html).not.toContain("grid-row");
      expect(html).not.toContain('<div aria-hidden="true"');
      expect(html).toMatch(/desk-slot="0".*desk-slot="2"/s);
      const pressed = html.match(/<button[^>]*aria-pressed="true"[^>]*>.*?<\/button>/gs) ?? [];
      expect(pressed).toHaveLength(2);
      expect(pressed[0]).toContain("Alpha");
      expect(pressed[1]).toContain('data-space-thread-id="code"');
      expect(pressed[1]).toContain('data-variant="secondary"');
      expect(pressed[1]).toContain("YOU");
      expect(pressed[1]).toContain(locale === "ja" ? "実行中" : "Running");
      const [first, second] = html.split("</section>");
      expect(first).toMatch(
        /Alpha.*YOU.*thread-id="writer".*waiting-sofa="true".*thread-id="queue"/s,
      );
      expect(second).toMatch(/Beta.*compare-booth.*thread-id="one".*thread-id="two"/s);
      expect(second).not.toContain("YOU");
      expect(html).not.toMatch(/Approve|Deny|承認|拒否/);
    }
  } finally {
    await server.close();
  }
});
