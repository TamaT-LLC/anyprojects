import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  classifyDesktopHostToken,
  type DesktopHostAuthKind,
  type DesktopHostSummary,
  type DesktopRemoteTransport,
  type DesktopTokenKind,
  LOCAL_DESKTOP_HOST_ID,
  LOCAL_DESKTOP_HOST_NAME,
  type UpsertDesktopHostInput,
  validateUpsertDesktopHostInput,
} from "@anyprojects/contracts";

export const DESKTOP_HOSTS_FILE_NAME = "desktop-hosts.json";
const DESKTOP_HOSTS_SCHEMA_VERSION = 1;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

const ENC_PREFIX = "enc:v1:";
const PLAIN_PREFIX = "plain:v1:";

/** Minimal interface matching Electron's `safeStorage` API. */
export interface SafeStorageLike {
  getSelectedStorageBackend?(): string;
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SecretVault {
  seal(plainText: string): string;
  open(sealed: string): string | null;
}

export function createSafeStorageVault(
  safeStorage?: SafeStorageLike | null,
  platform: NodeJS.Platform = process.platform,
): SecretVault {
  return {
    seal(plainText: string): string {
      const backend = platform === "linux" ? safeStorage?.getSelectedStorageBackend?.() : undefined;
      if (
        backend !== "basic_text" &&
        backend !== "unknown" &&
        safeStorage?.isEncryptionAvailable()
      ) {
        return `${ENC_PREFIX}${safeStorage.encryptString(plainText).toString("base64")}`;
      }
      return `${PLAIN_PREFIX}${Buffer.from(plainText, "utf8").toString("base64")}`;
    },
    open(sealed: string): string | null {
      if (sealed.startsWith(ENC_PREFIX)) {
        if (!safeStorage?.isEncryptionAvailable()) {
          return null;
        }
        try {
          return safeStorage.decryptString(Buffer.from(sealed.slice(ENC_PREFIX.length), "base64"));
        } catch {
          return null;
        }
      }
      if (sealed.startsWith(PLAIN_PREFIX)) {
        try {
          return Buffer.from(sealed.slice(PLAIN_PREFIX.length), "base64").toString("utf8");
        } catch {
          return null;
        }
      }
      return null;
    },
  };
}

export interface StoredDesktopHost {
  readonly id: string;
  readonly name: string;
  readonly transport: DesktopRemoteTransport;
  readonly sealedToken?: string;
  readonly tokenKind?: DesktopTokenKind;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface PersistedDesktopHostsFile {
  readonly version: number;
  readonly activeHostId: string;
  readonly hosts: readonly StoredDesktopHost[];
}

export interface DesktopHostStoreOptions {
  readonly dataDir: string;
  readonly vault?: SecretVault;
  readonly now?: () => number;
  readonly generateId?: () => string;
}

export interface ResolvedHostCredentials {
  readonly credentialState: "none" | "ok" | "unreadable";
  readonly host: StoredDesktopHost;
  readonly token: string | null;
  readonly tokenKind: DesktopTokenKind | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveAuthKind(host: StoredDesktopHost): DesktopHostAuthKind {
  if (host.sealedToken && host.tokenKind === "pairing_token") {
    return "pairing_token";
  }
  if (host.sealedToken && host.tokenKind === "local_token") {
    return "local_token";
  }
  if (
    host.sealedToken === undefined &&
    host.transport.kind === "ssh" &&
    host.transport.fetchRemoteLocalToken
  ) {
    return "ssh_auto_local_token";
  }
  return "none";
}

function toSummary(host: StoredDesktopHost): DesktopHostSummary {
  return {
    id: host.id,
    name: host.name,
    isLocal: false,
    transport: host.transport,
    authKind: resolveAuthKind(host),
    hasStoredToken: typeof host.sealedToken === "string" && host.sealedToken.length > 0,
    createdAt: host.createdAt,
    updatedAt: host.updatedAt,
  };
}

export function buildLocalDesktopHostSummary(): DesktopHostSummary {
  return {
    id: LOCAL_DESKTOP_HOST_ID,
    name: LOCAL_DESKTOP_HOST_NAME,
    isLocal: true,
    transport: { kind: "local" },
    authKind: "local_daemon",
    hasStoredToken: false,
    createdAt: 0,
    updatedAt: 0,
  };
}

function sanitizeStoredHost(raw: unknown): StoredDesktopHost | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = typeof raw["id"] === "string" ? raw["id"].trim() : "";
  const name = typeof raw["name"] === "string" ? raw["name"].trim() : "";
  const transportRaw = raw["transport"];
  if (!id || id === LOCAL_DESKTOP_HOST_ID || !name || !isRecord(transportRaw)) {
    return null;
  }
  const validated = validateUpsertDesktopHostInput({
    id,
    name,
    transport: transportRaw as unknown as DesktopRemoteTransport,
  });
  if (!validated.ok) {
    return null;
  }
  // 保存値の破損も「未設定」と区別し、SSH 自動取得への切替を防ぐ。
  const sealedToken =
    typeof raw["sealedToken"] === "string"
      ? raw["sealedToken"]
      : "sealedToken" in raw || "tokenKind" in raw
        ? ""
        : undefined;
  const rawTokenKind = raw["tokenKind"];
  const tokenKind: DesktopTokenKind | undefined =
    rawTokenKind === "pairing_token" || rawTokenKind === "local_token" ? rawTokenKind : undefined;
  const createdAt =
    typeof raw["createdAt"] === "number" && Number.isFinite(raw["createdAt"])
      ? raw["createdAt"]
      : 0;
  const updatedAt =
    typeof raw["updatedAt"] === "number" && Number.isFinite(raw["updatedAt"])
      ? raw["updatedAt"]
      : createdAt;

