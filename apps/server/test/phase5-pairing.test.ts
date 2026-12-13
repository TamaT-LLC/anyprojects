import { DEFAULT_DEVICE_TOKEN_TTL_MS, DEVICE_TOKEN_PREFIX_LENGTH } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  DevicePairingService,
  type DeviceTokenRow,
  type DeviceTokenStore,
  generateDeviceToken,
  hashDeviceToken,
  toPairedDeviceRecord,
  verifyDeviceTokenHash,
} from "../src/remote/pairing.js";

class InMemoryDeviceTokenStore implements DeviceTokenStore {
  readonly rows = new Map<string, DeviceTokenRow>();

  insertDeviceToken(row: DeviceTokenRow): void {
    this.rows.set(row.id, row);
  }
  getDeviceToken(id: string): DeviceTokenRow | null {
    return this.rows.get(id) ?? null;
  }
  findDeviceTokenByHash(tokenHash: string): DeviceTokenRow | null {
    return [...this.rows.values()].find((row) => row.tokenHash === tokenHash) ?? null;
  }
  listDeviceTokens(): DeviceTokenRow[] {
    return [...this.rows.values()];
  }
  touchDeviceToken(id: string, lastUsedAt: number): void {
    const row = this.rows.get(id);
    if (row) {
      this.rows.set(id, { ...row, lastUsedAt });
    }
  }
  revokeDeviceToken(id: string, revokedAt: number): void {
    const row = this.rows.get(id);
    if (row) {
      this.rows.set(id, { ...row, revokedAt });
    }
  }
}

function createService(start = 1_000_000) {
  const store = new InMemoryDeviceTokenStore();
  const clock = { now: start };
  let seq = 0;
  const service = new DevicePairingService({
    store,
    now: () => clock.now,
    nextId: () => {
      seq += 1;
      return `dev-${seq}`;
    },
  });
  return { store, clock, service };
}

describe("device token primitives", () => {
  it("generates apd_ tokens with 256 bits of base64url entropy", () => {
    const token = generateDeviceToken();
    expect(token).toMatch(/^apd_[A-Za-z0-9_-]{43}$/);
    expect(generateDeviceToken()).not.toBe(token);
  });

  it("hashes with sha256 hex and verifies in constant time", () => {
    const token = generateDeviceToken();
    const hash = hashDeviceToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyDeviceTokenHash(token, hash)).toBe(true);
    expect(verifyDeviceTokenHash(`${token}x`, hash)).toBe(false);
    expect(verifyDeviceTokenHash(token, hash.slice(0, 10))).toBe(false);
    expect(verifyDeviceTokenHash(token, "z".repeat(64))).toBe(false);
    expect(verifyDeviceTokenHash(token, "")).toBe(false);
  });
});

