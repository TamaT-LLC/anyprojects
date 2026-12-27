import { actions, registerCustomAction } from "@antithesishq/bombadil/browser";

const visits = new WeakMap<Document, { eco: boolean; thread: string | null; returned: boolean }>();

export function inspectSpace(doc: Document) {
  const main = doc.querySelector<HTMLElement>('main[data-space-view="true"]');
  const drawer = doc.querySelector<HTMLElement>('#ap-right [data-space-thread-drawer="true"]');
  const item = drawer?.querySelector<HTMLElement>("[data-item-gen]");
  const synced =
    !!main &&
    !!drawer &&
    !!item &&
    !!item.dataset.itemThread &&
    !!item.dataset.itemProject &&
    !!item.dataset.itemGen &&
    !!item.dataset.itemHost &&
    item.dataset.itemHost === main.dataset.spaceHost &&
    !drawer.querySelector("[data-space-drawer-syncing]") &&
    item.dataset.itemProject === main.dataset.spaceTarget &&
    item.dataset.itemProject === drawer.dataset.loadedProject &&
    item.dataset.itemProject === drawer.dataset.targetProject &&
    item.dataset.itemThread === main.dataset.spaceSelection &&
    item.dataset.itemThread === drawer.dataset.loadedThread &&
    item.dataset.itemThread === drawer.dataset.selectedThread &&
    item.dataset.itemGen === main.dataset.spaceRequestGeneration &&
    item.dataset.itemGen === drawer.dataset.activeGeneration &&
    item.dataset.itemGen === drawer.dataset.requestGeneration;
  const decision = (button: Element) =>
    ["Approve", "Deny", "承認", "拒否"].includes(button.textContent?.trim() ?? "");
  const valid =
    (!drawer?.querySelector("[data-space-drawer-syncing]") ||
      !drawer.querySelector(
        "button:enabled:is([data-space-reply-send],[data-space-reply-stop],[data-space-reply-resume],[data-space-open-compare])",
      )) &&
    (!main ||
      (doc.querySelectorAll("aside").length === 2 &&
        !!doc.querySelector("aside#ap-left") &&
        !!doc.querySelector("aside#ap-right") &&
        !Array.from(main.querySelectorAll("button")).some(decision))) &&
    (!drawer ||
      synced ||
      !Array.from(drawer.querySelectorAll("button:enabled")).some(
        (button) =>
          decision(button) ||
          button.matches(
            "[data-privileged-action],[data-elicitation-action],[data-permission-card] button",
          ),
      ));

  const visit = visits.get(doc) ?? { eco: false, thread: null, returned: false };
  visits.set(doc, visit);
  const eco = !!main?.querySelector('[data-space-motion-mode="eco"][aria-pressed="true"]');
  const live = !!main?.querySelector('[data-space-motion-mode="live"][aria-pressed="true"]');
  const floor = main?.querySelector("[data-space-project-id] [data-space-thread-id]");
  if (floor && eco) visit.eco = true;
  if (
    floor &&
    visit.eco &&
    live &&
    synced &&
    drawer.closest('#ap-right[data-panel="thread"]:not([hidden])') &&
    drawer.querySelector("[data-space-open-full-thread]") &&
    main
      .querySelector('[data-space-thread-id][aria-pressed="true"]')
      ?.getAttribute("data-space-thread-id") === item.dataset.itemThread
  )
    visit.thread = item.dataset.itemThread ?? null;
  if (
    !main &&
    visit.thread &&
    doc.querySelector("main")?.getAttribute("data-thread-id") === visit.thread
  )
    visit.returned = true;

  // 初回だけ実際の表示を順に確認する。ドロワーの同期中は操作しない。
  const next = !main
    ? doc.querySelector("[data-focus-in-space]")
      ? "[data-focus-in-space]"
      : doc.querySelector("#ap-left[hidden]")
        ? 'button[aria-controls="ap-left"]'
        : "[data-space-nav]"
    : main.querySelector('[data-space-renderer-mode="2d"][aria-pressed="false"]')
      ? '[data-space-renderer-mode="2d"]'
      : !visit.eco
        ? '[data-space-motion-mode="eco"]'
        : !live
          ? '[data-space-motion-mode="live"]'
          : drawer
            ? !drawer.querySelector("[data-space-drawer-syncing],[data-item-gen]") &&
              drawer.querySelector("[data-space-roster-thread]")
              ? "[data-space-roster-thread]"
              : "[data-space-open-full-thread]"
            : "[data-space-zone=command-desk] [data-space-thread-id]";
  return { valid, returned: visit.returned, next };
}

const activateSpace = registerCustomAction("activateSpace", async (doc, _win, selector: string) => {
  const dialog = doc.querySelector<HTMLDialogElement>("dialog[open]");
  if (dialog) {
    dialog.close();
    return;
  }
  const button = doc.querySelector<HTMLButtonElement>(selector);
  button
    ?.closest("details[data-space-view-menu]:not([open])")
    ?.querySelector<HTMLElement>("summary")
    ?.click();
  if (button && !button.closest("[hidden],[inert]")) button.click();
});
export const spaceStep = (selector: string) => actions(() => [activateSpace(selector)]);
export const spaceControls = actions(() => [
  activateSpace('[data-space-renderer-mode="3d"]'),
  activateSpace('[data-space-renderer-mode="2d"]'),
  activateSpace('[data-space-nav="true"]'),
  activateSpace('[data-focus-in-space="true"]'),
  activateSpace('[data-space-motion-mode="eco"]'),
  activateSpace('[data-space-motion-mode="live"]'),
  activateSpace("[data-space-thread-id]"),
  activateSpace('[data-space-open-full-thread="true"]'),
  activateSpace('[data-exit-space="true"]'),
]);
