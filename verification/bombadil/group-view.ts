const visited = new WeakSet<Document>();
const runningSeen = new WeakSet<Document>();
export function inspectGroup(doc: Document) {
  const home = doc.querySelector("[data-group-home]");
  const cards = Array.from(doc.querySelectorAll<HTMLElement>("[data-dispatch-key]"));
  const headers = Array.from(doc.querySelectorAll("[data-group-header]"));
  const validHeaders = headers.every((h) => {
    const expanded = h.querySelector("[data-group-toggle]")?.getAttribute("aria-expanded");
    return !!h.querySelector("[data-open-group]") && (expanded === "true" || expanded === "false");
  });
  const waiting = cards.filter((c) => c.dataset.dispatchStatus === "waiting_on_user").length;
  const locked = home?.getAttribute("data-group-ready") === "false";
  const limited = home?.getAttribute("data-group-access") === "supervisor";
  const validCards =
    new Set(cards.map((c) => c.dataset.dispatchKey)).size === cards.length &&
    cards.every((c, index) => {
      const target = c.querySelector<HTMLElement>("[data-dispatch-target]");
      const status = c.dataset.dispatchStatus;
      return (
        !!status &&
        index < waiting === (status === "waiting_on_user") &&
        !!c.querySelector("[data-dispatch-history]") &&
        target?.nextElementSibling?.tagName === "TEXTAREA" &&
        !!target.dataset.dispatchTarget &&
        c.dataset.dispatchKey ===
          JSON.stringify([
            JSON.parse(c.dataset.dispatchKey ?? "[]")[0],
            target.dataset.dispatchTarget,
          ]) &&
        (status === "completed") === !!c.querySelector('[data-tone="success"]') &&
        (!(status === "failed" || status === "interrupted") ||
          !!c.querySelector('[data-tone="danger"]'))
      );
    });
  const toggle = home?.querySelector("[data-group-talk]");
  const panel = home?.querySelector("[data-group-conversation]");
  const inline = Array.from(doc.querySelectorAll<HTMLElement>("[data-inline-key]"));
  const strip = Array.from(doc.querySelectorAll<HTMLElement>("[data-strip-key]"));
  const draft = panel?.querySelector<HTMLTextAreaElement>("[data-group-draft]");
  const current = panel?.querySelector('[data-group-message="studio-user"]');
  const expectedDraft = JSON.stringify({
    project: "Release planning",
    outcome: "completed",
    mergedPRs: [42],
    landedShas: ["a".repeat(40)],
  });
  const inserted = draft?.value === expectedDraft;
  const validProjection =
    (!limited || (!inline.length && !strip.length && !doc.querySelector("[data-group-consult]"))) &&
    (!current ||
      locked ||
      visited.has(doc) ||
      (inline.length === 1 &&
        current.lastElementChild === inline[0] &&
        inline[0]?.dataset.inlineKey === JSON.stringify(["dispatch1", "proj-studio"]) &&
        inline[0].dataset.dispatchStatus === "failed" &&
        !!inline[0].querySelector("[data-group-consult]") &&
        !!inline[0].querySelector("[data-dispatch-close]") &&
        !!inline[0].querySelector('[data-dispatch-target="proj-studio"]') &&
        !!inline[0].querySelector("[data-dispatch-history]") &&
        strip.map((c) => c.dataset.dispatchStatus).join(",") ===
          "waiting_on_user,completed,cancelled,interrupted,failed" &&
        new Set(strip.map((c) => c.dataset.stripKey)).size === strip.length &&
        strip.every(
          (c) =>
            !!c.querySelector("[data-dispatch-history]") &&
            !!c.querySelector("[data-group-consult]") ===
              (c.dataset.dispatchStatus !== "waiting_on_user"),
        ) &&
        (!draft?.value || inserted)));
  const running = panel?.getAttribute("data-group-running") === "true";
  const stop = panel?.querySelector<HTMLButtonElement>("[data-group-stop]");
  const coordinatorValid =
    !home ||
    (limited
      ? !toggle && !panel && !home.querySelector("[data-group-review-close]")
      : !!toggle &&
        toggle.getAttribute("aria-expanded") === String(!!panel) &&
        (!panel ||
          (!!panel.querySelector("textarea") &&
            !!panel.querySelector("[data-group-send]") &&
            running === !!stop &&
            (!running ||
              (!panel.querySelector("[data-group-send]:enabled") &&
                (!locked || stop?.disabled === true))) &&
            (!locked || !panel.querySelector("[data-group-send]:enabled")))));
  const valid =
    coordinatorValid &&
    validProjection &&
    validHeaders &&
    (!locked || !home?.querySelector("[data-dispatch-send]:enabled")) &&
    validCards &&
    (!home ||
      (limited
        ? !home.querySelector(
            "textarea,select,input,[data-dispatch-key],[data-dispatch-excerpt]",
          ) && !doc.querySelector("[data-group-closed],[data-group-create]")
        : !!home.querySelector('[data-dispatch-input="new"] textarea')));
  if (running && stop && !stop.disabled && valid) runningSeen.add(doc);
  if (
    home &&
    cards.length &&
    panel &&
    home.querySelector("[data-group-review-close]") &&
    valid &&
    runningSeen.has(doc) &&
    inserted &&
    current &&
    panel.querySelector("[data-group-send]:enabled") &&
    !running
  )
    visited.add(doc);
  const next = home
    ? limited || visited.has(doc)
      ? "[data-close-group]"
      : panel
        ? running
          ? "[data-group-stop]"
          : inserted
            ? "[data-group-conversation]"
            : '[data-strip-key][data-dispatch-status="completed"] [data-group-consult]'
        : "[data-group-talk]"
    : doc.querySelector("#ap-left[hidden]")
      ? 'button[aria-controls="ap-left"]'
      : '[data-open-group="studio"]';
  return { valid, open: !!home, visited: visited.has(doc), next };
}