describe("DevicePairingService", () => {
  it("issues a token, persisting only its hash and prefix", () => {
    const { store, service } = createService();
    const issued = service.issueToken({ deviceName: "  iPhone  " });

    expect(issued.token.startsWith("apd_")).toBe(true);
    expect(issued.device).toEqual({
      id: "dev-1",
      deviceName: "iPhone",
      scope: "supervisor",
      tokenPrefix: issued.token.slice(0, DEVICE_TOKEN_PREFIX_LENGTH),
      createdAt: 1_000_000,
      expiresAt: 1_000_000 + DEFAULT_DEVICE_TOKEN_TTL_MS,
      lastUsedAt: null,
      revokedAt: null,
    });
    expect(issued.device).not.toHaveProperty("tokenHash");

    const row = store.getDeviceToken("dev-1");
    expect(row?.tokenHash).toBe(hashDeviceToken(issued.token));
    const serialized = JSON.stringify([...store.rows.values()]);
    expect(serialized).not.toContain(issued.token);
    expect(serialized).not.toContain(issued.token.slice(DEVICE_TOKEN_PREFIX_LENGTH));
  });

  it("supports explicit scope, custom TTL and never-expiring tokens", () => {
    const { service } = createService();
    const full = service.issueToken({ deviceName: "iPad", scope: "full", ttlMs: 5_000 });
    expect(full.device.scope).toBe("full");
    expect(full.device.expiresAt).toBe(1_005_000);
    const forever = service.issueToken({ deviceName: "Mac", ttlMs: null });
    expect(forever.device.expiresAt).toBeNull();
  });

  it("validates the device name and TTL", () => {
    const { service } = createService();
    expect(() => service.issueToken({ deviceName: "   " })).toThrow(/empty/);
    expect(() => service.issueToken({ deviceName: "x".repeat(101) })).toThrow(/100/);
    expect(service.issueToken({ deviceName: "x".repeat(100) }).device.deviceName).toHaveLength(100);
    expect(() => service.issueToken({ deviceName: "a", ttlMs: 0 })).toThrow(/ttlMs/);
  });

  it("authenticates active tokens and records lastUsedAt", () => {
    const { clock, service } = createService();
    const issued = service.issueToken({ deviceName: "Phone" });
    clock.now += 10;
    const record = service.authenticateToken(issued.token);
    expect(record?.id).toBe("dev-1");
    expect(record?.lastUsedAt).toBe(1_000_010);
    expect(service.listDevices()[0]?.lastUsedAt).toBe(1_000_010);
    expect(service.authenticateToken(issued.token, 1_000_020)?.lastUsedAt).toBe(1_000_020);
  });

  it("rejects unknown, malformed, expired and revoked tokens", () => {
    const { service } = createService();
    const issued = service.issueToken({ deviceName: "Phone", ttlMs: 100 });

    expect(service.authenticateToken("")).toBeNull();
    expect(service.authenticateToken(issued.token.slice(4))).toBeNull();
    expect(service.authenticateToken(generateDeviceToken())).toBeNull();
    expect(service.authenticateToken(issued.token, 1_000_100)).toBeNull();
    expect(service.authenticateToken(issued.token, 1_000_099)).not.toBeNull();

    const revoked = service.revokeDevice("dev-1");
    expect(revoked?.revokedAt).toBe(1_000_000);
    expect(service.authenticateToken(issued.token, 1_000_050)).toBeNull();
  });

  it("does not touch lastUsedAt on rejected attempts", () => {
    const { store, service } = createService();
    const issued = service.issueToken({ deviceName: "Phone" });
    service.revokeDevice("dev-1");
    service.authenticateToken(issued.token);
    expect(store.getDeviceToken("dev-1")?.lastUsedAt).toBeNull();
  });

  it("revokes idempotently and returns null for unknown devices", () => {
    const { clock, service } = createService();
    service.issueToken({ deviceName: "Phone" });
    expect(service.revokeDevice("missing")).toBeNull();
    const first = service.revokeDevice("dev-1");
    clock.now += 500;
    const second = service.revokeDevice("dev-1");
    expect(second).toEqual(first);
    expect(second?.revokedAt).toBe(1_000_000);
  });

  it("lists devices without token hashes", () => {
    const { service } = createService();
    service.issueToken({ deviceName: "A" });
    service.issueToken({ deviceName: "B" });
    const devices = service.listDevices();
    expect(devices.map((device) => device.deviceName)).toEqual(["A", "B"]);
    for (const device of devices) {
      expect(device).not.toHaveProperty("tokenHash");
    }
  });

  it("toPairedDeviceRecord strips the hash", () => {
    const row: DeviceTokenRow = {
      id: "d",
      deviceName: "n",
      scope: "full",
      tokenHash: "h",
      tokenPrefix: "apd_12345678",
      createdAt: 1,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
    };
    expect(toPairedDeviceRecord(row)).not.toHaveProperty("tokenHash");
  });

  it("uses ulid ids by default", () => {
    const service = new DevicePairingService({ store: new InMemoryDeviceTokenStore() });
    expect(service.issueToken({ deviceName: "x" }).device.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
