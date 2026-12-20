function canAnimate(element: HTMLElement | undefined): element is HTMLElement {
  return (
    !!element?.animate &&
    !!element.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: no-preference)")
      .matches
  );
}

// These panes stay mounted across navigation. Animate only their content, never remount it.
export function animateNavigation(element: HTMLElement | undefined, direction = 0) {
  if (!canAnimate(element)) return;

  const from: Keyframe = direction
    ? { opacity: 0.48, translate: `${Math.sign(direction) * 12}px 0` }
    : { opacity: 0.68 };
  const animation = element.animate(
    [from, { opacity: 1, ...(direction && { translate: "0 0" }) }],
    {
      duration: direction ? 170 : 125,
      easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
    },
  );
  return () => animation.cancel();
}

// Only animate content mounted by this click. Restoring a draft or receiving
// more proposals should never replay the entrance.
export function revealInline(event: MouseEvent, element: HTMLElement | undefined, parts?: string) {
  if (!event?.detail || !canAnimate(element) || !element.isConnected) return;
  const targets = parts ? element.querySelectorAll<HTMLElement>(parts) : [element];
  for (const target of targets) {
    target.animate(
      [
        { opacity: 0.65, translate: "0 -4px" },
        { opacity: 1, translate: "0 0" },
      ],
      { duration: 150, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
  }
}

// Keep the native modal in the top layer until the sheet reaches the bottom.
// Desktop popovers and reduced motion have no exit animation and close synchronously.
export function dismissSheet(dialog: HTMLDialogElement | undefined, close: () => void) {
  if (!dialog?.open || !dialog.getAnimations) return close();
  if (dialog.inert) return;
  dialog.dataset.closing = "true";
  const exit = dialog
    .getAnimations({ subtree: true })
    .find((a) => "animationName" in a && a.animationName === "ap-sheet-out");
  if (!exit) return close();

  dialog.inert = true;
  const finish = () => {
    if (dialog.isConnected && dialog.open) close();
  };
  // A resize or change of motion preference can cancel the CSS animation.
  void exit.finished.then(finish, finish);
}
