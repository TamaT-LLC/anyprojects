import { describe, expect, it } from "vitest";
import {
  classifyDesktopHostToken,
  DEFAULT_REMOTE_DAEMON_PORT,
  describeDesktopHostTransport,
  isValidSshIdentityFile,
  isValidSshTarget,
  LOCAL_DESKTOP_HOST_ID,
  normalizeDesktopWsUrl,
  parseDesktopQuickConnectUrl,
  validateUpsertDesktopHostInput,
} from "./desktop-hosts.js";

describe("desktop-hosts contracts", () => {
  it("normalizes ws/wss/http/https URLs and appends /ws for root paths", () => {
    expect(normalizeDesktopWsUrl("https://tanakamac-mini.tail26c338.ts.net")).toBe(
      "wss://tanakamac-mini.tail26c338.ts.net/ws",
    );
    expect(normalizeDesktopWsUrl("http://127.0.0.1:43120/")).toBe("ws://127.0.0.1:43120/ws");
    expect(normalizeDesktopWsUrl("wss://host.ts.net:8443/custom")).toBe(
      "wss://host.ts.net:8443/custom",
    );
    expect(normalizeDesktopWsUrl("ftp://host.ts.net")).toBeNull();
    expect(normalizeDesktopWsUrl("wss://user:pass@host.ts.net/ws")).toBeNull();
    expect(normalizeDesktopWsUrl("wss://host.ts.net/ws?token=apd_123")).toBeNull();
  });

  it("extracts URL and token from quick-connect links", () => {
    expect(
      parseDesktopQuickConnectUrl("https://tanakamac-mini.tail26c338.ts.net/?token=apd_secret123"),
    ).toEqual({
      wsUrl: "wss://tanakamac-mini.tail26c338.ts.net/ws",
      token: "apd_secret123",
    });
    expect(parseDesktopQuickConnectUrl("ws://127.0.0.1:43120/ws?localToken=apl_local123")).toEqual({
      wsUrl: "ws://127.0.0.1:43120/ws",
      token: "apl_local123",
    });
    expect(parseDesktopQuickConnectUrl("https://tanakamac-mini.tail26c338.ts.net/")).toEqual({
      wsUrl: "wss://tanakamac-mini.tail26c338.ts.net/ws",
      token: null,
    });
  });

  it("classifies pairing and local WS tokens", () => {
    expect(classifyDesktopHostToken("apd_abc123")).toBe("pairing_token");
    expect(classifyDesktopHostToken("apl_xyz987")).toBe("local_token");
    expect(classifyDesktopHostToken("apd_")).toBeNull();
    expect(classifyDesktopHostToken("apl_ with space")).toBeNull();
    expect(classifyDesktopHostToken("plain-secret")).toBeNull();
  });

  it("rejects SSH option injection and invalid SSH targets/identity files", () => {
    expect(isValidSshTarget("tanakamac-mini")).toBe(true);
    expect(isValidSshTarget("takehiro@100.76.11.85")).toBe(true);
    expect(isValidSshTarget("takehiro@tanakamac-mini.tail26c338.ts.net")).toBe(true);
    expect(isValidSshTarget("-oProxyCommand=id")).toBe(false);
    expect(isValidSshTarget("user@-evil")).toBe(false);
    expect(isValidSshTarget("host name")).toBe(false);
    expect(isValidSshTarget("host;rm -rf /")).toBe(false);

    expect(isValidSshIdentityFile("~/.ssh/id_ed25519")).toBe(true);
    expect(isValidSshIdentityFile("-oProxyCommand=id")).toBe(false);
    expect(isValidSshIdentityFile("/tmp/key\nfoo")).toBe(false);
  });

  it("validates upsert host inputs and enforces security constraints", () => {
    const localBlocked = validateUpsertDesktopHostInput({
      id: LOCAL_DESKTOP_HOST_ID,
      name: "Override",
      transport: { kind: "ws", wsUrl: "wss://host.ts.net/ws" },
    });
    expect(localBlocked.ok).toBe(false);

    const nonLoopbackLocalToken = validateUpsertDesktopHostInput({
      name: "Remote",
      transport: { kind: "ws", wsUrl: "wss://host.ts.net/ws" },
      token: "apl_should_be_rejected",
    });
    expect(nonLoopbackLocalToken.ok).toBe(false);

    const validSsh = validateUpsertDesktopHostInput({
      name: "Tanaka Mac mini",
      transport: {
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        remotePort: DEFAULT_REMOTE_DAEMON_PORT,
        fetchRemoteLocalToken: true,
      },
    });
    expect(validSsh.ok).toBe(true);
    if (validSsh.ok) {
      expect(validSsh.value.transport).toEqual({
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        remotePort: 43_120,
        fetchRemoteLocalToken: true,
      });
    }
  });

  it("describes transports concisely", () => {
    expect(describeDesktopHostTransport({ kind: "local" })).toBe("Local daemon");
    expect(
      describeDesktopHostTransport({
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        remotePort: 43_120,
        fetchRemoteLocalToken: true,
      }),
    ).toBe("SSH · tanakamac-mini");
    expect(
      describeDesktopHostTransport({
        kind: "ws",
        wsUrl: "wss://tanakamac-mini.tail26c338.ts.net/ws",
      }),
    ).toBe("tanakamac-mini.tail26c338.ts.net");
  });
});
