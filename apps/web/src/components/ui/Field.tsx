import { type JSX, splitProps } from "solid-js";
export function Input(props: JSX.InputHTMLAttributes<HTMLInputElement>) {
  const [p, rest] = splitProps(props, ["class"]);
  return <input {...rest} class={`ap-ui-field ${p.class ?? ""}`} />;
}
export function Select(props: JSX.SelectHTMLAttributes<HTMLSelectElement>) {
  const [p, rest] = splitProps(props, ["class"]);
  return <select {...rest} class={`ap-ui-field ${p.class ?? ""}`} />;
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
