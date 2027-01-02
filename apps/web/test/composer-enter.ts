import { expect, it, vi } from "vitest";
import { makeStubBridge } from "./stub-mobile-bridge.js";
import type { TestNode } from "./universal-renderer.js";

interface Composer {
  input: TestNode;
  send: () => void;
  sent: () => readonly unknown[];
}

export function testComposerEnter(name: string, mount: (mobile: boolean) => Composer) {
  it.each(["desktop", "ios", "android", "coarse", "touch-no-hover"])(
    `${name} の改行・送信と IME 確定 (%s)`,
    (device) => {
      const mobile = device !== "desktop";
      const matches =
        device === "coarse"
          ? "(pointer: coarse)"
          : device === "touch-no-hover"
            ? "(hover: none)"
            : "(pointer: fine)";
      vi.stubGlobal("navigator", { maxTouchPoints: device === "touch-no-hover" ? 5 : 0 });
      vi.stubGlobal(
        "window",
        Object.assign(new EventTarget(), {
          location: new URL("http://localhost/"),
          crypto: globalThis.crypto,
          matchMedia: (query: string) => ({ matches: query === matches }),
          __ANYPROJECTS_MOBILE__:
            device === "ios" || device === "android"
              ? makeStubBridge({ platform: device })
              : undefined,
        }),
      );
      const { input, send, sent } = mount(mobile);
      const fire = (name: string, event = {}) => (input.props[name] as (e: unknown) => void)(event);
      const type = (value: string) => fire("onInput", { currentTarget: { value } });
      const enter = (modifiers: KeyboardEventInit = {}) => {
        const preventDefault = vi.fn();
        fire("onKeyDown", { key: "Enter", keyCode: 13, preventDefault, ...modifiers });
        return preventDefault.mock.calls.length;
      };

      expect(input.props.enterkeyhint).toBe(mobile ? "enter" : undefined);
      type("確認");
      for (const modifiers of [
        { shiftKey: true },
        { altKey: true },
        { shiftKey: true, repeat: true },
        { altKey: true, repeat: true },
        { isComposing: true },
        { keyCode: 229 },
      ]) {
        expect(enter(modifiers)).toBe(0);
      }
      expect(enter({ repeat: true })).toBe(mobile ? 0 : 1);
      expect(enter({ metaKey: true, repeat: true })).toBe(1);
      expect(enter({ ctrlKey: true, repeat: true })).toBe(1);
      fire("onCompositionStart");
      expect(enter()).toBe(0);
      expect(enter({ ctrlKey: true, repeat: true })).toBe(0);
      expect(enter({ ctrlKey: true })).toBe(0);
      fire("onCompositionEnd");
      expect(sent()).toEqual([]);
      expect(input.props.value).toBe("確認");

      if (mobile) {
        expect(enter()).toBe(0);
        type("/");
        expect(enter()).toBe(0);
        expect(input.props.value).toBe("/");
        expect(sent()).toEqual([]);
        type("確認\n続き");
        send();
      } else {
        expect(enter()).toBe(1);
      }
      const first = mobile ? "確認\n続き" : "確認";
      expect(sent()).toEqual([first]);
      type("外付け");
      fire("onCompositionStart");
      fire("onBlur");
      expect(enter({ metaKey: true })).toBe(1);
      type("再送信");
      expect(enter({ ctrlKey: true })).toBe(1);
      expect(sent()).toEqual([first, "外付け", "再送信"]);
    },
  );
}
