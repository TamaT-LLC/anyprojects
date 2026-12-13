import { createElement, type IconNode } from "lucide";

// Create the SVG only at render time so importing workspace helpers stays DOM-free.
export function Icon(props: {
  name: IconNode;
  size: number;
  class?: string;
  fill?: string;
  "aria-label"?: string;
}) {
  const label = props["aria-label"];
  return createElement(props.name, {
    width: props.size,
    height: props.size,
    class: props.class ?? "",
    fill: props.fill ?? "none",
    ...(label ? { role: "img", "aria-label": label } : { "aria-hidden": "true" }),
  });
}
