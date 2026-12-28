import {
  createSurfaceReceiver,
  type ElicitationResponseContent,
  HTML_ARTIFACT_RESIZE_MAX_PER_SEC,
  isSurfaceValues,
  SURFACE_MESSAGE_MAX_BYTES,
  SURFACE_MESSAGES_PER_SECOND,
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
  const scrollables = new Set<HTMLElement>();
  const targets = new WeakMap<HTMLElement, number>();
  // A phone shows one version at a time. The other frame may still be unloaded
  // when a user scrolls, so align it when it first reports ready.
  let position: number | undefined;
  function alignFrame(frame: HTMLIFrameElement) {
    if (position !== undefined && sync()) {
      frame.contentWindow?.postMessage(
        { type: "anyprojects.preview.scroll", ratio: position },
        "*",
      );
    }
  }
  function alignElement(element: HTMLElement) {
    if (position === undefined || !sync()) return;
    const range = Math.max(0, element.scrollHeight - element.clientHeight);
    if (range <= 0) return;
    const target = Math.round(position * range);
    targets.set(element, target);
    element.scrollTop = target;
  }
  function broadcast(source: HTMLIFrameElement | HTMLElement) {
    for (const peer of frames) {
      if (peer !== source) alignFrame(peer);
    }
    for (const peer of scrollables) {
      if (peer !== source) alignElement(peer);
    }
  }
  function bindFrame(frame: HTMLIFrameElement, status: (value: "ready" | "error") => void) {
    frames.add(frame);
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "anyprojects.preview.ready") {
        status("ready");
        alignFrame(frame);
      }
      if (event.data?.type === "anyprojects.preview.error") status("error");
      const ratio = scrollRatio(event.data);
      if (ratio === null || !sync()) return;
      position = ratio;
      broadcast(frame);
    };
    window.addEventListener("message", receive);
    return {
      show: () => alignFrame(frame),
      dispose() {
        frames.delete(frame);
        if (!frames.size && !scrollables.size) position = undefined;
        window.removeEventListener("message", receive);
      },
    };
  }
  function bindScrollable(element: HTMLElement) {
    if (typeof element?.addEventListener !== "function") {
      return { show: () => {}, dispose: () => {} };
    }
    scrollables.add(element);
    let visible = element.clientWidth > 0 && element.clientHeight > 0;
    alignElement(element);
    const onScroll = () => {
      const target = targets.get(element);
      if (target !== undefined && Math.abs(element.scrollTop - target) <= 1) return;
      targets.delete(element);
      const range = Math.max(0, element.scrollHeight - element.clientHeight);
      if (range <= 0 || !sync()) return;
      position = Math.min(1, Math.max(0, element.scrollTop / range));
      broadcast(element);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        const nowVisible = element.clientWidth > 0 && element.clientHeight > 0;
        if (!visible && nowVisible) {
          alignElement(element);
        }
        visible = nowVisible;
      });
      resizeObserver.observe(element);
    }
    return {
      show: () => alignElement(element),
      dispose() {
        resizeObserver?.disconnect();
        scrollables.delete(element);
        targets.delete(element);
        if (!frames.size && !scrollables.size) position = undefined;
        element.removeEventListener("scroll", onScroll);
      },
    };
  }
  return Object.assign(bindFrame, { bindScrollable });
}

