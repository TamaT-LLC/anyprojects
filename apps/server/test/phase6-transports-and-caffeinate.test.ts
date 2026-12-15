import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  CloudflaredService,
  type CloudflaredStatus,
  extractQuickTunnelHost,
  normalizeCloudflaredHostname,
} from "../src/remote/cloudflared.js";
import { MdnsAdvertiser } from "../src/remote/mdns.js";
import { CaffeinateService, computeCaffeinateFlags } from "../src/runtime/caffeinate.js";
import type { ChildProcessSpawner, ManagedChildProcess } from "../src/runtime/managed-child.js";

class MockChildProcess extends EventEmitter implements ManagedChildProcess {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid: number;
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  private exited = false;
  private readonly autoExitOnSigterm: boolean;

  constructor(pid = 42_000, autoExitOnSigterm = true) {
    super();
    this.pid = pid;
    this.autoExitOnSigterm = autoExitOnSigterm;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (this.exited) {
      return false;
    }
    if ((signal === "SIGTERM" && this.autoExitOnSigterm) || signal === "SIGKILL") {
      this.exited = true;
      queueMicrotask(() => {
        this.emit("exit", null, signal);
      });
    }
    return true;
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exited = true;
    this.emit("exit", code, signal);
  }
}

interface SpawnRecord {
  readonly command: string;
  readonly args: readonly string[];
  readonly child: MockChildProcess;
}

function createMockSpawner(autoExitOnSigterm = true) {
  const spawns: SpawnRecord[] = [];
  let nextPid = 50_000;
  const spawner: ChildProcessSpawner = (command, args) => {
    const child = new MockChildProcess(nextPid++, autoExitOnSigterm);
    spawns.push({ command, args, child });
    return child;
  };
  return { spawner, spawns };
}

describe("CloudflaredService", () => {
  it("extracts quick trycloudflare.com URLs safely from chunked stderr and emits wss://.../ws", async () => {
    expect(extractQuickTunnelHost("https://evil.trycloudflare.com.attacker.com")).toBeNull();
    expect(extractQuickTunnelHost("INF |  https://Alpha-Beta-99.trycloudflare.com  |")).toBe(
      "alpha-beta-99.trycloudflare.com",
    );
    expect(normalizeCloudflaredHostname("https://WS.Example.COM/")).toBe("ws.example.com");
    expect(normalizeCloudflaredHostname("bad host/path")).toBeNull();

    const { spawner, spawns } = createMockSpawner();
    const routeEvents: CloudflaredStatus[] = [];
    const service = new CloudflaredService({
      spawner,
      onRouteChange: (s) => routeEvents.push(s),
    });

    const initial = await service.start(4317, { kind: "quick" });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.command).toBe("cloudflared");
    expect(spawns[0]?.args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--url",
      "http://127.0.0.1:4317",
    ]);
    expect(initial.running).toBe(true);
    expect(initial.publicUrl).toBeNull();
    expect(initial.wsUrl).toBeNull();

    // Split URL across two stderr chunks, plus a spoofed URL beforehand
    const child = spawns[0]?.child;
    child?.stderr.emit("data", Buffer.from("ignoring https://spoof.trycloudflare.com.bad.tld\n"));
    expect(service.getStatus().wsUrl).toBeNull();

    child?.stderr.emit("data", Buffer.from("INF | https://bright-meadow-42."));
    child?.stderr.emit("data", Buffer.from("trycloudflare.com |\n"));

    const afterUrl = service.getStatus();
    expect(afterUrl.publicUrl).toBe("https://bright-meadow-42.trycloudflare.com");
    expect(afterUrl.wsUrl).toBe("wss://bright-meadow-42.trycloudflare.com/ws");
    expect(routeEvents.at(-1)?.wsUrl).toBe("wss://bright-meadow-42.trycloudflare.com/ws");

    const stopped = await service.stop();
    expect(stopped.enabled).toBe(false);
    expect(stopped.running).toBe(false);
    expect(stopped.wsUrl).toBeNull();
    expect(child?.signals).toContain("SIGTERM");
  });

  it("supports named mode, avoids redundant restarts, and reconfigures cleanly", async () => {
    const { spawner, spawns } = createMockSpawner();
    const service = new CloudflaredService({ spawner });

    const namedMode = {
      kind: "named" as const,
      tunnelTokenOrName: "secret-token-123",
      publicHostname: "companion.example.dev",
    };

    const s1 = await service.reconfigure({ enabled: true, port: 4317, mode: namedMode });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "run",
      "--token",
      "secret-token-123",
    ]);
    expect(s1.running).toBe(true);
    expect(s1.publicUrl).toBe("https://companion.example.dev");
    expect(s1.wsUrl).toBe("wss://companion.example.dev/ws");

    // Reconfiguring with identical params does not restart
    const s2 = await service.reconfigure({ enabled: true, port: 4317, mode: namedMode });
    expect(spawns).toHaveLength(1);
    expect(s2).toEqual(s1);

    // Changing port restarts
    await service.reconfigure({ enabled: true, port: 4400, mode: namedMode });
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.child.signals).toContain("SIGTERM");

    // Disabling stops
    const s3 = await service.reconfigure({ enabled: false, port: 4400, mode: namedMode });
    expect(s3.enabled).toBe(false);
    expect(s3.running).toBe(false);
    expect(s3.wsUrl).toBeNull();
  });

  it("handles spawn failures, unexpected exits, and SIGKILL fallback on unresponsive child", async () => {
    const { spawner, spawns } = createMockSpawner(false);
    const service = new CloudflaredService({ spawner, stopTimeoutMs: 20 });

    await service.start(4317, { kind: "quick" });
    await service.stop();
    expect(spawns[0]?.child.signals).toEqual(["SIGTERM", "SIGKILL"]);

    const failing = new CloudflaredService({
      spawner: () => {
        throw new Error("spawn cloudflared ENOENT");
      },
    });
    const errStatus = await failing.start(4317);
    expect(errStatus.running).toBe(false);
    expect(errStatus.error).toContain("ENOENT");

    const { spawner: exitSpawner, spawns: exitSpawns } = createMockSpawner();
    const exitService = new CloudflaredService({ spawner: exitSpawner });
    await exitService.start(4317);
    exitSpawns[0]?.child.emitExit(2);
    expect(exitService.getStatus().running).toBe(false);
    expect(exitService.getStatus().error).toBe("cloudflared exited with code 2");
  });
});

