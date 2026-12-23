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
  const sent: string[] = [];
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
        send(frame) {
          sent.push(String(frame));
        },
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
    store.setEngineUsage({ ...usage(), authActions: { login: ["antigravity"], logout: [] } });
    const privateFrame = {
      data: JSON.stringify({
        t: "engineAuth.session",
        session: { state: "awaiting_input", sessionId: "s", authorizationUrl: "private-url" },
      }),
    } as MessageEvent;
    receive?.(privateFrame);
    expect(client.engineAuth().session?.sessionId).toBe("s");
    const original = client.engineAuth().session;
    client.requestEngineAuth({ kind: "resume" });
    receive?.({
      data: JSON.stringify({
        t: "engineAuth.result",
        requestId: client.authRequestId(),
        ok: true,
        session: original,
      }),
    } as MessageEvent);
    expect(client.engineAuth().session).toBe(original);
    client.requestEngineAuth({ kind: "submit", sessionId: "s", input: "private-marker" });
    expect(sent.filter((v) => v.includes("private-marker"))).toHaveLength(1);
    expect(JSON.stringify(store.state)).not.toContain("private-marker");
    expect(JSON.stringify(store.state)).not.toContain("private-url");
    client.switchEndpoint({ url: "wss://b.ts.net/ws", resetSubscription: true });
    receive?.(update);
    receive?.(privateFrame);
    expect(client.engineAuth().session).toBeUndefined();
    expect(client.authRequestId()).toBeUndefined();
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

it.each(["offline", "syncing"])("%s ではコードを送信・保存せず未送信を通知する", (mode) => {
  const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
  const sent: string[] = [];
  const socket: WebSocketLike = {
    readyState: mode === "offline" ? 3 : 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(frame) {
      sent.push(String(frame));
    },
    close() {},
  };
  const client = createWorkspaceWsClient({
    store,
    url: "wss://a.ts.net/ws",
    requireFreshMobileSnapshot: mode === "syncing",
    createSocket: () => socket,
  });
  try {
    if (mode === "syncing") socket.onopen?.(new Event("open"));
    store.setEngineUsage({ ...usage(), authActions: { login: ["antigravity"], logout: [] } });
    socket.onmessage?.({
      data: JSON.stringify({
        t: "engineAuth.session",
        session: { state: "awaiting_input", sessionId: "s" },
      }),
    } as MessageEvent);
    expect(client.canSendEngineAuth()).toBe(false);
    client.requestEngineAuth({ kind: "submit", sessionId: "s", input: "private-marker" });
    expect(client.engineAuth()).toMatchObject({
      failure: "input_unavailable",
      session: { sessionId: "s" },
    });
    expect(client.authRequestId()).toBeUndefined();
    expect(JSON.stringify([store.state, client.engineAuth(), sent])).not.toContain(
      "private-marker",
    );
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
    const { EngineLogin, takeEngineInput } = await server.ssrLoadModule(
      "/src/components/EngineLogin.tsx",
    );
    const input = { value: " private-marker " };
    expect(takeEngineInput(input)).toBe("private-marker");
    expect(input.value).toBe("");
    const render = (snapshot: EngineUsageSnapshot) =>
      renderToString(() =>
        EngineUsagePopover({
          usage: snapshot,
          authClient: { engineAuth: () => ({ ok: true }), authRequestId: () => undefined },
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
      expect(login).not.toContain("data-engine-login");
      expect(login).not.toContain("data-engine-logout");
      const enabled = render({
        ...usage({ state: "unknown" }),
        authActions: { login: ["antigravity"], logout: ["claude"] },
      });
      expect(enabled).toContain('data-engine-login="antigravity"');
      expect(enabled).toContain('data-engine-logout="claude"');
      const view = (authorizationUrl: string, ready = true, committed = false) =>
        renderToString(() =>
          EngineLogin({
            ready,
            session: {
              committed,
              engine: "antigravity",
              state: committed ? "submitting" : "awaiting_input",
              authorizationUrl,
              hostName: "alpha",
              requestedBy: "phone",
            },
          }),
        );
      expect(view("javascript:alert(1)")).not.toContain("data-login-open");
      const link =
        "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&code_challenge=abc&code_challenge_method=S256&prompt=consent&redirect_uri=unused&response_type=code&scope=test&state=fixture";
      const offline = view(link, false);
      expect(offline).toContain(ja ? "未送信です" : "Not sent.");
      expect(offline).toMatch(/data-login-submit[^>]*disabled/);
      expect(view(link, true, true)).toMatch(/data-login-cancel[^>]*disabled/);
      const html = view(link);
      expect(html).not.toContain("data-login-offline");
      expect(html).toContain(ja ? "認可コード" : "Authorization code");
      expect(html).toContain('type="password"');
      expect(html).toContain('autocomplete="off"');
      expect(html).toContain("phone");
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
