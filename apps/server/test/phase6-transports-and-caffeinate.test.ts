import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { MainDb } from "../src/db/main-db.js";
import {
  CloudflaredService,
  type CloudflaredStatus,
  extractQuickTunnelHost,
  normalizeCloudflaredHostname,
} from "../src/remote/cloudflared.js";
import { CompanionTransportManager } from "../src/remote/companion-manager.js";
import { generateHostIdentity } from "../src/remote/e2ee-crypto.js";
import { E2eeCompanionGateway } from "../src/remote/e2ee-gateway.js";
import { MdnsAdvertiser } from "../src/remote/mdns.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import { COMPANION_TAILSCALE_HTTPS_PORT, TailscaleService } from "../src/remote/tailscale.js";
import { CaffeinateService, computeCaffeinateFlags } from "../src/runtime/caffeinate.js";
import type { ChildProcessSpawner, ManagedChildProcess } from "../src/runtime/managed-child.js";
import { terminateChildProcess } from "../src/runtime/managed-child.js";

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
  readonly env: NodeJS.ProcessEnv;
  readonly child: MockChildProcess;
}

function createMockSpawner(autoExitOnSigterm = true) {
  const spawns: SpawnRecord[] = [];
  let nextPid = 50_000;
  const spawner: ChildProcessSpawner = (command, args, options) => {
    const child = new MockChildProcess(nextPid++, autoExitOnSigterm);
    spawns.push({ command, args, env: options.env, child });
    return child;
  };
  return { spawner, spawns };
}

