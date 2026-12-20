import { isUiLocalePreference, resolveUiLocale } from "@anyprojects/contracts";
import { createRoot } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { buildMobileNavItems } from "../src/components/MobileBottomNav.js";
import {
  en,
  initializeLocale,
  ja,
  locale,
  localePreference,
  resetLocaleForTests,
  setLocalePreference,
  type TranslationKey,
  t,
} from "../src/i18n/index.js";

afterEach(() => {
  resetLocaleForTests();
  vi.unstubAllGlobals();
});
it("明示設定を優先し、システム言語を解決する", () => {
  expect(resolveUiLocale("system", "JA-jp")).toBe("ja");
  expect(resolveUiLocale("system", "ja")).toBe("ja");
  expect(resolveUiLocale("system", null)).toBe("en");
  expect(resolveUiLocale("system", "de")).toBe("en");
  expect(resolveUiLocale("ja", "en")).toBe("ja");
  expect(resolveUiLocale("en", "ja")).toBe("en");
  expect(isUiLocalePreference("fr")).toBe(false);
  expect(locale()).toBe("en");
  resetLocaleForTests("ja-JP");
  expect(locale()).toBe("ja");
});
it("全キーの値と置換トークンが一致する", () => {
  const tokens = (s: string) => s.match(/\{\w+\}/g)?.sort() ?? [];
  expect(Object.keys(en).sort()).toEqual(Object.keys(ja).sort());
  for (const k of Object.keys(en) as TranslationKey[]) {
    expect(ja[k].trim(), k).not.toBe("");
    expect(en[k].trim(), k).not.toBe("");
    expect(tokens(ja[k]), k).toEqual(tokens(en[k]));
  }
});
it("既存のモバイルナビ、HTML 言語、保存値とデスクトップが同期する", () => {
  const setItem = vi.fn(),
    setLocale = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("document", { documentElement: { lang: "" } });
  vi.stubGlobal("localStorage", { setItem, removeItem: vi.fn() });
  vi.stubGlobal("window", { anyprojectsDesktop: { setLocalePreference: setLocale } });
  const items = buildMobileNavItems({
    attentionCount: 0,
    workDisabled: false,
    showHostsTab: false,
  });
  for (const language of ["ja", "en"] as const) {
    setLocalePreference(language);
    expect(localePreference()).toBe(language);
    expect(t("Download {p0}", { p0: "safe.svg" })).toBe(
      language === "ja" ? "safe.svg をダウンロード" : "Download safe.svg",
    );
    expect(items[2]?.label).toBe(language === "ja" ? "受信トレイ" : "Inbox");
    expect(document.documentElement.lang).toBe(language);
    expect(setItem).toHaveBeenCalledWith("anyprojects.ui.locale", language);
    expect(setLocale).toHaveBeenCalledWith(language);
    expect(t("{count}s", { count: 5 })).toBe(language === "ja" ? "5秒" : "5s");
  }
});

it("日本語でも製品名と Tasks・Context の表記を維持する", () => {
  expect(ja.Tasks).toBe("Tasks");
  expect(ja.Context).toBe("Context");
  expect(ja["Shared Context"]).toBe("Shared Context");
  expect(ja["Task Board"]).toBe("Task Board");
  expect(Object.values(ja).join("\n")).not.toContain("Anyプロジェクト");
});
it("承認件数は各言語の単数・複数表記を使う", () => {
  for (const count of [1, 2]) {
    const key = count === 1 ? "{count} approval" : "{count} approvals";
    setLocalePreference("ja");
    expect(t(key, { count })).toBe(`承認待ち ${count} 件`);
    setLocalePreference("en");
    expect(t(key, { count })).toBe(count === 1 ? "1 approval" : "2 approvals");
  }
});
it("別オリジンの初期化やシステム言語の変更ではデスクトップに書き戻さない", async () => {
  const set = vi.fn().mockResolvedValue({ ok: true });
  const host = new EventTarget();
  vi.stubGlobal(
    "window",
    Object.assign(host, {
      anyprojectsDesktop: {
        getStatus: async () => ({ localePreference: "ja" }),
        setLocalePreference: set,
      },
    }),
  );
  vi.stubGlobal("document", { documentElement: { lang: "" } });
  const dispose = createRoot((dispose) => {
    initializeLocale();
    return dispose;
  });
  try {
    await Promise.resolve();
    expect(localePreference()).toBe("ja");
    host.dispatchEvent(new Event("languagechange"));
    expect(document.documentElement.lang).toBe("ja");
    expect(set).not.toHaveBeenCalled();
    setLocalePreference("system");
    expect(set).toHaveBeenCalledExactlyOnceWith("system");
  } finally {
    dispose();
  }
});
it("遅れて届いたデスクトップ設定より手動の選択を優先する", async () => {
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      anyprojectsDesktop: { getStatus: async () => ({ localePreference: "ja" }) },
    }),
  );
  const dispose = createRoot((dispose) => {
    initializeLocale();
    return dispose;
  });
  try {
    setLocalePreference("en");
    await Promise.resolve();
    expect(localePreference()).toBe("en");
  } finally {
    dispose();
  }
});
