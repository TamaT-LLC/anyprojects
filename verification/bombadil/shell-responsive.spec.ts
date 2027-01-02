import { always, eventually } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import { clicks, scroll } from "@antithesishq/bombadil/browser/defaults/actions";
import { inspectGroup } from "./group-view.ts";

import { inspectSpace, spaceStep } from "./space-view.ts";

export {
  noConsoleErrors,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const shell = extract((state) => {
  const doc = state.document;
  const main = doc.querySelector("main");
  const left = doc.querySelector("aside#ap-left");
  const right = doc.querySelector("aside#ap-right");
  const leftOpen = !!left && !left.hasAttribute("hidden");
  const rightOpen = !!right && !right.hasAttribute("hidden");
  const compact = state.window.matchMedia("(width < 1060px)").matches;
  const overlay = compact && (leftOpen || rightOpen);
  const toggle = doc.querySelector('.ap-header button[aria-controls="ap-left"]');
  const accessiblePanels =
    toggle?.getAttribute("aria-expanded") === String(leftOpen) &&
    toggle.hasAttribute("hidden") === leftOpen &&
    (doc.querySelector("[data-group-home]")
      ? !rightOpen
      : doc.querySelector("[data-open-details]")?.getAttribute("aria-expanded") ===
        String(rightOpen)) &&
    !!doc.querySelector(".ap-backdrop") === overlay &&
    main?.hasAttribute("inert") === overlay &&
    !(compact && leftOpen && rightOpen);
  return {
    space: inspectSpace(doc),
    group: inspectGroup(doc),
    mounted: !!doc.querySelector("#root > *"),
    hasThreePanes: !!main && !!left && !!right && doc.querySelectorAll("aside").length === 2,
    accessiblePanels,
    hasCommandError: !!doc.querySelector('[data-command-error="true"]'),
    mobileAside: !!doc.querySelector("aside.ap-mobile-nav"),
    invalidText: /(?:^|[\s:(])(?:NaN|undefined)(?:$|[\s),.!?;:])/.test(doc.body?.textContent ?? ""),
    serverError: state.window.performance
      .getEntriesByType("resource")
      .some((entry) => (entry as PerformanceResourceTiming).responseStatus >= 500),
    localeReady:
      doc.documentElement.lang === new URL(state.window.location.href).searchParams.get("lang"),
  };
});

export const shellReady = eventually(
  () => shell.current.hasThreePanes && shell.current.localeReady,
);
export const threePaneShellIntegrity = always(
  () =>
    !shell.current.mounted ||
    (shell.current.hasThreePanes &&
      shell.current.accessiblePanels &&
      !shell.current.hasCommandError),
);
export const mobileNavNeverUsesAside = always(() => !shell.current.mobileAside);
export const noNaNOrUndefinedText = always(() => !shell.current.invalidText);
export const noUnexpectedHttp5xx = always(() => !shell.current.serverError);

const activate = registerCustomAction(
  "activateShellControl",
  async (doc, _win, selector: string, index: number) => {
    const targets = Array.from(doc.querySelectorAll<HTMLElement>(selector)).filter(
      (el) => !el.closest("[inert], [hidden]") && el.getClientRects().length,
    );
    if (targets.length) targets[index % targets.length]?.click();
  },
);
const panelActions = actions(() => [
  activate('.ap-header [aria-controls="ap-left"], #ap-left .ap-pane-head button', 0),
  activate("[data-open-details], #ap-right .ap-pane-head button:last-child", 0),
  activate(".ap-backdrop", 0),
  activate("[data-project-node] button", 0),
  ...[0, 1, 2, 3, 4, 5].flatMap((index) => [
    activate(".ap-panel-tabs button", index),
    activate("[data-thread-item]", index),
    activate("[data-mobile-tab]", index),
  ]),
]);
const exploration = weighted([
  [12, panelActions],
  [3, clicks],
  [1, scroll],
]);
export const workspaceActions = actions(() =>
  shell.current.space.returned
    ? !shell.current.group.visited || shell.current.group.open
      ? spaceStep(shell.current.group.next).generate()
      : exploration.generate()
    : spaceStep(shell.current.space.next).generate(),
);
export const spaceShellAndDrawerIntegrity = always(() => shell.current.space.valid);
export const exercisesSpaceView = eventually(() => shell.current.space.returned);

export const groupDispatchIntegrity = always(() => shell.current.group.valid);
export const exercisesReservations = eventually(() => shell.current.group.reservations).within(
  4,
  "seconds",
);
export const exercisesGroupHome = eventually(() => shell.current.group.visited);
