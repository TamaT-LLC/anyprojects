import type { E2eeServerAuthOkPayload, MobilePairingTicketQrPayload } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createE2eeSocketFactory } from "../src/e2ee-transport.js";
import { type DeviceKeyStore, DeviceKeyStoreError, HostVault } from "../src/host-vault.js";
import {
  createInMemorySecureStorageFallback,
  type SecureStoragePluginLike,
} from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

function createSpyKeyStore(): {
  readonly store: DeviceKeyStore;
  readonly map: Map<string, CryptoKeyPair>;
} {
  const map = new Map<string, CryptoKeyPair>();
  return {
    map,
    store: {
      async put(id, kp) {
        map.set(id, kp);
      },
      async get(id) {
        return map.get(id) ?? null;
      },
      async delete(id) {
        map.delete(id);
      },
    },
  };
}

describe("host-vault", () => {
  const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

  afterEach(() => {
    if (originalLocalStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
    }
  });

  it("persists paired hosts ONLY in SecureStorage + DeviceKeyStore (never localStorage) and stores zero conversation/code data", async () => {
    const writtenLocalStorageKeys: string[] = [];
    (globalThis as { localStorage?: Storage }).localStorage = {
      getItem: () => null,
      setItem: (k: string) => {
        writtenLocalStorageKeys.push(k);
      },
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };

    const backingStorage = new Map<string, string>();
    const secureStorage: SecureStoragePluginLike = {
      async get({ key }) {
        return { value: backingStorage.get(key) ?? null };
      },
      async set({ key, value }) {
        backingStorage.set(key, value);
      },
      async remove({ key }) {
        backingStorage.delete(key);
      },
      async keys() {
        return { value: [...backingStorage.keys()] };
      },
    };
    const keyStoreSpy = createSpyKeyStore();

    const vault = new HostVault({
      secureStorage,
      keyStore: keyStoreSpy.store,
      platform: "ios",
    });

    const qrPayload: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: "host_01",
      hostName: "Work MacBook",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "tkt_01",
      ticketSecret: "sec_01",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone 16 Pro",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    };

    const pending = await vault.beginPairing(qrPayload);
    expect(pending.identity.keyPair.privateKey.extractable).toBe(false);
    // Pending ticket must remain memory-only before auth.ok
    expect(backingStorage.size).toBe(0);

    const authOk: E2eeServerAuthOkPayload = {
      t: "e2ee.auth.ok",
      hostId: "host_01",
      hostName: "Work MacBook",
      deviceId: "dev_01",
      deviceName: "iPhone 16 Pro",
      scope: "supervisor",
      publicKeyFingerprint: "aa".repeat(32),
      routeHintKeyHex: "bb".repeat(32),
      routes: qrPayload.routes,
    };

    const committed = await vault.completePairing(pending, authOk);
    expect(committed.hostId).toBe("host_01");
    expect(vault.getPendingPairing()).toBeNull();
    expect(writtenLocalStorageKeys).toEqual([]);
    expect(keyStoreSpy.map.size).toBe(1);

    // Reload from SecureStorage + DeviceKeyStore into a fresh HostVault instance
    const reloaded = new HostVault({
      secureStorage,
      keyStore: keyStoreSpy.store,
      platform: "ios",
    });
    await reloaded.load();
    expect(reloaded.getActiveHostId()).toBe("host_01");
    expect(reloaded.getActiveHost()?.routeHintKeyHex).toBe("bb".repeat(32));
    expect(reloaded.getDeviceKeyPair("host_01")?.privateKey.extractable).toBe(false);

    // Summaries exposed to Web UI bridge must never leak routeHintKeyHex or private keys
    const summaries = reloaded.toHostSummaries();
    expect(summaries).toHaveLength(1);
    expect(JSON.stringify(summaries)).not.toContain("bb".repeat(32));

    // Zero conversation/code/diff fields persisted in SecureStorage
    const allStoredJson = [...backingStorage.values()].join("\n");
    expect(allStoredJson).not.toContain("messages");
    expect(allStoredJson).not.toContain("diff");
    expect(allStoredJson).not.toContain("timeline");
    expect(allStoredJson).not.toContain("sec_01");
  });

  it("auto-purges host credentials, routeHintKey, and CryptoKeyPair on 4403 remote revocation", async () => {
    const identity = await createTestHostIdentity("host_revoked");
    const secureStorage = createInMemorySecureStorageFallback();
    const keyStoreSpy = createSpyKeyStore();
    const vault = new HostVault({
      secureStorage,
      keyStore: keyStoreSpy.store,
      platform: "android",
    });

    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_r",
      expectedTicketSecret: "sec_r",
    });

    const factory = createE2eeSocketFactory({
      createRawSocket: server.createRawSocket,
      getSessionTarget: () => vault.buildSessionTarget("wss://mac.ts.net/ws"),
      onAuthOk: (authOk, target) => {
        const pending = vault.getPendingPairing();
        if (target.auth.kind === "pair" && pending) {
          void vault.completePairing(pending, authOk);
        }
      },
      onRemoteRevoked: (hostId) => {
        void vault.purgeHost(hostId);
      },
    });

    await vault.beginPairing({
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "tkt_r",
      ticketSecret: "sec_r",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "Pixel 9",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    });

    const sock = factory("wss://mac.ts.net/ws");
    await vi.waitFor(() => {
      expect(vault.getActiveHost()?.deviceId).toBe("dev_test_01");
    });
    expect(keyStoreSpy.map.size).toBe(1);
    expect((await secureStorage.keys?.())?.value.length).toBeGreaterThan(0);

    // Server revokes device with 4403
    let closeCode = 0;
    sock.onclose = (ev: CloseEvent) => {
      closeCode = ev.code;
    };
    server.sessions[0]?.closeFromServer(4403, "device revoked");
    await vi.waitFor(() => {
      expect(vault.getActiveHost()).toBeNull();
    });

    expect(closeCode).toBe(4403);
    expect(vault.listHosts()).toHaveLength(0);
    expect(keyStoreSpy.map.size).toBe(0);
    const remainingKeys = (await secureStorage.keys?.())?.value ?? [];
    for (const k of remainingKeys) {
      const val = await secureStorage.get({ key: k });
      expect(val.value ?? "").not.toContain("host_revoked");
    }
  });

  it("persists empty routes verbatim, preserves index on transient keyStore errors, and fails closed when biometrics are enabled", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const backingKeys = new Map<string, CryptoKeyPair>();
    let failGet = false;
    let failDelete = false;
    const keyStore: DeviceKeyStore = {
      async put(id, kp) {
        backingKeys.set(id, kp);
      },
      async get(id) {
        if (failGet) {
          throw new DeviceKeyStoreError("Transient read error");
        }
        return backingKeys.get(id) ?? null;
      },
      async delete(id) {
        if (failDelete) {
          throw new DeviceKeyStoreError("Transient delete error");
        }
        backingKeys.delete(id);
      },
    };

    const vault = new HostVault({ secureStorage, keyStore, platform: "ios" });
    const pending1 = await vault.beginPairing({
      v: 1,
      hostId: "host_edge",
      hostName: "Edge Mac",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t1",
      ticketSecret: "s1",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [{ kind: "lan", wsUrl: "ws://192.168.1.10:39810/ws", label: "LAN" }],
    });
    // Empty routes from server must NOT fall back to QR routes
    const committed1 = await vault.completePairing(pending1, {
      t: "e2ee.auth.ok",
      hostId: "host_edge",
      hostName: "Edge Mac",
      deviceId: "dev_edge",
      deviceName: "iPhone",
      scope: "full",
      publicKeyFingerprint: "aa".repeat(32),
      routeHintKeyHex: "bb".repeat(32),
      routes: [],
    });
    expect(committed1.routes).toEqual([]);

    // Re-pairing with same deviceId generates a distinct keyHandleId & retains key until deleted
    failDelete = true;
    const pending2 = await vault.beginPairing({
      v: 1,
      hostId: "host_edge",
      hostName: "Edge Mac",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t2",
      ticketSecret: "s2",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    const committed2 = await vault.completePairing(pending2, {
      t: "e2ee.auth.ok",
      hostId: "host_edge",
      hostName: "Edge Mac",
      deviceId: "dev_edge",
      deviceName: "iPhone",
      scope: "full",
      publicKeyFingerprint: "aa".repeat(32),
      routeHintKeyHex: "bb".repeat(32),
      routes: [],
    });
    expect(committed2.keyHandleId).not.toBe(committed1.keyHandleId);
    expect(backingKeys.has(committed1.keyHandleId)).toBe(true);

    // Transient keyStore read error during load() must not drop host_edge from index
    failDelete = false;
    failGet = true;
    const transientReload = new HostVault({ secureStorage, keyStore, platform: "ios" });
    await transientReload.load();
    expect(transientReload.listHosts()).toHaveLength(0);
    // Pending old key handle delete should have been flushed during load()
    expect(backingKeys.has(committed1.keyHandleId)).toBe(false);
    expect(backingKeys.has(committed2.keyHandleId)).toBe(true);

    // Once DB recovers, reload restores the preserved host!
    failGet = false;
    const recoveredReload = new HostVault({ secureStorage, keyStore, platform: "ios" });
    await recoveredReload.load();
    expect(recoveredReload.getHost("host_edge")?.keyHandleId).toBe(committed2.keyHandleId);

    // Biometrics enabled without biometrics plugin must fail closed on buildSessionTarget()
    await recoveredReload.updateHostSettings("host_edge", { biometricsEnabled: true });
    await expect(recoveredReload.buildSessionTarget()).rejects.toThrow(/Biometric/i);

    // Purge while pairing must not resurrect host
    const pending3 = await recoveredReload.beginPairing({
      v: 1,
      hostId: "host_edge",
      hostName: "Edge Mac",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t3",
      ticketSecret: "s3",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    const purgePromise = recoveredReload.purgeHost("host_edge");
    await expect(
      recoveredReload.completePairing(pending3, {
        t: "e2ee.auth.ok",
        hostId: "host_edge",
        hostName: "Edge Mac",
        deviceId: "dev_edge_3",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "aa".repeat(32),
        routeHintKeyHex: "bb".repeat(32),
        routes: [],
      }),
    ).rejects.toThrow(/purged/i);
    await purgePromise;
    expect(recoveredReload.getHost("host_edge")).toBeNull();
  });
});
