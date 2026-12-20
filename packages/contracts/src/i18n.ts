export type UiLocale = "en" | "ja";
export type UiLocalePreference = "system" | UiLocale;
export const ALL_UI_LOCALE_PREFERENCES: readonly UiLocalePreference[] = [
  "system",
  "ja",
  "en",
] as const;
export function isUiLocalePreference(value: unknown): value is UiLocalePreference {
  return ALL_UI_LOCALE_PREFERENCES.some((item) => item === value);
}
export function resolveUiLocale(
  preference: UiLocalePreference,
  systemLanguage?: string | null,
): UiLocale {
  return preference === "system"
    ? systemLanguage?.toLowerCase().startsWith("ja")
      ? "ja"
      : "en"
    : preference;
}
