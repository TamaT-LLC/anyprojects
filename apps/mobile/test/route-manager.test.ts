import type { CompanionRouteEndpoint } from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { bytesToHex } from "../src/e2ee-transport.js";
import { HostVault } from "../src/host-vault.js";
import {
  type AppPluginLike,
  type AppStateLike,
  createInMemorySecureStorageFallback,
  type NetworkPluginLike,
  type NetworkStatusLike,
  type ZeroconfPluginLike,
  type ZeroconfServiceEvent,
} from "../src/native-plugins.js";
import { RouteManager } from "../src/route-manager.js";
import { sealRouteHintWithWebCrypto } from "./server-crypto-helper.js";

async function seedPairedHost(
  vault: HostVault,
  hostId: string,
  routes: readonly CompanionRouteEndpoint[],
  routeHintKeyHex: string,
): Promise<void> {
  const pending = await vault.beginPairing({
    v: 1,
    hostId,
    hostName: "Studio Mac",
    hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
    ticketId: "tkt",
    ticketSecret: "sec",
    expiresAt: Date.now() + 60_000,
    suggestedDeviceName: "iPhone",
    scope: "supervisor",
    routes,
  });
  await vault.completePairing(pending, {
    t: "e2ee.auth.ok",
    hostId,
    hostName: "Studio Mac",
    deviceId: "dev-1",
    deviceName: "iPhone",
    scope: "supervisor",
    publicKeyFingerprint: "ff".repeat(32),
    routeHintKeyHex,
    routes,
  });
}

