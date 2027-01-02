import { always, eventually } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/browser";
import { inspectGroup } from "./group-view.ts";
import { spaceStep } from "./space-view.ts";

export {
  noConsoleErrors,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const page = extract(({ document: doc, window: win }) => ({
  group: inspectGroup(doc),
  // 狭い画面では初期表示の Inbox がメイン領域の操作を遮る。
  inboxOverlay: !!doc.querySelector("#ap-left[hidden]") && !!doc.querySelector(".ap-backdrop"),
  ready: !!doc.querySelector('[data-group-home="studio"][data-group-ready="true"]'),
  locale: doc.documentElement.lang === new URL(win.location.href).searchParams.get("lang"),
}));
export const supervisorActions = actions(() =>
  page.current.group.open
    ? ["Wait"]
    : spaceStep(page.current.inboxOverlay ? ".ap-backdrop" : page.current.group.next).generate(),
);
export const supervisorOpensGroup = eventually(
  () => page.current.ready && page.current.locale && page.current.group.limited,
).within(3, "seconds");
export const supervisorIsolation = always(
  () => !page.current.group.open || (page.current.group.limited && page.current.group.valid),
);
