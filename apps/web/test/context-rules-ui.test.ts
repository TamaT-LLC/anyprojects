import { resolve } from "node:path";
import type { RepositoryInstructions, SharedContextSection } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { RequestProjectInstructions } from "../src/components/InstructionFilesPanel.js";
import type {
  ReplaceContextSectionInput,
  RuleDraftState,
} from "../src/components/shared-context-drafts.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

interface Harness {
  root: TestNode;
  setConnected(value: boolean): void;
  setSections(value: readonly SharedContextSection[]): void;
  setRule(value: { draft: RuleDraftState; saving: boolean }): void;
  dispose(): void;
}
let mount: (
  request: RequestProjectInstructions,
  save: (input: ReplaceContextSectionInput) => void,
) => Harness;
let ui: Harness | undefined;

beforeAll(async () => {
  const renderer = "virtual:context-renderer";
  const entry = "virtual:context-entry";
  const source = `
    import { createSignal } from "solid-js";
    import { createComponent, createElement, render } from "${renderer}";
    import { SharedContextPanel } from "/src/components/SharedContextPanel.tsx";
    import { setLocalePreference } from "/src/i18n/index.ts";
    export function mount(request, onReplaceContextSection) {
      setLocalePreference("en");
      const root = createElement("div");
      const [connected, setConnected] = createSignal(true);
      const [sections, setSections] = createSignal([]);
      const [rule, setRule] = createSignal({ draft: undefined, saving: false });
      const noop = () => {};
      const dispose = render(() => createComponent(SharedContextPanel, {
        projectId: "p", threads: {}, selectedDoc: "architecture", reviewProposals: false,
        repositories: [{ id: "r", projectId: "p", rootPath: "/repo", isPrimary: true, defaultBaseBranch: "main" }],
        requestInstructions: request, onReplaceContextSection,
        get isConnected() { return connected(); },
        get rule() {
          return { ...rule(), focus: false, onFocused: noop, onChange: noop, onSave: () => true };
        },
        get sharedContext() {
          return {
            entries: [], proposals: [], overallVersion: 1,
            docs: { architecture: { projectId: "p", docName: "architecture", version: 3, sections: sections(), updatedAt: 1 } },
          };
        },
      }), root);
      return { root, setConnected, setSections, setRule, dispose };
    }
  `;
  const built = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "context-harness",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Icon.js")) return "\0icon";
          if (id.endsWith(entry)) return `\0${entry}`;
          return id === renderer ? `\0${renderer}` : null;
        },
        load(id) {
          if (id === "\0icon") return "export const Icon = () => null;";
          if (id === `\0${entry}`) return source;
          return id === `\0${renderer}` ? universalRendererSource : null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: { write: false, lib: { entry, formats: ["es"], fileName: "entry" } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("Context の画面をビルドできません");
  ({ mount } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
}, 20000);
afterEach(() => {
  ui?.dispose();
  ui = undefined;
});

const repository: RepositoryInstructions = {
  repoId: "r",
  available: true,
  files: [{ path: "AGENTS.md", byteSize: 4 }],
  skills: [],
  skillsTruncated: false,
};
const section = (sectionId: string, heading: string): SharedContextSection => ({
  sectionId,
  heading,
  body: "既存の本文",
});
function setup(request: RequestProjectInstructions = async () => [repository]) {
  const save = vi.fn<(input: ReplaceContextSectionInput) => void>();
  ui = mount(request, save);
  const { root } = ui;
  const button = (label: string) =>
    findOne(root, (node) => node.tag === "button" && getText(node) === label);
  const field = (label: string) => findOne(root, (node) => node.props["aria-label"] === label);
  const input = (label: string, value: string) =>
    (field(label).props.onInput as (event: unknown) => void)({ currentTarget: { value } });
  const submit = () =>
    (findOne(root, (node) => node.tag === "form").props.onSubmit as (event: unknown) => void)({
      preventDefault() {},
    });
  return { ...ui, save, button, field, input, submit };
}
const click = (node: TestNode) => (node.props.onClick as () => void)();

it("手入力の新規セクションは、入力中に同じ ID のルールが保存されても置き換えない", () => {
  const { button, input, submit, save, setSections } = setup();
  click(button("+ Section"));
  input("New Section Heading", "日本語の見出し");
  input("New Section Body", "手入力の本文");
  setSections([section("section", "会話から保存したルール")]);
  submit();
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.lastCall?.[0]).toMatchObject({
    sectionId: "section-2",
    heading: "日本語の見出し",
    expectedVersion: 3,
  });
});

it("使用中の ID を指定した新規セクションは保存せず、理由を示す", () => {
  const { root, button, input, field, submit, save, setSections } = setup();
  click(button("+ Section"));
  input("New Section Heading", "Flow");
  input("New Section ID", " flow ");
  expect(button("Save section").props.disabled).toBe(false);
  setSections([section("flow", "Flow")]);
  expect(button("Save section").props.disabled).toBe(true);
  expect(field("New Section ID").props["aria-invalid"]).toBe(true);
  expect(getText(root)).toContain("This section ID is already used.");
  submit();
  expect(save).not.toHaveBeenCalled();
  input("New Section ID", "flow-b");
  submit();
  expect(save.mock.lastCall?.[0]).toMatchObject({ sectionId: "flow-b" });
});

it("ルールを追記している間は、そのセクションの編集を始めない", () => {
  const { field, setSections, setRule } = setup();
  setSections([section("a", "A"), section("b", "B")]);
  const draft: RuleDraftState = {
    destination: "architecture",
    sectionId: "a",
    title: "",
    body: "追記",
    sourceThreadId: null,
  };
  const disabled = () =>
    ["Edit Section A", "Edit Section B"].map((label) => field(label).props.disabled);
  setRule({ draft, saving: true });
  expect(disabled()).toEqual([true, false]);
  setRule({ draft, saving: false });
  expect(disabled()).toEqual([false, false]);
});

it("Claude が AGENTS.md を読まない理由を、実際に見つかったファイルで示す", async () => {
  const agents = { path: "AGENTS.md", byteSize: 4 } as const;
  const cases: [RepositoryInstructions["files"], string, string][] = [
    [[agents], "native", "stops reading this if you add CLAUDE.md, .claude/CLAUDE.md"],
    [
      [agents, { path: "CLAUDE.md", byteSize: 1 }],
      "conditional",
      "skips AGENTS.md because this repository has CLAUDE.md.",
    ],
    [
      [agents, { path: ".claude/CLAUDE.md", byteSize: 1 }],
      "conditional",
      "skips AGENTS.md because this repository has .claude/CLAUDE.md.",
    ],
    [
      [agents, { path: "CLAUDE.md", byteSize: null }],
      "conditional",
      "CLAUDE.md is a link that wasn't checked. Claude Code may skip AGENTS.md",
    ],
    [
      [agents, { path: "CLAUDE.md", byteSize: null }, { path: ".claude/CLAUDE.md", byteSize: 1 }],
      "conditional",
      "skips AGENTS.md because this repository has .claude/CLAUDE.md.",
    ],
  ];
  for (const [files, support, note] of cases) {
    const { root } = setup(async () => [{ ...repository, files }]);
    const details = findOne(root, (node) => "data-instruction-files" in node.props);
    (details.props.onToggle as (event: unknown) => void)({ currentTarget: { open: true } });
    await vi.waitFor(() => expect(getText(details)).toContain(note));
    const badge = (path: string, engine: string) =>
      findOne(
        findOne(details, (node) => node.props["data-instruction-file"] === path),
        (node) => node.props["data-engine"] === engine,
      );
    expect(badge("AGENTS.md", "claude").props["data-support"]).toBe(support);
    expect(badge("AGENTS.md", "codex").props["data-support"]).toBe("native");
    const override = files.find((file) => file.path === "CLAUDE.md");
    if (override) {
      const checked = override.byteSize !== null;
      const { props } = badge("CLAUDE.md", "claude");
      expect(props["data-support"]).toBe(checked ? "native" : "conditional");
      expect(String(props.title).includes("The link wasn't checked.")).toBe(!checked);
    }
    ui?.dispose();
  }
});

it("適用状況を開いたまま切断すると状態を示し、再接続で自動的に確認し直す", async () => {
  const replies: ((value: readonly RepositoryInstructions[] | null) => void)[] = [];
  const request = vi.fn<RequestProjectInstructions>(
    () => new Promise((resolve) => replies.push(resolve)),
  );
  const { root, setConnected } = setup(request);
  const details = findOne(root, (node) => "data-instruction-files" in node.props);
  const alerts = () => collectNodes(details, (node) => node.props.role === "alert");
  expect(request).not.toHaveBeenCalled();
  (details.props.onToggle as (event: unknown) => void)({ currentTarget: { open: true } });
  expect(request).toHaveBeenCalledTimes(1);

  // 応答前の切断。失敗ではなくオフラインとして示し、再接続で再試行する。
  setConnected(false);
  replies[0]?.(null);
  await Promise.resolve();
  expect(alerts()).toEqual([]);
  expect(getText(details)).toContain("Offline.");
  setConnected(true);
  expect(request).toHaveBeenCalledTimes(2);
  replies[1]?.([repository]);
  await vi.waitFor(() => expect(getText(details)).toContain("AGENTS.md"));
  expect(getText(details)).not.toContain("Offline.");

  // 取得後の切断。前回の結果を残したまま、再接続で更新する。
  setConnected(false);
  expect(getText(details)).toContain("AGENTS.md");
  setConnected(true);
  expect(request).toHaveBeenCalledTimes(3);
  replies[2]?.([{ ...repository, files: [{ path: ".gemini/GEMINI.md", byteSize: 1 }] }]);
  await vi.waitFor(() => expect(getText(details)).toContain("only in your home folder"));
  expect(getText(details)).not.toContain("AGENTS.md");
});
