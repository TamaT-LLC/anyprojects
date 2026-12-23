import { fileURLToPath } from "node:url";
import {
  createEmptyEngineUsageSnapshot,
  type EngineAuthStatus,
  type EngineUsageSnapshot,
} from "@anyprojects/contracts";
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it } from "vitest";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

function usage(auth: Partial<EngineAuthStatus> = {}): EngineUsageSnapshot {
  const entry: EngineAuthStatus = {
    state: "authenticated",
    reason: "turn_completed",
    nextAction: "none",
    checking: false,
    profilePath: "~/host-a/.claude",
    retention: "persist_profile_and_credential_store",
    importsOtherClients: false,
    ...auth,
  };
  return {
    ...createEmptyEngineUsageSnapshot(),
    auth: { claude: entry, codex: entry, antigravity: entry, grok: entry },
  };
}

it("接続先を変更すると前のホストの認証状態とパスを消す", () => {
  const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
  store.setEngineUsage(usage());
  expect(store.state.engineUsage?.auth?.claude.state).toBe("authenticated");
  store.resetForHostSwitch();
  expect(store.state.engineUsage).toBeNull();
  store.setEngineUsage(createEmptyEngineUsageSnapshot());
  expect(store.state.engineUsage?.auth).toBeUndefined();
  store.setEngineUsage(usage({ state: "login_required", profilePath: "~/host-b" }));
  expect(JSON.stringify(store.state.engineUsage)).not.toContain("host-a");
});

it("接続先の切替後は古いソケットから遅れて届いた更新を受け付けない", () => {
  const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
  const sockets: WebSocketLike[] = [];
  const client = createWorkspaceWsClient({
    store,
    url: "wss://a.ts.net/ws",
    createSocket: () => {
      const socket: WebSocketLike = {
        readyState: 1,
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
        send() {},
        close() {},
      };
      sockets.push(socket);
      return socket;
    },
  });
  try {
    const receive = sockets[0]?.onmessage;
    const update = {
      data: JSON.stringify({
        t: "system",
        event: { type: "EngineUsageUpdated", usage: usage(), at: 1 },
      }),
    } as MessageEvent;
    receive?.(update);
    expect(store.state.engineUsage?.auth?.claude.profilePath).toContain("host-a");
    client.switchEndpoint({ url: "wss://b.ts.net/ws", resetSubscription: true });
    receive?.(update);
    expect(store.state.engineUsage).toBeNull();
    sockets[1]?.onmessage?.({
      data: JSON.stringify({
        t: "engineUsage",
        requestId: "b",
        usage: usage({ profilePath: "~/host-b" }),
      }),
    } as MessageEvent);
    expect(store.state.engineUsage?.auth?.claude.profilePath).toBe("~/host-b");
  } finally {
    client.dispose();
  }
});

it("日英で5状態、保存先、再作成時の条件、CLI 操作と再確認を表示する", async () => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [
      {
        name: "auth-test-icon",
        enforce: "pre",
        resolveId(id) {
          return id === "./Icon.js" ? "\0auth-icon" : null;
        },
        load(id) {
          return id === "\0auth-icon" ? "export function Icon(){return null}" : null;
        },
      },
      solidPlugin({ ssr: true }),
    ],
  });
  try {
    const { EngineUsagePopover } = await server.ssrLoadModule(
      "/src/components/EngineUsagePopover.tsx",
    );
    const { setLocalePreference } = await server.ssrLoadModule("/src/i18n/index.ts");
    const render = (snapshot: EngineUsageSnapshot) =>
      renderToString(() =>
        EngineUsagePopover({
          usage: snapshot,
          engineCircuits: {},
          hostName: "host-a",
          nowMs: 0,
          isConnected: true,
          canRefresh: true,
        }),
      );
    for (const locale of ["ja", "en"]) {
      setLocalePreference(locale);
      const ja = locale === "ja";
      for (const [state, label] of [
        ["not_installed", ja ? "未導入" : "Not installed"],
        ["login_required", ja ? "要ログイン" : "Sign-in required"],
        ["authenticated", ja ? "認証済み" : "Authenticated"],
        ["reauth_required", ja ? "再認証が必要" : "Sign in again"],
        ["unknown", ja ? "確認不能" : "Unable to verify"],
      ] as const) {
        const html = render(usage({ state }));
        expect(html).toContain(`data-auth-state="${state}"`);
        expect(html).toContain(label);
        expect(html).toContain("~/host-a/.claude");
        expect(html).toContain(ja ? "ホストやコンテナ" : "host or container");
        expect(html).toContain(ja ? "自動で取り込みません" : "never imports");
        const refresh = ja ? "使用量と認証状態を再確認" : "Refresh usage and sign-in status";
        expect(html).toContain(`aria-label="${refresh}"`);
        expect(html).toContain(`title="${refresh}"`);
      }
      const login = render(usage({ state: "login_required", nextAction: "login" }));
      for (const command of ["claude auth login", "codex login", "agy acp --login", "Grok CLI"])
        expect(login).toContain(command);
      expect(render(usage({ state: "unknown", nextAction: "check_profile" }))).toContain(
        "CODEX_HOME",
      );
      expect(render(createEmptyEngineUsageSnapshot())).not.toContain("data-auth-state");
    }
  } finally {
    await server.close();
  }
});
