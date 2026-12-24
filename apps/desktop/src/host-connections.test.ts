import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HostConnectionManager } from "./host-connections.js";
import { DESKTOP_HOSTS_FILE_NAME, DesktopHostStore, type SecretVault } from "./host-store.js";
import { LocalPortAllocator } from "./local-port-allocator.js";
import { SshTunnelManager, type SshTunnelStatusUpdate } from "./ssh-tunnel.js";

class Child extends EventEmitter {
  readonly stderr = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  hold = false;
  kill() {
    this.killed = true;
    if (!this.hold) this.emit("exit", 0, null);
    return true;
  }
}

const ssh = (id: string) => ({
  id,
  name: id,
  transport: {
    kind: "ssh" as const,
    remotePort: 43120,
    sshTarget: id,
    fetchRemoteLocalToken: true,
  },
});
function setup(vault?: SecretVault) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ap-multi-"));
  const store = new DesktopHostStore({ dataDir, ...(vault ? { vault } : {}) });
  const children: Child[] = [];
  const callbacks: ((u: SshTunnelStatusUpdate) => void)[] = [];
  const fetch = vi.fn(async () => ({ exitCode: 0, stdout: "apl_fetched", stderr: "" }));
  let port = 55000;
  const allocator = new LocalPortAllocator(
    () => 55001,
    async () => port++,
  );
  const manager = new HostConnectionManager({
    store,
    allocator,
    changed: vi.fn(),
    createTunnel: (onStateChange, allocator) => {
      callbacks.push(onStateChange);
      return new SshTunnelManager({
        allocator,
        onStateChange,
        pollIntervalMs: 2,
        spawnProcess: () => {
          const child = new Child();
          children.push(child);
          queueMicrotask(() =>
            child.stderr.emit(
              "data",
              "debug1: channel 0: new port-listener [port listener]\ndebug1: Entering interactive session.\n",
            ),
          );
          return child;
        },
        probePort: async () => true,
        execFetchToken: fetch,
      });
    },
  });
  for (const id of ["a", "b", "c", "d", "e"]) store.upsertHost(ssh(id));
  afterCleanup.push(async () => {
    for (const child of children) {
      child.hold = false;
      if (child.killed) child.emit("exit", null, "SIGTERM");
    }
    await manager.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { manager, children, callbacks, store, fetch, dataDir };
}
const afterCleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of afterCleanup.splice(0)) await cleanup();
});

it("貸出を直列化し、固定ポートと現在のデーモン、貸出中の重複を避ける", async () => {
  const candidates = [43120, 55001, 55002, 55002, 55003];
  const reserve = vi.fn(async () => candidates.shift() ?? 55002);
  const allocator = new LocalPortAllocator(() => 55001, reserve);
  const [a, b] = await Promise.all([allocator.acquire(), allocator.acquire()]);
  expect([a.port, b.port]).toEqual([55002, 55003]);
  await expect(allocator.acquire()).rejects.toThrow();
  expect(reserve).toHaveBeenCalledTimes(15);
  a.release();
  expect((await allocator.acquire()).port).toBe(55002);
  a.release();
  await expect(allocator.acquire()).rejects.toThrow();
});

it("A 再接続と切断中も B は同じ世代・ポートを保ち、古い通知を捨てる", async () => {
  const { manager, children, callbacks } = setup();
  await Promise.all([manager.connectHost("a"), manager.connectHost("b")]);
  await expect.poll(() => manager.list().filter((c) => c.phase === "ready")).toHaveLength(2);
  const b = manager.getHostEndpoint("b");
  expect(b?.localToken).toBe("apl_fetched");
  expect(manager.getHostEndpoint("a")?.wsUrl).not.toBe(b?.wsUrl);
  expect(JSON.stringify(manager.list())).not.toMatch(/token|apl_|apd_|wsUrl/i);
  const first = children[0];
  if (!first) throw new Error("トンネル未生成");
  first.hold = true;
  const pending = manager.reconnectHost("a");
  await expect.poll(() => first.killed).toBe(true);
  expect(manager.getHostEndpoint("a")).toBeNull();
  expect(manager.getHostEndpoint("b")).toEqual(b);
  await manager.connectHost("b");
  first.emit("exit", 0, null);
  await pending;
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  callbacks[0]?.({
    hostId: "a",
    state: "connected",
    wsUrl: "stale",
    fetchedLocalToken: "apl_stale",
  });
  expect(manager.getHostEndpoint("a")?.localToken).toBe("apl_fetched");
  await manager.disconnectHost("a");
  expect(manager.getHostEndpoint("a")).toBeNull();
  expect(manager.getHostEndpoint("b")).toEqual(b);
  expect(children[1]?.killed).toBe(false);
});

