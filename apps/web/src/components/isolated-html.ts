import {
  createSurfaceReceiver,
  type ElicitationResponseContent,
  SURFACE_MESSAGE_MAX_BYTES,
  type SurfaceMessage,
} from "@anyprojects/contracts";
import { scrollRatio } from "../arena-preview.js";
import { hasTokenFreeFrameUrls } from "../remote-auth.js";

interface HtmlFrameCapabilities {
  readonly rendererSandboxed?: boolean;
  readonly htmlFrameGuarded?: boolean;
}

export function htmlRenderMode(
  desktop: HtmlFrameCapabilities | undefined,
  href: string,
  baseURI: string,
): "source-only" | "click" {
  return desktop?.rendererSandboxed === true &&
    desktop.htmlFrameGuarded === true &&
    hasTokenFreeFrameUrls(href, baseURI)
    ? "click"
    : "source-only";
}

export function currentHtmlRenderMode() {
  if (typeof window === "undefined" || typeof document === "undefined") return "source-only";
  const desktop = (window as { anyprojectsDesktop?: HtmlFrameCapabilities }).anyprojectsDesktop;
  return htmlRenderMode(desktop, window.location.href, document.baseURI);
}

const CHILD_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'";

export function isolatedSrcdoc(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CHILD_CSP}">${html}`;
}

export function createPreviewBridge(sync: () => boolean) {
  const frames = new Set<HTMLIFrameElement>();
  // A phone shows one version at a time. The other frame may still be unloaded
  // when a user scrolls, so align it when it first reports ready.
  let position: number | undefined;
  function align(frame: HTMLIFrameElement) {
    if (position !== undefined && sync()) {
      frame.contentWindow?.postMessage(
        { type: "anyprojects.preview.scroll", ratio: position },
        "*",
      );
    }
  }
  return (frame: HTMLIFrameElement, status: (value: "ready" | "error") => void) => {
    frames.add(frame);
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "anyprojects.preview.ready") {
        status("ready");
        align(frame);
      }
      if (event.data?.type === "anyprojects.preview.error") status("error");
      const ratio = scrollRatio(event.data);
      if (ratio === null || !sync()) return;
      position = ratio;
      for (const peer of frames) {
        if (peer !== frame) align(peer);
      }
    };
    window.addEventListener("message", receive);
    return {
      show: () => align(frame),
      dispose() {
        frames.delete(frame);
        if (!frames.size) position = undefined;
        window.removeEventListener("message", receive);
      },
    };
  };
}

export interface InteractiveBridge {
  readonly readOnly: () => boolean;
  readonly values: () => ElicitationResponseContent;
  readonly draft: (values: ElicitationResponseContent) => void;
  readonly requestSubmit: () => void;
  readonly stop: () => void;
}

// token は iframe の世代識別専用。子にはホストの接続情報を渡さない。
export function surfaceBridgeScript(token: string) {
  return `<script>(()=>{
  const token=${JSON.stringify(token)},limit=${SURFACE_MESSAGE_MAX_BYTES};
  let seq=0,last=0,readOnly=true;
  function send(type,fields={}){
    const data={v:1,token,type,seq:++seq,...fields};
    if(new TextEncoder().encode(JSON.stringify(data)).length>limit)return false;
    parent.postMessage(data,"*");
    return true;
  }
  window.anyprojects=Object.freeze({
    draft:values=>!readOnly&&send("draft",{values}),
    requestSubmit:()=>!readOnly&&send("requestSubmit")
  });
  addEventListener("message",event=>{
    const m=event.data;
    if(event.source!==parent||m?.v!==1||m.token!==token||m.type!=="state"||!Number.isSafeInteger(m.seq)||m.seq<=last)return;
    last=m.seq;
    readOnly=m.readOnly;
    dispatchEvent(new CustomEvent("anyprojects:state",{detail:{values:m.values,readOnly}}));
  });
  addEventListener("DOMContentLoaded",()=>{
    send("ready");
    if(document.body)new ResizeObserver(()=>send("resize",{height:document.body.scrollHeight+16})).observe(document.body);
  },{once:true});
 })();</script>`;
}

export function createSurfaceBridge(
  frame: HTMLIFrameElement,
  token: string,
  bridge: InteractiveBridge,
  resize: (height: number) => void,
) {
  const accept = createSurfaceReceiver(token);
  let ready = false;
  let seq = 0;
  function state() {
    const message: SurfaceMessage = {
      type: "state",
      token,
      v: 1,
      seq: ++seq,
      values: bridge.values(),
      readOnly: bridge.readOnly(),
    };
    if (new TextEncoder().encode(JSON.stringify(message)).length <= SURFACE_MESSAGE_MAX_BYTES)
      frame.contentWindow?.postMessage(message, "*");
  }
  return (event: MessageEvent) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null")
      return;
    const message = accept(event.data, performance.now());
    if (!message) return;
    if (message.type === "ready") {
      if (!ready) {
        ready = true;
        state();
      }
      return;
    }
    if (!ready) return;
    if (message.type === "resize") resize(message.height);
    if (bridge.readOnly()) return;
    if (message.type === "draft") bridge.draft(message.values);
    if (message.type === "requestSubmit") bridge.requestSubmit();
  };
}
