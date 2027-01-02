import { isMobileShell } from "./mobile-bridge.js";

export function prefersNewlineOnEnter(): boolean {
  if (isMobileShell()) return true;
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(pointer: coarse)")?.matches === true ||
    (typeof navigator !== "undefined" &&
      navigator.maxTouchPoints > 0 &&
      window.matchMedia?.("(hover: none)")?.matches === true)
  );
}

export function shouldSubmitOnComposerEnter(
  ev: Pick<
    KeyboardEvent,
    "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "keyCode" | "repeat"
  >,
  composing = false,
): boolean {
  if (
    ev.key !== "Enter" ||
    composing ||
    ev.isComposing ||
    ev.keyCode === 229 ||
    ev.shiftKey ||
    ev.altKey ||
    ev.repeat
  ) {
    return false;
  }
  return ev.metaKey || ev.ctrlKey || !prefersNewlineOnEnter();
}