  return {
    id,
    name: validated.value.name,
    transport: validated.value.transport,
    ...(sealedToken !== undefined ? { sealedToken } : {}),
    ...(tokenKind ? { tokenKind } : {}),
    createdAt,
    updatedAt,
  };
}

export class DesktopHostStore {
  private readonly filePath: string;
  private readonly vault: SecretVault;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private activeHostId: string = LOCAL_DESKTOP_HOST_ID;
  private hosts: StoredDesktopHost[] = [];

  constructor(private readonly options: DesktopHostStoreOptions) {
    this.filePath = path.join(options.dataDir, DESKTOP_HOSTS_FILE_NAME);
    this.vault = options.vault ?? createSafeStorageVault(null);
    this.now = options.now ?? (() => Date.now());
    this.generateId = options.generateId ?? (() => `host_${randomBytes(6).toString("hex")}`);
    this.loadFromDisk();
  }

  getActiveHostId(): string {
    return this.activeHostId;
  }

  listSummaries(): DesktopHostSummary[] {
    return [buildLocalDesktopHostSummary(), ...this.hosts.map(toSummary)];
  }

  getHost(hostId: string): StoredDesktopHost | null {
    return this.hosts.find((entry) => entry.id === hostId) ?? null;
  }

  resolveCredentials(hostId: string): ResolvedHostCredentials | null {
    const host = this.getHost(hostId);
    if (!host) {
      return null;
    }
    if (host.sealedToken === undefined && host.tokenKind === undefined) {
      return { host, credentialState: "none", token: null, tokenKind: null };
    }
    try {
      const opened = host.sealedToken && this.vault.open(host.sealedToken);
      if (opened && host.tokenKind && classifyDesktopHostToken(opened) === host.tokenKind) {
        return { host, credentialState: "ok", token: opened.trim(), tokenKind: host.tokenKind };
      }
    } catch {
      // OS の鍵保管庫が利用不能でも、未設定として自動取得しない。
    }
    return { host, credentialState: "unreadable", token: null, tokenKind: null };
  }

