import { createSignal, type JSX, splitProps } from "solid-js";

export interface ButtonProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "icon";
  singleClick?: boolean;
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent>;
}
export function Button(props: ButtonProps) {
  const [p, rest] = splitProps(props, [
    "variant",
    "size",
    "singleClick",
    "onClick",
    "class",
    "disabled",
    "type",
  ]);
  const [busy, setBusy] = createSignal(false);
  const click: NonNullable<ButtonProps["onClick"]> = async (event) => {
    if (p.disabled || busy() || (p.singleClick && (event?.detail ?? 0) > 1)) {
      event?.preventDefault?.();
      return;
    }
    if (!p.singleClick) return p.onClick?.(event);
    setBusy(true);
    try {
      await p.onClick?.(event);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      {...rest}
      type={p.type ?? "button"}
      class={`ap-ui-button ${p.class ?? ""}`}
      data-variant={p.variant ?? "secondary"}
      data-size={p.size ?? "md"}
      disabled={p.disabled || (p.type !== "submit" && busy())}
      aria-busy={busy() || props["aria-busy"]}
      onClick={click}
    />
  );
}
