import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { resetLocaleForTests, setLocalePreference } from "../src/i18n/index.js";
import {
  onboardingDisabledReason,
  type StartVerificationOnboarding,
  verificationPrompt,
} from "../src/verification-onboarding.js";
import { buildVerificationPanel } from "./formal-verification-harness.js";

const empty = { hasHarness: false, boundaries: [], tla: [], lean: [], ui: [] };
const partial = {
  ...empty,
  hasHarness: true,
  boundaries: [{ id: "biome.json", title: "biome.json", sourcePath: "biome.json" }],
};
const ready = {
  synced: true,
  allowed: true,
  acceptsTurns: true,
  coordinator: { status: "idle" },
  pendingQuestion: false,
  sending: false,
} as const;
let mount: Awaited<ReturnType<typeof buildVerificationPanel>>;
beforeAll(async () => {
  mount = await buildVerificationPanel();
}, 15000);
afterEach(() => resetLocaleForTests());

it("未導入時は全タブと境界のガイドを表示し、全体診断を依頼できる", async () => {
  const start = vi.fn<StartVerificationOnboarding>();
  const panel = mount({}, { catalog: empty, start });
  try {
    await vi.waitFor(() => expect(panel.find("data-verify-guide", "boundaries")).toBeDefined());
    for (const layer of ["boundaries", "tla", "lean", "ui"]) {
      const tab = panel.find("data-verify-layer", layer);
      expect(tab).toBeDefined();
      expect(tab?.disabled).toBeFalsy();
      expect(tab?.["aria-pressed"]).toBe(layer === "boundaries");
    }
    panel.find("data-verify-diagnose-all", "")?.onClick();
    expect(start).toHaveBeenCalledWith({
      catalog: expect.objectContaining(empty),
      layer: undefined,
    });
    expect(panel.text()).not.toMatch(/NaN|undefined|Approve|Deny/);
  } finally {
    panel.dispose();
  }
});

it("biome.json だけのリポジトリで TLA+ 0 を選んでも戻らず、件数と対象層を日英で渡す", async () => {
  const send = vi.fn();
  const panel = mount(
    {},
    {
      catalog: partial,
      start: ({ catalog, layer }) => send(verificationPrompt("demo", catalog, layer)),
    },
  );
  try {
    await vi.waitFor(() => expect(panel.find("data-verify-onboarding-callout", "")).toBeDefined());
    expect(panel.find("data-verify-layer", "boundaries")?.["aria-pressed"]).toBe(true);
    panel.find("data-verify-layer", "tla")?.onClick();
    for (const lang of ["en", "ja"] as const) {
      panel.setLocalePreference(lang);
      setLocalePreference(lang);
      expect(panel.find("data-verify-layer", "tla")?.["aria-pressed"]).toBe(true);
      expect(panel.find("data-verify-guide", "tla")).toBeDefined();
      panel.find("data-verify-propose-layer", "tla")?.onClick();
      const text = send.mock.lastCall?.[0] as string;
      expect(text.split("\n")).toHaveLength(3);
      expect(text).toContain("demo");
      expect(text).toContain("Boundaries 1 / TLA+ 0 / Lean 4 0 / UI & Feature Map 0");
      expect(text).toContain('get_verification_playbook(phase="assess", layer="tla")');
      expect(text).toContain(
        lang === "ja"
          ? "ファイル変更や Worker の起動はしない"
          : "Do not change files or start Workers",
      );
    }
  } finally {
    panel.dispose();
  }
});

it("Worker では依頼を隠し main に戻ると初期レイヤーを選び直す", async () => {
  const panel = mount({}, { catalog: partial, start: vi.fn() });
  try {
    await vi.waitFor(() => expect(panel.find("data-verify-layer", "tla")).toBeDefined());
    panel.source("w");
    await vi.waitFor(() => expect(panel.find("data-verify-switch-main", "")).toBeDefined());
    panel.find("data-verify-layer", "tla")?.onClick();
    expect(panel.find("data-verify-diagnose-all", "")).toBeUndefined();
    expect(panel.find("data-verify-propose-layer", "tla")).toBeUndefined();
    panel.find("data-verify-switch-main", "")?.onClick();
    await vi.waitFor(() =>
      expect(panel.find("data-verify-layer", "boundaries")?.["aria-pressed"]).toBe(true),
    );
    expect(panel.find("data-verify-diagnose-all", "")).toBeDefined();
  } finally {
    panel.dispose();
  }
});