export interface InteractiveBridge {
  readonly readOnly: () => boolean;
  readonly values: () => ElicitationResponseContent;
  readonly onRestore: (ok: boolean) => void;
  readonly draft: (values: ElicitationResponseContent) => void;
  readonly invalidDraft: () => void;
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
  function coalesce(interval,deliver){
    let pending,scheduled=false,lastSent=-Infinity;
    function flush(){
      if(!pending)return;
      const next=pending;
      pending=undefined;
      lastSent=performance.now();
      deliver(next);
    }
    function tick(){
      scheduled=false;
      if(!pending)return;
      if(performance.now()-lastSent>=interval)flush();
      else schedule();
    }
    function schedule(){
      if(scheduled)return;
      scheduled=true;
      requestAnimationFrame(tick);
    }
    return {push(next){pending=next;schedule()},flush};
  }
  // 確認・フォーカス移動時の即時送信に余裕を残す。
  const draft=coalesce(${1500 / SURFACE_MESSAGES_PER_SECOND},fields=>{
    try{if(send("draft",fields))return}catch{}
    send("draft",{values:null});
  });
  const resize=coalesce(${1000 / HTML_ARTIFACT_RESIZE_MAX_PER_SEC},fields=>send("resize",fields));
  window.anyprojects=Object.freeze({
    draft(values){
      if(readOnly)return false;
      try{draft.push({values:structuredClone(values)})}
      catch{draft.push({values:null});return false}
      return true;
    },
    requestSubmit(){
      if(readOnly)return false;
      draft.flush();
      return send("requestSubmit");
    }
  });
  addEventListener("blur",draft.flush);
  addEventListener("pointerup",draft.flush);
  addEventListener("pagehide",draft.flush);
  addEventListener("visibilitychange",()=>{if(document.hidden)draft.flush()});
  addEventListener("message",event=>{
    const m=event.data;
    if(event.source!==parent||m?.v!==1||m.token!==token||!Number.isSafeInteger(m.seq)||m.seq<=last)return;
    if(m.type==="ready"){
      last=m.seq;
      draft.flush();
      send("ready",{flushSeq:m.seq});
      return;
    }
    if(m.type!=="state")return;
    last=m.seq;
    readOnly=m.readOnly;
    dispatchEvent(new CustomEvent("anyprojects:state",{detail:{values:m.values,readOnly}}));
  });
  addEventListener("DOMContentLoaded",()=>{
    send("ready");
    if(document.body)new ResizeObserver(()=>resize.push({height:document.body.scrollHeight+16})).observe(document.body);
  },{once:true});
 })();</script>`;
}

export function createSurfaceBridge(
  frame: HTMLIFrameElement,
  token: string,
  bridge: InteractiveBridge,
  resize: (height: number) => void,
) {
  let ready = false;
  const accept = createSurfaceReceiver(token, () => {
    if (ready && !bridge.readOnly()) bridge.invalidDraft();
  });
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
    if (
      !frame.contentWindow ||
      !isSurfaceValues(message.values) ||
      new TextEncoder().encode(JSON.stringify(message)).length > SURFACE_MESSAGE_MAX_BYTES
    )
      return false;
    frame.contentWindow.postMessage(message, "*");
    return true;
  }
  // 閉じる・手動停止・親側の確認では、子が保留中の入力を送り終えるまで待つ。
  // 子の応答がなくても停止できるようにし、遅着した応答は次の操作に転用しない。
  let waiting: { seq: number; finish: (ok: boolean) => void } | undefined;
  function cancel() {
    waiting = undefined;
  }
  function flushDraft(finish: (ok: boolean) => void) {
    if (!ready || !frame.contentWindow) return finish(false);
    const message: SurfaceMessage = { v: 1, type: "ready", token, seq: ++seq };
    waiting = { seq, finish };
    AbortSignal.timeout(500).addEventListener(
      "abort",
      () => {
        if (waiting?.seq !== message.seq) return;
        cancel();
        finish(false);
      },
      { once: true },
    );
    frame.contentWindow.postMessage(message, "*");
  }
  function receive(event: MessageEvent) {
    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null")
      return;
    const message = accept(event.data, performance.now());
    if (!message) return;
    if (message.type === "ready") {
      if (message.flushSeq !== undefined) {
        if (waiting?.seq === message.flushSeq) {
          const { finish } = waiting;
          cancel();
          finish(true);
        }
      } else if (!ready) {
        ready = state();
        bridge.onRestore(ready);
      }
      return;
    }
    if (!ready) return;
    if (message.type === "resize") resize(message.height);
    if (bridge.readOnly()) return;
    if (message.type === "draft") bridge.draft(message.values);
    if (message.type === "requestSubmit" && !waiting) bridge.requestSubmit();
  }
  return Object.assign(receive, { flushDraft, cancel });
}
