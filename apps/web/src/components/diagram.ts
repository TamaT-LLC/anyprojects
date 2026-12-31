const svgNS = "http://www.w3.org/2000/svg";
const htmlNS = "http://www.w3.org/1999/xhtml";
const words = (list: string) => new Set(list.split(/\s+/));
const htmlTags = words(
  "div section article header footer main aside nav h1 h2 h3 h4 h5 h6 p span strong b em i u s small mark kbd code pre blockquote ul ol li dl dt dd table thead tbody tfoot tr th td caption colgroup col details summary figure figcaption hr br sub sup abbr time meter progress input label style",
);
const svgTags = words(
  "svg g path rect circle ellipse line polyline polygon text tspan defs linearGradient radialGradient stop marker clipPath mask pattern title desc",
);
const common = words("class title lang dir role");
const ariaReferences = words(
  "aria-activedescendant aria-controls aria-describedby aria-details aria-errormessage aria-flowto aria-labelledby aria-owns",
);
const svgAttributes = words(
  `viewBox preserveAspectRatio x y dx dy x1 x2 y1 y2 cx cy r rx ry fx fy d points width height transform pathLength
  opacity color fill-opacity fill-rule clip-rule stroke-width stroke-linecap stroke-linejoin stroke-miterlimit
  stroke-dasharray stroke-dashoffset stroke-opacity vector-effect paint-order shape-rendering
  text-anchor dominant-baseline alignment-baseline baseline-shift font-size font-weight font-family font-style
  letter-spacing text-rendering textLength lengthAdjust gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity
  markerWidth markerHeight markerUnits refX refY orient clipPathUnits maskUnits maskContentUnits patternUnits patternContentUnits patternTransform`,
);
const paints = words("fill stroke marker-start marker-mid marker-end clip-path mask");
const identifier = /^[a-zA-Z0-9_-]+$/;
let serial = 0;