it("送信不可の理由を本文に表示して両方の依頼を無効にする", async () => {
  expect(onboardingDisabledReason(ready)).toBeUndefined();
  for (const change of [
    { allowed: false },
    { acceptsTurns: false },
    { synced: false },
    { coordinator: undefined },
    { pendingQuestion: true },
    { sending: true },
    ...(["queued", "running", "awaiting_permission"] as const).map((status) => ({
      coordinator: { status },
    })),
  ]) {
    const reason = onboardingDisabledReason({ ...ready, ...change });
    const start = vi.fn();
    const panel = mount({}, { catalog: empty, start, reason });
    try {
      await vi.waitFor(() =>
        expect(panel.find("data-verify-onboarding-disabled-reason", "")).toBeDefined(),
      );
      expect(panel.text()).toContain(reason);
      for (const button of [
        panel.find("data-verify-diagnose-all", ""),
        panel.find("data-verify-propose-layer", "boundaries"),
      ]) {
        expect(button?.disabled).toBe(true);
        button?.onClick();
      }
      expect(start).not.toHaveBeenCalled();
    } finally {
      panel.dispose();
    }
  }
});

it("Git 未接続なら設定へ移動できる", () => {
  const settings = vi.fn();
  const panel = mount({}, { noRepo: true, settings });
  try {
    expect(panel.text()).toContain("Connect a Git repository");
    panel.find("data-verify-open-settings", "")?.onClick();
    expect(settings).toHaveBeenCalledOnce();
  } finally {
    panel.dispose();
  }
});

it("更新・リポジトリ変更・Worker 切替で Suspense に戻らず、対象変更時だけ選択を初期化する", async () => {
  const start = vi.fn<StartVerificationOnboarding>();
  const panel = mount(
    { "biome.json": "first config", "Proof.lean": "second proof" },
    {
      catalog: partial,
      secondCatalog: {
        ...empty,
        hasHarness: true,
        lean: [{ id: "proof", title: "Proof", sourcePath: "Proof.lean" }],
      },
      start,
    },
  );
  const selected = (layer: string) => panel.find("data-verify-layer", layer)?.["aria-pressed"];
  const loading = () => {
    expect(panel.fallbacks()).toBe(0);
    expect(panel.find("aria-label", "Refresh")?.disabled).toBe(true);
    expect(panel.text()).toContain("Loading…");
  };
  try {
    await vi.waitFor(() => expect(panel.text()).toContain("first config"));
    expect(selected("boundaries")).toBe(true);
    panel.find("data-verify-layer", "tla")?.onClick();
    panel.find("aria-label", "Refresh")?.onClick();
    loading();
    await vi.waitFor(() => expect(selected("tla")).toBe(true));
    panel.repository("other");
    loading();
    await vi.waitFor(() => expect(panel.text()).toContain("second proof"));
    expect(selected("lean")).toBe(true);
    expect(panel.text()).not.toContain("first config");
    panel.find("data-verify-diagnose-all", "")?.onClick();
    expect(start).toHaveBeenCalledWith({
      catalog: expect.objectContaining({ repoId: "other", boundaries: [] }),
      layer: undefined,
    });
    panel.repository("r");
    loading();
    await vi.waitFor(() => expect(panel.text()).toContain("first config"));
    panel.source("w");
    loading();
    await vi.waitFor(() => expect(panel.find("data-verify-switch-main", "")).toBeDefined());
    panel.find("data-verify-switch-main", "")?.onClick();
    loading();
    await vi.waitFor(() => expect(panel.text()).toContain("first config"));
    expect(panel.fallbacks()).toBe(0);
  } finally {
    panel.dispose();
  }
});

it("未接続なら診断を無効にし、接続と同期を待つ理由を表示する", () => {
  const start = vi.fn();
  const panel = mount({}, { connected: false, start });
  try {
    const button = panel.find("data-verify-diagnose-all", "");
    expect(button?.disabled).toBe(true);
    expect(panel.find("data-verify-onboarding-disabled-reason", "")).toBeDefined();
    expect(panel.text()).toContain("Wait for the workspace to connect and finish syncing.");
    button?.onClick();
    expect(start).not.toHaveBeenCalled();
    expect(panel.fallbacks()).toBe(0);
  } finally {
    panel.dispose();
  }
});

it("ソースの初回表示から行を折り返す", async () => {
  const panel = mount({ "biome.json": "x".repeat(200) }, { catalog: partial });
  try {
    await vi.waitFor(() =>
      expect(panel.find("class", "ap-ui-code ap-scroll fv-source fv-wrap")).toBeDefined(),
    );
  } finally {
    panel.dispose();
  }
});
