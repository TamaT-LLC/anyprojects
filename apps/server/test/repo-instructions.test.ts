import { EventEmitter } from "node:events";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CHAT_SCOPE,
  GLOBAL_SCOPE,
  LOCAL_AUTH_CONTEXT,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { AttachmentStore } from "../src/attachments.js";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { localFolderIdentity } from "../src/git/worktree.js";
import { HtmlArtifactStore } from "../src/html-artifacts.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import {
  instructionRepositories,
  scanProjectInstructions,
  scanRepositoryInstructions,
} from "../src/verification/repo-instructions.js";
import { WsGateway } from "../src/ws/gateway.js";

// 走査の途中で、フォルダの差し替えや応答停止を起こすための差し込み口。
const hooks = vi.hoisted(() => ({
  opendir: undefined as undefined | ((path: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    opendir: async (path: string) => {
      const dir = await actual.opendir(path);
      await hooks.opendir?.(path);
      return dir;
    },
  };
});

let base: string;
let root: string;
beforeEach(async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "repo-instructions-"));
  root = join(base, "repo");
  await mkdir(root);
});
afterEach(async () => {
  hooks.opendir = undefined;
  await rm(base, { recursive: true, force: true });
});

async function put(path: string, text = "") {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}
const repo = () => ({ id: "r", rootPath: root, kind: "git" as const });
const scan = (dataDir?: string) => scanRepositoryInstructions(repo(), dataDir);
const nothing = { files: [], skills: [], skillsTruncated: false };

/** 範囲外に、名前とサイズが分かるルールファイルと Skill を用意する。 */
async function outsideRepository() {
  const outside = join(base, "outside");
  for (const dir of [".agents", ".claude", ".gemini"])
    await mkdir(join(outside, dir, "skills", "leaked-skill"), { recursive: true });
  for (const path of [
    "AGENTS.md",
    "CLAUDE.md",
    ".claude/CLAUDE.md",
    ".gemini/GEMINI.md",
    ".agents/skills/leaked-skill/SKILL.md",
    ".claude/skills/leaked-skill/SKILL.md",
    ".gemini/skills/leaked-skill/SKILL.md",
  ])
    await writeFile(join(outside, path), "範囲外");
  return outside;
}

