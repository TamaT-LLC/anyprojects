import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { IncomingMessage, request, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_WS_TOKEN_HEADER,
  MAX_VRM_ASSET_BYTES,
  MAX_VRM_TOTAL_QUOTA_BYTES,
  type ServerFrame,
} from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { FolderTurnLocks } from "../src/runtime/session-manager.js";
import { AvatarStore, streamAvatar } from "../src/space/avatar-store.js";
import { WsGateway } from "../src/ws/gateway.js";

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
function glb(changes: Record<string, unknown> = {}, bin = new Uint8Array(12), bom = false) {
  const json = new TextEncoder().encode(
    (bom ? "\uFEFF" : "") + JSON.stringify({ ...base, ...changes }),
  );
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
it("複数フォルダの一括取得待ちとキャンセルを通知する", async () => {
  const changed = vi.fn();
  const locks = new FolderTurnLocks(changed);
  await locks.acquire("1", ["b"], undefined, "start", "first");
  const controller = new AbortController();
  const work = locks.acquire("2", ["b", "a"], controller.signal, "start", "second");
  expect(locks.snapshot().has("a")).toBe(false);
  expect(locks.snapshot().get("b")?.waitingThreadIds).toEqual(["second"]);
  controller.abort();
  await work;
  expect(locks.snapshot().has("a")).toBe(false);
  expect(locks.snapshot().get("b")?.waitingThreadIds).toEqual([]);
  locks.release("1");
  expect(changed).toHaveBeenCalled();
});
async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "ap-space-"));
  const path = join(dir, "main.db");
  const previous = new MainDb(path);
  previous.writer.exec("DROP TABLE avatar_slots;DROP TABLE avatar_assets;PRAGMA user_version=26");
  for (const id of ["a", "b"]) {
    previous.writer
      .prepare(
        "INSERT INTO projects(id,name,default_coordinator_engine,default_worker_engine,created_at,updated_at) VALUES(?,?,'claude','codex',1,1)",
      )
      .run(id, id);
    previous.writer
      .prepare(
        "INSERT INTO project_repositories(id,project_id,root_path,kind,default_base_branch,shared_write) VALUES(?,?,?,'folder','main',1)",
      )
      .run(id, id, `/secret/${id}`);
    previous.writer
      .prepare(
        "INSERT INTO arenas(id,project_id,title,prompt,base_commit,context_version,source_thread_id,source_seq,engines_json,worker_thread_ids_json,status,created_at,updated_at) VALUES(?,?,'title','secret','base',1,'thread',1,'[]','[]','ready',1,1)",
      )
      .run(id, id);
  }
  previous.writer.exec(`INSERT INTO threads(id,project_id,repo_id,role,origin,title,preferred_engine,status,additional_write_repo_ids_json,routing_json,created_at,updated_at) VALUES('w','a','a','worker','spawned','worker','codex','idle','["b"]','{"reviewOfThreadId":"x","model":"planned"}',1,1);
 INSERT INTO turns(id,thread_id,trigger_kind,trust_level,status,ordinal,started_at,execution_model) VALUES('older','w','user','trusted','completed',1,10,'old'),('t','w','user','trusted','completed',2,1,'executed')`);
  previous.close();
  const mainDb = new MainDb(path);
  const pairing = new DevicePairingService({ store: mainDb });
  const gateway = new WsGateway({
    dataDir: dir,
    epoch: "e",
    mainDb,
    commandQueue: new CommandQueue({ mainDb, eventSink: new EventSink(mainDb) }),
    port: 0,
    localWsToken: "apl_space_test_token_0001",
    remoteAuthenticator: {
      authenticate: (t) => pairing.authenticateToken(t),
      isDeviceActive: () => true,
    },
  });
  const locks = new FolderTurnLocks();
  gateway.bindFolderLocks(locks);
  const { port, baseWsUrl } = await gateway.start();
  const headers = { [LOCAL_WS_TOKEN_HEADER]: gateway.localWsToken };
  const remote = (scope: "full" | "supervisor") => ({
    "x-anyprojects-remote": "1",
    Authorization: `Bearer ${pairing.issueToken({ scope, deviceName: scope }).token}`,
  });
  const api = (query = "", init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}/api/space/avatars${query}`, { headers, ...init });
  return {
    dir,
    port,
    mainDb,
    api,
    baseWsUrl,
    gateway,
    headers,
    remote,
    locks,
    close: async () => {
      await gateway.close();
      mainDb.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
it("v26移行後も全Projectを投影し、ロックの不可視IDとパスを除く", async () => {
  const h = await harness();
  const sockets: WebSocket[] = [];
  try {
    expect(h.mainDb.writer.pragma("user_version", { simple: true })).toBe(27);
    for (const headers of [h.headers, h.remote("supervisor")]) {
      const ws = new WebSocket(h.baseWsUrl, { headers });
      sockets.push(ws);
      const frames: ServerFrame[] = [];
      ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
      ws.on("open", () =>
        ws.send(JSON.stringify({ t: "subscribe", projectId: "a", liveThreads: [] })),
      );
      await vi.waitFor(() => expect(frames.some((f) => f.t === "space.folderLocks")).toBe(true));
      const summary = frames.find((f) => f.t === "threadSummaries");
      expect(frames.find((f) => f.t === "snapshot")?.state.threadSummaries?.w).toMatchObject({
        executionModel: "executed",
        repoId: "a",
        reviewOfThreadId: "x",
        additionalWriteRepoIds: ["b"],
      });
      expect(summary?.repositorySummaries).toHaveLength(2);
      expect(summary?.arenaSummaries).toHaveLength(2);
      expect(JSON.stringify(summary)).not.toContain("secret");
      const rollback = h.locks.claimForApproval("t", ["/secret/a"], "hidden");
      await vi.waitFor(() =>
        expect(frames.filter((f) => f.t === "space.folderLocks").at(-1)?.byRepoId).toEqual({
          a:
            headers === h.headers
              ? { held: true, ownerThreadId: null, waitingThreadIds: [] }
              : { held: true },
        }),
      );
      const stop = new AbortController();
      const pending = h.locks.acquire(
        "waiting",
        ["/secret/a", "/secret/b"],
        stop.signal,
        "permission",
        "w",
      );
      await vi.waitFor(() =>
        expect(frames.filter((f) => f.t === "space.folderLocks").at(-1)?.byRepoId.a).toEqual(
          headers === h.headers
            ? { held: true, ownerThreadId: null, waitingThreadIds: ["w"] }
            : { held: true },
        ),
      );
      stop.abort();
      await pending;
      rollback();
      await vi.waitFor(() =>
        expect(frames.filter((f) => f.t === "space.folderLocks").at(-1)?.byRepoId).toEqual({}),
      );
      h.mainDb.writer.exec("UPDATE project_repositories SET attached=0 WHERE id='b'");
      await h.locks.acquire("off", ["/secret/b"], undefined, "start", "w");
      const release = h.locks.claimForApproval("shown", ["/secret/a"], "w");
      await vi.waitFor(() =>
        expect(frames.filter((f) => f.t === "space.folderLocks").at(-1)?.byRepoId).toEqual({
          a:
            headers === h.headers
              ? { held: true, ownerThreadId: "w", waitingThreadIds: [] }
              : { held: true },
        }),
      );
      release();
      h.locks.release("off");
      h.mainDb.writer.exec("UPDATE project_repositories SET attached=1 WHERE id='b'");
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await h.close();
  }
});
it("ローカル限定VRM、重複排除、割当、容量、GC、リンク拒否", async () => {
  const h = await harness();
  try {
    for (const scope of ["full", "supervisor"] as const)
      expect((await h.api("", { headers: h.remote(scope) })).status).toBe(403);
    const oversized = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: h.port,
          method: "POST",
          path: "/api/space/avatars",
          headers: { ...h.headers, "Content-Length": MAX_VRM_ASSET_BYTES + 1 },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.flushHeaders();
    });
    expect(oversized).toBe(413);
    const post = (changes = {}, query = "") =>
      h.api(query, { method: "POST", body: Buffer.from(glb(changes)) });
    expect((await post({ extensions: {} })).status).toBe(400);
    expect((await post({ uri: "https://example.org" })).status).toBe(400);
    type Result = {
      asset: { id: string; sha256: string; byteLength: number };
      state: { slots: Record<string, string>; assets: unknown[] };
    };
    const { asset, state } = (await (await post({}, "?slot=you")).json()) as Result;
    expect(state.slots.you).toBe(asset.id);
    expect(((await (await post()).json()) as Result).asset.id).toBe(asset.id);
    const get = () => h.api(`?sha256=${asset.sha256}`);
    const res = await get();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(glb());
    const path = join(h.dir, "avatars", `${asset.sha256}.bin`);
    renameSync(path, `${path}.real`);
    symlinkSync(`${path}.real`, path);
    expect((await get()).status).toBe(404);
    const repair = async () => {
      const result = (await (await post()).json()) as Result;
      expect(result.asset.id).toBe(asset.id);
      expect(result.state.slots.you).toBe(asset.id);
      expect(result.state.assets).toHaveLength(1);
      expect(lstatSync(path).isFile()).toBe(true);
      expect(new Uint8Array(await (await get()).arrayBuffer())).toEqual(glb());
    };
    await repair();
    expect(existsSync(`${path}.real`)).toBe(true);
    for (const length of [1, asset.byteLength]) {
      writeFileSync(path, Buffer.alloc(length));
      expect((await get()).status).toBe(404);
      await repair();
    }
    rmSync(path);
    await repair();
    h.mainDb.writer
      .prepare("UPDATE avatar_assets SET byte_length=?")
      .run(MAX_VRM_TOTAL_QUOTA_BYTES);
    expect((await post({ extras: 1 })).status).toBe(409);
    h.mainDb.writer.prepare("UPDATE avatar_assets SET byte_length=?").run(asset.byteLength);
    for (let i = 1; i < 20; i++)
      expect((await post({ extras: i }, `?modelId=m${i}`)).status).toBe(200);
    expect((await post({ extras: 20 })).status).toBe(409);
    await h.api("", { method: "PUT", body: JSON.stringify({ slot: "you", assetId: null }) });
    const files = () => readdirSync(join(h.dir, "avatars")).sort();
    const before = files();
    h.mainDb.writer.exec(
      "CREATE TRIGGER fail_assign BEFORE INSERT ON avatar_slots BEGIN SELECT RAISE(ABORT,'test'); END",
    );
    expect((await post({ extras: 20 }, "?slot=you")).status).toBe(500);
    expect(files()).toEqual(before);
    expect(new Uint8Array(await (await get()).arrayBuffer())).toEqual(glb());
    expect(h.mainDb.writer.prepare("SELECT count(*) AS n FROM avatar_assets").get()).toEqual({
      n: 20,
    });
    rmSync(path);
    expect((await post({}, "?slot=you")).status).toBe(500);
    expect(new Uint8Array(await (await get()).arrayBuffer())).toEqual(glb());
    h.mainDb.writer.exec("DROP TRIGGER fail_assign");
    const next = (await (
      await h.api("?slot=you", {
        method: "POST",
        body: Buffer.from(glb({ extras: 20 }, undefined, true)),
      })
    ).json()) as Result;
    expect(next.state.slots.you).toBe(next.asset.id);
    expect(next.state.assets).toHaveLength(20);
    expect(existsSync(path)).toBe(false);
    expect(
      (
        (await (await h.api(`?id=${next.asset.id}`, { method: "DELETE" })).json()) as Pick<
          Result,
          "state"
        >
      ).state.slots,
    ).toEqual({});
  } finally {
    await h.close();
  }
});

it("承認後のターン途中の待機をスレッド順で重複なく投影し、解放後に一括取得する", async () => {
  const changed = vi.fn();
  const locks = new FolderTurnLocks(changed);
  await locks.acquire("1", ["a"], undefined, "start", "worker");
  await locks.acquire("2", ["b", "c"], undefined, "start", "holder");
  expect(changed).toHaveBeenCalledTimes(2);
  locks.claimForApproval("1", ["b", "c"], "worker");
  const wait = () => locks.acquire("1", ["b", "c"], undefined, "permission", "worker");
  const first = wait(),
    duplicate = wait();
  const abort = new AbortController();
  const other = locks.acquire("3", ["b"], abort.signal, "start", "next");
  expect(locks.snapshot().get("b")).toMatchObject({
    holderThreadId: "holder",
    waitingThreadIds: ["worker", "next"],
  });
  expect(locks.snapshot().get("a")?.holderThreadId).toBe("worker");
  abort.abort();
  expect(await other).toBe(false);
  locks.releaseKeys("2", ["b"]);
  expect(locks.snapshot().has("b")).toBe(false);
  expect(locks.snapshot().get("c")?.waitingThreadIds).toEqual(["worker"]);
  locks.release("2");
  expect(await Promise.all([first, duplicate])).toEqual([true, true]);
  expect(locks.snapshot().get("b")).toMatchObject({
    holderThreadId: "worker",
    waitingThreadIds: [],
  });
  locks.release("1");
  expect(locks.snapshot().size).toBe(0);
});
it("起動時の整理に失敗しても HTTP を利用できる", async () => {
  const error = new Error("FS unavailable");
  const sweep = vi.spyOn(AvatarStore.prototype, "sweep").mockRejectedValueOnce(error);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const h = await harness();
    try {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("アバター"), error);
      expect((await h.api()).status).toBe(200);
    } finally {
      await h.close();
    }
  } finally {
    sweep.mockRestore();
    warn.mockRestore();
  }
});
it.each([true, false])("応答切断でファイルを閉じる（転送前 %s）", async (early) => {
  const socket = new Socket();
  const res = new ServerResponse(new IncomingMessage(socket));
  const file = await open(import.meta.filename, "r");
  try {
    if (early) res.destroy();
    const done = streamAvatar(file, 10, res);
    if (early) await done;
    else {
      res.destroy();
      res.emit("close");
      await expect(done).rejects.toBeDefined();
    }
    expect(file.fd).toBe(-1);
  } finally {
    await file.close();
    socket.destroy();
  }
});

it("snapshot 送信待ち中はロック通知を保留し、再開時に最新の全量だけを送る", async () => {
  const h = await harness();
  const socket = new WebSocket(h.baseWsUrl, { headers: h.headers });
  try {
    const frames: ServerFrame[] = [];
    socket.on("message", (data) => frames.push(JSON.parse(data.toString())));
    socket.on("open", () =>
      socket.send(JSON.stringify({ t: "subscribe", projectId: "a", liveThreads: [] })),
    );
    await vi.waitFor(() => expect(frames.some((f) => f.t === "space.folderLocks")).toBe(true));
    const [client] = h.gateway["subscribedClients"];
    if (!client) throw Error("購読なし");
    client.pendingSpaceCatalog = true;
    const sent = vi.spyOn(
      h.gateway as unknown as { sendFrame: (ws: WebSocket, frame: ServerFrame) => void },
      "sendFrame",
    );
    h.locks.tryAcquire("t", "/secret/a", "w");
    h.locks.release("t");
    h.locks.tryAcquire("t", "/secret/b", "w");
    expect(sent).not.toHaveBeenCalled();
    h.gateway["onClientSendProgress"](client);
    expect(sent.mock.calls.map((call) => call[1].t)).toEqual([
      "threadSummaries",
      "space.folderLocks",
    ]);
    expect(sent.mock.calls[1]?.[1]).toMatchObject({ byRepoId: { b: { ownerThreadId: "w" } } });
    expect(h.mainDb.readThreadSummariesByIds(["w"])[0]?.executionModel).toBe("executed");
    expect(h.mainDb.readThreadSummariesByIds(["w", "missing"])[0]?.executionModel).toBe("executed");
  } finally {
    socket.terminate();
    await h.close();
  }
});

it("最新ターンは時計が戻っても順序番号を優先し、同順位なら挿入順を共有する", async () => {
  const h = await harness();
  try {
    const db = h.mainDb;
    expect(db.readWorkspaceSnapshot("b").state.threadSummaries?.w?.executionModel).toBe("executed");
    db.writer.exec("UPDATE turns SET ordinal=2,started_at=1,status='streaming' WHERE id='older'");
    const { state } = db.readWorkspaceSnapshot("a");
    expect(state.turns.older).toBeDefined();
    expect(state.latestTurnTieBreaks?.w).toBe("t");
    expect(state.threadSummaries?.w?.executionModel).toBe("executed");
  } finally {
    await h.close();
  }
});
