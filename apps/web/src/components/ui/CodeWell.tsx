import { type JSX, splitProps } from "solid-js";
export function CodeWell(props: JSX.HTMLAttributes<HTMLPreElement>) {
  const [p, rest] = splitProps(props, ["class", "children"]);
  return (
    <pre {...rest} class={`ap-ui-code ap-scroll ${p.class ?? ""}`}>
      <code>{p.children}</code>
    </pre>
  );
}