describe("ルールファイルと Skills の走査", () => {
  it("存在、サイズ、Skill のフォルダ名だけを返す", async () => {
    await put("AGENTS.md", "本文は返さない");
    await put(".claude/CLAUDE.md");
    await put(".gemini/GEMINI.md", "abc");
    await put(".agents/skills/release-check/SKILL.md", "name: 秘密の説明");
    await put(".agents/skills/日本語の手順/SKILL.md");
    await put(".agents/skills/no-file/README.md");
    await put(".agents/skills/group/nested/SKILL.md");
    await put(".claude/skills/review/SKILL.md");
    const result = await scan();
    expect(result).toEqual({
      repoId: "r",
      available: true,
      files: [
        { path: "AGENTS.md", byteSize: Buffer.byteLength("本文は返さない") },
        { path: ".claude/CLAUDE.md", byteSize: 0 },
        { path: ".gemini/GEMINI.md", byteSize: 3 },
      ],
      skills: [
        { root: ".agents/skills", names: ["release-check", "日本語の手順"] },
        { root: ".claude/skills", names: ["review"] },
      ],
      skillsTruncated: false,
    });
    expect(JSON.stringify(result)).not.toMatch(/本文は返さない|秘密の説明/);
    expect(JSON.stringify(result)).not.toContain(base);
  });

  it("リンクを辿らず、リポジトリ外と機密名を返さない", async () => {
    const outside = join(base, "outside");
    await mkdir(join(outside, "leak"), { recursive: true });
    await writeFile(join(outside, "leak", "SKILL.md"), "外部");
    await writeFile(join(outside, "CLAUDE.md"), "外部");
    await symlink(join(outside, "CLAUDE.md"), join(root, "CLAUDE.md"));
    await writeFile(join(outside, "GEMINI.md"), "外部");
    await link(join(outside, "GEMINI.md"), join(root, "GEMINI.md"));
    await mkdir(join(root, ".claude"));
    await symlink(outside, join(root, ".claude", "skills"));
    await put(".agents/skills/ok/SKILL.md");
    await symlink(join(outside, "leak"), join(root, ".agents", "skills", "linked"));
    for (const name of ["control.key", ".env", ".git", "id_rsa", "a..b", "x".repeat(65)])
      await put(`.agents/skills/${name}/SKILL.md`);
    expect(await scan()).toMatchObject({
      files: [
        { path: "CLAUDE.md", byteSize: null },
        { path: "GEMINI.md", byteSize: null },
      ],
      skills: [{ root: ".agents/skills", names: ["ok"] }],
    });
  });

  it("Skill は全ディレクトリの合計で50件までとし、省略を伝える", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `skill-${String(i).padStart(2, "0")}`);
    await Promise.all(
      names.flatMap((name) => [
        put(`.agents/skills/${name}/SKILL.md`),
        put(`.claude/skills/${name}/SKILL.md`),
      ]),
    );
    const { skills, skillsTruncated } = await scan();
    expect(skills.map((group) => group.names.length)).toEqual([30, 20]);
    expect(skillsTruncated).toBe(true);
  });

  it("ない場所とデーモンの secrets は走査しない", async () => {
    const missing = { ...repo(), rootPath: join(base, "missing") };
    expect(await scanRepositoryInstructions(missing)).toMatchObject({ available: false });
    await put("secrets/token", "x");
    await put("AGENTS.md");
    expect(await scan(root)).toMatchObject({ available: false, files: [] });
    expect(await scan(base)).toMatchObject({ available: true });
  });

  it("ルートやその親がリンクに置き換わったら開かない", async () => {
    await put("AGENTS.md");
    expect(await scan()).toMatchObject({ available: true });
    const outside = await outsideRepository();
    await rm(root, { recursive: true });
    await symlink(outside, root);
    expect(await scan()).toEqual({ repoId: "r", available: false, ...nothing });

    const parent = join(base, "parent");
    await mkdir(join(parent, "repo"), { recursive: true });
    const nested = { ...repo(), rootPath: join(parent, "repo") };
    expect(await scanRepositoryInstructions(nested)).toMatchObject({ available: true });
    await rm(parent, { recursive: true });
    await mkdir(join(base, "moved"));
    await rename(outside, join(base, "moved", "repo"));
    await symlink(join(base, "moved"), parent);
    expect(await scanRepositoryInstructions(nested)).toEqual({
      repoId: "r",
      available: false,
      ...nothing,
    });
  });

  it("接続後に別のフォルダへ差し替わったら開かない", async () => {
    await put("AGENTS.md");
    const checkoutIdentity = localFolderIdentity(await lstat(root, { bigint: true }));
    const folder = { ...repo(), kind: "folder" as const, checkoutIdentity };
    expect(await scanRepositoryInstructions(folder)).toMatchObject({ available: true });
    await rename(root, join(base, "previous"));
    await rename(await outsideRepository(), root);
    expect(await scanRepositoryInstructions(folder)).toMatchObject({ available: false, files: [] });
  });

  it.each([
    [".claude", ".agents", ".gemini"],
    [".claude/skills", ".agents/skills", ".gemini/skills"],
    [".claude/skills/leaked-skill", ".agents/skills/leaked-skill", ".gemini/skills/leaked-skill"],
  ])("途中の %s などがリンクなら、その先の有無も名前も返さない", async (...paths) => {
    const outside = await outsideRepository();
    for (const path of paths) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await symlink(join(outside, path), join(root, path));
    }
    expect(await scan()).toEqual({ repoId: "r", available: true, ...nothing });
  });

  it("リンクの SKILL.md は数えず、リンク切れのファイルも中身を確認しない", async () => {
    const outside = await outsideRepository();
    const skill = join(outside, ".agents/skills/leaked-skill/SKILL.md");
    for (const [name, make] of [
      ["soft", symlink],
      ["hard", link],
    ] as const) {
      await mkdir(join(root, ".agents/skills", name), { recursive: true });
      await make(skill, join(root, ".agents/skills", name, "SKILL.md"));
    }
    await symlink(join(base, "missing"), join(root, "CLAUDE.md"));
    expect(await scan()).toEqual({
      repoId: "r",
      available: true,
      ...nothing,
      files: [{ path: "CLAUDE.md", byteSize: null }],
    });
  });

  it("一覧の取得中にリンクへ差し替わった結果は捨てる", async () => {
    await put(".agents/skills/inside/SKILL.md");
    const outside = await outsideRepository();
    const skills = join(root, ".agents/skills");
    hooks.opendir = async (path) => {
      if (path !== skills) return;
      await rename(skills, join(root, "old-skills"));
      await symlink(join(outside, ".agents/skills"), skills);
    };
    expect(await scan()).toEqual({ repoId: "r", available: true, ...nothing });
  });

  it("走査中にルートが差し替わった結果は返さない", async () => {
    await put("AGENTS.md");
    await put(".gemini/skills/inside/SKILL.md");
    const outside = await outsideRepository();
    hooks.opendir = async () => {
      await rename(root, join(base, "previous"));
      await rename(outside, root);
    };
    expect(await scan()).toEqual({ repoId: "r", available: false, ...nothing });
  });

  it("応答しないフォルダは期限で打ち切り、戻るまで走査を重ねない", async () => {
    await put(".agents/skills/slow/SKILL.md");
    const other = join(base, "other");
    await mkdir(other);
    await writeFile(join(other, "AGENTS.md"), "rule");
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const opened = vi.fn();
    hooks.opendir = async (path) => {
      opened(path);
      await gate;
    };
    const repos = [repo(), { ...repo(), id: "ok", rootPath: other }];
    expect(await scanProjectInstructions(repos, undefined, 150)).toEqual([
      { repoId: "r", available: false, ...nothing },
      { repoId: "ok", available: true, ...nothing, files: [{ path: "AGENTS.md", byteSize: 4 }] },
    ]);
    expect(await scanProjectInstructions([repo()], undefined, 5000)).toEqual([
      { repoId: "r", available: false, ...nothing },
    ]);
    expect(opened).toHaveBeenCalledTimes(1);
    release();
    hooks.opendir = undefined;
    await vi.waitFor(async () =>
      expect(await scanProjectInstructions([repo()])).toMatchObject([
        { available: true, skills: [{ names: ["slow"] }] },
      ]),
    );
  });

  it("公開中の Project だけを対象にする", () => {
    const repo = (id: string, projectId: string) => ({
      id,
      projectId,
      rootPath: root,
      isPrimary: true,
      defaultBaseBranch: "main",
    });
    const state = {
      projects: {
        p: { id: "p" },
        // 予約名の行が紛れ込んでも Project として扱わない。
        [CHAT_SCOPE]: { id: CHAT_SCOPE },
        [GLOBAL_SCOPE]: { id: GLOBAL_SCOPE },
        old: { id: "old", library: { status: "archived", changedAt: 1 } },
        trash: { id: "trash", library: { status: "trashed", changedAt: 1 } },
      },
      repositories: { a: repo("a", "p"), f: repo("f", "p"), b: repo("b", "old") },
    } as unknown as Parameters<typeof instructionRepositories>[0];
    expect(instructionRepositories(state, "p")?.map((item) => item.id)).toEqual(["a", "f"]);
    for (const id of ["old", "trash", "none", CHAT_SCOPE, GLOBAL_SCOPE, "__proto__"])
      expect(instructionRepositories(state, id)).toBeNull();
  });
});

