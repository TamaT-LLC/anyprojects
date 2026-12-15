import type { E2eeServerAuthOkPayload, MobilePairingTicketQrPayload } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createE2eeSocketFactory } from "../src/e2ee-transport.js";
import { type DeviceKeyStore, HostVault } from "../src/host-vault.js";
import {
  createInMemorySecureStorageFallback,
  type SecureStoragePluginLike,
} from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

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
    await flushMicrotasks();
    expect(vault.getActiveHost()?.deviceId).toBe("dev_test_01");
    expect(keyStoreSpy.map.size).toBe(1);
    expect((await secureStorage.keys?.())?.value.length).toBeGreaterThan(0);

    // Server revokes device with 4403
    let closeCode = 0;
    sock.onclose = (ev: CloseEvent) => {
      closeCode = ev.code;
    };
    server.sessions[0]?.closeFromServer(4403, "device revoked");
    await flushMicrotasks();

    expect(closeCode).toBe(4403);
    expect(vault.getActiveHost()).toBeNull();
    expect(vault.listHosts()).toHaveLength(0);
    expect(keyStoreSpy.map.size).toBe(0);
    const remainingKeys = (await secureStorage.keys?.())?.value ?? [];
    for (const k of remainingKeys) {
      const val = await secureStorage.get({ key: k });
      expect(val.value ?? "").not.toContain("host_revoked");
    }
  });
});
