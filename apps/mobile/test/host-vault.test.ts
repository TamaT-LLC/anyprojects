import type { E2eeServerAuthOkPayload, MobilePairingTicketQrPayload } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createE2eeSocketFactory } from "../src/e2ee-transport.js";
import {
  createIndexedDbDeviceKeyStore,
  DEFAULT_BIOMETRIC_GRACE_MS,
  type DeviceKeyStore,
  DeviceKeyStoreError,
  HostKeyCleanupError,
  HostVault,
} from "../src/host-vault.js";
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

    // Raw 4403 without authenticated e2ee.revoked preserves credentials
    let closeCode = 0;
    sock.onclose = (ev: CloseEvent) => {
      closeCode = ev.code;
    };
    await server.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "e2ee.revoked",
        hostId: identity.hostId,
        deviceId: "dev_test_01",
        reason: "device revoked",
      }),
    );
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

    // Enabling biometrics without a biometrics plugin must fail closed so users cannot lock themselves out
    await expect(
      recoveredReload.updateHostSettings("host_edge", { biometricsEnabled: true }),
    ).rejects.toThrow(/Biometric/i);
    expect(recoveredReload.getHost("host_edge")?.biometricsEnabled).toBe(false);

    // Enabling biometrics requires fresh verification when biometrics are available; once enabled,
    // reloading on an instance without biometrics must still fail closed on buildSessionTarget().
    const bioVerifySpy = vi.fn(async () => {});
    const bioCapableReload = new HostVault({
      secureStorage,
      keyStore,
      platform: "ios",
      biometrics: {
        isAvailable: async () => ({ isAvailable: true }),
        verifyIdentity: bioVerifySpy,
      },
    });
    await bioCapableReload.load();
    await bioCapableReload.updateHostSettings("host_edge", { biometricsEnabled: true });
    expect(bioVerifySpy).toHaveBeenCalledTimes(1);

    // Concurrent normal unlock prompt MUST NOT be reused by a security-setting change (bypassGrace: true):
    // disabling biometrics while an unlock is in flight waits for unlock to settle and triggers its own prompt.
    let releaseUnlockBio!: () => void;
    let bioSeq = 0;
    const promptReasons: string[] = [];
    const raceBioVault = new HostVault({
      secureStorage,
      keyStore,
      platform: "ios",
      biometrics: {
        isAvailable: async () => ({ isAvailable: true }),
        verifyIdentity: async ({ reason }) => {
          bioSeq += 1;
          promptReasons.push(reason);
          if (bioSeq === 1) {
            await new Promise<void>((resolve) => {
              releaseUnlockBio = resolve;
            });
            return;
          }
          throw new Error("User denied disabling biometric lock");
        },
      },
    });
    await raceBioVault.load();
    const unlockP = raceBioVault.verifyBiometricsIfAvailable("Unlock host_edge", "host_edge");
    await vi.waitFor(() => expect(releaseUnlockBio).toBeTypeOf("function"));
    const disableP = raceBioVault.updateHostSettings("host_edge", { biometricsEnabled: false });
    releaseUnlockBio();
    await expect(unlockP).resolves.toBe(true);
    await expect(disableP).rejects.toThrow(/User denied disabling biometric lock/);
    expect(promptReasons).toHaveLength(2);
    expect(promptReasons[0]).toContain("Unlock");
    expect(promptReasons[1]).toContain("Disable biometric lock");
    expect(raceBioVault.getHost("host_edge")?.biometricsEnabled).toBe(true);

    await recoveredReload.load();
    // recordResumeAuthOk preserves the proven-working connectedRoute if host temporarily omits it during startup
    const resumed = await recoveredReload.recordResumeAuthOk(
      {
        t: "e2ee.auth.ok",
        hostId: "host_edge",
        hostName: "Edge Mac",
        deviceId: "dev_edge",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "aa".repeat(32),
        routes: [{ kind: "lan", wsUrl: "ws://192.168.1.50:43121/ws", label: "LAN Direct" }],
      },
      { kind: "tailscale", wsUrl: "wss://edge.tail.ts.net:8443/ws", label: "Tailscale" },
    );
    expect(resumed?.routes.map((r) => r.wsUrl)).toEqual([
      "ws://192.168.1.50:43121/ws",
      "wss://edge.tail.ts.net:8443/ws",
    ]);
    expect(recoveredReload.getHost("host_edge")?.biometricsEnabled).toBe(true);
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

  it("preserves unloaded host IDs in index on transient load error, rolls back on index persist failure, and retains key handle for purgeHost retries", async () => {
    const rawMap = new Map<string, string>();
    let failHostARead = false;
    let failIndexWrite = false;
    let failPendingListStorage = false;
    const flakyStorage = {
      async get({ key }: { readonly key: string }) {
        if (failHostARead && key === "anyprojects.mobile.vault.host.host_a") {
          throw new Error("Keychain locked");
        }
        if (failPendingListStorage && key === "anyprojects.mobile.vault.pendingKeyDeletes") {
          throw new Error("Keychain busy");
        }
        return { value: rawMap.get(key) ?? null };
      },
      async set({ key, value }: { readonly key: string; readonly value: string }) {
        if (failIndexWrite && key === "anyprojects.mobile.vault.index") {
          throw new Error("Index write I/O error");
        }
        if (failPendingListStorage && key === "anyprojects.mobile.vault.pendingKeyDeletes") {
          throw new Error("Keychain busy");
        }
        rawMap.set(key, value);
      },
      async remove({ key }: { readonly key: string }) {
        rawMap.delete(key);
      },
      async keys() {
        return { value: [...rawMap.keys()] };
      },
    };
    const keyMap = new Map<string, CryptoKeyPair>();
    let failKeyDelete = false;
    const keyStore = {
      async put(id: string, pair: CryptoKeyPair) {
        keyMap.set(id, pair);
      },
      async get(id: string) {
        return keyMap.get(id) ?? null;
      },
      async delete(id: string) {
        if (failKeyDelete) {
          throw new Error("Key delete failed");
        }
        keyMap.delete(id);
      },
    };

    const vault1 = new HostVault({ secureStorage: flakyStorage, keyStore, platform: "ios" });
    const seedHost = async (hostId: string) => {
      const p = await vault1.beginPairing({
        v: 1,
        hostId,
        hostName: hostId,
        hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
        ticketId: `t_${hostId}`,
        ticketSecret: `s_${hostId}`,
        expiresAt: Date.now() + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [],
      });
      await vault1.completePairing(p, {
        t: "e2ee.auth.ok",
        hostId,
        hostName: hostId,
        deviceId: `dev_${hostId}`,
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "aa".repeat(32),
        routeHintKeyHex: "bb".repeat(32),
        routes: [],
      });
    };
    await seedHost("host_a");
    await seedHost("host_b");

    // 1. Transient load error on host_a -> subsequent selectHost("host_b") keeps host_a in index
    failHostARead = true;
    const vault2 = new HostVault({ secureStorage: flakyStorage, keyStore, platform: "ios" });
    await vault2.load();
    expect(vault2.listHosts().map((h) => h.hostId)).toEqual(["host_b"]);
    await vault2.selectHost("host_b");
    failHostARead = false;
    const vault3 = new HostVault({ secureStorage: flakyStorage, keyStore, platform: "ios" });
    await vault3.load();
    expect(
      vault3
        .listHosts()
        .map((h) => h.hostId)
        .sort(),
    ).toEqual(["host_a", "host_b"]);

    // 2. Index persist failure in completePairing rolls back host/key/meta and leaves activeHostId intact
    const pC = await vault3.beginPairing({
      v: 1,
      hostId: "host_c",
      hostName: "host_c",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_c",
      ticketSecret: "s_c",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    failIndexWrite = true;
    await expect(
      vault3.completePairing(pC, {
        t: "e2ee.auth.ok",
        hostId: "host_c",
        hostName: "host_c",
        deviceId: "dev_c",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "aa".repeat(32),
        routeHintKeyHex: "bb".repeat(32),
        routes: [],
      }),
    ).rejects.toThrow(/Index write/);
    failIndexWrite = false;
    expect(vault3.getHost("host_c")).toBeNull();
    expect(vault3.getActiveHostId()).toBe("host_b");

    // 3. purgeHost failure when both keyStore.delete and pendingKeyDeletes storage fail keeps handle for retry
    const hostA = vault3.getHost("host_a");
    if (!hostA) {
      throw new Error("Expected host_a");
    }
    const handleA = hostA.keyHandleId;
    failKeyDelete = true;
    failPendingListStorage = true;
    await expect(vault3.purgeHost("host_a")).rejects.toBeInstanceOf(HostKeyCleanupError);
    expect(vault3.getHost("host_a")).toBeNull();
    expect(keyMap.has(handleA)).toBe(true);
    // Re-pairing host_a and purging with another failing key delete retains markers for BOTH keys.
    const pA2 = await vault3.beginPairing({
      v: 1,
      hostId: "host_a",
      hostName: "host_a",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_host_a_2",
      ticketSecret: "s_host_a_2",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await vault3.completePairing(pA2, {
      t: "e2ee.auth.ok",
      hostId: "host_a",
      hostName: "host_a",
      deviceId: "dev_host_a_2",
      deviceName: "iPhone",
      scope: "full",
      publicKeyFingerprint: "aa".repeat(32),
      routeHintKeyHex: "bb".repeat(32),
      routes: [],
    });
    const handleA2 = vault3.getHost("host_a")?.keyHandleId;
    if (!handleA2) {
      throw new Error("Expected re-paired handleA2");
    }
    await expect(vault3.purgeHost("host_a")).rejects.toBeInstanceOf(HostKeyCleanupError);
    expect(keyMap.has(handleA)).toBe(true);
    expect(keyMap.has(handleA2)).toBe(true);
    failPendingListStorage = false;
    const reloadedAfterKeyFail = new HostVault({
      secureStorage: flakyStorage,
      keyStore,
      platform: "ios",
    });
    await reloadedAfterKeyFail.load();
    expect(reloadedAfterKeyFail.getHost("host_a")).toBeNull();
    expect(keyMap.has(handleA)).toBe(true);
    expect(keyMap.has(handleA2)).toBe(true);
    failKeyDelete = false;
    // Simulates an app restart once the keyStore recovers: load() deletes both keys from their markers.
    const reloadedAfterKeyRecovery = new HostVault({
      secureStorage: flakyStorage,
      keyStore,
      platform: "ios",
    });
    await reloadedAfterKeyRecovery.load();
    expect(reloadedAfterKeyRecovery.getHost("host_a")).toBeNull();
    expect(keyMap.has(handleA)).toBe(false);
    expect(keyMap.has(handleA2)).toBe(false);

    // 4. Purging unrelated host_d while pairing host_e still activates host_e, and racing selectHost keeps both in index
    await seedHost("host_d");
    const pE = await vault3.beginPairing({
      v: 1,
      hostId: "host_e",
      hostName: "host_e",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_e",
      ticketSecret: "s_e",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await vault3.purgeHost("host_d");
    await vault3.completePairing(pE, {
      t: "e2ee.auth.ok",
      hostId: "host_e",
      hostName: "host_e",
      deviceId: "dev_e",
      deviceName: "iPhone",
      scope: "full",
      publicKeyFingerprint: "aa".repeat(32),
      routeHintKeyHex: "bb".repeat(32),
      routes: [],
    });
    expect(vault3.getActiveHostId()).toBe("host_e");

    const pF = await vault3.beginPairing({
      v: 1,
      hostId: "host_f",
      hostName: "host_f",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_f",
      ticketSecret: "s_f",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await Promise.all([
      vault3.completePairing(pF, {
        t: "e2ee.auth.ok",
        hostId: "host_f",
        hostName: "host_f",
        deviceId: "dev_f",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "aa".repeat(32),
        routeHintKeyHex: "bb".repeat(32),
        routes: [],
      }),
      vault3.selectHost("host_b"),
    ]);
    expect(vault3.getActiveHostId()).toBe("host_b");
    const vault4 = new HostVault({ secureStorage: flakyStorage, keyStore, platform: "ios" });
    await vault4.load();
    expect(vault4.getActiveHostId()).toBe("host_b");
    expect(
      vault4
        .listHosts()
        .map((h) => h.hostId)
        .sort(),
    ).toEqual(["host_b", "host_e", "host_f"]);

    // 5. Concurrent beginPairing keeps only the latest caller as pendingPairing
    const pRaceA = vault4.beginPairing({
      v: 1,
      hostId: "host_race_a",
      hostName: "Race A",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_ra",
      ticketSecret: "s_ra",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    const pRaceB = vault4.beginPairing({
      v: 1,
      hostId: "host_race_b",
      hostName: "Race B",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_rb",
      ticketSecret: "s_rb",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await Promise.all([pRaceA, pRaceB]);
    expect(vault4.getPendingPairing()?.qrPayload.hostId).toBe("host_race_b");

    // 6a. Unloaded host pre-read failure aborts re-pairing cleanly without overwriting stored data
    const origGet = flakyStorage.get.bind(flakyStorage);
    const unloadedVault = new HostVault({ secureStorage: flakyStorage, keyStore, platform: "ios" });
    failHostARead = true;
    rawMap.set(
      "anyprojects.mobile.vault.index",
      JSON.stringify({ hostIds: ["host_a", "host_b"], activeHostId: "host_b" }),
    );
    const origPairA = await generateDeviceSigningKeyPairForTest();
    keyMap.set("kh_orig_a", origPairA);
    rawMap.set(
      "anyprojects.mobile.vault.host.host_a",
      JSON.stringify({
        hostId: "host_a",
        hostName: "Orig A",
        hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
        hostKeyFingerprint: "aa".repeat(32),
        deviceId: "dev_orig_a",
        deviceName: "iPhone",
        scope: "full",
        routeHintKeyHex: "bb".repeat(32),
        routes: [],
        preferredTransport: "auto",
        pushSettings: {
          enabled: true,
          permissions: true,
          taskCompleted: true,
          errors: true,
          privacyMode: "summary",
          filter: {
            untrustedApproval: true,
            permissionRequested: true,
            workerFinished: true,
            workerFailed: true,
            quotaFailover: true,
            reminderTriggered: true,
            conflictDetected: true,
          },
          quietHoursEnabled: false,
        },
        keyHandleId: "kh_orig_a",
        pairedAt: 1000,
      }),
    );
    rawMap.set(
      "anyprojects.mobile.vault.keymeta.host_a",
      JSON.stringify({
        keyHandleId: "kh_orig_a",
        hostId: "host_a",
        publicKeySpkiBase64Url: "orig-spki",
        publicKeyFingerprintHex: "aa".repeat(32),
        biometricProtected: false,
        createdAt: 1000,
      }),
    );
    await unloadedVault.load();
    const pReloadA = await unloadedVault.beginPairing({
      v: 1,
      hostId: "host_a",
      hostName: "New A",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_re_a",
      ticketSecret: "s_re_a",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await expect(
      unloadedVault.completePairing(pReloadA, {
        t: "e2ee.auth.ok",
        hostId: "host_a",
        hostName: "New A",
        deviceId: "dev_new_a",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "cc".repeat(32),
        routeHintKeyHex: "dd".repeat(32),
        routes: [],
      }),
    ).rejects.toThrow(/Keychain locked/);
    expect(JSON.parse(rawMap.get("anyprojects.mobile.vault.host.host_a") ?? "{}").deviceId).toBe(
      "dev_orig_a",
    );

    // 6b. Unloaded host backup restores old host + keymeta verbatim when post-write index commit fails
    failHostARead = false;
    failIndexWrite = true;
    const pReloadA2 = await unloadedVault.beginPairing({
      v: 1,
      hostId: "host_a",
      hostName: "New A",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_re_a_2",
      ticketSecret: "s_re_a_2",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await expect(
      unloadedVault.completePairing(pReloadA2, {
        t: "e2ee.auth.ok",
        hostId: "host_a",
        hostName: "New A",
        deviceId: "dev_new_a_2",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "cc".repeat(32),
        routeHintKeyHex: "dd".repeat(32),
        routes: [],
      }),
    ).rejects.toThrow(/Index write/);
    failIndexWrite = false;
    expect(JSON.parse(rawMap.get("anyprojects.mobile.vault.host.host_a") ?? "{}").deviceId).toBe(
      "dev_orig_a",
    );
    expect(
      JSON.parse(rawMap.get("anyprojects.mobile.vault.keymeta.host_a") ?? "{}").keyHandleId,
    ).toBe("kh_orig_a");
    const verifyRestoredOldKey = new HostVault({
      secureStorage: flakyStorage,
      keyStore,
      platform: "ios",
    });
    await verifyRestoredOldKey.load();
    expect(verifyRestoredOldKey.getHost("host_a")?.deviceId).toBe("dev_orig_a");
    expect(verifyRestoredOldKey.getDeviceKeyPair("host_a")).toBe(origPairA);

    // 7. purgeHost failure at index commit keeps host + keys usable
    failIndexWrite = true;
    await expect(verifyRestoredOldKey.purgeHost("host_a")).rejects.toThrow(/Index write/);
    failIndexWrite = false;
    expect(verifyRestoredOldKey.getHost("host_a")?.deviceId).toBe("dev_orig_a");
    expect(verifyRestoredOldKey.getDeviceKeyPair("host_a")).toBe(origPairA);

    flakyStorage.get = origGet;
  });

  it("preserves stored hosts and keys when vault index JSON is corrupted while still flushing purged markers", async () => {
    const rawMap = new Map<string, string>();
    const secureStorage: SecureStoragePluginLike = {
      async get({ key }) {
        return { value: rawMap.get(key) ?? null };
      },
      async set({ key, value }) {
        rawMap.set(key, value);
      },
      async remove({ key }) {
        rawMap.delete(key);
      },
      async keys() {
        return { value: [...rawMap.keys()] };
      },
    };
    const { store: keyStore, map: keyMap } = createSpyKeyStore();
    const origPair = await generateDeviceSigningKeyPairForTest();
    const stalePair = await generateDeviceSigningKeyPairForTest();
    keyMap.set("kh_keep", origPair);
    keyMap.set("kh_tombstone", stalePair);

    rawMap.set("anyprojects.mobile.vault.index", "{corrupt-json");
    rawMap.set(
      "anyprojects.mobile.vault.host.host_keep",
      JSON.stringify({
        hostId: "host_keep",
        hostName: "Mac",
        deviceId: "dev_keep",
        deviceName: "iPhone",
        keyHandleId: "kh_keep",
        scope: "full",
        hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
        hostKeyFingerprint: "aa".repeat(32),
        routeHintKeyHex: "bb".repeat(32),
        routes: [],
        pairedAt: 1_700_000_000_000,
      }),
    );
    rawMap.set(
      "anyprojects.mobile.vault.keymeta.host_keep",
      JSON.stringify({ keyHandleId: "kh_keep" }),
    );
    rawMap.set(
      "anyprojects.mobile.vault.host.host_old",
      JSON.stringify({
        hostId: "host_old",
        hostName: "OldMac",
        deviceId: "dev_old",
        deviceName: "iPhone",
        keyHandleId: "kh_tombstone",
        scope: "full",
        hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
        hostKeyFingerprint: "11".repeat(32),
        routeHintKeyHex: "22".repeat(32),
        routes: [],
        pairedAt: 1_700_000_000_000,
      }),
    );
    rawMap.set("anyprojects.mobile.vault.purgedKey.kh_tombstone", "host_old");
    // A pending old-key tombstone under host_keep must NOT block host_keep (active key kh_keep)
    rawMap.set("anyprojects.mobile.vault.purgedKey.kh_old_keep", "host_keep");
    keyMap.set("kh_old_keep", stalePair);
    // A host whose current keyHandleId is still in pendingKeyDeletes must NOT be resurrected
    const pendingDeletePair = await generateDeviceSigningKeyPairForTest();
    keyMap.set("kh_pending_del", pendingDeletePair);
    rawMap.set(
      "anyprojects.mobile.vault.host.host_pending",
      JSON.stringify({
        hostId: "host_pending",
        hostName: "PendingOld",
        deviceId: "dev_pending",
        deviceName: "iPhone",
        keyHandleId: "kh_pending_del",
        scope: "full",
        hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
        hostKeyFingerprint: "33".repeat(32),
        routeHintKeyHex: "44".repeat(32),
        routes: [],
        pairedAt: 1_700_000_000_000,
      }),
    );
    rawMap.set("anyprojects.mobile.vault.pendingKeyDeletes", JSON.stringify(["kh_pending_del"]));

    const origDelete = keyStore.delete.bind(keyStore);
    const deleteSpy = vi.fn(async (id: string) => {
      if (id === "kh_pending_del") {
        throw new DeviceKeyStoreError("Simulated transient keystore failure");
      }
      await origDelete(id);
    });
    const vault = new HostVault({
      secureStorage,
      keyStore: { ...keyStore, delete: deleteSpy },
      platform: "ios",
    });
    await vault.load();

    // Recoverable corrupt index: stored host_keep is restored despite stale kh_old_keep tombstone,
    // and repaired index retains it across subsequent pairings.
    expect(vault.getHost("host_keep")?.deviceId).toBe("dev_keep");
    expect(rawMap.has("anyprojects.mobile.vault.host.host_keep")).toBe(true);
    expect(rawMap.has("anyprojects.mobile.vault.keymeta.host_keep")).toBe(true);
    expect(keyMap.get("kh_keep")).toBe(origPair);

    // Explicit purgedKey & pendingKeyDeletes tombstones must NOT be resurrected during recovery.
    expect(vault.getHost("host_old")).toBeNull();
    expect(vault.getHost("host_pending")).toBeNull();
    expect(keyMap.has("kh_tombstone")).toBe(false);
    expect(keyMap.has("kh_old_keep")).toBe(false);
    expect(rawMap.has("anyprojects.mobile.vault.purgedKey.kh_tombstone")).toBe(false);
    expect(rawMap.has("anyprojects.mobile.vault.purgedKey.kh_old_keep")).toBe(false);

    // Pairing another host after recovery preserves host_keep across subsequent reloads.
    const nextPending = await vault.beginPairing({
      v: 1,
      hostId: "host_second",
      hostName: "Linux",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_second",
      ticketSecret: "s_second",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await vault.completePairing(nextPending, {
      t: "e2ee.auth.ok",
      hostId: "host_second",
      hostName: "Linux",
      deviceId: "dev_second",
      deviceName: "iPhone",
      scope: "full",
      publicKeyFingerprint: "cc".repeat(32),
      routeHintKeyHex: "dd".repeat(32),
      routes: [],
    });
    const reloaded = new HostVault({ secureStorage, keyStore, platform: "ios" });
    await reloaded.load();
    expect(reloaded.getHost("host_keep")?.deviceId).toBe("dev_keep");
    expect(reloaded.getHost("host_second")?.deviceId).toBe("dev_second");

    // Unrecoverable corrupt index (keys() unavailable): refuses index overwrite AND preserves
    // existing host/keymeta even when re-pairing the same hostId.
    const noKeysStorage: SecureStoragePluginLike = {
      async get({ key }) {
        return { value: rawMap.get(key) ?? null };
      },
      async set({ key, value }) {
        rawMap.set(key, value);
      },
      async remove({ key }) {
        rawMap.delete(key);
      },
    };
    const origHostKeepRaw = rawMap.get("anyprojects.mobile.vault.host.host_keep");
    const origKeyMetaKeepRaw = rawMap.get("anyprojects.mobile.vault.keymeta.host_keep");
    rawMap.set("anyprojects.mobile.vault.index", "{corrupt-unrecoverable");
    const lockedVault = new HostVault({
      secureStorage: noKeysStorage,
      keyStore,
      platform: "ios",
    });
    // Start a pending pairing before load() observes the corrupted index, then verify
    // both beginPairing and completePairing refuse writes once indexTrusted=false.
    const preLockPending = await lockedVault.beginPairing({
      v: 1,
      hostId: "host_keep",
      hostName: "Mac",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_third",
      ticketSecret: "s_third",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await lockedVault.load();
    await expect(
      lockedVault.beginPairing({
        v: 1,
        hostId: "host_keep",
        hostName: "Mac",
        hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
        ticketId: "t_third_2",
        ticketSecret: "s_third_2",
        expiresAt: Date.now() + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [],
      }),
    ).rejects.toThrow(/corrupted or untrusted/);
    await expect(
      lockedVault.completePairing(preLockPending, {
        t: "e2ee.auth.ok",
        hostId: "host_keep",
        hostName: "Mac",
        deviceId: "dev_third",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "ee".repeat(32),
        routeHintKeyHex: "ff".repeat(32),
        routes: [],
      }),
    ).rejects.toThrow(/corrupted or untrusted/);
    expect(rawMap.get("anyprojects.mobile.vault.index")).toBe("{corrupt-unrecoverable");
    expect(rawMap.get("anyprojects.mobile.vault.host.host_keep")).toBe(origHostKeepRaw);
    expect(rawMap.get("anyprojects.mobile.vault.keymeta.host_keep")).toBe(origKeyMetaKeepRaw);
    expect(keyMap.get("kh_keep")).toBe(origPair);

    // Partial read error under corrupt index keeps indexTrusted=false, yet purgeHost must still
    // immediately destroy credentials & remove a loaded host without overwriting vault.index.
    let failSecondRead = true;
    const partialErrorStorage: SecureStoragePluginLike = {
      async get({ key }) {
        if (failSecondRead && key === "anyprojects.mobile.vault.host.host_second") {
          throw new Error("Simulated Keychain lock on host_second");
        }
        return { value: rawMap.get(key) ?? null };
      },
      async set({ key, value }) {
        rawMap.set(key, value);
      },
      async remove({ key }) {
        rawMap.delete(key);
      },
      async keys() {
        return { value: [...rawMap.keys()] };
      },
    };
    rawMap.set("anyprojects.mobile.vault.index", "{corrupt-partial");
    const partialVault = new HostVault({
      secureStorage: partialErrorStorage,
      keyStore,
      platform: "ios",
    });
    await partialVault.load();
    expect(partialVault.getHost("host_keep")?.deviceId).toBe("dev_keep");
    await partialVault.selectHost("host_keep");
    expect(partialVault.getActiveHostId()).toBe("host_keep");
    expect(rawMap.get("anyprojects.mobile.vault.index")).toBe("{corrupt-partial");
    await partialVault.purgeHost("host_keep");
    expect(partialVault.getHost("host_keep")).toBeNull();
    expect(keyMap.has("kh_keep")).toBe(false);
    expect(rawMap.has("anyprojects.mobile.vault.host.host_keep")).toBe(false);
    expect(rawMap.get("anyprojects.mobile.vault.index")).toBe("{corrupt-partial");
    failSecondRead = false;
  });

  it("recovers createIndexedDbDeviceKeyStore cleanly after synchronous indexedDB.open() failure", async () => {
    let openAttempts = 0;
    const saved = new Map<string, CryptoKeyPair>();
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      onversionchange: null as (() => void) | null,
      onclose: null as (() => void) | null,
      close() {},
      transaction() {
        const tx = {
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          error: null as Error | null,
          objectStore() {
            return {
              get(key: string) {
                const req = {
                  result: saved.get(key),
                  onsuccess: null as (() => void) | null,
                  onerror: null as (() => void) | null,
                  error: null as Error | null,
                };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
              put(val: CryptoKeyPair, key: string) {
                saved.set(key, val);
                queueMicrotask(() => tx.oncomplete?.());
              },
              delete(key: string) {
                saved.delete(key);
                queueMicrotask(() => tx.oncomplete?.());
              },
            };
          },
        };
        return tx;
      },
    };
    const closedBlockedDb = vi.fn();
    let triggerLateBlockedSuccess: () => void = () => undefined;
    vi.stubGlobal("indexedDB", {
      open() {
        openAttempts += 1;
        if (openAttempts === 1) {
          throw new Error("IndexedDB quota locked");
        }
        if (openAttempts === 2) {
          const blockedDb = { ...fakeDb, close: closedBlockedDb };
          const req = {
            result: blockedDb,
            onupgradeneeded: null as (() => void) | null,
            onsuccess: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onblocked: null as (() => void) | null,
            error: null as Error | null,
          };
          triggerLateBlockedSuccess = () => req.onsuccess?.();
          queueMicrotask(() => req.onblocked?.());
          return req;
        }
        const req = {
          result: fakeDb,
          onupgradeneeded: null as (() => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
          error: null as Error | null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });
    try {
      const store = createIndexedDbDeviceKeyStore();
      // First attempt throws DeviceKeyStoreError (never TDZ ReferenceError) and does not poison dbPromise
      await expect(store.get("kh_retry")).rejects.toThrow(DeviceKeyStoreError);
      // Second attempt hits onblocked; a late onsuccess on that rejected request must close its DB handle
      await expect(store.get("kh_retry")).rejects.toThrow(/blocked/i);
      triggerLateBlockedSuccess();
      expect(closedBlockedDb).toHaveBeenCalledTimes(1);
      // Subsequent retry succeeds cleanly
      const pair = await generateDeviceSigningKeyPairForTest();
      await store.put("kh_retry", pair);
      expect(await store.get("kh_retry")).toBe(pair);
      expect(openAttempts).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("defaults biometric grace to 5 minutes and slides active unlocks without unlocking locked or expired hosts", async () => {
    expect(DEFAULT_BIOMETRIC_GRACE_MS).toBe(300_000);

    let nowMs = 1_000_000;
    const secureStorage = createInMemorySecureStorageFallback();
    const { store: keyStore } = createSpyKeyStore();
    const verifyIdentity = vi.fn(async () => {});
    const vault = new HostVault({
      secureStorage,
      keyStore,
      now: () => nowMs,
      biometrics: {
        isAvailable: async () => ({ isAvailable: true }),
        verifyIdentity,
      },
    });
    await vault.load();

    const pending = await vault.beginPairing({
      v: 1,
      hostId: "host_bio_grace",
      hostName: "Grace Mac",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_bio",
      ticketSecret: "s_bio",
      expiresAt: nowMs + 60_000,
      suggestedDeviceName: "Android",
      scope: "full",
      routes: [],
    });
    await vault.completePairing(pending, {
      t: "e2ee.auth.ok",
      hostId: "host_bio_grace",
      hostName: "Grace Mac",
      deviceId: "dev_bio",
      deviceName: "Android",
      scope: "full",
      publicKeyFingerprint: "bb".repeat(32),
      routeHintKeyHex: "cc".repeat(32),
      routes: [],
    });
    await vault.updateHostSettings("host_bio_grace", { biometricsEnabled: true });
    expect(verifyIdentity).toHaveBeenCalledTimes(1);

    // Cold/cleared unlock: touching must return false and not unlock the host
    vault.clearBiometricUnlock("host_bio_grace");
    expect(vault.touchBiometricUnlockIfWithinGrace("host_bio_grace")).toBe(false);
    await vault.buildSessionTarget();
    expect(verifyIdentity).toHaveBeenCalledTimes(2);

    // 4 minutes later (still within default 5-minute grace): no re-prompt, and touch slides the window
    nowMs += 4 * 60_000;
    expect(vault.touchBiometricUnlockIfWithinGrace("host_bio_grace")).toBe(true);
    await vault.buildSessionTarget();
    expect(verifyIdentity).toHaveBeenCalledTimes(2);

    // Another 4 minutes later (8 min after original unlock, 4 min after touch): still within grace
    nowMs += 4 * 60_000;
    await vault.buildSessionTarget();
    expect(verifyIdentity).toHaveBeenCalledTimes(2);

    // Security setting changes still bypass grace and require a fresh prompt
    await vault.updateHostSettings("host_bio_grace", { biometricsEnabled: false });
    expect(verifyIdentity).toHaveBeenCalledTimes(3);
    await vault.updateHostSettings("host_bio_grace", { biometricsEnabled: true });
    expect(verifyIdentity).toHaveBeenCalledTimes(4);

    // After 5 full minutes without activity: touch returns false and next buildSessionTarget prompts
    nowMs += DEFAULT_BIOMETRIC_GRACE_MS;
    expect(vault.touchBiometricUnlockIfWithinGrace("host_bio_grace")).toBe(false);
    await vault.buildSessionTarget();
    expect(verifyIdentity).toHaveBeenCalledTimes(5);
  });
});

async function generateDeviceSigningKeyPairForTest(): Promise<CryptoKeyPair> {
  return await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
}
