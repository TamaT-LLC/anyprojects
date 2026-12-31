import {
  isUiLocalePreference,
  resolveUiLocale,
  type UiLocalePreference,
} from "@anyprojects/contracts";
import { createSignal, type JSX, onCleanup } from "solid-js";
import { type EnMessage, en, ja, resolveEnglish, type TranslationKey } from "./messages.js";

export { en, ja, type TranslationKey };

const storageKey = "anyprojects.ui.locale";
function readPreference(): UiLocalePreference {
  try {
    const value = localStorage.getItem(storageKey);
    if (isUiLocalePreference(value)) return value;
  } catch {
    /* ストレージが無効でも切り替え可能 */
  }
  return "system";
}
function detectLanguage() {
  if (
    (import.meta as { env?: { VITEST?: unknown } }).env?.VITEST ||
    (typeof process !== "undefined" && Boolean(process.env["VITEST"])) ||
    typeof navigator === "undefined"
  )
    return "en-US";
  return navigator.languages?.[0] ?? navigator.language;
}
let currentSystemLanguage: string | undefined = detectLanguage();
const [localePreference, updatePreferenceInternal] = createSignal(readPreference());
const [resolvedLocale, setResolvedLocale] = createSignal(
  resolveUiLocale(localePreference(), currentSystemLanguage),
);

function setSystemLanguage(value: string | undefined) {
  currentSystemLanguage = value;
  setResolvedLocale(resolveUiLocale(localePreference(), currentSystemLanguage));
}

function setPreferenceState(value: UiLocalePreference) {
  updatePreferenceInternal(value);
  setResolvedLocale(resolveUiLocale(value, currentSystemLanguage));
}

export { localePreference };
export const locale = resolvedLocale;
function syncDocument() {
  if (typeof document !== "undefined") document.documentElement.lang = locale();
}
interface LocaleBridge {
  getStatus?(): Promise<{ readonly localePreference?: unknown }>;
  setLocalePreference?(value: UiLocalePreference): Promise<unknown>;
}
function desktopBridge() {
  return typeof window === "undefined"
    ? undefined
    : (window as { anyprojectsDesktop?: LocaleBridge }).anyprojectsDesktop;
}
// ホスト切替後の保存値はデスクトップから読む。応答待ちの間に行われた選択を優先する。
let revision = 0;
export function initializeLocale() {
  const current = ++revision;
  const refresh = () => {
    setSystemLanguage(detectLanguage());
    syncDocument();
  };
  refresh();
  void desktopBridge()
    ?.getStatus?.()
    .then((status) => {
      if (current !== revision || !isUiLocalePreference(status?.localePreference)) return;
      setPreferenceState(status.localePreference);
      syncDocument();
    })
    .catch(() => {
      /* 旧版や切断時はブラウザの設定を使う */
    });
  window.addEventListener("languagechange", refresh);
  onCleanup(() => {
    if (current === revision) revision++;
    window.removeEventListener("languagechange", refresh);
  });
}
export function setLocalePreference(value: UiLocalePreference) {
  revision++;
  setPreferenceState(value);
  try {
    localStorage.setItem(storageKey, value);
  } catch {
    /* セッション内のみ */
  }
  syncDocument();
  void desktopBridge()
    ?.setLocalePreference?.(value)
    .catch(() => {
      /* Web 側の選択は保持する */
    });
}
export function resetLocaleForTests(language = "en-US") {
  revision++;
  setSystemLanguage(language);
  setPreferenceState("system");
  if (typeof localStorage !== "undefined") localStorage.removeItem(storageKey);
  syncDocument();
}
type Tokens<S extends string> = S extends `${string}{${infer Name}}${infer Tail}`
  ? Name | Tokens<Tail>
  : never;
type MismatchedKeys = {
  [K in TranslationKey]: [Tokens<EnMessage<K>>, Tokens<(typeof ja)[K]>] extends [
    Tokens<(typeof ja)[K]>,
    Tokens<EnMessage<K>>,
  ]
    ? never
    : K;
}[TranslationKey];
type AssertNoMismatch<T extends never> = T;
export type PlaceholderMismatch = AssertNoMismatch<MismatchedKeys>;
export function t<K extends TranslationKey>(
  key: K,
  ...args: [Tokens<K>] extends [never] ? [] : [params: Readonly<Record<Tokens<K>, unknown>>]
): string;
export function t(key: TranslationKey, params?: Readonly<Record<string, unknown>>): string {
  const value = locale() === "ja" ? ja[key] : resolveEnglish(key);
  return params
    ? value.replace(/\{(\w+)\}/g, (token, name: string) =>
        Object.hasOwn(params, name) ? String(params[name]) : token,
      )
    : value;
}

// 強調やコード表記を保ち、語順は各言語の辞書に委ねる。
export function tParts<K extends TranslationKey>(
  key: K,
  parts: Readonly<Record<Tokens<K>, JSX.Element>>,
): JSX.Element {
  const value = locale() === "ja" ? ja[key] : resolveEnglish(key);
  return value
    .split(/(\{\w+\})/g)
    .map((part, index) => (index % 2 === 0 ? part : parts[part.slice(1, -1) as Tokens<K>]));
}

// 外部のエラー文はそのまま保持し、画面側で用意した文言は表示時に評価する。
export function createMessageSignal() {
  type Message = string | (() => string) | null;
  const [read, write] = createSignal<Message>(null);
  const message = () => {
    const value = read();
    return typeof value === "function" ? value() : value;
  };
  return [message, (value: Message) => write(() => value)] as const;
}