// CSS エスケープ、外部資源を取れる関数、ホスト・ページに作用する規則は許可しない。
// コメントを空白に置き換えた同じ文字列を検査・使用する。
function safeCss(value: string) {
  const css = value.replace(/\/\*[\s\S]*?\*\//g, " ");
  if (
    /\\|\/\*|@(?!media\b)|:(?:host|scope)|::(?:part|slotted|view-transition)|-moz-binding|-webkit-user-modify|javascript\s*:|(?:url|src|image(?:-set)?|cross-fade|paint|element|expression|attr)\s*\(/i.test(
      css,
    )
  )
    return "";
  return css;
}

function stylesheet(value: string, prefix: string) {
  const css = safeCss(value);
  if (!css) return "";
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  function rules(list: CSSRuleList): string | null {
    let out = "";
    for (const rule of list) {
      if (rule instanceof CSSMediaRule) {
        const nested = rules(rule.cssRules);
        if (nested === null) return null;
        out += `@media ${rule.conditionText}{${nested}}`;
        continue;
      }
      // ネストしたセレクターは style.cssText に含まれない。
      if (!(rule instanceof CSSStyleRule) || rule.cssRules?.length) return null;
      const selector = rule.selectorText
        .replace(/#([\w-]+)/g, `#${prefix}$1`)
        .replace(/(^|[\s,>+~])(?::root|body|html)\b/gi, "$1.ap-diagram-body");
      out += `${selector}{${rule.style.cssText}}`;
    }
    return out;
  }
  return safeCss(rules(sheet.cssRules) ?? "");
}

function copyAttributes(source: Element, target: Element, prefix: string) {
  const tag = source.localName;
  const tableCell = tag === "th" || tag === "td";
  for (const { name, value } of source.attributes) {
    if (name === "style") {
      const css = safeCss(value);
      if (css) target.setAttribute(name, css);
    } else if (
      name === "id" ||
      (tag === "input" && name === "name") ||
      (tag === "label" && name === "for")
    ) {
      if (identifier.test(value)) target.setAttribute(name, prefix + value);
    } else if (ariaReferences.has(name) || (tableCell && name === "headers")) {
      // 見出しや読み上げラベルの参照先も、カード内の ID と同じ接頭辞にそろえる。
      const ids = value.trim().split(/\s+/);
      if (ids.every((id) => identifier.test(id)))
        target.setAttribute(name, ids.map((id) => prefix + id).join(" "));
    } else if (common.has(name) || /^(?:aria|data)-[\w.-]+$/.test(name)) {
      target.setAttribute(name, value);
    } else if (source.namespaceURI === svgNS) {
      const ref = /^url\(\s*(["']?)#([\w-]+)\1\s*\)$/i.exec(value.trim());
      if (tag === "svg" && name === "xmlns" && value === svgNS)
        target.setAttributeNS("http://www.w3.org/2000/xmlns/", name, value);
      else if (paints.has(name) && ref) target.setAttribute(name, `url(#${prefix}${ref[2]})`);
      else if ((paints.has(name) || svgAttributes.has(name)) && safeCss(value) === value)
        target.setAttribute(name, value);
    } else if (
      (tag === "input" && ["type", "checked", "disabled"].includes(name)) ||
      (tag === "details" && name === "open") ||
      ((tag === "meter" || tag === "progress") &&
        ["max", "min", "value", "low", "high", "optimum"].includes(name)) ||
      (tag === "th" && name === "scope") ||
      (tableCell && ["colspan", "rowspan"].includes(name))
    )
      target.setAttribute(name, value);
  }
}

// HTML 全体を生のまま DOMParser に渡すと、ブラウザーによっては画像等を先読みする。
// 切り離した文書の template 内で解析し、許可要素だけを新規作成する。元ノードは移植しない。
export function declarativeDiagram(html: string, untrusted: boolean) {
  if (
    untrusted !== false ||
    !html ||
    typeof DOMParser === "undefined" ||
    !HTMLElement.prototype.attachShadow
  )
    return null;
  try {
    const inert = new DOMParser().parseFromString("", "text/html");
    const template = inert.createElement("template");
    template.innerHTML = html;
    const content = template.content;
    if (content.querySelector("script") || /<script[\s/>]/i.test(html)) return null;
    for (const element of content.querySelectorAll("*")) {
      for (const attr of element.attributes) {
        if (/javascript:/i.test(attr.value.replace(/[\s\p{Cc}]/gu, ""))) return null;
      }
    }
    const prefix = `apd-${++serial}-`;
    const body = document.createElement("div");
    body.className = "ap-diagram-body";
    let lossless = true;
    function append(parent: Element, source: Node, depth: number) {
      if (depth > 96) {
        lossless = false;
        return;
      }
      if (source.nodeType === Node.TEXT_NODE) {
        parent.append(source.textContent ?? "");
        return;
      }
      if (!(source instanceof Element)) return;
      const tag = source.localName;
      const svg = source.namespaceURI === svgNS;
      // template の断片解析では html / head / body は元から展開されている。
      if (
        source.namespaceURI === htmlNS &&
        (tag === "title" ||
          (tag === "meta" &&
            !source.hasAttribute("http-equiv") &&
            (source.hasAttribute("charset") ||
              source.getAttribute("name")?.toLowerCase() === "viewport")))
      )
        return;
      const allowed = svg ? svgTags.has(tag) : source.namespaceURI === htmlNS && htmlTags.has(tag);
      if (
        !allowed ||
        (tag === "input" && !/^(radio|checkbox)$/i.test(source.getAttribute("type") ?? ""))
      ) {
        lossless = false;
        return;
      }
      if (tag === "style") {
        const value = source.textContent?.trim() ?? "";
        const css = stylesheet(value, prefix);
        if ((value && !css) || source.hasAttribute("media")) lossless = false;
        if (css) {
          const style = document.createElement("style");
          style.textContent = css;
          parent.append(style);
        }
        return;
      }
      const target = document.createElementNS(svg ? svgNS : htmlNS, tag);
      copyAttributes(source, target, prefix);
      if (target.attributes.length !== source.attributes.length) lossless = false;
      for (const child of source.childNodes) append(target, child, depth + 1);
      parent.append(target);
    }
    for (const node of content.childNodes) append(body, node, 0);
    if (
      !body.querySelector(":scope > :not(style)") &&
      !Array.from(body.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim(),
      )
    )
      return null;
    return { body, lossless };
  } catch {
    return null;
  }
}

export function mountDiagram(host: HTMLElement, body: HTMLElement) {
  const root = host.attachShadow({ mode: "open" });
  const reset = document.createElement("style");
  reset.textContent = `:host {display:block; contain:layout paint style; isolation:isolate; color:var(--fg-default); background:var(--bg-panel); box-sizing:border-box; overflow-x:auto; color-scheme:dark;}
  *, *::before, *::after {box-sizing:border-box}
  .ap-diagram-body {padding:1rem; overflow-wrap:anywhere}
  svg {max-width:100%}
  text, tspan, .ap-diagram-body {user-select:text; -webkit-user-select:text}`;
  root.append(reset, body);
  return root;
}

function selectionRange(selection: Selection, root: ShadowRoot) {
  try {
    const range = selection.getComposedRanges?.({ shadowRoots: [root] })[0];
    if (range) return range;
  } catch {
    // 旧 WebKit はオプション辞書ではなく ShadowRoot を直接受け取る。
    try {
      const legacy = selection.getComposedRanges as unknown as (root: ShadowRoot) => StaticRange[];
      const range = legacy.call(selection, root)[0];
      if (range) return range;
    } catch {
      // 両方の呼び出し形式が使えない環境では通常の選択範囲を検査する。
    }
  }
  return selection.getRangeAt(0);
}

export function diagramSelection(root: ShadowRoot) {
  const local = (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.();
  const selection = local?.rangeCount ? local : document.getSelection();
  if (!selection?.rangeCount) return "";
  const range = selectionRange(selection, root);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return "";
  return selection.toString();
}
