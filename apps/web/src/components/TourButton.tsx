import { Compass } from "lucide";
import { t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";

export function TourButton(props: { sidebar?: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      class={props.sidebar ? "ap-nav-row" : "ap-small"}
      aria-haspopup="dialog"
      onClick={props.onOpen}
    >
      <Icon name={Compass} size={16} /> {tr("Product tour")}
    </button>
  );
}