it.each([
  ["local", "local"],
  ["direct_remote", "full"],
  ["e2ee", "full"],
  ["direct_remote", "supervisor"],
  ["e2ee", "supervisor"],
] as const)("WS %s/%s は購読とスコープを照合する", async (deliveryTransport, scope) => {
  await put("AGENTS.md", "rule");
  const dataDir = join(base, "data");
  await mkdir(dataDir);
  const db = new MainDb(join(dataDir, "main.db"));
  const queue = new CommandQueue({ mainDb: db, eventSink: new EventSink(db) });
  const collectors = [
    vi.spyOn(HtmlArtifactStore.prototype, "collect"),
    vi.spyOn(AttachmentStore.prototype, "collect"),
  ];
  const gateway = new WsGateway({
    epoch: "instructions",
    mainDb: db,
    commandQueue: queue,
    port: 0,
    dataDir,
    remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
  });
  const frames: ServerFrame[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send: (text: string) => frames.push(JSON.parse(text)),
    close: vi.fn(),
  });
  const detach = gateway.attachExternalAuthenticatedClient(
    socket as unknown as WebSocket,
    scope === "local"
      ? LOCAL_AUTH_CONTEXT
      : { mode: "remote", scope, deviceId: "d", deviceName: "d" },
    { deliveryTransport },
  );
  const send = (frame: object) => socket.emit("message", Buffer.from(JSON.stringify(frame)));
  const ask = async (requestId: string, projectId: string) => {
    send({ t: "requestProjectInstructions", requestId, projectId });
    return vi.waitFor(() => {
      const reply = frames.find((f) => f.t === "projectInstructions" && f.requestId === requestId);
      if (!reply) throw new Error("応答なし");
      return reply;
    });
  };
  try {
    await queue.enqueueClientCommand("create", {
      type: "CreateProject",
      name: "Rules",
      rootPath: root,
    });
    const projectId = Object.keys(queue.getState().projects)[0];
    if (!projectId) throw new Error("Project がありません");
    if (scope === "supervisor") {
      send({ t: "subscribe", projectId, liveThreads: [] });
      const reply = await ask("denied", projectId);
      expect(reply).toEqual({
        t: "projectInstructions",
        requestId: "denied",
        ok: false,
        code: "REMOTE_SCOPE_FORBIDDEN",
      });
      return;
    }
    expect(await ask("before", projectId)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    send({ t: "subscribe", projectId, liveThreads: [] });
    expect(await ask("ok", projectId)).toMatchObject({
      ok: true,
      projectId,
      repositories: [{ available: true, files: [{ path: "AGENTS.md", byteSize: 4 }] }],
    });
    send({ t: "requestProjectInstructions", requestId: "first", projectId });
    expect(await ask("second", projectId)).toMatchObject({ ok: false, code: "BUSY" });
    expect(await ask("other", "another")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
    for (const id of [CHAT_SCOPE, GLOBAL_SCOPE, projectId])
      expect(await ask(`scope-${id}`, id)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    const count = frames.length;
    send({ t: "requestProjectInstructions", requestId: "", projectId });
    send({ t: "requestProjectInstructions", requestId: "x" });
    expect(frames.length).toBe(count);
  } finally {
    detach();
    await gateway.close();
    // 起動時の回収は data 配下にフォルダを作るため、完了してから片付ける。
    await Promise.allSettled(
      collectors.flatMap((spy) => spy.mock.results.map((result) => result.value)),
    );
    for (const spy of collectors) spy.mockRestore();
    db.close();
  }
});
