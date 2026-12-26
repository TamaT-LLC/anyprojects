import { type JSX, Show, splitProps } from "solid-js";
export interface CardProps extends JSX.HTMLAttributes<HTMLDivElement> {
  tone?: "default" | "inset" | "untrusted" | "privileged";
  padding?: "sm" | "md";
  privileged?: boolean;
  untrusted?: boolean;
  provenanceLabel?: JSX.Element;
  privilegedHeader?: JSX.Element;
}
export function Card(props: CardProps) {
  const [p, rest] = splitProps(props, [
    "class",
    "children",
    "tone",
    "padding",
    "privileged",
    "untrusted",
    "provenanceLabel",
    "privilegedHeader",
  ]);
  return (
    <div
      {...rest}
      class={`ap-ui-card ${p.class ?? ""}`}
      data-tone={p.tone ?? "default"}
      data-padding={p.padding ?? "md"}
      data-privileged={p.privileged || p.tone === "privileged"}
      data-untrusted={p.untrusted || p.tone === "untrusted"}
    >
      <Show when={p.privilegedHeader}>
        {(header) => <header class="ap-ui-privilege">{header()}</header>}
      </Show>
      <Show when={p.provenanceLabel}>
        {(label) => <header class="ap-ui-provenance">{label()}</header>}
      </Show>
      <div class="ap-ui-body">{p.children}</div>
    </div>
  );
}
