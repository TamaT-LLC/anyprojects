import type { VerificationItem } from "@anyprojects/contracts";

export const mapIndex = "verification/feature-map/README.md";

function rows(text: string, heading: string, columns: number) {
  const section = text.split(/^### /m).find((s) => s.startsWith(`${heading}\n`));
  if (!section) return [];
  return section
    .split("\n")
    .filter((line) => line.trim().startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .trim()
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    )
    .filter((cells) => cells.length === columns && cells.every(Boolean));
}

export function buildUiMap(source: string, items: readonly VerificationItem[]) {
  const text = source.replaceAll("\r\n", "\n");
  const properties = new Set(
    items.find((i) => i.sourcePath === "verification/bombadil/web.spec.ts")?.properties,
  );
  const documents = new Map(
    items
      .filter((i) => i.reportPath?.startsWith("verification/feature-map/"))
      .map((i) => [i.reportPath, i]),
  );
  const screens = new Map<
    string,
    {
      group: string;
      name: string;
      instruction: string;
      selector: string;
      document: VerificationItem | undefined;
      property: string | undefined;
    }
  >();
  for (const [group, name, instruction, selector, file, property] of rows(text, "UI screens", 6)) {
    if (!group || !name || !instruction || !selector || screens.has(name)) continue;
    screens.set(name, {
      group,
      name,
      instruction,
      selector,
      document: documents.get(`verification/feature-map/${file}`),
      property: property && properties.has(property) ? property : undefined,
    });
  }
  const transitions = rows(text, "UI transitions", 3).flatMap(([from, action, to]) =>
    from && action && to && screens.has(from) && screens.has(to) ? [{ from, action, to }] : [],
  );
  return { groups: [...new Set([...screens.values()].map((s) => s.group))], screens, transitions };
}
