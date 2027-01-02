const visited = new WeakSet<Document>();
const reservationsSeen = new WeakSet<Document>();
const resolved = new WeakSet<Document>();
const runningSeen = new WeakSet<Document>();
export function inspectGroup(doc: Document) {
  const home = doc.querySelector("[data-group-home]");
  const cards = Array.from(doc.querySelectorAll<HTMLElement>("[data-dispatch-key]"));
  const headers = Array.from(doc.querySelectorAll("[data-group-header]"));
  const validHeaders = headers.every((h) => {
    const expanded = h.querySelector("[data-group-toggle]")?.getAttribute("aria-expanded");
    return !!h.querySelector("[data-open-group]") && (expanded === "true" || expanded === "false");
  });
  const attention = (c: HTMLElement) =>
    c.dataset.dispatchStatus === "waiting_on_user" || !!c.querySelector("[data-intake-warning]");
  const waiting = cards.filter(attention).length;
  const locked = home?.getAttribute("data-group-ready") === "false";
  const limited = home?.getAttribute("data-group-access") === "supervisor";
  const validCards =
    new Set(cards.map((c) => c.dataset.dispatchKey)).size === cards.length &&
    cards.every((c, index) => {
      const target = c.querySelector<HTMLElement>("[data-dispatch-target]");
      const status = c.dataset.dispatchStatus;
      return (
        !!status &&
        index < waiting === attention(c) &&
        !!c.querySelector("[data-dispatch-history]") &&
        (c.querySelector('[data-intake-hold="cancelled"]')
          ? !target
          : target?.nextElementSibling?.tagName === "TEXTAREA" &&
            !!target.dataset.dispatchTarget &&
            c.dataset.dispatchKey ===
              JSON.stringify([
                JSON.parse(c.dataset.dispatchKey ?? "[]")[0],
                target.dataset.dispatchTarget,
              ])) &&
        (status === "completed") ===
          !!c.querySelector('[data-tone="success"]:not([data-intake-outcome])') &&
        (!(status === "failed" || status === "interrupted") ||
          !!c.querySelector('[data-tone="danger"]'))
      );
    });
  const toggle = home?.querySelector("[data-group-talk]");
  const panel = home?.querySelector("[data-group-conversation]");
  const inline = Array.from(doc.querySelectorAll<HTMLElement>("[data-inline-key]"));
  const strip = Array.from(doc.querySelectorAll<HTMLElement>("[data-strip-key]"));
  const hold = (c?: HTMLElement) =>
    c?.querySelector<HTMLElement>("[data-intake-hold]")?.dataset.intakeHold;
  const reservationIntegrity = [...cards, ...inline, ...strip].every((c) => {
    const send = c.querySelector<HTMLButtonElement>("[data-intake-release]");
    const cancel = c.querySelector<HTMLButtonElement>("[data-intake-cancel]");
    const before = c.querySelector("[data-intake-predecessor]");
    const warning = c.querySelector<HTMLElement>("[data-intake-warning]");
    if (hold(c) !== "held")
      return (
        !send &&
        !cancel &&
        !before &&
        !warning &&
        (hold(c) !== "cancelled" || !c.querySelector("[data-dispatch-input]"))
      );
    return (
      !!send &&
      !!cancel &&
      (before
        ? !!before.textContent?.trim() &&
          !!before.querySelector("[data-intake-gate]") &&
          !!before.querySelector("[data-intake-outcome]")
        : warning?.dataset.intakeWarning === "unavailable") &&
      send.disabled === cancel.disabled &&
      (!locked || send.disabled)
    );
  });
  const stage = (i: number) => JSON.stringify([`dispatch${i}`, "proj-harness-01"]);
  const first = inline.find((c) => c.dataset.inlineKey === stage(1));
  const last = strip.find((c) => c.dataset.stripKey === stage(3));
  const firstHome = cards.find((c) => c.dataset.dispatchKey === stage(1));
  const lastHome = cards.find((c) => c.dataset.dispatchKey === stage(3));
  const warningInBoth = (i: number, reason: string) =>
    [
      cards.find((c) => c.dataset.dispatchKey === stage(i)),
      strip.find((c) => c.dataset.stripKey === stage(i)),
    ].every(
      (c) =>
        hold(c) === "held" &&
        !!c?.querySelector(`[data-intake-warning="${reason}"]`)?.textContent?.trim() &&
        (reason === "unavailable"
          ? !c.querySelector("[data-intake-predecessor]")
          : !!c.querySelector('[data-intake-outcome="succeeded"]')),
    );
  const originalInline = inline.find(
    (c) => c.dataset.inlineKey === JSON.stringify(["dispatch1", "proj-studio"]),
  );
  const originalStrip = strip.filter((c) => !hold(c));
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
      (inline.length === 2 &&
        current.lastElementChild === originalInline &&
        first?.parentElement === current &&
        originalInline?.dataset.dispatchStatus === "failed" &&
        !!originalInline.querySelector("[data-group-consult]") &&
        !!originalInline.querySelector("[data-dispatch-close]") &&
        !!originalInline.querySelector('[data-dispatch-target="proj-studio"]') &&
        !!originalInline.querySelector("[data-dispatch-history]") &&
        hold(first) === hold(firstHome) &&
        hold(last) === hold(lastHome) &&
        strip.filter(attention).every((c, index) => c === strip[index]) &&
        originalStrip.map((c) => c.dataset.dispatchStatus).join(",") ===
          "waiting_on_user,completed,cancelled,interrupted,failed" &&
        new Set(strip.map((c) => c.dataset.stripKey)).size === strip.length &&
        originalStrip.every(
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
    reservationIntegrity &&
    coordinatorValid &&
    validProjection &&
    validHeaders &&
    (!locked || !home?.querySelector("[data-dispatch-send]:enabled")) &&
    validCards &&
    (!home ||
      (limited
        ? !home.querySelector(
            "textarea,select,input,[data-dispatch-key],[data-dispatch-excerpt],[data-intake-hold],[data-intake-release],[data-intake-cancel],[data-group-strip]",
          ) && !doc.querySelector("[data-group-closed],[data-group-create]")
        : !!home.querySelector('[data-dispatch-input="new"] textarea')));
  if (
    valid &&
    current &&
    !locked &&
    doc.documentElement.lang === new URL(doc.URL).searchParams.get("lang") &&
    hold(first) === "held" &&
    hold(last) === "held" &&
    first?.querySelector('[data-intake-predecessor="card1"] [data-intake-gate="work_completed"]') &&
    first.querySelector('[data-intake-outcome="failed"]') &&
    first.querySelector('[data-intake-warning="stopped"]') &&
    last?.querySelector('[data-intake-predecessor="card3"] [data-intake-gate="landed"]') &&
    last.querySelector('[data-intake-outcome="blocked_untrusted"]') &&
    last.querySelector('[data-intake-warning="untrusted"]') &&
    warningInBoth(5, "review") &&
    warningInBoth(6, "unavailable") &&
    strip.some((c) => c.dataset.stripKey === stage(1)) &&
    first.querySelector("[data-intake-release]:enabled") &&
    last.querySelector("[data-intake-cancel]:enabled")
  )
    reservationsSeen.add(doc);
  const resolvedCards =
    hold(first) === "released" &&
    hold(last) === "cancelled" &&
    hold(firstHome) === "released" &&
    hold(lastHome) === "cancelled" &&
    !strip.some((c) => c.dataset.stripKey === stage(1));
  if (valid && reservationsSeen.has(doc) && resolvedCards) resolved.add(doc);
  if (running && stop && !stop.disabled && valid) runningSeen.add(doc);
  if (
    home &&
    cards.length &&
    panel &&
    home.querySelector("[data-group-review-close]") &&
    valid &&
    runningSeen.has(doc) &&
    // 再読み込み後もサーバーに残る解禁・取消を確認し、操作を繰り返さず探索を続ける。
    resolvedCards &&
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
          : hold(first) === "held"
            ? "[data-inline-key] [data-intake-release]"
            : hold(last) === "held"
              ? "[data-strip-key] [data-intake-cancel]"
              : inserted
                ? "[data-group-conversation]"
                : '[data-strip-key][data-dispatch-status="completed"] [data-group-consult]'
        : "[data-group-talk]"
    : doc.querySelector("#ap-left[hidden]")
      ? 'button[aria-controls="ap-left"]'
      : '[data-open-group="studio"]';
  return {
    valid,
    open: !!home,
    limited,
    reservations: resolved.has(doc),
    visited: visited.has(doc),
    next,
  };
}