describe("MdnsAdvertiser", () => {
  it("spawns /usr/bin/dns-sd on darwin with non-sensitive TXT records and stops cleanly", async () => {
    const { spawner, spawns } = createMockSpawner();
    const advertiser = new MdnsAdvertiser({ platform: "darwin", spawner });

    const started = await advertiser.start(4317, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(started.active).toBe(true);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.command).toBe("/usr/bin/dns-sd");
    expect(spawns[0]?.args).toEqual([
      "-R",
      "anyprojects-01ARZ3ND",
      "_anyprojects._tcp",
      "local",
      "4317",
      "hostId=01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "v=1",
    ]);

    // Idempotent when port and hostId unchanged
    await advertiser.start(4317, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(spawns).toHaveLength(1);

    // Restarts on port change
    await advertiser.start(4318, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.child.signals).toContain("SIGTERM");

    const stopped = await advertiser.stop();
    expect(stopped.active).toBe(false);
    expect(spawns[1]?.child.signals).toContain("SIGTERM");
  });

  it("is a complete no-op on non-darwin platforms", async () => {
    const { spawner, spawns } = createMockSpawner();
    const advertiser = new MdnsAdvertiser({ platform: "linux", spawner });
    const status = await advertiser.start(4317, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(status.active).toBe(false);
    expect(spawns).toHaveLength(0);
    await advertiser.stop();
    expect(spawns).toHaveLength(0);
  });
});

describe("CaffeinateService", () => {
  it.each([
    {
      activeTurnCount: 0,
      anyRemoteTransportEnabled: false,
      sleepPolicy: "ac_only" as const,
      expected: [],
    },
    {
      activeTurnCount: 0,
      anyRemoteTransportEnabled: false,
      sleepPolicy: "always" as const,
      expected: [],
    },
    {
      activeTurnCount: 0,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "off" as const,
      expected: [],
    },
    {
      activeTurnCount: 1,
      anyRemoteTransportEnabled: false,
      sleepPolicy: "off" as const,
      expected: ["-i"],
    },
    {
      activeTurnCount: 0,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "ac_only" as const,
      expected: ["-s"],
    },
    {
      activeTurnCount: 2,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "ac_only" as const,
      expected: ["-i", "-s"],
    },
    {
      activeTurnCount: 0,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "always" as const,
      expected: ["-i", "-s"],
    },
    {
      activeTurnCount: 1,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "always" as const,
      expected: ["-i", "-s"],
    },
  ])(
    "computes flags $expected for turns=$activeTurnCount remote=$anyRemoteTransportEnabled policy=$sleepPolicy",
    ({ activeTurnCount, anyRemoteTransportEnabled, sleepPolicy, expected }) => {
      expect(
        computeCaffeinateFlags({ activeTurnCount, anyRemoteTransportEnabled, sleepPolicy }),
      ).toEqual(expected);
    },
  );

  it("restarts caffeinate only when desired flags change and stops when idle", async () => {
    const { spawner, spawns } = createMockSpawner();
    const service = new CaffeinateService({
      platform: "darwin",
      daemonPid: 98_765,
      spawner,
    });

    // Initially idle & remote OFF -> no spawn
    await service.update({
      activeTurnCount: 0,
      anyRemoteTransportEnabled: false,
      sleepPolicy: "ac_only",
    });
    expect(spawns).toHaveLength(0);
    expect(service.isActive()).toBe(false);

    // Remote enabled with ac_only -> -s -w 98765
    await service.update({
      activeTurnCount: 0,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "ac_only",
    });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.command).toBe("/usr/bin/caffeinate");
    expect(spawns[0]?.args).toEqual(["-s", "-w", "98765"]);

    // Turn starts while remote ON (ac_only) -> flags change to -i -s -> restart
    await service.update({
      activeTurnCount: 1,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "ac_only",
    });
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.child.signals).toContain("SIGTERM");
    expect(spawns[1]?.args).toEqual(["-i", "-s", "-w", "98765"]);

    // Turn count increases 1 -> 2 and policy switches to always -> flags still -i -s -> NO restart
    await service.update({
      activeTurnCount: 2,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "always",
    });
    expect(spawns).toHaveLength(2);

    // Idle & sleepPolicy=off -> stops child
    await service.update({
      activeTurnCount: 0,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "off",
    });
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.child.signals).toContain("SIGTERM");
    expect(service.isActive()).toBe(false);
  });

  it("is a no-op on non-darwin platforms", async () => {
    const { spawner, spawns } = createMockSpawner();
    const service = new CaffeinateService({ platform: "linux", spawner });
    const status = await service.update({
      activeTurnCount: 2,
      anyRemoteTransportEnabled: true,
      sleepPolicy: "always",
    });
    expect(status.active).toBe(false);
    expect(spawns).toHaveLength(0);
  });
});
