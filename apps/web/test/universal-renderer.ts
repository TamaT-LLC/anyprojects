export interface TestNode {
  readonly kind: "element" | "text";
  readonly tag?: string;
  readonly props: Record<string, unknown>;
  text: string;
  readonly children: TestNode[];
  parent: TestNode | null;
}

export function collectNodes(
  node: TestNode,
  predicate: (candidate: TestNode) => boolean,
  out: TestNode[] = [],
): TestNode[] {
  if (predicate(node)) out.push(node);
  for (const child of node.children) {
    collectNodes(child, predicate, out);
  }
  return out;
}

export function findOne(node: TestNode, predicate: (candidate: TestNode) => boolean): TestNode {
  const matches = collectNodes(node, predicate);
  if (matches.length === 0) {
    throw new Error(`Expected matching node inside tree:\n${getText(node)}`);
  }
  return matches[0] as TestNode;
}

export function getText(node: TestNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map(getText).join("");
}

export function hasProp(node: TestNode, propName: string, expected?: unknown): boolean {
  if (node.kind !== "element") return false;
  if (!(propName in node.props)) return false;
  return expected === undefined ? true : node.props[propName] === expected;
}

export const universalRendererSource = `
    import { createRenderer } from "solid-js/universal";
    const renderer = createRenderer({
      createElement(tag) {
        return { kind: "element", tag, props: {}, text: "", children: [], parent: null };
      },
      createTextNode(value) {
        return { kind: "text", props: {}, text: String(value), children: [], parent: null };
      },
      replaceText(node, value) {
        node.text = String(value);
      },
      setProperty(node, name, value) {
        node.props[name] = value;
      },
      insertNode(parent, node, anchor) {
        // 隣接要素の入れ替えで Solid が呼ぶ insertBefore(node, node) は DOM では位置を変えない。
        if (node === anchor) return;
        if (node.parent) {
          const prevIdx = node.parent.children.indexOf(node);
          if (prevIdx !== -1) node.parent.children.splice(prevIdx, 1);
        }
        node.parent = parent;
        if (anchor) {
          const idx = parent.children.indexOf(anchor);
          if (idx !== -1) {
            parent.children.splice(idx, 0, node);
            return;
          }
        }
        parent.children.push(node);
      },
      isTextNode(node) {
        return node.kind === "text";
      },
      removeNode(parent, node) {
        const idx = parent.children.indexOf(node);
        if (idx !== -1) parent.children.splice(idx, 1);
        node.parent = null;
      },
      getParentNode(node) {
        return node.parent ?? undefined;
      },
      getFirstChild(node) {
        return node.children[0];
      },
      getNextSibling(node) {
        const parent = node.parent;
        if (!parent) return undefined;
        const idx = parent.children.indexOf(node);
        return idx >= 0 ? parent.children[idx + 1] : undefined;
      },
    });
    export const {
      render,
      effect,
      memo,
      createComponent,
      createElement,
      createTextNode,
      insertNode,
      insert,
      spread,
      setProp,
      mergeProps,
      use,
    } = renderer;
  `;
