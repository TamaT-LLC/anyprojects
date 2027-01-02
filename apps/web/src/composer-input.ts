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

type ComposerKey = Pick<
  KeyboardEvent,
  "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "keyCode" | "repeat"
>;

export function composerEnterAction(
  ev: ComposerKey,
  composing: boolean,
  field: "message" | "search" = "message",
): "native" | "suppress" | "submit" {
  if (
    ev.key !== "Enter" ||
    composing ||
    ev.isComposing ||
    ev.keyCode === 229 ||
    ev.shiftKey ||
    ev.altKey ||
    (field === "message" && !ev.metaKey && !ev.ctrlKey && prefersNewlineOnEnter())
  ) {
    return "native";
  }
  // 送信キーの長押しで、送信後の空の入力欄に改行が残るのを防ぐ。
  return ev.repeat ? "suppress" : "submit";
}

export function shouldSubmitOnComposerEnter(ev: ComposerKey, composing = false): boolean {
  return composerEnterAction(ev, composing) === "submit";
}

export function handleComposerEnterKeyDown(
  ev: ComposerKey & Pick<KeyboardEvent, "preventDefault">,
  composing: boolean,
  onSubmit: () => void,
): void {
  const action = composerEnterAction(ev, composing);
  if (action === "native") return;
  ev.preventDefault();
  if (action === "submit") onSubmit();
}
