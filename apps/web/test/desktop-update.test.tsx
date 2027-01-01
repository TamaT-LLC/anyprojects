import { resolve } from "node:path";
import type {
  DesktopUpdateStatus,
  EngineId,
  EngineUsageSnapshot,
  UiLocale,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  collectNodes,
  findOne,
  getText,
  hasProp,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

let mount: (
  update: DesktopUpdateStatus,
  language: UiLocale,
  providers?: {
    engineBinaries: EngineUsageSnapshot["binaries"];
    canUpdateProviders: boolean;
    connectionStatus: "connected" | "disconnected";
    onUpdateProvider: (engine?: EngineId) => void;
  },
) => { root: TestNode; dispose: () => void; setUpdate: (update: DesktopUpdateStatus) => void };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
});

beforeAll(async () => {
  const entry = "virtual:desktop-update-entry";
  const renderer = "virtual:desktop-update-renderer";
  const built = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "desktop-update-test",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith(entry)) return `\0${entry}`;
          if (id === renderer) return `\0${renderer}`;
          return null;
        },
        load(id) {
          if (id === `\0${renderer}`) return universalRendererSource;
          if (id === `\0${entry}`)
            return `
          import {render,createElement} from "${renderer}";
          import {createComponent,createSignal} from "solid-js";
          import {SystemStatusBar} from "/src/components/SystemStatusBar.tsx";
          import {SettingsTelemetrySections} from "/src/components/SettingsPanels.tsx";
          import {setLocalePreference} from "/src/i18n/index.ts";
          export function mount(initial, language, providers) {
            setLocalePreference(language);
            const root=createElement("main");
            const [update,setUpdate]=createSignal(initial);
            const props={get desktopUpdate(){return update()},connectionStatus:"connected",engineCircuits:{},autonomousTurnsSinceUser:0,...providers};
            const dispose=render(()=>[createComponent(SystemStatusBar,props),createComponent(SettingsTelemetrySections,props)],root);
            return {root,setUpdate,dispose};
          }`;
          return null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: {
      write: false,
      lib: { entry, formats: ["es"], fileName: "entry" },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const out = Array.isArray(built) ? built[0] : built;
  const chunk = out && "output" in out ? out.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("更新 UI のテストをビルドできません");
  ({ mount } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
});
const available = { kind: "available", version: "0.3.0", bootVersion: "0.2.1" } as const;
function setup(update: DesktopUpdateStatus, language: UiLocale = "en") {
  const mounted = mount(update, language);
  dispose = mounted.dispose;
  return {
    ...mounted,
    banner: findOne(mounted.root, (n) => hasProp(n, "role", "status")),
    settings: findOne(mounted.root, (n) => n.tag === "section"),
  };
}

it.each(["ja", "en"] as const)(
  "プロバイダーの版・導入元・個別と一括の操作を表示する (%s)",
  (language) => {
    const status = {
      version: "2.1.358",
      source: "managed",
      selfUpdateSupported: true,
      selfUpdateBlockedReason: null,
      updating: false,
      pendingIdle: false,
      lastCheckedAt: null,
      lastUpdatedAt: null,
      updateError: null,
    } as const;
    const onUpdateProvider = vi.fn();
    const { root, dispose: cleanup } = mount(available, language, {
      connectionStatus: "connected",
      canUpdateProviders: true,
      onUpdateProvider,
      engineBinaries: {
        claude: status,
        codex: { ...status, source: "bundled", version: "0.180.0" },
        antigravity: {
          ...status,
          source: "local_cli",
          version: "1.6.7",
          selfUpdateSupported: false,
          selfUpdateBlockedReason: "externally_managed",
        },
        grok: {
          ...status,
          source: "unresolved",
          version: null,
          selfUpdateSupported: false,
          selfUpdateBlockedReason: "not_installed",
        },
      },
    });
    dispose = cleanup;
    const section = findOne(root, (n) => hasProp(n, "data-provider-updates", "true"));
    expect(collectNodes(section, (n) => hasProp(n, "data-provider-card"))).toHaveLength(4);
    expect(collectNodes(section, (n) => hasProp(n, "data-update-provider"))).toHaveLength(2);
    expect(getText(findOne(section, (n) => hasProp(n, "data-provider-version", "claude")))).toBe(
      "v2.1.358",
    );
    expect(getText(section)).toContain(language === "ja" ? "外部管理" : "Externally managed");
    expect(getText(section)).toContain(language === "ja" ? "未導入" : "Not installed");
    const one = findOne(section, (n) => hasProp(n, "data-update-provider", "codex"));
    const all = findOne(section, (n) => hasProp(n, "data-update-all-providers"));
    expect(all.props["disabled"]).toBeFalsy();
    (one.props["onClick"] as () => void)();
    (all.props["onClick"] as () => void)();
    expect(onUpdateProvider.mock.calls).toEqual([["codex"], []]);
  },
);
it.each(["updating", "offline", "forbidden"] as const)("更新ボタンを無効化する (%s)", (mode) => {
  const status = {
    version: "2.1.358",
    source: "managed",
    selfUpdateSupported: true,
    selfUpdateBlockedReason: null,
    updating: mode === "updating",
    pendingIdle: false,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    updateError: null,
  } as const;
  const { root, dispose: cleanup } = mount(available, "ja", {
    connectionStatus: mode === "offline" ? "disconnected" : "connected",
    canUpdateProviders: mode !== "forbidden",
    onUpdateProvider: vi.fn(),
    engineBinaries: {
      claude: status,
      codex: { ...status, updating: false, updateError: "update_failed" },
      antigravity: status,
      grok: { ...status, updating: false, pendingIdle: true },
    },
  });
  dispose = cleanup;
  const section = findOne(root, (n) => hasProp(n, "data-provider-updates"));
  expect(findOne(section, (n) => hasProp(n, "data-update-all-providers")).props["disabled"]).toBe(
    true,
  );
  expect(getText(section)).toContain("ターン終了待ち");
  expect(getText(section)).toContain("更新に失敗しました");
  if (mode === "forbidden")
    expect(collectNodes(section, (n) => hasProp(n, "data-update-provider"))).toHaveLength(0);
  else
    expect(
      findOne(section, (n) => hasProp(n, "data-update-provider", "claude")).props["disabled"],
    ).toBe(true);
});
it("延期理由を表示し、解消したら消す", () => {
  const { settings, setUpdate } = setup({ ...available, deferredReason: "unsaved_drafts" }, "ja");
  expect(getText(settings)).toContain("未保存の下書きがあります");
  setUpdate(available);
  expect(getText(settings)).not.toContain("未保存の下書きがあります");
});

it.each(["ja", "en"] as const)(
  "移動先と再起動の案内をバナーと設定に表示し、適用ボタンは出さない (%s)",
  (language) => {
    const { banner, settings } = setup({ ...available, manualUpdate: "translocated" }, language);
    for (const node of [banner, settings]) {
      expect(getText(node)).toContain("/Applications");
      expect(getText(node)).toContain(language === "ja" ? "開き直" : "reopen");
      expect(hasProp(node, "data-desktop-update-manual", "translocated")).toBe(true);
    }
    expect(collectNodes(banner, (n) => n.tag === "button")).toHaveLength(0);
    expect(collectNodes(settings, (n) => n.tag === "button").map(getText)).toEqual([
      language === "ja" ? "更新を確認" : "Check for updates",
    ]);
  },
);

it.each([
  ["apt", "apt"],
  ["readonly", "read-only"],
  ["signature", "signature"],
] as const)("設定で %s の案内と既存のエラーを両方表示する", (manualUpdate, fragment) => {
  const { settings, banner } = setup({ ...available, manualUpdate, error: "diagnostic" });
  expect(getText(settings)).toContain(fragment);
  expect(getText(settings)).toContain("diagnostic");
  expect(getText(banner)).not.toContain("Retry");
});

it.each(["ja", "en"] as const)(
  "復元失敗時は原因と再インストールの案内を残し再試行を出さない (%s)",
  (language) => {
    const { banner, settings, setUpdate } = setup({ ...available, error: "retryable" }, language);
    setUpdate({
      ...available,
      source: "github_release",
      manualUpdate: "rollback_failed",
      error: "restore refused",
    });
    for (const node of [banner, settings]) {
      expect(getText(node)).toContain(language === "ja" ? "再インストール" : "Reinstall");
      expect(getText(node)).toContain("restore refused");
    }
    expect(findOne(settings, (n) => n.tag === "button").props["disabled"]).toBe(true);
    expect(collectNodes(banner, (n) => n.tag === "button")).toHaveLength(0);
  },
);

it.each(["ja", "en"] as const)("エラー時は注意色と再試行を表示する (%s)", (language) => {
  const { banner } = setup({ ...available, error: "EPERM" }, language);
  expect(getText(banner)).toContain(
    language === "ja" ? "直近の更新エラー: EPERM" : "Last update error: EPERM",
  );
  expect(banner.props["data-tone"]).toBe("caution");
  expect(banner.props["data-desktop-update-error"]).toBe("true");
  expect(getText(findOne(banner, (n) => n.tag === "button"))).toBe(
    language === "ja" ? "再試行" : "Retry",
  );
});

it("開始拒否を表示し、再試行の成功と状態遷移で消す", async () => {
  const install = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, message: "busy" })
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, message: "busy" });
  vi.stubGlobal("window", {
    anyprojectsDesktop: {
      getStatus: vi.fn(),
      onStatus: vi.fn(),
      checkForUpdates: vi.fn(),
      setAutoApplyLocalBuilds: vi.fn(),
      drainAndInstallUpdate: install,
    },
  });
  const { banner, setUpdate, root } = setup(available);
  const click = () =>
    (findOne(banner, (n) => n.tag === "button").props["onClick"] as () => Promise<void>)();
  await click();
  expect(getText(banner)).toContain("busy");
  await click();
  expect(getText(banner)).not.toContain("busy");
  await click();
  expect(getText(banner)).toContain("busy");
  setUpdate({ kind: "in_progress", version: "0.3.0", stage: "validating" });
  setUpdate(available);
  expect(getText(root)).not.toContain("busy");
});