describe("CloudflaredService", () => {
  it("extracts quick trycloudflare.com URLs safely from chunked stderr, gates on /ready, and emits wss://.../ws", async () => {
    expect(extractQuickTunnelHost("https://evil.trycloudflare.com.attacker.com")).toBeNull();
    expect(extractQuickTunnelHost("INF |  https://Alpha-Beta-99.trycloudflare.com  |")).toBe(
      "alpha-beta-99.trycloudflare.com",
    );
    expect(normalizeCloudflaredHostname("https://WS.Example.COM/")).toBe("ws.example.com");
    expect(normalizeCloudflaredHostname("https://WS.Example.COM:8443/")).toBe(
      "ws.example.com:8443",
    );
    expect(normalizeCloudflaredHostname("ws.example.com:65536")).toBeNull();
    expect(normalizeCloudflaredHostname("bad host/path")).toBeNull();

    const { spawner, spawns } = createMockSpawner();
    const routeEvents: CloudflaredStatus[] = [];
    let readyFlag = false;
    const service = new CloudflaredService({
      spawner,
      readinessPollIntervalMs: 10,
      fetchFn: async () => (readyFlag ? { ok: true, status: 200 } : { ok: false, status: 503 }),
      onRouteChange: (s) => {
        if (routeEvents.length === 0) {
          routeEvents.push(s);
          throw new Error("listener boom");
        }
        routeEvents.push(s);
      },
    });

    const initial = await service.start(4317, { kind: "quick" });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.command).toBe("cloudflared");
    expect(spawns[0]?.args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "--url",
      "http://127.0.0.1:4317",
    ]);
    expect(initial.running).toBe(true);
    expect(initial.ready).toBe(false);
    expect(initial.publicUrl).toBeNull();
    expect(initial.wsUrl).toBeNull();

    // Split URL across two stderr chunks + split stdout should not bleed, plus a spoofed URL beforehand
    const child = spawns[0]?.child;
    child?.stderr.emit("data", Buffer.from("ignoring https://spoof.trycloudflare.com.bad.tld\n"));
    expect(service.getStatus().wsUrl).toBeNull();

    child?.stdout.emit("data", Buffer.from("Starting metrics server on 127.0.0.1:20241/metrics\n"));
    child?.stderr.emit("data", Buffer.from("INF | https://bright-meadow-42."));
    // Incomplete chunk must NOT prematurely expose wsUrl even before newline arrives
    expect(service.getStatus().wsUrl).toBeNull();
    child?.stderr.emit("data", Buffer.from("trycloudflare.com |\n"));
    // Still not ready until /ready returns 200!
    expect(service.getStatus().wsUrl).toBeNull();

    readyFlag = true;
    await vi.waitFor(() => {
      expect(service.getStatus().ready).toBe(true);
    });
    const afterUrl = service.getStatus();
    expect(afterUrl.publicUrl).toBe("https://bright-meadow-42.trycloudflare.com");
    expect(afterUrl.wsUrl).toBe("wss://bright-meadow-42.trycloudflare.com/ws");
    expect(routeEvents.at(-1)?.wsUrl).toBe("wss://bright-meadow-42.trycloudflare.com/ws");

    const stopped = await service.stop();
    expect(stopped.enabled).toBe(false);
    expect(stopped.running).toBe(false);
    expect(stopped.ready).toBe(false);
    expect(stopped.wsUrl).toBeNull();
    expect(child?.signals).toContain("SIGTERM");
  });

  it("supports named mode with env TUNNEL_TOKEN or local name, avoids redundant restarts, and gates on /ready", async () => {
    const { spawner, spawns } = createMockSpawner();
    let readyFlag = true;
    const service = new CloudflaredService({
      spawner,
      metricsAddress: "127.0.0.1:20242",
      readinessPollIntervalMs: 10,
      fetchFn: async () => (readyFlag ? { ok: true, status: 200 } : { ok: false, status: 503 }),
    });

    const namedMode = {
      kind: "named" as const,
      auth: { kind: "token" as const, token: "secret-token-123" },
      publicHostname: "companion.example.dev",
    };

    const s1 = await service.reconfigure({ enabled: true, port: 4317, mode: namedMode });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:20242",
      "run",
    ]);
    expect(spawns[0]?.args.join(" ")).not.toContain("secret-token-123");
    expect(spawns[0]?.env["TUNNEL_TOKEN"]).toBe("secret-token-123");
    expect(s1.running).toBe(true);
    expect(s1.ready).toBe(false);
    expect(s1.wsUrl).toBeNull();

    await vi.waitFor(() => {
      expect(service.getStatus().ready).toBe(true);
    });
    const readyStatus = service.getStatus();
    expect(readyStatus.publicUrl).toBe("https://companion.example.dev");
    expect(readyStatus.wsUrl).toBe("wss://companion.example.dev/ws");

    // Reconfiguring with identical params does not restart
    const s2 = await service.reconfigure({ enabled: true, port: 4317, mode: namedMode });
    expect(spawns).toHaveLength(1);
    expect(s2).toEqual(readyStatus);

    // Local tunnel name uses positional `run <name>` and does not set TUNNEL_TOKEN
    readyFlag = false;
    await service.reconfigure({
      enabled: true,
      port: 4400,
      mode: {
        kind: "named",
        auth: { kind: "name", name: "office-mac" },
        publicHostname: "office.example.dev",
      },
    });
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.child.signals).toContain("SIGTERM");
    expect(spawns[1]?.args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:20242",
      "run",
      "office-mac",
    ]);
    expect(spawns[1]?.env["TUNNEL_TOKEN"]).toBeUndefined();

    // Disabling stops
    const s3 = await service.reconfigure({ enabled: false, port: 4400, mode: namedMode });
    expect(s3.enabled).toBe(false);
    expect(s3.running).toBe(false);
    expect(s3.ready).toBe(false);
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
  it("waits for Bonjour confirmation before marking active, notifies on exit, and times out cleanly", async () => {
    const { spawner: rawSpawner, spawns } = createMockSpawner();
    const spawner: ChildProcessSpawner = (cmd, args, opts) => {
      const child = rawSpawner(cmd, args, opts) as MockChildProcess;
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          Buffer.from("12:00:00.000 Got a reply for service: Name now registered and active\n"),
        );
      });
      return child;
    };
    const advertiser = new MdnsAdvertiser({ platform: "darwin", spawner });
    const statusChanges: boolean[] = [];
    advertiser.onStatusChange((s) => statusChanges.push(s.active));

    const started = await advertiser.start(4317, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(started.active).toBe(true);
    expect(statusChanges).toContain(true);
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

    // Unexpected crash notifies status listener
    spawns[1]?.child.emitExit(1);
    expect(advertiser.isActive()).toBe(false);
    expect(statusChanges.at(-1)).toBe(false);

    // Registration timeout marks inactive with error
    const silentSpawner = createMockSpawner().spawner;
    const timeoutAdv = new MdnsAdvertiser({
      platform: "darwin",
      spawner: silentSpawner,
      registrationTimeoutMs: 25,
    });
    const timedOut = await timeoutAdv.start(4319, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(timedOut.active).toBe(false);
    expect(timedOut.error).toContain("timed out");
  });

  it("treats signal errors from terminateChildProcess as stopped:false rather than clean exit", async () => {
    const failingChild = new EventEmitter() as unknown as ManagedChildProcess & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: (sig?: NodeJS.Signals | number) => boolean;
    };
    failingChild.stdout = new EventEmitter();
    failingChild.stderr = new EventEmitter();
    failingChild.kill = () => {
      const err = Object.assign(new Error("EPERM operation not permitted"), { code: "EPERM" });
      throw err;
    };
    const res = await terminateChildProcess(failingChild, 20);
    expect(res.stopped).toBe(false);
    expect(res.error).toContain("EPERM");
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

describe("Round-2 transport hardening", () => {
  it("retracts Cloudflared readiness after 3 consecutive /ready failures (tolerating a single transient 503), republishes on recovery, and preserves running tunnel on invalid named config", async () => {
    const { spawner, spawns } = createMockSpawner();
    let probeCount = 0;
    let readyFlag = true;
    let single503Injected = false;
    const svc = new CloudflaredService({
      spawner,
      metricsAddress: "127.0.0.1:20245",
      readinessPollIntervalMs: 10,
      fetchFn: async () => {
        probeCount += 1;
        if (single503Injected) {
          single503Injected = false;
          return { ok: false, status: 503 };
        }
        return readyFlag ? { ok: true, status: 200 } : { ok: false, status: 503 };
      },
    });

    await svc.start(4317, { kind: "quick" });
    spawns[0]?.child.stderr.emit("data", Buffer.from("https://recover-test-1.trycloudflare.com\n"));
    await vi.waitFor(() => {
      expect(svc.getStatus().ready).toBe(true);
    });
    expect(svc.getStatus().wsUrl).toBe("wss://recover-test-1.trycloudflare.com/ws");

    // Single transient 503 must NOT flap a live route
    const countBefore503 = probeCount;
    single503Injected = true;
    await vi.waitFor(() => {
      expect(probeCount).toBeGreaterThanOrEqual(countBefore503 + 2);
    });
    expect(svc.getStatus().ready).toBe(true);

    // Persistent 503 (>= 3 consecutive failures) retracts URL
    readyFlag = false;
    await vi.waitFor(() => {
      expect(svc.getStatus().ready).toBe(false);
    });
    expect(svc.getStatus().publicUrl).toBeNull();
    expect(svc.getStatus().wsUrl).toBeNull();

    // Recover readiness on same child -> republish URL
    readyFlag = true;
    await vi.waitFor(() => {
      expect(svc.getStatus().ready).toBe(true);
    });
    expect(svc.getStatus().wsUrl).toBe("wss://recover-test-1.trycloudflare.com/ws");

    // Invalid named config must NOT stop the running quick tunnel
    const badStatus = await svc.reconfigure({
      enabled: true,
      port: 4317,
      mode: {
        kind: "named",
        auth: { kind: "token", token: "tok" },
        publicHostname: "bad.example.com/path",
      },
    });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.child.signals).toHaveLength(0);
    expect(badStatus.running).toBe(true);
    expect(badStatus.error).toContain("publicHostname");
    await svc.stop();
  });

  it("cancels mDNS pending start immediately on stop() even when registrationTimeoutMs is 0", async () => {
    const { spawner, spawns } = createMockSpawner();
    const adv = new MdnsAdvertiser({
      platform: "darwin",
      spawner,
      registrationTimeoutMs: 0,
    });
    const startP = adv.start(43_121, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    const stopP = adv.stop();
    const [startRes, stopRes] = await Promise.all([startP, stopP]);
    expect(startRes.active).toBe(false);
    expect(stopRes.active).toBe(false);
    expect(spawns.length).toBeLessThanOrEqual(1);
  });

  it("updates Tailscale companion serve on port changes, isolates port 8443 from browser 443, unblocks close() during pending mDNS, and surfaces pre-ready cloudflared errors", async () => {
    const mainDb = new MainDb(":memory:");
    const hostIdentity = generateHostIdentity();
    const pairing = new DevicePairingService({ store: mainDb });
    const e2eeGw = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Transport Mac",
      getActiveRoutes: () => [],
      devicePairing: pairing,
      attachClient: () => () => undefined,
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
      tunnelPort: 0,
    });

    const { spawner: cfSpawner, spawns: cfSpawns } = createMockSpawner();
    const cfSvc = new CloudflaredService({
      spawner: cfSpawner,
      metricsAddress: "127.0.0.1:20249",
      readinessPollIntervalMs: 10,
      fetchFn: async () => ({ ok: true, status: 200 }),
    });
    const { spawner: mdnsSpawner } = createMockSpawner();
    const mdnsSvc = new MdnsAdvertiser({
      platform: "darwin",
      spawner: mdnsSpawner,
      registrationTimeoutMs: 0,
    });
    const activeTsPorts = new Set<number>([443]);
    const tsCalls: string[] = [];
    const tsSvc = new TailscaleService({
      runner: async (_file, args) => {
        const key = args.join(" ");
        tsCalls.push(key);
        const httpsMatch = /--https=(\d+)/.exec(key);
        if (key.includes("--bg") && httpsMatch) {
          activeTsPorts.add(Number(httpsMatch[1]));
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (key.endsWith(" off") && httpsMatch) {
          activeTsPorts.delete(Number(httpsMatch[1]));
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (key === "status --json") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "mini.tail99.ts.net.", TailscaleIPs: ["100.64.0.2"] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "serve status --json") {
          const tcp: Record<string, { HTTPS: boolean }> = {};
          const web: Record<string, { Handlers: Record<string, { Proxy: string }> }> = {};
          for (const p of activeTsPorts) {
            tcp[String(p)] = { HTTPS: true };
            web[`mini.tail99.ts.net:${p}`] = { Handlers: { "/": { Proxy: "http://127.0.0.1:1" } } };
          }
          return { stdout: JSON.stringify({ TCP: tcp, Web: web }), stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    let cachedTs = await tsSvc.getStatus();
    const statusUpdates: boolean[] = [];
    const manager = new CompanionTransportManager({
      mainDb,
      hostIdentity,
      hostName: "Transport Mac",
      e2eeGateway: e2eeGw,
      cloudflared: cfSvc,
      mdns: mdnsSvc,
      tailscale: tsSvc,
      caffeinate: new CaffeinateService({ platform: "linux" }),
      getCachedTailscaleStatus: () => cachedTs,
      setCachedTailscaleStatus: (s) => {
        cachedTs = s;
      },
      getActiveTurnCount: () => 0,
      lanPort: 0,
      tunnelPort: 43_210,
      onStatusUpdated: (s) => {
        statusUpdates.push(s.cloudflaredRunning);
      },
    });

    try {
      // Enable tailscale + quick tunnel -> exposes wss://mini.tail99.ts.net:8443/ws
      const s1 = await manager.configure({ tailscaleEnabled: true, cloudflaredEnabled: true });
      expect(
        s1.activeRoutes.some(
          (r) =>
            r.kind === "tailscale" && r.wsUrl.includes(`:${COMPANION_TAILSCALE_HTTPS_PORT}/ws`),
        ),
      ).toBe(true);
      expect(
        tsCalls.some(
          (c) => c.includes(`--https=${COMPANION_TAILSCALE_HTTPS_PORT}`) && c.includes("43210"),
        ),
      ).toBe(true);

      // Premature cloudflared exit emits status update even when activeRoutes did not change
      const beforeExitCount = statusUpdates.length;
      cfSpawns[0]?.child.emitExit(1);
      await vi.waitFor(() => {
        expect(statusUpdates.length).toBeGreaterThan(beforeExitCount);
      });

      // Invalid Named Tunnel config rejects BEFORE saving or stopping running transports
      await expect(
        manager.configure({
          cloudflaredEnabled: true,
          cloudflaredMode: {
            kind: "named",
            auth: { kind: "token", token: "valid-tok" },
            publicHostname: "bad host/path",
          },
        }),
      ).rejects.toThrow(/publicHostname/);
      expect(mainDb.getCompanionSettings().cloudflaredMode).toEqual({ kind: "quick" });

      // Changing named tunnel port updates Tailscale companion serve to the new port
      await manager.configure({
        cloudflaredEnabled: true,
        cloudflaredMode: {
          kind: "named",
          auth: { kind: "token", token: "valid-tok" },
          publicHostname: "ws.example.com",
          tunnelPort: 43_211,
        },
      });
      expect(
        tsCalls.some(
          (c) => c.includes(`--https=${COMPANION_TAILSCALE_HTTPS_PORT}`) && c.includes("43211"),
        ),
      ).toBe(true);

      // Disabling mobile tailscale preserves browser 443 serve
      await manager.configure({ tailscaleEnabled: false });
      expect(activeTsPorts.has(443)).toBe(true);
      expect(activeTsPorts.has(COMPANION_TAILSCALE_HTTPS_PORT)).toBe(false);

      // If tunnel port bind fails while tailscaleEnabled=true, Tailscale route must not be published
      const blocker = createServer();
      await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
      const busyPort = (blocker.address() as { port: number }).port;
      const failBindStatus = await manager.configure({
        tailscaleEnabled: true,
        cloudflaredEnabled: true,
        cloudflaredMode: {
          kind: "named",
          auth: { kind: "token", token: "valid-tok" },
          publicHostname: "ws.example.com",
          tunnelPort: busyPort,
        },
      });
      expect(failBindStatus.activeRoutes.some((r) => r.kind === "tailscale")).toBe(false);
      await new Promise<void>((r) => blocker.close(() => r()));

      // Trigger pending mDNS registration wait (timeout=0) and ensure close() completes promptly
      const pendingLan = manager.configure({ lanEnabled: true });
      await new Promise((r) => setTimeout(r, 10));
      await manager.close();
      await pendingLan.catch(() => undefined);

      // Re-initialize a fresh manager when tailscaleEnabled=false in DB but port 8443 is still leftover in Tailscale Serve
      activeTsPorts.add(COMPANION_TAILSCALE_HTTPS_PORT);
      activeTsPorts.add(443);
      mainDb.saveCompanionSettings({
        lanEnabled: false,
        tailscaleEnabled: false,
        cloudflaredEnabled: false,
        cloudflaredMode: { kind: "quick" },
        sleepPolicy: "ac_only",
        updatedAt: Date.now(),
      });
      const reconcileManager = new CompanionTransportManager({
        mainDb,
        hostIdentity,
        hostName: "Reconcile Mac",
        e2eeGateway: e2eeGw,
        cloudflared: cfSvc,
        mdns: mdnsSvc,
        tailscale: tsSvc,
        caffeinate: new CaffeinateService({ platform: "linux" }),
        getCachedTailscaleStatus: () => cachedTs,
        setCachedTailscaleStatus: (status) => {
          cachedTs = status;
        },
        getActiveTurnCount: () => 0,
        getLanAddress: () => "192.168.1.40",
        lanPort: 0,
        tunnelPort: 0,
      });
      await reconcileManager.initialize();
      expect(activeTsPorts.has(COMPANION_TAILSCALE_HTTPS_PORT)).toBe(false);
      expect(activeTsPorts.has(443)).toBe(true);
      await reconcileManager.close();
    } finally {
      await manager.close().catch(() => undefined);
      mainDb.close();
    }
  });
});