  selectHost(
    hostId: string,
  ): { readonly ok: true } | { readonly ok: false; readonly error: string } {
    if (hostId !== LOCAL_DESKTOP_HOST_ID && !this.hosts.some((entry) => entry.id === hostId)) {
      return { ok: false, error: `Unknown host: ${hostId}` };
    }
    this.activeHostId = hostId;
    this.saveToDisk();
    return { ok: true };
  }

  upsertHost(
    input: UpsertDesktopHostInput,
  ):
    | { readonly ok: true; readonly host: DesktopHostSummary }
    | { readonly ok: false; readonly error: string } {
    const validated = validateUpsertDesktopHostInput(input);
    if (!validated.ok) {
      return validated;
    }
    const now = this.now();
    const existingIndex = validated.value.id
      ? this.hosts.findIndex((entry) => entry.id === validated.value.id)
      : -1;
    const existing = existingIndex >= 0 ? this.hosts[existingIndex] : undefined;

    let sealedToken: string | undefined;
    let tokenKind: DesktopTokenKind | undefined;
    if (validated.value.token === null) {
      sealedToken = undefined;
      tokenKind = undefined;
    } else if (typeof validated.value.token === "string" && validated.value.tokenKind) {
      sealedToken = this.vault.seal(validated.value.token);
      tokenKind = validated.value.tokenKind;
    } else if (existing?.sealedToken !== undefined) {
      sealedToken = existing.sealedToken;
      tokenKind = existing.tokenKind;
    }

    const record: StoredDesktopHost = {
      id: existing?.id ?? validated.value.id ?? this.generateId(),
      name: validated.value.name,
      transport: validated.value.transport,
      ...(sealedToken !== undefined ? { sealedToken } : {}),
      ...(tokenKind ? { tokenKind } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existingIndex >= 0) {
      this.hosts[existingIndex] = record;
    } else {
      this.hosts.push(record);
    }
    this.saveToDisk();
    return { ok: true, host: toSummary(record) };
  }

  removeHost(
    hostId: string,
  ):
    | { readonly ok: true; readonly activeHostChanged: boolean }
    | { readonly ok: false; readonly error: string } {
    if (hostId === LOCAL_DESKTOP_HOST_ID) {
      return { ok: false, error: "The built-in local host cannot be removed." };
    }
    const index = this.hosts.findIndex((entry) => entry.id === hostId);
    if (index < 0) {
      return { ok: false, error: `Unknown host: ${hostId}` };
    }
    this.hosts.splice(index, 1);
    let activeHostChanged = false;
    if (this.activeHostId === hostId) {
      this.activeHostId = LOCAL_DESKTOP_HOST_ID;
      activeHostChanged = true;
    }
    this.saveToDisk();
    return { ok: true, activeHostChanged };
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!isRecord(parsed)) {
        return;
      }
      const rawHosts = Array.isArray(parsed["hosts"]) ? parsed["hosts"] : [];
      const seen = new Set<string>();
      const validHosts: StoredDesktopHost[] = [];
      for (const entry of rawHosts) {
        const host = sanitizeStoredHost(entry);
        if (host && !seen.has(host.id)) {
          seen.add(host.id);
          validHosts.push(host);
        }
      }
      this.hosts = validHosts;
      const storedActive =
        typeof parsed["activeHostId"] === "string" ? parsed["activeHostId"].trim() : "";
      this.activeHostId = storedActive || LOCAL_DESKTOP_HOST_ID;
    } catch {
      // Corrupt or unreadable host config falls back safely to local-only.
      this.hosts = [];
      this.activeHostId = LOCAL_DESKTOP_HOST_ID;
    }
  }

  private saveToDisk(): void {
    mkdirSync(this.options.dataDir, { recursive: true, mode: DIR_MODE });
    const payload: PersistedDesktopHostsFile = {
      version: DESKTOP_HOSTS_SCHEMA_VERSION,
      activeHostId: this.activeHostId,
      hosts: this.hosts,
    };
    const tempPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: FILE_MODE,
      });
      chmodSync(tempPath, FILE_MODE);
      renameSync(tempPath, this.filePath);
      chmodSync(this.filePath, FILE_MODE);
    } catch (error) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
  }
}
