import { children, createEffect, type JSX, splitProps } from "solid-js";
export function Input(props: JSX.InputHTMLAttributes<HTMLInputElement>) {
  const [p, rest] = splitProps(props, ["class"]);
  return <input {...rest} class={`ap-ui-field ${p.class ?? ""}`} />;
}
export function Select(props: JSX.SelectHTMLAttributes<HTMLSelectElement>) {
  const [p, rest] = splitProps(props, ["class", "children", "value", "ref"]);
  const resolved = children(() => p.children);
  let el: HTMLSelectElement | undefined;
  createEffect(() => {
    // option の再生成でブラウザが先頭に戻すため、値が同じでも再同期する。
    resolved();
    if (el && "options" in el && p.value != null) el.value = String(p.value);
  });
  return (
    <select
      {...rest}
      ref={(node) => {
        el = node;
        if (typeof p.ref === "function") p.ref(node);
      }}
      value={p.value}
      class={`ap-ui-field ${p.class ?? ""}`}
    >
      {resolved()}
    </select>
  );
}
export function Textarea(props: JSX.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const [p, rest] = splitProps(props, ["class"]);
  return <textarea {...rest} class={`ap-ui-field ${p.class ?? ""}`} />;
}
export function FieldLabel(props: JSX.LabelHTMLAttributes<HTMLLabelElement>) {
  const [p, rest] = splitProps(props, ["class", "children", "for"]);
  return (
    <label {...rest} for={props.for} class={`ap-ui-label ${p.class ?? ""}`}>
      {props.children}
    </label>
  );
}
