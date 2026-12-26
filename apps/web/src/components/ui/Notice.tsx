import { type JSX, splitProps } from "solid-js";
export interface NoticeProps extends JSX.HTMLAttributes<HTMLDivElement> {
  tone?: "info" | "caution" | "danger" | "privileged";
}
export function Notice(props: NoticeProps) {
  const [p, rest] = splitProps(props, ["class", "tone", "role"]);
  return (
    <div
      {...rest}
      class={`ap-ui-notice ${p.class ?? ""}`}
      data-tone={p.tone ?? "info"}
      role={p.role ?? (p.tone === "danger" || p.tone === "privileged" ? "alert" : "status")}
    />
  );
}
