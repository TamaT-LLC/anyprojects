import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { LocalPortAllocator } from "./local-port-allocator.js";
import {
  buildSshFetchLocalTokenArgs,
  buildSshTunnelArgs,
  type SpawnedSshProcessLike,
  SshTunnelManager,
  type SshTunnelStatusUpdate,
} from "./ssh-tunnel.js";

const listener = "debug1: channel 0: new port-listener [port listener] (inactive timeout: 0)\r\n";
const session = "debug1: Entering interactive session.\r\n";
const listening = "debug1: Local forwarding listening on 127.0.0.1 port 55123.\r\n";
const config = {
  kind: "ssh" as const,
  sshTarget: "mini",
  remotePort: 43120,
  fetchRemoteLocalToken: false,
};

class FakeChildProcess extends EventEmitter implements SpawnedSshProcessLike {
  readonly stderr = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  signals: (NodeJS.Signals | number | undefined)[] = [];

  constructor(log = listener + session) {
    super();
    queueMicrotask(() => {
      this.stderr.emit("data", log.slice(0, 20));
      this.stderr.emit("data", log.slice(20));
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => {
      this.emit("exit", 0, typeof signal === "string" ? signal : null);
    });
    return true;
  }
}

describe("SSH tunnel helpers and manager", () => {
  it("builds sanitized argv for tunnel and token fetch and rejects option injection", () => {
    const args = buildSshTunnelArgs(
      {
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        sshPort: 2222,
        remotePort: 43_120,
        identityFile: "~/.ssh/id_ed25519",
        fetchRemoteLocalToken: true,
      },
      54_321,
    );
    expect(args).toContain("-v");
    expect(args).toContain("ControlMaster=no");
    expect(args).toContain("ControlPath=none");
    expect(args).toContain("-N");
    expect(args).toContain("-T");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("Compression=yes");
    expect(args).toContain("ServerAliveInterval=10");
    expect(args).toContain("ServerAliveCountMax=3");
    expect(args).toContain("127.0.0.1:54321:127.0.0.1:43120");
    expect(args).toContain("-p");
    expect(args).toContain("2222");
    expect(args).toContain("-i");
    expect(args).toContain("~/.ssh/id_ed25519");
    expect(args[args.length - 1]).toBe("tanakamac-mini");

    const fetchArgs = buildSshFetchLocalTokenArgs({
      kind: "ssh",
      sshTarget: "tanakamac-mini",
      remotePort: 43_120,
      fetchRemoteLocalToken: true,
    });
    expect(fetchArgs[fetchArgs.length - 2]).toBe("tanakamac-mini");
    expect(fetchArgs[fetchArgs.length - 1]).toContain("local-ws.token");

    expect(() =>
      buildSshTunnelArgs(
        {
          kind: "ssh",
          sshTarget: "-oProxyCommand=evil",
          remotePort: 43_120,
          fetchRemoteLocalToken: true,
        },
        54_321,
      ),
    ).toThrow(/Invalid SSH target/);
  });

  it("fetches remote local-ws.token, starts tunnel, emits connected state, and stops cleanly", async () => {
    const updates: SshTunnelStatusUpdate[] = [];
    const spawned: FakeChildProcess[] = [];

    const manager = new SshTunnelManager({
      readyTimeoutMs: 2_000,
      pollIntervalMs: 5,
      reconnectBaseMs: 50,
      onStateChange: (u) => updates.push(u),
      reservePort: async () => 55_123,
      probePort: async () => true,
      execFetchToken: async () => ({
        stdout: "apl_remote_auto_token_1234567890\n",
        stderr: "",
        exitCode: 0,
      }),
      spawnProcess: () => {
        const child = new FakeChildProcess();
        spawned.push(child);
        return child;
      },
    });

    await manager.activate(
      "host_tanaka",
      {
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        remotePort: 43_120,
        fetchRemoteLocalToken: true,
      },
      { needAutoLocalToken: true },
    );

    await new Promise((r) => setTimeout(r, 30));

    expect(updates[0]).toMatchObject({ hostId: "host_tanaka", state: "starting", wsUrl: null });
    expect(updates[updates.length - 1]).toEqual({
      hostId: "host_tanaka",
      state: "connected",
      wsUrl: "ws://127.0.0.1:55123/ws",
      fetchedLocalToken: "apl_remote_auto_token_1234567890",
    });

    await manager.dispose();
    expect(spawned[0]?.signals).toContain("SIGTERM");
  });

  it("surfaces stderr on premature tunnel exit and retries automatically", async () => {
    const updates: SshTunnelStatusUpdate[] = [];
    let attempt = 0;

    const manager = new SshTunnelManager({
      readyTimeoutMs: 1_000,
      pollIntervalMs: 5,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      onStateChange: (u) => updates.push(u),
      reservePort: async () => 55_200 + attempt,
      probePort: async () => attempt >= 2,
      spawnProcess: () => {
        attempt += 1;
        const child = new FakeChildProcess();
        if (attempt === 1) {
          queueMicrotask(() => {
            child.stderr.emit("data", "Permission denied (publickey).\n");
            child.exitCode = 255;
            child.emit("exit", 255, null);
          });
        }
        return child;
      },
    });

    await manager.activate(
      "host_retry",
      {
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        remotePort: 43_120,
        fetchRemoteLocalToken: false,
      },
      { needAutoLocalToken: false },
    );

    await new Promise((r) => setTimeout(r, 120));
    await manager.dispose();

    expect(
      updates.some(
        (u) => u.state === "error" && u.errorMessage?.includes("Permission denied (publickey)."),
      ),
    ).toBe(true);
    expect(
      updates.some((u) => u.state === "connected" && u.wsUrl === "ws://127.0.0.1:55201/ws"),
    ).toBe(true);
  });

  it("emits exactly one timeout error and reconnect schedule when readyTimeoutMs expires", async () => {
    const updates: SshTunnelStatusUpdate[] = [];
    let spawnCount = 0;

    const manager = new SshTunnelManager({
      readyTimeoutMs: 30,
      pollIntervalMs: 5,
      reconnectBaseMs: 200,
      reconnectMaxMs: 500,
      onStateChange: (u) => updates.push(u),
      reservePort: async () => 55_300 + spawnCount,
      probePort: async () => false,
      spawnProcess: () => {
        spawnCount += 1;
        return new FakeChildProcess();
      },
    });

    await manager.activate(
      "host_timeout",
      {
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        remotePort: 43_120,
        fetchRemoteLocalToken: false,
      },
      { needAutoLocalToken: false },
    );

    await new Promise((r) => setTimeout(r, 80));
    await manager.dispose();

    const errors = updates.filter((u) => u.state === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.errorMessage).toContain("Timed out waiting for SSH tunnel");
    expect(spawnCount).toBe(1);
  });

  it("reuses cached local-ws.token across automatic reconnects and invalidates on expiry, config change, forceRefresh, or explicit clear", async () => {
    const updates: SshTunnelStatusUpdate[] = [];
    const spawned: FakeChildProcess[] = [];
    let fetchCount = 0;
    let currentTime = 1_000;

    const manager = new SshTunnelManager({
      readyTimeoutMs: 1_000,
      pollIntervalMs: 5,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      tokenCacheTtlMs: 60_000,
      now: () => currentTime,
      onStateChange: (u) => updates.push(u),
      reservePort: async () => 55_400 + spawned.length,
      probePort: async () => true,
      execFetchToken: async () => {
        fetchCount += 1;
        return {
          stdout: `apl_cached_token_${fetchCount}\n`,
          stderr: "",
          exitCode: 0,
        };
      },
      spawnProcess: () => {
        const child = new FakeChildProcess();
        spawned.push(child);
        return child;
      },
    });

    const baseTransport = {
      kind: "ssh" as const,
      sshTarget: "tanakamac-mini",
      remotePort: 43_120,
      fetchRemoteLocalToken: true,
    };

    await manager.activate("host_cache", baseTransport, { needAutoLocalToken: true });
    await expect.poll(() => updates.filter((u) => u.state === "connected").length).toBe(1);
    expect(fetchCount).toBe(1);
    expect(updates.at(-1)?.fetchedLocalToken).toBe("apl_cached_token_1");

    // Drop the active tunnel: automatic reconnect within TTL must reuse the cached token (no 2nd SSH token fetch).
    spawned[0]?.emit("exit", 255, null);
    await expect.poll(() => updates.filter((u) => u.state === "connected").length).toBe(2);
    expect(fetchCount).toBe(1);
    expect(updates.at(-1)?.fetchedLocalToken).toBe("apl_cached_token_1");

    // forceRefreshToken bypasses cache (e.g. explicit user reconnect after remote token rotation).
    await manager.activate("host_cache", baseTransport, {
      needAutoLocalToken: true,
      forceRefreshToken: true,
    });
    await expect.poll(() => updates.filter((u) => u.state === "connected").length).toBe(3);
    expect(fetchCount).toBe(2);
    expect(updates.at(-1)?.fetchedLocalToken).toBe("apl_cached_token_2");

    // Config change (remotePort changed) invalidates cached token.
    await manager.activate(
      "host_cache",
      { ...baseTransport, remotePort: 43_121 },
      { needAutoLocalToken: true },
    );
    await expect.poll(() => updates.filter((u) => u.state === "connected").length).toBe(4);
    expect(fetchCount).toBe(3);
    expect(updates.at(-1)?.fetchedLocalToken).toBe("apl_cached_token_3");

    // Advancing clock past TTL forces a fresh fetch on reconnect.
    currentTime += 61_000;
    spawned.at(-1)?.emit("exit", 255, null);
    await expect.poll(() => updates.filter((u) => u.state === "connected").length).toBe(5);
    expect(fetchCount).toBe(4);
    expect(updates.at(-1)?.fetchedLocalToken).toBe("apl_cached_token_4");

    // Explicit invalidateCachedToken clears entry for the host.
    manager.invalidateCachedToken("host_cache");
    spawned.at(-1)?.emit("exit", 255, null);
    await expect.poll(() => updates.filter((u) => u.state === "connected").length).toBe(6);
    expect(fetchCount).toBe(5);
    expect(updates.at(-1)?.fetchedLocalToken).toBe("apl_cached_token_5");

    await manager.dispose();
  });
});

it.each([
  ["OpenSSH 8.x", "debug1: channel 0: new [port listener]\r\n"],
  ["OpenSSH 10.x", listener],
  ["旧形式の別チャネル", "debug1: channel 12: new [port listener]\r\n"],
  ["新形式の別チャネル", "debug1: channel 3: new port-listener [port listener]\r\n"],
])("%s のリスナー生成とセッション開始を確認して接続する", async (_, line) => {
  const updates: SshTunnelStatusUpdate[] = [];
  const probePort = vi.fn(async () => true);
  const manager = new SshTunnelManager({
    onStateChange: (update) => updates.push(update),
    reservePort: async () => 55123,
    probePort,
    spawnProcess: () => new FakeChildProcess(line + session),
    pollIntervalMs: 2,
  });
  try {
    await manager.activate("a", config, { needAutoLocalToken: false });
    await expect.poll(() => updates.at(-1)?.state).toBe("connected");
    expect(probePort).toHaveBeenCalledWith(55123);
  } finally {
    await manager.dispose();
  }
});

it.each([
  ["Permission denied (publickey).\r\n", "SSH tunnel closed: Permission denied (publickey)."],
  ["", "SSH tunnel exited (code 255)"],
])("切断理由からデバッグ行を除外する %s", async (detail, expected) => {
  const updates: SshTunnelStatusUpdate[] = [];
  const manager = new SshTunnelManager({
    onStateChange: (update) => updates.push(update),
    reservePort: async () => 55123,
    spawnProcess: () => {
      const child = new FakeChildProcess(
        `debug1: Connecting to mini\r\n${detail}debug2: channel cleanup\r\ndebug1: Exit status 255\r\n`,
      );
      queueMicrotask(() => child.emit("exit", 255, null));
      return child;
    },
  });
  try {
    await manager.activate("a", config, { needAutoLocalToken: false });
    await expect.poll(() => updates.at(-1)?.state).toBe("error");
    expect(updates.at(-1)?.errorMessage).toBe(expected);
  } finally {
    await manager.dispose();
  }
});

it.each([
  listening,
  `${listening}${session}`,
  "debug1: channel 8: new [port listener]\r\n",
  listener,
  session,
  `${listening}bind [127.0.0.1]:55123: Address already in use`,
  `debug1: channel 4: new [port listener]\r\n${session}bind [127.0.0.1]:55123: Address already in use`,
  `${listener}${session}channel_setup_fwd_listener_tcpip: cannot listen to port: 55123`,
  `${listener}${session}Could not request local forwarding.`,
])("TCP が成功しても証拠不足・転送失敗では接続しない %s", async (log) => {
  const updates: SshTunnelStatusUpdate[] = [];
  const manager = new SshTunnelManager({
    onStateChange: (u) => updates.push(u),
    reservePort: async () => 55123,
    probePort: async () => true,
    spawnProcess: () => new FakeChildProcess(log),
    pollIntervalMs: 2,
    readyTimeoutMs: 20,
  });
  await manager.activate("a", config, { needAutoLocalToken: false });
  await expect.poll(() => updates.at(-1)?.state).toBe("error");
  await manager.dispose();
  expect(updates.map((u) => u.state)).toEqual(["starting", "error"]);
});

it("SIGKILL 送信後も exit までは返却しない", async () => {
  vi.useFakeTimers();
  try {
    const allocator = new LocalPortAllocator(undefined, async () => 55000);
    const child = new FakeChildProcess();
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    const manager = new SshTunnelManager({
      allocator,
      onStateChange: () => {},
      probePort: async () => true,
      spawnProcess: () => child,
    });
    await manager.activate("a", config, { needAutoLocalToken: false });
    await vi.advanceTimersByTimeAsync(150);
    const stopping = manager.dispose();
    await vi.advanceTimersByTimeAsync(1600);
    expect(kill).toHaveBeenLastCalledWith("SIGKILL");
    await expect(allocator.acquire()).rejects.toThrow();
    child.emit("exit", null, "SIGKILL");
    await stopping;
    expect((await allocator.acquire()).port).toBe(55000);
  } finally {
    vi.useRealTimers();
  }
});

it("spawn の同期例外でも貸出を戻す", async () => {
  const allocator = new LocalPortAllocator(undefined, async () => 55000);
  const manager = new SshTunnelManager({
    allocator,
    onStateChange: () => {},
    spawnProcess: () => {
      throw new Error("spawn failed");
    },
  });
  await manager.activate("a", config, { needAutoLocalToken: false });
  await expect.poll(async () => (await allocator.acquire()).port).toBe(55000);
  await manager.dispose();
});

it("probe 中に exit した子や転送エラーを検出した子を接続済みにしない", async () => {
  for (const event of ["exit", "failure"]) {
    let child: FakeChildProcess;
    const changes: SshTunnelStatusUpdate[] = [];
    const manager = new SshTunnelManager({
      reservePort: async () => 55123,
      pollIntervalMs: 2,
      spawnProcess: () => {
        child = new FakeChildProcess();
        return child;
      },
      onStateChange: (update) => changes.push(update),
      probePort: async () => {
        if (event === "exit") child.emit("exit", 255, null);
        else child.stderr.emit("data", "Could not request local forwarding.\n");
        return true;
      },
    });
    await manager.activate("a", config, { needAutoLocalToken: false });
    await expect.poll(() => changes.at(-1)?.state).toBe("error");
    expect(changes.some((change) => change.state === "connected")).toBe(false);
    await manager.dispose();
  }
});

it("非同期の spawn 失敗でも貸出を戻す", async () => {
  const allocator = new LocalPortAllocator(undefined, async () => 55123);
  const child = new FakeChildProcess("");
  const changes: SshTunnelStatusUpdate[] = [];
  const manager = new SshTunnelManager({
    allocator,
    onStateChange: (update) => changes.push(update),
    spawnProcess: () => {
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    },
  });
  await manager.activate("a", config, { needAutoLocalToken: false });
  await expect.poll(() => changes.at(-1)?.state).toBe("error");
  expect((await allocator.acquire()).port).toBe(55123);
  await manager.dispose();
});
