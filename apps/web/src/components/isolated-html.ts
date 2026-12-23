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
