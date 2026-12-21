import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LOCAL_DESKTOP_HOST_ID } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  createSafeStorageVault,
  DESKTOP_HOSTS_FILE_NAME,
  DesktopHostStore,
  type SafeStorageLike,
} from "./host-store.js";

function createXorSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString(plainText) {
      return Buffer.from(Buffer.from(plainText, "utf8").map((byte) => byte ^ 0x5a));
    },
    decryptString(encrypted) {
      return Buffer.from(encrypted.map((byte) => byte ^ 0x5a)).toString("utf8");
    },
  };
}

describe("DesktopHostStore", () => {
  it("persists remote hosts with 0600 permissions and seals tokens via safeStorage", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-hosts-"));
    try {
      const vault = createSafeStorageVault(createXorSafeStorage());
      const store = new DesktopHostStore({
        dataDir: dir,
        vault,
        now: () => 1_700_000_000_000,
        generateId: () => "host_001",
      });

      expect(store.getActiveHostId()).toBe(LOCAL_DESKTOP_HOST_ID);
      expect(store.listSummaries()).toHaveLength(1);
      expect(store.listSummaries()[0]?.isLocal).toBe(true);

      const added = store.upsertHost({
        name: "Tanaka Mac mini",
        transport: { kind: "ws", wsUrl: "https://tanakamac-mini.tail26c338.ts.net" },
        token: "apd_super_secret_token",
      });
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      expect(added.host.id).toBe("host_001");
      expect(added.host.authKind).toBe("pairing_token");
      expect(added.host.hasStoredToken).toBe(true);
      expect(JSON.stringify(added.host)).not.toContain("apd_super_secret_token");

      const filePath = path.join(dir, DESKTOP_HOSTS_FILE_NAME);
      const mode = statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);
      const rawDisk = readFileSync(filePath, "utf8");
      expect(rawDisk).not.toContain("apd_super_secret_token");
      expect(rawDisk).toContain("enc:v1:");

      // Reload from disk with the same vault
      const reloaded = new DesktopHostStore({ dataDir: dir, vault });
      expect(reloaded.listSummaries()).toHaveLength(2);
      const creds = reloaded.resolveCredentials("host_001");
      expect(creds?.token).toBe("apd_super_secret_token");
      expect(creds?.tokenKind).toBe("pairing_token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves stored tokens on edit unless explicitly cleared, and falls back to local on delete", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-hosts-edit-"));
    try {
      const store = new DesktopHostStore({
        dataDir: dir,
        generateId: () => "host_ssh_1",
      });
      const added = store.upsertHost({
        name: "Mac mini SSH",
        transport: {
          kind: "ssh",
          sshTarget: "tanakamac-mini",
          remotePort: 43_120,
          fetchRemoteLocalToken: true,
        },
        token: "apd_custom_token",
      });
      expect(added.ok).toBe(true);

      // Rename without passing token -> keeps existing token
      const renamed = store.upsertHost({
        id: "host_ssh_1",
        name: "Tanaka Mini",
        transport: {
          kind: "ssh",
          sshTarget: "tanakamac-mini",
          remotePort: 43_120,
          fetchRemoteLocalToken: true,
        },
      });
      expect(renamed.ok).toBe(true);
      expect(store.resolveCredentials("host_ssh_1")?.token).toBe("apd_custom_token");

      // Clear token explicitly -> reverts authKind to ssh_auto_local_token
      const cleared = store.upsertHost({
        id: "host_ssh_1",
        name: "Tanaka Mini",
        transport: {
          kind: "ssh",
          sshTarget: "tanakamac-mini",
          remotePort: 43_120,
          fetchRemoteLocalToken: true,
        },
        token: null,
      });
      expect(cleared.ok).toBe(true);
      if (cleared.ok) {
        expect(cleared.host.authKind).toBe("ssh_auto_local_token");
        expect(cleared.host.hasStoredToken).toBe(false);
      }

      // Select active host, then remove -> falls back to local
      expect(store.selectHost("host_ssh_1").ok).toBe(true);
      expect(store.getActiveHostId()).toBe("host_ssh_1");
      expect(store.removeHost(LOCAL_DESKTOP_HOST_ID).ok).toBe(false);

      const removed = store.removeHost("host_ssh_1");
      expect(removed).toEqual({ ok: true, activeHostChanged: true });
      expect(store.getActiveHostId()).toBe(LOCAL_DESKTOP_HOST_ID);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it.each(["basic_text", "unknown"])("Linux の %s は暗号化済みと表示しない", (backend) => {
  const storage = { ...createXorSafeStorage(), getSelectedStorageBackend: () => backend };
  const vault = createSafeStorageVault(storage, "linux");
  const sealed = vault.seal("token");
  expect(sealed.startsWith("plain:v1:")).toBe(true);
  expect(vault.open(sealed)).toBe("token");
  expect(createSafeStorageVault(storage, "darwin").seal("token")).toMatch(/^enc:v1:/);
});
