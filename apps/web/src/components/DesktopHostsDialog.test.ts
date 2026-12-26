import { resolve } from "node:path";
import { type DesktopHostsSnapshot, LOCAL_DESKTOP_HOST_NAME } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetLocaleForTests, setLocalePreference } from "../i18n/index.js";
import {
  buildUpsertInputFromDraft,
  createDraftFromHostSummary,
  createEmptyDesktopHostDraft,
  formatDesktopHostAuthLabel,
  formatDesktopHostDisplayName,
  formatDesktopHostTransportLabel,
  formatDesktopTunnelStatusLabel,
} from "./DesktopHostsDialog.js";

const webRoot = resolve(import.meta.dirname, "../..");

describe("DesktopHostsDialog helpers", () => {
  afterEach(() => {
    resetLocaleForTests();
    vi.unstubAllGlobals();
  });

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

  it("rejects invalid SSH targets and non-numeric SSH ports in both English and Japanese", () => {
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
    if (!badPort.ok) {
      expect(badPort.error).toBe("SSH port must be a valid integer.");
    }

    setLocalePreference("ja");
    const badPortJa = buildUpsertInputFromDraft({
      ...createEmptyDesktopHostDraft("ssh"),
      name: "Bad Port",
      sshTarget: "tanakamac-mini",
      sshPort: "abc",
    });
    expect(badPortJa.ok).toBe(false);
    if (!badPortJa.ok) {
      expect(badPortJa.error).toBe("SSH ポートには有効な整数を入力してください。");
    }

    const emptyNameJa = buildUpsertInputFromDraft({
      ...createEmptyDesktopHostDraft("ssh"),
      name: "",
      sshTarget: "tanakamac-mini",
    });
    expect(emptyNameJa.ok).toBe(false);
    if (!emptyNameJa.ok) {
      expect(emptyNameJa.error).toBe("ホスト名を入力してください。");
    }
  });

  it("round-trips host summaries into edit drafts and formats localized badges", () => {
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

    const remoteHost = {
      id: "host_1",
      name: "Remote Mini",
      isLocal: false,
      transport: { kind: "ws", wsUrl: "wss://mini.tail.ts.net/ws" } as const,
      authKind: "pairing_token" as const,
      hasStoredToken: true,
      createdAt: 1,
      updatedAt: 2,
    };
    const localHost = {
      id: "local",
      name: LOCAL_DESKTOP_HOST_NAME,
      isLocal: true,
      transport: { kind: "local" } as const,
      authKind: "local_daemon" as const,
      hasStoredToken: false,
      createdAt: 1,
      updatedAt: 2,
    };

    expect(formatDesktopHostDisplayName(localHost)).toBe("This Mac");
    expect(formatDesktopHostDisplayName(remoteHost)).toBe("Remote Mini");
    expect(formatDesktopHostTransportLabel(localHost.transport)).toBe("Local daemon");
    expect(formatDesktopHostAuthLabel(remoteHost)).toBe("Pairing token");
    expect(formatDesktopHostAuthLabel(localHost)).toBe("Local token");
    expect(formatDesktopTunnelStatusLabel("starting")).toBe("Starting SSH tunnel…");
    expect(formatDesktopTunnelStatusLabel("connected")).toBe("SSH tunnel active");
    expect(formatDesktopTunnelStatusLabel("not_applicable")).toBeNull();

    setLocalePreference("ja");
    expect(formatDesktopHostDisplayName(localHost)).toBe("この Mac");
    expect(formatDesktopHostDisplayName(remoteHost)).toBe("Remote Mini");
    expect(formatDesktopHostTransportLabel(localHost.transport)).toBe("ローカルデーモン");
    expect(formatDesktopHostAuthLabel(remoteHost)).toBe("ペアリングトークン");
    expect(formatDesktopHostAuthLabel(localHost)).toBe("ローカルトークン");
    expect(formatDesktopTunnelStatusLabel("starting")).toBe("SSH トンネルを起動中…");
    expect(formatDesktopTunnelStatusLabel("connected")).toBe("SSH トンネル接続中");
    expect(formatDesktopTunnelStatusLabel("error")).toBe("トンネルエラー");
  });

  it("renders DesktopHostsDialog fully localized in Japanese and English with required dialog attributes", async () => {
    const universalId = "\0test-hosts-universal";
    const entryId = "\0test-hosts-entry";
    const built = await build({
      root: webRoot,
      configFile: false,
      logLevel: "silent",
      resolve: { conditions: ["browser"] },
      plugins: [
        {
          name: "virtual-hosts-test",
          enforce: "pre",
          resolveId(id) {
            if (id.endsWith("/Icon.js")) return "\0icon";
            if (id === "virtual:hosts-universal" || id.endsWith("virtual:hosts-universal")) {
              return universalId;
            }
            if (id === "virtual:hosts-entry" || id.endsWith("virtual:hosts-entry")) {
              return entryId;
            }
            return null;
          },
          load(id) {
            if (id === "\0icon") return "export const Icon=()=>null";
            if (id === universalId) {
              return `
                import { createRenderer } from "solid-js/universal";
                const renderer = createRenderer({
                  createElement(tag) { return { showModal() { this.open = true; }, close() { this.open = false; }, kind: "element", tag, props: {}, text: "", children: [], parent: null }; },
                  createTextNode(value) { return { kind: "text", props: {}, text: String(value), children: [], parent: null }; },
                  replaceText(node, value) { node.text = String(value); },
                  setProperty(node, name, value) { node.props[name] = value; },
                  insertNode(parent, node, anchor) {
                    if (node.parent) {
                      const prev = node.parent.children.indexOf(node);
                      if (prev >= 0) node.parent.children.splice(prev, 1);
                    }
                    node.parent = parent;
                    if (!anchor) { parent.children.push(node); return; }
                    const idx = parent.children.indexOf(anchor);
                    if (idx < 0) parent.children.push(node);
                    else parent.children.splice(idx, 0, node);
                  },
                  isTextNode(node) { return node.kind === "text"; },
                  removeNode(parent, node) {
                    const idx = parent.children.indexOf(node);
                    if (idx >= 0) parent.children.splice(idx, 1);
                    node.parent = null;
                  },
                  getParentNode(node) { return node.parent; },
                  getFirstChild(node) { return node.children[0] ?? null; },
                  getNextSibling(node) {
                    if (!node.parent) return null;
                    const idx = node.parent.children.indexOf(node);
                    return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null;
                  },
                });
                export const { render, effect, memo, createComponent, createElement, createTextNode, insertNode, insert, spread, setProp, mergeProps, use } = renderer;
              `;
            }
            if (id === entryId) {
              return `
                import { render, createComponent, createElement } from "virtual:hosts-universal";
                import { DesktopHostsDialog } from ${JSON.stringify(resolve(webRoot, "src/components/DesktopHostsDialog.tsx"))};
                import { setLocalePreference } from ${JSON.stringify(resolve(webRoot, "src/i18n/index.ts"))};

                export function mount(snapshot) {
                  setLocalePreference("ja");
                  const root = createElement("div");
                  const dispose = render(() => createComponent(DesktopHostsDialog, {
                    open: true,
                    snapshot,
                    wsStatus: "connected",
                    onClose: () => {},
                    onSelectHost: async () => ({ ok: true }),
                    onUpsertHost: async () => ({ ok: true }),
                    onRemoveHost: async () => ({ ok: true }),
                    onReconnectHost: async () => ({ ok: true }),
                  }), root);
                  const text = n => n.text + n.children.map(text).join("");
                  const nodes = n => [n, ...n.children.flatMap(nodes)];
                  return {
                    dispose,
                    setLocalePreference,
                    text: () => text(root),
                    nodes: () => nodes(root),
                  };
                }
              `;
            }
            return null;
          },
        },
        solidPlugin({
          solid: {
            moduleName: "virtual:hosts-universal",
            generate: "universal",
          },
        }),
      ],
      build: {
        write: false,
        minify: false,
        lib: { entry: "virtual:hosts-entry", formats: ["es"], fileName: "entry" },
      },
    });
    const output = Array.isArray(built) ? built[0] : built;
    const chunk =
      output && "output" in output ? output.output.find((o) => o.type === "chunk") : undefined;
    expect(chunk?.type).toBe("chunk");
    if (chunk?.type !== "chunk") return;

    const mod = (await import(
      `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
    )) as {
      mount: (snapshot: DesktopHostsSnapshot) => {
        dispose: () => void;
        setLocalePreference: (pref: "en" | "ja") => void;
        text: () => string;
        nodes: () => Array<{ tag?: string; props: Record<string, unknown> }>;
      };
    };

    const snapshot: DesktopHostsSnapshot = {
      activeHostId: "local",
      snapshotSeq: 1,
      hosts: [
        {
          id: "local",
          name: LOCAL_DESKTOP_HOST_NAME,
          isLocal: true,
          transport: { kind: "local" },
          authKind: "local_daemon",
          hasStoredToken: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      endpoint: {
        hostId: "local",
        hostName: LOCAL_DESKTOP_HOST_NAME,
        isLocal: true,
        wsUrl: "ws://127.0.0.1:43120/ws",
        pairingToken: null,
        localToken: "apl_test",
        trustedWsOrigins: [],
        allowTailscaleWss: false,
        tunnelState: "not_applicable",
      },
    };

    vi.stubGlobal("window", new EventTarget());
    const mounted = mod.mount(snapshot);
    try {
      const dialogNode = mounted
        .nodes()
        .find((node) => node.props["data-desktop-hosts-dialog"] === "true");
      expect(dialogNode?.props["role"]).toBe("dialog");
      expect(dialogNode?.props["aria-modal"]).toBe("true");
      expect(mounted.nodes().some((node) => node.props["data-desktop-host-item"] === "local")).toBe(
        true,
      );

      const jaText = mounted.text();
      expect(jaText).toContain("AnyProjects ホスト");
      expect(jaText).toContain("保存済みホスト");
      expect(jaText).toContain("この Mac");
      expect(jaText).toContain("使用中 · 接続済み");
      expect(jaText).toContain("ローカルデーモン");
      expect(jaText).toContain("ローカルトークン");
      expect(jaText).toContain("リモートホストを追加");
      expect(jaText).toContain("SSH トンネル（推奨）");
      expect(jaText).toContain("保存して接続");
      expect(jaText).not.toContain("Saved Hosts");
      expect(jaText).not.toContain("Local daemon");
      expect(jaText).not.toContain("This Mac");
      expect(jaText).not.toContain("Active · connected");

      mounted.setLocalePreference("en");
      const enText = mounted.text();
      expect(enText).toContain("AnyProjects Hosts");
      expect(enText).toContain("Saved Hosts");
      expect(enText).toContain("This Mac");
      expect(enText).toContain("Active · connected");
      expect(enText).toContain("Local daemon");
      expect(enText).toContain("Save & Connect");

      // Trigger validation error on empty form and verify live re-translation on locale switch
      const saveBtn = mounted
        .nodes()
        .find(
          (node) =>
            node.tag === "button" &&
            node.props["type"] === "button" &&
            typeof node.props["onClick"] === "function" &&
            node.props["data-save-host"] === "true",
        );
      expect(saveBtn).toBeDefined();
      (saveBtn?.props["onClick"] as (() => void) | undefined)?.();
      expect(mounted.text()).toContain("Host name is required.");
      mounted.setLocalePreference("ja");
      expect(mounted.text()).toContain("ホスト名を入力してください。");
    } finally {
      mounted.dispose();
    }
  }, 15_000);
});
