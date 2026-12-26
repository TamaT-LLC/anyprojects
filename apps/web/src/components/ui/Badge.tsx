import { type JSX, splitProps } from "solid-js";
export interface BadgeProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  tone?: "neutral" | "accent" | "privileged" | "danger" | "success" | "untrusted";
}
export function Badge(props: BadgeProps) {
  const [p, rest] = splitProps(props, ["class", "tone"]);
  return <span {...rest} class={`ap-ui-badge ${p.class ?? ""}`} data-tone={p.tone ?? "neutral"} />;
}
