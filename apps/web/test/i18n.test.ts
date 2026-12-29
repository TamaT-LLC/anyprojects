import { isUiLocalePreference, resolveUiLocale } from "@anyprojects/contracts";
import { createRoot } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { previewUnavailableMessage } from "../src/arena-preview.js";
import { permissionPrompt } from "../src/components/inspector-helpers.js";
import { buildMobileNavItems } from "../src/components/MobileBottomNav.js";
import {
  buildSubscriptionConfigFromDraft,
  STARTER_RECIPES,
} from "../src/components/SubscriptionsPanel.js";
import { TASK_STATUS_META } from "../src/components/task-meta.js";
import { EVIDENCE_STATUS_LABELS } from "../src/evidence.js";
import {
  createMessageSignal,
  en,
  initializeLocale,
  ja,
  locale,
  localePreference,
  resetLocaleForTests,
  setLocalePreference,
  type TranslationKey,
  t,
  tParts,
} from "../src/i18n/index.js";
import { THREAD_LABEL } from "../src/project-activity.js";
import { formatCommandFailureMessage } from "../src/store.js";
import { buildUiMap } from "../src/ui-map.js";
import { closeExplanation } from "../src/work-requests.js";

it.each(["en", "ja"] as const)("perf の名前と用途を表示する (%s)", (lang) => {
  setLocalePreference(lang);
  expect(t("Performance")).toBe(lang === "ja" ? "パフォーマンス" : "Performance");
  expect(t("Latency, throughput, memory, and rendering optimization")).toContain(
    lang === "ja" ? "描画負荷" : "rendering",
  );
});

it.each(["en", "ja"] as const)("デーモンの世代差を案内する (%s)", (lang) => {
  setLocalePreference(lang);
  const guidance = formatCommandFailureMessage({ code: "UNSUPPORTED_COMMAND", message: "unknown" });
  expect(guidance).toContain(lang === "ja" ? "適用して再起動" : "Apply & Restart");
  const message = "TypeError: Cannot read properties of undefined (reading 'type')";
  expect(formatCommandFailureMessage({ code: "COMMAND_FAILED", message })).toBe(guidance);
  expect(formatCommandFailureMessage({ code: "INTERNAL", message })).toBe(message);
  expect(formatCommandFailureMessage({ code: "INVALID_STATE", message: "busy" })).toBe("busy");
});

it.each(["en", "ja"] as const)("依頼の終了を妨げる項目と整理件数を表示する (%s)", (lang) => {
  setLocalePreference(lang);
  expect(
    formatCommandFailureMessage({
      code: "INVALID_STATE",
      message: "blocked",
      closeBlockers: ["pr_watch:abc:123", "permission:id"],
    }),
  ).toBe(
    lang === "ja"
      ? "まだ閉じられません。確認が必要な項目：PR 監視中 · 承認"
      : "Cannot close yet: Watching PR · Approval",
  );
  expect(t("Clear stopped PR watches ({p0})", { p0: 32 })).toBe(
    lang === "ja" ? "停止済みの単発監視を整理 (32)" : "Clear stopped PR watches (32)",
  );
});

it.each(["en", "ja"] as const)("依頼を閉じられない理由に内部 ID を表示しない (%s)", (lang) => {
  setLocalePreference(lang);
  const threadId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const turnId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
  const closeBlockers = [
    `worker_turn:${threadId}:${turnId}`,
    `future_blocker:${threadId}:${turnId}`,
    `constructor:${turnId}`,
    threadId,
  ];
  const expected =
    lang === "ja"
      ? "まだ閉じられません。確認が必要な項目：稼働中の Worker · その他の未完了項目"
      : "Cannot close yet: Active Worker · Other pending work";
  expect(closeExplanation(closeBlockers)).toBe(expected);
  expect(
    formatCommandFailureMessage({
      code: "INVALID_STATE",
      message: closeBlockers.join(", "),
      closeBlockers,
    }),
  ).toBe(expected);
});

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

