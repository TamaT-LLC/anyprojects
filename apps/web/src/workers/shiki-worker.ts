import type { HighlighterCore, LanguageInput } from "shiki/core";
import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import {
  createPlainTokens,
  type HighlightedLines,
  type ShikiWorkerRequest,
  type ShikiWorkerResponse,
  type SupportedShikiLang,
} from "../diff-parser.js";

const THEME_NAME = "github-dark-default";

type LoadableShikiLang = Exclude<SupportedShikiLang, "text">;

const LANG_LOADERS: Readonly<Record<LoadableShikiLang, () => Promise<LanguageInput>>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
};

interface WorkerGlobalScopeLike {
  onmessage: ((ev: MessageEvent<ShikiWorkerRequest>) => void) | null;
  postMessage(message: ShikiWorkerResponse): void;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();
const pendingLangLoads = new Map<string, Promise<void>>();

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [import("shiki/themes/github-dark-default.mjs")],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    });
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(
  highlighter: HighlighterCore,
  lang: LoadableShikiLang,
): Promise<void> {
  if (loadedLangs.has(lang)) {
    return;
  }
  const existing = pendingLangLoads.get(lang);
  if (existing) {
    await existing;
    return;
  }
  const loadTask = (async () => {
    const loader = LANG_LOADERS[lang];
    const grammar = await loader();
    await highlighter.loadLanguage(grammar);
    loadedLangs.add(lang);
  })();
  pendingLangLoads.set(lang, loadTask);
  try {
    await loadTask;
  } finally {
    pendingLangLoads.delete(lang);
  }
}

export async function highlightLinesWithShiki(
  lang: SupportedShikiLang,
  lines: readonly string[],
): Promise<HighlightedLines> {
  if (lines.length === 0 || lang === "text") {
    return createPlainTokens(lines);
  }

  try {
    const highlighter = await getHighlighter();
    await ensureLanguageLoaded(highlighter, lang);
    const code = lines.join("\n");
    const tokenLines = highlighter.codeToTokensBase(code, {
      lang,
      theme: THEME_NAME,
    });

    // Guarantee exact line count parity with input lines (zero layout shift)
    return lines.map((rawLine, index) => {
      const lineTokens = tokenLines[index];
      if (!lineTokens || lineTokens.length === 0) {
        return rawLine.length > 0 ? [{ content: rawLine }] : [];
      }
      return lineTokens.map((tok) =>
        tok.color ? { content: tok.content, color: tok.color } : { content: tok.content },
      );
    });
  } catch {
    return createPlainTokens(lines);
  }
}

const workerScope = globalThis as unknown as WorkerGlobalScopeLike;

if (typeof workerScope.postMessage === "function") {
  workerScope.onmessage = (ev: MessageEvent<ShikiWorkerRequest>) => {
    const req = ev.data;
    if (!req || typeof req.id !== "number" || !Array.isArray(req.lines)) {
      return;
    }

    void highlightLinesWithShiki(req.lang, req.lines)
      .then((tokens) => {
        workerScope.postMessage({ id: req.id, tokens });
      })
      .catch((err: unknown) => {
        workerScope.postMessage({
          id: req.id,
          tokens: createPlainTokens(req.lines),
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };
}
