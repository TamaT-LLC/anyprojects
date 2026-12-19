import { describe, expect, it } from "vitest";
import {
  buildUpsertInputFromDraft,
  createDraftFromHostSummary,
  createEmptyDesktopHostDraft,
  formatDesktopHostAuthLabel,
  formatDesktopTunnelStatusLabel,
} from "./DesktopHostsDialog.js";

describe("DesktopHostsDialog helpers", () => {
  it("builds validated SSH host input from form draft", () => {
    const draft = {
      ...createEmptyDesktopHostDraft("ssh"),
      name: "Tanaka Mac mini",
      sshTarget: "tanakamac-mini",
      remotePort: "43120",
      fetchRemoteLocalToken: true,
    };
    const result = buildUpsertInputFromDraft(draft);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input).toEqual({
        name: "Tanaka Mac mini",
        transport: {
          kind: "ssh",
          sshTarget: "tanakamac-mini",
          remotePort: 43_120,
          fetchRemoteLocalToken: true,
        },
      });
    }
  });

  it("rejects invalid SSH targets and non-numeric SSH ports", () => {
    const badTarget = buildUpsertInputFromDraft({
      ...createEmptyDesktopHostDraft("ssh"),
      name: "Bad",
      sshTarget: "-oProxyCommand=id",
    });
    expect(badTarget.ok).toBe(false);

    const badPort = buildUpsertInputFromDraft({
      ...createEmptyDesktopHostDraft("ssh"),
      name: "Bad Port",
      sshTarget: "tanakamac-mini",
      sshPort: "abc",
    });
    expect(badPort.ok).toBe(false);
  });

  it("round-trips host summaries into edit drafts and formats badges", () => {
    const draft = createDraftFromHostSummary({
      id: "host_1",
      name: "Remote Mini",
      isLocal: false,
      transport: {
        kind: "ssh",
        sshTarget: "tanakamac-mini",
        sshPort: 2222,
        remotePort: 43_120,
        identityFile: "~/.ssh/id_rsa",
        fetchRemoteLocalToken: true,
      },
      authKind: "ssh_auto_local_token",
      hasStoredToken: false,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(draft.editingId).toBe("host_1");
    expect(draft.mode).toBe("ssh");
    expect(draft.sshPort).toBe("2222");
    expect(draft.identityFile).toBe("~/.ssh/id_rsa");

    expect(
      formatDesktopHostAuthLabel({
        id: "host_1",
        name: "Remote Mini",
        isLocal: false,
        transport: { kind: "ws", wsUrl: "wss://mini.tail.ts.net/ws" },
        authKind: "pairing_token",
        hasStoredToken: true,
        createdAt: 1,
        updatedAt: 2,
      }),
    ).toBe("Pairing token");
    expect(formatDesktopTunnelStatusLabel("starting")).toBe("Starting SSH tunnel…");
    expect(formatDesktopTunnelStatusLabel("connected")).toBe("SSH tunnel active");
    expect(formatDesktopTunnelStatusLabel("not_applicable")).toBeNull();
  });
});
