import { describe, expect, it, vi } from "vitest";
import { animateNavigation, dismissSheet, revealInline } from "./motion.js";

function surface(motion = true) {
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  const element = {
    isConnected: true,
    ownerDocument: { defaultView: { matchMedia: () => ({ matches: motion }) } },
    animate,
  } as unknown as HTMLElement;
  return { element, animate, cancel };
}

const click = { detail: 1 } as MouseEvent;

describe("workspace motion", () => {
  it("skips entrances under reduced motion and on keyboard disclosure", () => {
    const reduced = surface(false);
    animateNavigation(reduced.element, 1);
    revealInline(click, reduced.element);
    expect(reduced.animate).not.toHaveBeenCalled();
    const panel = surface();
    revealInline({ detail: 0 } as MouseEvent, panel.element);
    expect(panel.animate).not.toHaveBeenCalled();
  });

  it("can cancel a tab transition before the next navigation", () => {
    const { element, animate, cancel } = surface();
    const stop = animateNavigation(element, -3);
    expect(animate).toHaveBeenCalledWith(
      [
        expect.objectContaining({ translate: "-12px 0" }),
        expect.objectContaining({ translate: "0 0" }),
      ],
      expect.anything(),
    );
    stop?.();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("only reveals the requested copy, leaving decision controls still", () => {
    const section = surface();
    const copy = surface();
    const query = vi.fn(() => [copy.element]);
    Object.assign(section.element, { querySelectorAll: query });
    revealInline(click, section.element, ".ap-proposal-copy");
    expect(query).toHaveBeenCalledWith(".ap-proposal-copy");
    expect(copy.animate).toHaveBeenCalledOnce();
    expect(section.animate).not.toHaveBeenCalled();
  });
});

function modal(exit?: Promise<void>) {
  const close = vi.fn();
  const dialog = {
    dataset: {},
    open: true,
    inert: false,
    isConnected: true,
    getAnimations: () => [
      { animationName: "ap-fade-out" },
      ...(exit ? [{ animationName: "ap-sheet-out", finished: exit }] : []),
    ],
  } as unknown as HTMLDialogElement;
  return { dialog, close };
}

describe("sheet dismissal", () => {
  it("closes immediately without a sheet exit, even during a backdrop fade", () => {
    const { dialog, close } = modal();
    dismissSheet(dialog, close);
    expect(close).toHaveBeenCalledOnce();
    expect(dialog.inert).toBe(false);
  });

  it.each(["finish", "cancel"])(
    "dismisses once on animation %s after repeated taps",
    async (end) => {
      const { dialog, close } = modal(
        end === "finish"
          ? Promise.resolve()
          : Promise.reject(new Error("motion preference changed")),
      );
      dismissSheet(dialog, close);
      dismissSheet(dialog, close);
      expect(dialog.inert).toBe(true);
      expect(close).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it("does not dismiss a replacement after the original sheet unmounts", async () => {
    const { dialog, close } = modal(Promise.resolve());
    dismissSheet(dialog, close);
    dialog.open = false;
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
  });
});