it("右ペインと Compare は同じメタデータを使いながら言語を切り替えられる", () => {
  const queued = TASK_STATUS_META.queued;
  const panels = () => [
    permissionPrompt({ origin: "mcp_spawn_worker", toolName: "spawn_worker", toolKind: "execute" }),
    queued.label,
    THREAD_LABEL.queued,
    t("Refresh Diff"),
    EVIDENCE_STATUS_LABELS.verified_full,
    t("Compare approaches"),
    previewUnavailableMessage(undefined),
    t("Formal verification"),
    t("Subscriptions"),
    t("Remote Access"),
    t("Captured Media"),
    t("Save note"),
  ];
  const english = panels();
  for (const language of ["ja", "en", "ja"] as const) {
    setLocalePreference(language);
    expect(panels()).toEqual(
      language === "en"
        ? english
        : [
            "新しい Worker を起動しますか？",
            "順番待ち",
            "順番待ち",
            "差分を更新",
            "検証済み（完全）",
            "方法を比較",
            "プレビューを開けませんでした。",
            "形式検証",
            "自動トリガー",
            "リモート接続",
            "記録したメディア",
            "メモを保存",
          ],
    );
  }
});
it("日本語表示でも UI Map の文書見出しと画面 ID をそのまま解釈する", () => {
  setLocalePreference("ja");
  const map = buildUiMap(
    "### UI screens\n|a|b|c|d|e|f|\n|-|-|-|-|-|-|\n|Work|Tasks|Open|#tab-tasks|tasks.md|test|\n### UI transitions\n|a|b|c|\n|-|-|-|\n|Tasks|Refresh|Tasks|",
    [],
  );
  expect(map.screens.has("Tasks")).toBe(true);
  expect(map.transitions).toEqual([{ from: "Tasks", action: "Refresh", to: "Tasks" }]);
});

it("表示中のメッセージを再翻訳し、外部の文言や埋め込んだ要素を維持する", () => {
  const [message, setMessage] = createMessageSignal();
  setMessage(() => t("Unable to play media."));
  expect(message()).toBe("Unable to play media.");
  setLocalePreference("ja");
  expect(message()).toBe("メディアを再生できません。");
  expect(
    tParts("This pushes the branch and opens a pull request on GitHub against {branch}.", {
      branch: "feature/{branch}",
    }),
  ).toEqual(["ブランチをプッシュし、GitHub で ", "feature/{branch}", " 向けの PR を作成します。"]);
  setMessage("Failed");
  expect(message()).toBe("Failed");
});

it("日本語で表示操作と待機・検証・接続の状態を区別する", () => {
  setLocalePreference("ja");
  expect([t("Expand"), t("Zoom in")]).toEqual(["大きく表示", "拡大"]);
  expect([THREAD_LABEL.idle, THREAD_LABEL.queued]).toEqual(["待機中", "順番待ち"]);
  expect([EVIDENCE_STATUS_LABELS.stale, t("Expired")]).toEqual(["古い版", "期限切れ"]);
  expect([t("Closed"), t("Half-Open"), t("Open (Cooldown)")]).toEqual([
    "正常",
    "復旧確認中",
    "遮断中（再試行待ち）",
  ]);
});

it("Worker のゴミ箱操作を日英で切り替える", () => {
  setLocalePreference("ja");
  expect(t("Move worker to trash: {p0}", { p0: "A" })).toBe("Worker をゴミ箱に移動: A");
  expect(t("Move archived workers to trash")).toBe("アーカイブ済みの Worker をゴミ箱に移動");
  expect(t("Delete {p0} permanently", { p0: "A" })).toBe("「A」を完全に削除");
  setLocalePreference("en");
  expect(t("Move worker to trash: {p0}", { p0: "A" })).toBe("Move worker to trash: A");
  expect(t("Delete {p0} permanently", { p0: "A" })).toBe("Delete A permanently");
});

it("直接プレビューのエラーを日英で切り替える", () => {
  setLocalePreference("ja");
  expect(t("This file is protected and cannot be previewed.")).toBe(
    "保護対象のファイルはプレビューできません。",
  );
  expect(t("File preview is unavailable on this connection.")).toBe(
    "この接続ではファイルをプレビューできません。",
  );
  setLocalePreference("en");
  expect(t("This file is protected and cannot be previewed.")).toBe(
    "This file is protected and cannot be previewed.",
  );
  expect(t("File preview is unavailable on this connection.")).toBe(
    "File preview is unavailable on this connection.",
  );
});

it.each(["en", "ja"] as const)("Cron の下書きと編集を確認する (%s)", (lang) => {
  setLocalePreference(lang);
  for (const [index, schedule, tool, title] of [
    [4, "0 9 * * 1-5", "list_workers", "定常オペレーション整理"],
    [5, "0 10 * * 1", "propose_routing_update", "ルーティング・モデル世代検診"],
  ] as const) {
    const recipe = STARTER_RECIPES[index];
    expect(recipe.label).toBe(lang === "ja" ? title : recipe.draft.name);
    expect(recipe.draft.prompt).toContain(tool);
    expect(buildSubscriptionConfigFromDraft({ ...recipe.draft, name: "edited" })).toMatchObject({
      ok: true,
      name: "edited",
      config: { source: "cron", schedule },
    });
  }
});