it("通知は既存の世代だけを選択し、切断開始から SSH の exit 待ち・切断後まで再接続しない", async () => {
  const { manager, children, store } = setup();
  await manager.connectHost("a");
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  const gen = manager.getHostEndpoint("a")?.connectionGen;
  const first = children[0];
  if (!first || gen === undefined) throw new Error("トンネル未生成");
  expect((await manager.selectConnectedHost("a", gen + 1)).ok).toBe(false);
  expect(store.getActiveHostId()).toBe("local");
  expect((await manager.selectConnectedHost("a", gen)).ok).toBe(true);
  expect(store.getActiveHostId()).toBe("a");
  first.hold = true;
  const closing = manager.disconnectHost("a");
  // close がキューから実行される前はまだ接続エントリが存在する。
  const immediately = manager.selectConnectedHost("a", gen);
  expect((await immediately).ok).toBe(false);
  await expect.poll(() => first.killed).toBe(true);
  expect((await manager.selectConnectedHost("a", gen)).ok).toBe(false);
  first.emit("exit", 0, null);
  await closing;
  expect((await manager.selectConnectedHost("a", gen)).ok).toBe(false);
  expect(manager.list()).toEqual([]);
  expect(children).toHaveLength(1);
  expect(store.getActiveHostId()).toBe("local");
  await manager.selectHost("a");
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  await manager.selectHost("local");
  expect((await manager.selectConnectedHost("a", gen)).ok).toBe(false);
  expect(store.getActiveHostId()).toBe("local");
  expect(children).toHaveLength(2);
});

it("A→B→A と local 表示への切替では転送を維持する", async () => {
  const { manager, children } = setup();
  await manager.selectHost("a");
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  await Promise.all([manager.selectHost("b"), manager.selectHost("a")]);
  await manager.selectHost("b");
  await Promise.all([manager.selectHost("a"), manager.connectHost("b")]);
  await manager.selectHost("local");
  expect(manager.list().map((c) => c.hostId)).toEqual(["a", "b"]);
  await expect.poll(() => children.length).toBe(2);
  expect(children.some((child) => child.killed)).toBe(false);
});

it("名前だけの変更は維持し、転送先変更で再接続、削除は exit 後に確定する", async () => {
  const { manager, store, children } = setup();
  await manager.selectHost("a");
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  const gen = manager.getHostEndpoint("a")?.connectionGen;
  await manager.upsertHost({ ...ssh("a"), name: "A1" });
  expect(manager.getHostEndpoint("a")).toMatchObject({ hostName: "A1", connectionGen: gen });
  await manager.upsertHost({
    ...ssh("a"),
    transport: { ...ssh("a").transport, remotePort: 45000 },
  });
  expect(children[0]?.killed).toBe(true);
  await expect.poll(() => children.length).toBe(2);
  const second = children[1];
  if (!second) throw new Error("トンネル未生成");
  second.hold = true;
  const pending = manager.removeHost("a");
  await expect.poll(() => second.killed).toBe(true);
  expect(store.getHost("a")).not.toBeNull();
  expect((await manager.connectHost("a")).ok).toBe(false);
  second.emit("exit", 0, null);
  await pending;
  expect(store.getActiveHostId()).toBe("local");
  expect(store.getHost("a")).toBeNull();
  expect(manager.list()).toHaveLength(0);
});

it("接続準備中に削除したホストは起動しない", async () => {
  const { manager, children } = setup();
  await Promise.all([manager.connectHost("a"), manager.removeHost("a")]);
  expect(children).toHaveLength(0);
  expect(manager.list()).toHaveLength(0);
});

it("明示接続 4 台を超える操作は表示先を保存せず拒否する", async () => {
  const { manager, store, dataDir } = setup();
  await Promise.all(["a", "b", "c", "d"].map((id) => manager.connectHost(id)));
  await manager.selectHost("a");
  expect(await manager.selectHost("e")).toMatchObject({ ok: false, code: "connection_limit" });
  expect(await manager.connectHost("e")).toMatchObject({ ok: false, code: "connection_limit" });
  expect(store.getActiveHostId()).toBe("a");
  expect(new DesktopHostStore({ dataDir }).getActiveHostId()).toBe("a");
  expect(manager.list()).toHaveLength(4);
});

