import { createElement, type IconNode } from "lucide";

const iconTemplateCache = new WeakMap<IconNode, SVGElement>();

// Create the SVG only at render time so importing workspace helpers stays DOM-free.
// Reuse a per-icon template element via cloneNode(true) to avoid repeated attribute loops
// without introducing Blink ShadowRoot overhead from SVG <use>.
export function Icon(props: {
  name: IconNode;
  size: number;
  class?: string;
  fill?: string;
  "aria-label"?: string;
}) {
  const label = props["aria-label"];
  let template = iconTemplateCache.get(props.name);
  if (!template) {
    template = createElement(props.name);
    if (template && typeof template.cloneNode === "function") {
      iconTemplateCache.set(props.name, template);
    }
  }
  const svg =
    template && typeof template.cloneNode === "function"
      ? (template.cloneNode(true) as SVGElement)
      : createElement(props.name);
  svg.setAttribute("width", String(props.size));
  svg.setAttribute("height", String(props.size));
  if (props.class) {
    svg.setAttribute("class", props.class);
  }
  if (props.fill && props.fill !== "none") {
    svg.setAttribute("fill", props.fill);
  }
  if (label) {
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
  } else {
    svg.setAttribute("aria-hidden", "true");
  }
  return svg;
}
