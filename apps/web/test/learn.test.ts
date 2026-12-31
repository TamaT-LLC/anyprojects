import { describe, expect, it, vi } from "vitest";
import { buildComposerCommandOptions } from "../src/command-options.js";
import { diagramSelection } from "../src/components/diagram.js";
import { quotedPrompt, selectedReplyMarkdown, selectionText } from "../src/components/selection.js";
import {
  loadMobileModelPreferences,
  loadPersistedUiSession,
  saveMobileModelPreferences,
  savePersistedUiSession,
} from "../src/ui-session-storage.js";

describe("通常 Chat の図解解説", () => {
  it("エンジンの /learn を保ち、同名の /diagram は外部コマンドを優先する", () => {
    const engineCommands = [
      { name: "learn", description: "Engine", kind: "command", source: "session" },
      { name: "Diagram", description: "Project", kind: "skill", source: "project" },
    ] as const;
    const options = (workspace: boolean) =>
      buildComposerCommandOptions({
        includeWorkspaceCommands: workspace,
        diagramLabel: "図解解説",
        engineCommands,
      });
    expect(options(false).filter((o) => o.name === "learn")).toMatchObject([
      { source: "session", trigger: "/learn" },
    ]);
    expect(options(false).filter((o) => o.name.toLowerCase() === "diagram")).toMatchObject([
      { source: "project", description: "Project" },
      { id: "builtin-diagram", trigger: "/diagram", description: "図解解説" },
    ]);
    expect(options(true).some((o) => o.id === "builtin-diagram")).toBe(false);
  });
  it("回答の .ap-markdown 自体を選択でき、別の回答にまたがる選択は拒否する", () => {
    class Markdown {
      closest(selector: string) {
        return selector.endsWith(".ap-markdown") ? this : null;
      }
    }
    vi.stubGlobal("Element", Markdown);
    try {
      const reply = new Element();
      const text = { parentElement: reply } as Text;
      expect(selectedReplyMarkdown({ anchorNode: reply, focusNode: reply })).toBe(reply);
      expect(selectedReplyMarkdown({ anchorNode: reply, focusNode: text })).toBe(reply);
      expect(selectedReplyMarkdown({ anchorNode: text, focusNode: reply })).toBe(reply);
      expect(selectedReplyMarkdown({ anchorNode: reply, focusNode: new Element() })).toBeNull();
      expect(selectedReplyMarkdown({ anchorNode: reply, focusNode: null })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("旧 WebKit の位置引数、通常の範囲の順に試し、図解外の選択は拒否する", () => {
    const inside = {};
    const range = { startContainer: inside, endContainer: inside };
    const outside = { ...range, endContainer: {} };
    let legacy = true;
    let fallback = outside;
    const root = {
      contains: (node: unknown) => node === inside,
      getSelection: () => ({
        rangeCount: 1,
        getComposedRanges(arg: unknown) {
          if (legacy && arg === root) return [range];
          throw new TypeError();
        },
        getRangeAt: () => fallback,
        toString: () => "Steps",
      }),
    } as unknown as ShadowRoot;
    expect(diagramSelection(root)).toBe("Steps");
    legacy = false;
    expect(diagramSelection(root)).toBe("");
    fallback = range;
    expect(diagramSelection(root)).toBe("Steps");
  });
  it("改行や空白をまとめ、絵文字を分断せず400文字で引用する", () => {
    expect(selectionText("  \n\t")).toBe("");
    const text = "🌏".repeat(400);
    expect(selectionText(`  ${text}余分`)).toBe(text);
    expect(quotedPrompt({ text: "  語句\n  次 ", sourceTitle: "章\n 1" }, "  なぜ？  ")).toBe(
      "> [章 1] 語句 次\n\nなぜ？",
    );
    expect(quotedPrompt({ text: "Term" }, "")).toBe("> Term\n\nExplain this part in more detail.");
    expect(quotedPrompt({ text: "一語" }, "質問")).toBe("> 一語\n\n質問");
  });
  it("セッションとモバイルのホスト別に図解解説の設定を保存し、文字列は取り込まない", () => {
    const values = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return values.size;
      },
      clear: () => values.clear(),
      key: (index) => [...values.keys()][index] ?? null,
      removeItem: (key) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
      getItem: (key: string) => values.get(key) ?? null,
    };
    const learnByThread = { new: true, a: false, b: true };
    savePersistedUiSession({ learnByThread }, storage);
    expect(loadPersistedUiSession(storage).learnByThread).toEqual(learnByThread);
    saveMobileModelPreferences(
      "phone",
      { learnByThread: { ...learnByThread, bad: "secret" } as unknown as Record<string, boolean> },
      storage,
    );
    expect(loadMobileModelPreferences("phone", storage).learnByThread).toEqual(learnByThread);
    expect(loadMobileModelPreferences("other", storage).learnByThread).toBeUndefined();
    expect([...values.values()].join("")).not.toContain("secret");
  });
});