it("復号失敗と未知 ID でローカルへの切替も SSH 自動取得も行わない", async () => {
  const { manager, store, fetch, dataDir } = setup({ seal: () => "enc:v1:bad", open: () => null });
  store.upsertHost({ ...ssh("a"), token: "apd_secret" });
  expect(store.resolveCredentials("a")?.credentialState).toBe("unreadable");
  expect(await manager.selectHost("a")).toMatchObject({
    ok: false,
    code: "credentials_unavailable",
  });
  for (const id of ["a", "unknown"]) {
    expect(manager.displayEndpoint(id)).toMatchObject({
      hostId: id,
      isLocal: false,
      wsUrl: null,
      pairingToken: null,
      localToken: null,
      code: "credentials_unavailable",
    });
    expect(manager.getHostEndpoint(id)).toBeNull();
  }
  expect(fetch).not.toHaveBeenCalled();
  writeFileSync(
    path.join(dataDir, DESKTOP_HOSTS_FILE_NAME),
    JSON.stringify({ version: 1, hosts: [], activeHostId: "unknown" }),
  );
  expect(new DesktopHostStore({ dataDir }).getActiveHostId()).toBe("unknown");
});

it("dispose は全トンネルの終了を並列に待つ", async () => {
  const { manager, children } = setup();
  await Promise.all([manager.connectHost("a"), manager.connectHost("b")]);
  await expect.poll(() => children.length).toBe(2);
  for (const child of children) child.hold = true;
  const pending = manager.dispose();
  await expect.poll(() => children.every((c) => c.killed)).toBe(true);
  for (const child of children) child.emit("exit", 0, null);
  await pending;
  expect(manager.list()).toHaveLength(0);
});

it("切断と直後の接続を同一ホストで順番どおりに実行する", async () => {
  const { manager } = setup();
  await manager.connectHost("a");
  await Promise.all([manager.disconnectHost("a"), manager.connectHost("a")]);
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
});

it("A の exit 待機中に B から C に切り替えても転送を重複させない", async () => {
  const { manager, children } = setup();
  await manager.selectHost("a");
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  const first = children[0];
  if (!first) throw new Error("トンネル未生成");
  first.hold = true;
  const closing = manager.disconnectHost("a");
  const b = manager.selectHost("b");
  await expect.poll(() => first.killed).toBe(true);
  const c = manager.selectHost("c");
  await new Promise((resolve) => setImmediate(resolve));
  first.emit("exit", 0, null);
  await Promise.all([closing, b, c]);
  expect(manager.list().map((c) => c.hostId)).toEqual(["b", "c"]);
});

it("表示中も含めて4台なら5台目の選択を拒否し表示を変えない", async () => {
  const { manager, store } = setup();
  await Promise.all(["a", "b", "c"].map((id) => manager.connectHost(id)));
  await manager.selectHost("d");
  expect(await manager.selectHost("e")).toMatchObject({ ok: false, code: "connection_limit" });
  expect(store.getActiveHostId()).toBe("d");
  expect(manager.list().map((c) => c.hostId)).toEqual(["a", "b", "c", "d"]);
});

it("上限時は切断中の exit まで枠を解放しない", async () => {
  const { manager, children } = setup();
  await manager.selectHost("a");
  await expect.poll(() => manager.getHostEndpoint("a")).not.toBeNull();
  await Promise.all(["b", "c", "d"].map((id) => manager.connectHost(id)));
  await expect.poll(() => children.length).toBe(4);
  const first = children[0];
  if (!first) throw new Error("トンネル未生成");
  first.hold = true;
  const local = manager.disconnectHost("a");
  await expect.poll(() => first.killed).toBe(true);
  const connect = manager.connectHost("e");
  await new Promise((resolve) => setImmediate(resolve));
  expect(children).toHaveLength(4);
  first.emit("exit", 0, null);
  expect(await connect).toMatchObject({ ok: false, code: "connection_limit" });
  await local;
  await manager.connectHost("e");
  await expect.poll(() => manager.getHostEndpoint("e")).not.toBeNull();
  expect(manager.list()).toHaveLength(4);
});
