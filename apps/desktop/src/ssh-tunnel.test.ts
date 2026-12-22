import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  buildSshFetchLocalTokenArgs,
  buildSshTunnelArgs,
  type SpawnedSshProcessLike,
  SshTunnelManager,
  type SshTunnelStatusUpdate,
} from "./ssh-tunnel.js";

class FakeChildProcess extends EventEmitter implements SpawnedSshProcessLike {
  readonly stderr = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  signals: (NodeJS.Signals | number | undefined)[] = [];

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