describe("route-manager", () => {
  it("prioritizes LAN (mDNS -> LAN IP) -> Tailscale -> cloudflared and falls back across failed routes", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const routeHintKeyHex = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const routes: readonly CompanionRouteEndpoint[] = [
      { kind: "cloudflared", wsUrl: "wss://quick-slug.trycloudflare.com/ws", label: "Cloudflare" },
      { kind: "tailscale", wsUrl: "wss://mac.tail1234.ts.net/ws", label: "Tailscale" },
      { kind: "lan", wsUrl: "ws://192.168.1.42:39810/ws", label: "Home Wi-Fi" },
    ];
    await seedPairedHost(vault, "host-1", routes, routeHintKeyHex);

    const hooks: { mDnsCallback: ((event: ZeroconfServiceEvent) => void) | null } = {
      mDnsCallback: null,
    };
    const zeroconf: ZeroconfPluginLike = {
      async watch(_opts, cb) {
        hooks.mDnsCallback = cb;
      },
      async unwatch() {},
    };
    const network: NetworkPluginLike = {
      async getStatus() {
        return { connected: true, connectionType: "wifi" };
      },
      addListener: () => ({ remove() {} }),
    };
    const app: AppPluginLike = {
      async getState() {
        return { isActive: true };
      },
      addListener: () => ({ remove() {} }),
    };

    const reconnectSpy = vi.fn();
    let nowMs = 1_000;
    const manager = new RouteManager({
      vault,
      zeroconf,
      network,
      app,
      onReconnectNeeded: reconnectSpy,
      now: () => nowMs,
    });
    await manager.start();

    // Without mDNS, LAN IP wins over Tailscale and cloudflared
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe("ws://192.168.1.42:39810/ws");
    expect(manager.selectBestRouteForActiveTarget()?.transport).toBe("local_lan");

    // When mDNS resolves host-1 on another local IP, mDNS takes #1 priority and triggers reconnect
    hooks.mDnsCallback?.({
      action: "resolved",
      service: {
        name: "anyprojects-host-1",
        port: 39811,
        ipv4Addresses: ["192.168.1.99"],
        txtRecord: { hostId: "host-1", v: "1" },
      },
    });
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe("ws://192.168.1.99:39811/ws");
    expect(manager.selectBestRouteForActiveTarget()?.transport).toBe("local_mdns");
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // Failing mDNS falls back to stored LAN, then Tailscale, then cloudflared
    manager.markRouteFailed("host-1", "ws://192.168.1.99:39811/ws");
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe("ws://192.168.1.42:39810/ws");

    manager.markRouteFailed("host-1", "ws://192.168.1.42:39810/ws");
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe("wss://mac.tail1234.ts.net/ws");
    expect(manager.selectBestRouteForActiveTarget()?.transport).toBe("tailscale");

    manager.markRouteFailed("host-1", "wss://mac.tail1234.ts.net/ws");
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(
      "wss://quick-slug.trycloudflare.com/ws",
    );
    expect(manager.selectBestRouteForActiveTarget()?.transport).toBe("cloudflare");

    // Cooldown expiry restores priority
    nowMs += 20_000;
    expect(manager.selectBestRouteForActiveTarget()?.transport).toBe("local_mdns");
    await manager.stop();
  });

  it("applies decrypted Push encryptedRoutesHint and triggers reconnect + presence on network/app events", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const routeHintKeyHex = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    await seedPairedHost(
      vault,
      "host-push",
      [{ kind: "tailscale", wsUrl: "wss://old.ts.net/ws", label: "Tailscale" }],
      routeHintKeyHex,
    );

    const hooks: {
      netListener: ((status: NetworkStatusLike) => void) | null;
      appListener: ((state: AppStateLike) => void) | null;
    } = {
      netListener: null,
      appListener: null,
    };
    const reconnectSpy = vi.fn();
    const presenceSpy = vi.fn();

    const manager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        async getStatus() {
          return { connected: true, connectionType: "cellular" };
        },
        addListener(_ev, cb) {
          hooks.netListener = cb;
          return { remove() {} };
        },
      },
      app: {
        async getState() {
          return { isActive: true };
        },
        addListener(ev, cb) {
          if (ev === "appStateChange") {
            hooks.appListener = cb as (state: AppStateLike) => void;
          }
          return { remove() {} };
        },
      },
      onReconnectNeeded: reconnectSpy,
      onPresenceChange: presenceSpy,
    });
    await manager.start();

    // Push encryptedRoutesHint updates host routes (e.g. rotated quick tunnel URL)
    const newRoutes: readonly CompanionRouteEndpoint[] = [
      {
        kind: "cloudflared",
        wsUrl: "wss://fresh-tunnel.trycloudflare.com/ws",
        label: "Cloudflare",
      },
    ];
    const envelope = await sealRouteHintWithWebCrypto(routeHintKeyHex, "host-push", newRoutes);
    const applied = await manager.applyEncryptedRouteHint("host-push", envelope);
    expect(applied).toEqual(newRoutes);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(
      "wss://fresh-tunnel.trycloudflare.com/ws",
    );
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // Network switch clears failure cooldowns and triggers reconnectNow
    manager.markRouteFailed("host-push", "wss://fresh-tunnel.trycloudflare.com/ws");
    hooks.netListener?.({ connected: true, connectionType: "wifi" });
    expect(reconnectSpy).toHaveBeenCalledTimes(2);

    // App background -> foreground updates clientPresence & triggers reconnect
    hooks.appListener?.({ isActive: false });
    expect(presenceSpy).toHaveBeenLastCalledWith(false);
    hooks.appListener?.({ isActive: true });
    expect(presenceSpy).toHaveBeenLastCalledWith(true);
    expect(reconnectSpy).toHaveBeenCalledTimes(3);

    await manager.stop();
  });

  it("removes late listener handles when stop() races async start(), isolates mDNS failure, and respects preferredTransport over duplicate URLs", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const routeHintKeyHex = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const sharedUrl = "wss://shared.ts.net/ws";
    await seedPairedHost(
      vault,
      "host-dup",
      [
        { kind: "lan", wsUrl: "ws://192.168.1.50:39810/ws", label: "Home" },
        { kind: "tailscale", wsUrl: sharedUrl, label: "Tailscale" },
        { kind: "cloudflared", wsUrl: sharedUrl, label: "Cloudflare" },
      ],
      routeHintKeyHex,
    );

    let resolveAppAdd!: (handle: { remove: () => void }) => void;
    const lateRemoved = vi.fn();
    const racingManager = new RouteManager({
      vault,
      zeroconf: {
        async watch() {
          throw new Error("mDNS unavailable");
        },
      },
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: () => ({ remove() {} }),
      },
      app: {
        addListener: () =>
          new Promise((resolve) => {
            resolveAppAdd = resolve;
          }),
      },
    });

    const startPromise = racingManager.start();
    await vi.waitFor(() => {
      expect(typeof resolveAppAdd).toBe("function");
    });
    await racingManager.stop();
    resolveAppAdd({ remove: lateRemoved });
    await startPromise;
    expect(lateRemoved).toHaveBeenCalledTimes(1);

    // Optional mDNS watch() throwing does not abort start()
    const okNetHandleRemoved = vi.fn();
    const okManager = new RouteManager({
      vault,
      zeroconf: {
        async watch() {
          throw new Error("mDNS permission denied");
        },
      },
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: () => ({ remove: okNetHandleRemoved }),
      },
      app: {
        addListener: () => ({ remove() {} }),
      },
    });
    await expect(okManager.start()).resolves.toBeUndefined();
    const ordered = okManager.getOrderedCandidatesForRoutes(
      "host-dup",
      [
        { kind: "lan", wsUrl: "ws://192.168.1.50:39810/ws", label: "Home" },
        { kind: "tailscale", wsUrl: sharedUrl, label: "Tailscale" },
        { kind: "cloudflared", wsUrl: sharedUrl, label: "Cloudflare" },
      ],
      "cloudflare",
    );
    expect(ordered[0]).toMatchObject({
      transport: "cloudflare",
      wsUrl: sharedUrl,
    });
    await okManager.stop();
    expect(okNetHandleRemoved).toHaveBeenCalledTimes(1);
  });

  it("ignores stale generation start() updates and catch state clobbers, and serializes mDNS unwatch before new watch", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    await seedPairedHost(
      vault,
      "host-gen",
      [{ kind: "lan", wsUrl: "ws://192.168.1.50:39810/ws", label: "Home" }],
      bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
    );

    let netCall = 0;
    let resolveFirstGetStatus!: (status: { connected: boolean; connectionType: string }) => void;
    let resolveFirstAppAdd!: (handle: { remove: () => void }) => void;
    const ops: string[] = [];
    const manager = new RouteManager({
      vault,
      zeroconf: {
        async watch() {
          ops.push("watch");
        },
        async unwatch() {
          await new Promise((r) => setTimeout(r, 15));
          ops.push("unwatch");
        },
      },
      network: {
        getStatus() {
          netCall += 1;
          if (netCall === 1) {
            return new Promise((resolve) => {
              resolveFirstGetStatus = resolve;
            });
          }
          return Promise.resolve({ connected: true, connectionType: "wifi" });
        },
        addListener: () => ({ remove() {} }),
      },
      app: {
        addListener: () =>
          netCall === 1
            ? new Promise((resolve) => {
                resolveFirstAppAdd = resolve;
              })
            : Promise.resolve({ remove() {} }),
      },
    });

    const p1 = manager.start();
    await manager.stop();
    const p2 = manager.start();
    resolveFirstGetStatus({ connected: false, connectionType: "none" });
    await p1;
    await p2;
    expect(manager.isNetworkConnected()).toBe(true);

    // Trigger watch/unwatch serialization across stop -> start
    await manager.stop();
    await manager.start();
    expect(ops).toEqual(["unwatch", "watch", "unwatch", "watch"]);
    await manager.stop();

    // Ensure resolveFirstAppAdd if unused stays defined cleanly
    void resolveFirstAppAdd;
  });

  it("syncs initial background app state via onPresenceChange and cleans up partial addListener handles on failure", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const presenceEvents: boolean[] = [];

    // 1. Initial background state notifies onPresenceChange(false)
    const bgManager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: () => ({ remove() {} }),
      },
      app: {
        async getState() {
          return { isActive: false };
        },
        addListener: () => ({ remove() {} }),
      },
      onPresenceChange: (isActive) => presenceEvents.push(isActive),
    });
    await bgManager.start();
    expect(bgManager.isAppActive()).toBe(false);
    expect(presenceEvents).toEqual([false]);
    await bgManager.stop();

    // 2. Partial addListener failure in start() cleans up sibling handle
    const netRemoved = vi.fn();
    const partialManager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: async () => ({ remove: netRemoved }),
      },
      app: {
        addListener: async () => {
          throw new Error("app listener failed");
        },
      },
    });
    await expect(partialManager.start()).rejects.toThrow("app listener failed");
    expect(netRemoved).toHaveBeenCalledTimes(1);

    // 3. Partial zeroconf addListener failure cleans up sibling mDNS handles without aborting start()
    const mdnsFoundRemoved = vi.fn();
    const mdnsResolvedRemoved = vi.fn();
    const mdnsPartialManager = new RouteManager({
      vault,
      zeroconf: {
        addListener: async (eventName) => {
          if (eventName === "serviceFound") return { remove: mdnsFoundRemoved };
          if (eventName === "serviceResolved") return { remove: mdnsResolvedRemoved };
          throw new Error("serviceRemoved failed");
        },
      },
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: async () => ({ remove() {} }),
      },
      app: {
        addListener: async () => ({ remove() {} }),
      },
    });
    await expect(mdnsPartialManager.start()).resolves.toBeUndefined();
    expect(mdnsFoundRemoved).toHaveBeenCalledTimes(1);
    expect(mdnsResolvedRemoved).toHaveBeenCalledTimes(1);
    await mdnsPartialManager.stop();
  });

  it("keeps connected fallback routes pinned on redundant network ticks, foreground resume, and expired LAN cooldown during markRouteSucceeded", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const lanUrl = "ws://192.168.1.42:43121/ws";
    const tsUrl = "wss://mac.tail1234.ts.net:8443/ws";
    await seedPairedHost(
      vault,
      "host-pin",
      [
        { kind: "lan", wsUrl: lanUrl, label: "LAN Direct" },
        { kind: "tailscale", wsUrl: tsUrl, label: "Tailscale" },
      ],
      bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
    );

    const hooks: {
      netListener: ((status: NetworkStatusLike) => void) | null;
      appListener: ((state: AppStateLike) => void) | null;
    } = { netListener: null, appListener: null };
    const reconnectSpy = vi.fn();
    let nowMs = 10_000;
    const manager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener(_ev, cb) {
          hooks.netListener = cb;
          return { remove() {} };
        },
      },
      app: {
        addListener(ev, cb) {
          if (ev === "appStateChange") {
            hooks.appListener = cb as (state: AppStateLike) => void;
          }
          return { remove() {} };
        },
      },
      onReconnectNeeded: reconnectSpy,
      now: () => nowMs,
    });
    await manager.start();
    expect(manager.hasNonLanFallbackForActiveTarget()).toBe(true);

    // LAN fails; clock advances past 15s while Tailscale finishes authenticating (still not connected)
    manager.markRouteFailed("host-pin", lanUrl);
    const tsCandidate = manager.selectBestRouteForActiveTarget();
    expect(tsCandidate?.wsUrl).toBe(tsUrl);
    nowMs += 20_000;
    if (tsCandidate) {
      manager.markRouteSucceeded("host-pin", tsCandidate);
    }
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(tsUrl);

    // Once connected on Tailscale over Wi-Fi, quick foreground resume (<60s) stays pinned on
    // Tailscale without forcing a destructive reconnect.
    manager.setHostConnected("host-pin", true);
    nowMs += 20_000;
    hooks.appListener?.({ isActive: false });
    hooks.appListener?.({ isActive: true });
    expect(reconnectSpy).toHaveBeenCalledTimes(0);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(tsUrl);

    // Same-type `wifi -> wifi` tick (e.g. Android RSSI update) while connected on Tailscale
    // must not clear failure cooldowns or self-disconnect the live connection.
    hooks.netListener?.({ connected: true, connectionType: "wifi" });
    expect(reconnectSpy).toHaveBeenCalledTimes(0);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(tsUrl);

    // Failure cooldown on non-LAN fallback is excluded from hasNonLanFallbackForActiveTarget
    manager.markRouteFailed("host-pin", tsUrl);
    expect(manager.hasNonLanFallbackForActiveTarget()).toBe(false);
    nowMs += 20_000;
    expect(manager.hasNonLanFallbackForActiveTarget()).toBe(true);

    // Stale LAN failure (>=60s) is expired on non-cellular foreground resume so returning home
    // switches the best route back to LAN and triggers reconnect.
    manager.markRouteFailed("host-pin", lanUrl);
    if (tsCandidate) {
      manager.markRouteSucceeded("host-pin", tsCandidate);
    }
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(tsUrl);
    nowMs += 65_000;
    hooks.appListener?.({ isActive: false });
    hooks.appListener?.({ isActive: true });
    expect(reconnectSpy).toHaveBeenCalledTimes(1);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(lanUrl);

    // Foreground resume while already connected on LAN (unchanged active route) does not reconnect.
    const lanCandidate = manager.selectBestRouteForActiveTarget();
    if (lanCandidate) {
      manager.markRouteSucceeded("host-pin", lanCandidate);
    }
    hooks.appListener?.({ isActive: false });
    hooks.appListener?.({ isActive: true });
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // If applyServerRoutes adds a higher-priority LAN route while connected on Tailscale,
    // foreground resume promotes from the actually connected Tailscale route to LAN.
    const updatedLanUrl = "ws://192.168.1.99:43121/ws";
    await manager.applyServerRoutes("host-pin", [
      { kind: "tailscale", wsUrl: tsUrl, label: "Tailscale" },
    ]);
    if (tsCandidate) {
      manager.markRouteSucceeded("host-pin", tsCandidate);
    }
    await manager.applyServerRoutes("host-pin", [
      { kind: "lan", wsUrl: updatedLanUrl, label: "LAN Direct" },
      { kind: "tailscale", wsUrl: tsUrl, label: "Tailscale" },
    ]);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(updatedLanUrl);
    hooks.appListener?.({ isActive: false });
    hooks.appListener?.({ isActive: true });
    expect(reconnectSpy).toHaveBeenCalledTimes(2);
    await manager.applyServerRoutes("host-pin", [
      { kind: "lan", wsUrl: lanUrl, label: "LAN Direct" },
      { kind: "tailscale", wsUrl: tsUrl, label: "Tailscale" },
    ]);

    // On cellular, redundant `cellular -> cellular` ticks while connected on Tailscale are ignored
    hooks.netListener?.({ connected: true, connectionType: "cellular" });
    expect(reconnectSpy).toHaveBeenCalledTimes(3);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(tsUrl);
    if (tsCandidate) {
      manager.markRouteSucceeded("host-pin", tsCandidate);
    }
    hooks.netListener?.({ connected: true, connectionType: "cellular" });
    expect(reconnectSpy).toHaveBeenCalledTimes(3);

    // Switching back to Wi-Fi clears cooldowns and retries LAN
    hooks.netListener?.({ connected: true, connectionType: "wifi" });
    expect(reconnectSpy).toHaveBeenCalledTimes(4);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(lanUrl);

    // When disconnected, same-type network tick and foreground resume both clear cooldowns and reconnect
    manager.setHostConnected("host-pin", false);
    manager.markRouteFailed("host-pin", lanUrl);
    hooks.netListener?.({ connected: true, connectionType: "wifi" });
    expect(reconnectSpy).toHaveBeenCalledTimes(5);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(lanUrl);

    manager.markRouteFailed("host-pin", lanUrl);
    hooks.appListener?.({ isActive: false });
    hooks.appListener?.({ isActive: true });
    expect(reconnectSpy).toHaveBeenCalledTimes(6);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(lanUrl);

    await manager.stop();
  });

  it("orders remote routes before LAN on cellular, treats local_lan preference as including mDNS, and reports LAN-only hosts accurately", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    await seedPairedHost(
      vault,
      "host-lan-only",
      [{ kind: "lan", wsUrl: "ws://192.168.1.42:43121/ws", label: "LAN Direct" }],
      bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
    );

    const hooks: { mDnsCallback: ((event: ZeroconfServiceEvent) => void) | null } = {
      mDnsCallback: null,
    };
    const manager = new RouteManager({
      vault,
      zeroconf: {
        async watch(_opts, cb) {
          hooks.mDnsCallback = cb;
        },
        async unwatch() {},
      },
      network: {
        async getStatus() {
          return { connected: true, connectionType: "cellular" };
        },
        addListener: () => ({ remove() {} }),
      },
      app: {
        addListener: () => ({ remove() {} }),
      },
    });
    await manager.start();
    expect(manager.getNetworkConnectionType()).toBe("cellular");
    expect(manager.hasNonLanFallbackForActiveTarget()).toBe(false);

    hooks.mDnsCallback?.({
      action: "resolved",
      service: {
        name: "anyprojects-host-cell",
        port: 43121,
        ipv4Addresses: ["192.168.1.77"],
        txtRecord: { hostId: "host-cell", v: "1" },
      },
    });

    const routes: readonly CompanionRouteEndpoint[] = [
      { kind: "lan", wsUrl: "ws://192.168.1.42:43121/ws", label: "LAN Direct" },
      { kind: "tailscale", wsUrl: "wss://mac.tail1234.ts.net:8443/ws", label: "Tailscale" },
      { kind: "cloudflared", wsUrl: "wss://mac.trycloudflare.com/ws", label: "Cloudflare" },
    ];
    expect(
      manager.getOrderedCandidatesForRoutes("host-cell", routes, "auto").map((c) => c.transport),
    ).toEqual(["tailscale", "cloudflare", "local_mdns", "local_lan"]);

    // Explicit `local_lan` preference still promotes mDNS + LAN even on cellular
    expect(
      manager
        .getOrderedCandidatesForRoutes("host-cell", routes, "local_lan")
        .map((c) => c.transport),
    ).toEqual(["local_mdns", "local_lan", "tailscale", "cloudflare"]);

    await manager.stop();
  });

  it("suppresses mDNS reconnect storms for recently failed URLs and explicit remote preferences", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const mdnsUrl = "ws://192.168.1.77:43121/ws";
    const tsUrl = "wss://mac.tail1234.ts.net:8443/ws";
    await seedPairedHost(
      vault,
      "host-mdns",
      [{ kind: "tailscale", wsUrl: tsUrl, label: "Tailscale" }],
      bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
    );
    const hooks: { mDnsCallback: ((event: ZeroconfServiceEvent) => void) | null } = {
      mDnsCallback: null,
    };
    const reconnectSpy = vi.fn();
    let nowMs = 50_000;
    const manager = new RouteManager({
      vault,
      zeroconf: {
        async watch(_opts, cb) {
          hooks.mDnsCallback = cb;
        },
        async unwatch() {},
      },
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: () => ({ remove() {} }),
      },
      app: { addListener: () => ({ remove() {} }) },
      onReconnectNeeded: reconnectSpy,
      now: () => nowMs,
    });
    await manager.start();

    const announce = () =>
      hooks.mDnsCallback?.({
        action: "resolved",
        service: {
          name: "anyprojects-host-mdns",
          port: 43121,
          ipv4Addresses: ["192.168.1.77"],
          txtRecord: { hostId: "host-mdns", v: "1" },
        },
      });

    announce();
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // Recent failure on the same mDNS URL is ignored when re-announced (<60s)
    manager.markRouteFailed("host-mdns", mdnsUrl);
    const tsCandidate = manager.selectBestRouteForActiveTarget();
    expect(tsCandidate?.wsUrl).toBe(tsUrl);
    if (tsCandidate) manager.markRouteSucceeded("host-mdns", tsCandidate);
    manager.setHostConnected("host-mdns", true);
    nowMs += 20_000;
    announce();
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // Once stale (>=60s), explicit `tailscale` preference still prevents interrupting Tailscale
    await vault.updateHostSettings("host-mdns", { preferredTransport: "tailscale" });
    nowMs += 50_000;
    announce();
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // Under `auto`, a stale failure re-announcement promotes back to mDNS
    await vault.updateHostSettings("host-mdns", { preferredTransport: "auto" });
    manager.markRouteFailed("host-mdns", mdnsUrl);
    nowMs += 65_000;
    announce();
    expect(reconnectSpy).toHaveBeenCalledTimes(2);
    expect(manager.selectBestRouteForActiveTarget()?.wsUrl).toBe(mdnsUrl);

    await manager.stop();
  });
});
