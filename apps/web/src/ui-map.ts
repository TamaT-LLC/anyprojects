import type { VerificationItem } from "@anyprojects/contracts";

export const mapIndex = "verification/feature-map/README.md";

function rows(text: string, heading: string, japanese: string, columns: number) {
  const section = text
    .split(/^### /m)
    .find((s) => s.startsWith(`${heading}\n`) || s.startsWith(`${japanese}\n`));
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
  for (const [group, name, instruction, selector, file, property] of rows(
    text,
    "UI screens",
    "画面一覧",
    6,
  )) {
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
  const transitions = rows(text, "UI transitions", "画面遷移", 3).flatMap(([from, action, to]) =>
    from && action && to && screens.has(from) && screens.has(to) ? [{ from, action, to }] : [],
  );
  return { groups: [...new Set([...screens.values()].map((s) => s.group))], screens, transitions };
}

export function localizedTitle(item: VerificationItem, language: "ja" | "en") {
  return language === "ja" ? (item.titleJa ?? item.title) : item.title;
}

export function japaneseReport(text: string) {
  return text
    .replace(
      /^TLC reached (\d+) states and (\d+) steps\. The chart draws (\d+) states and (\d+) arrows\.$/gm,
      "TLC は $1 個の状態と $2 件の遷移を探索しました。図には $3 個の状態と $4 本の矢印を表示しています。",
    )
    .replace(
      /^The chart does not draw (\d+) steps that stay in one chart state\.$/gm,
      "図上で同じ状態にとどまる $1 件の遷移は省略しています。",
    )
    .replace(/^## Rules that hold$/gm, "## 成立する規則")
    .replace(
      /^Clean\. Closed proof resting on standard axioms at most (\(.+\))\.$/gm,
      "証明は完了しました。使用した公理は標準公理 $1 に限られます。",
    )
    .replace(
      /^File: (.+) · Module: (.+) · Lean: (.+)$/gm,
      "ファイル：$1 · モジュール：$2 · Lean：$3",
    )
    .replace(
      /^Lemmas: (\d+) drawn of (\d+) · Proof blocks: (\d+) drawn of (\d+)\.$/gm,
      "補題は全 $2 件中 $1 件、証明ブロックは全 $4 件中 $3 件を表示しています。",
    )
    .replace(/^## Axioms$/gm, "## 公理")
    .replace(/^## Goals$/gm, "## 証明目標")
    .replace(/^## Lemmas$/gm, "## 補題")
    .replace(/^(- `[^`]+`) \(standard\)$/gm, "$1（標準公理）")
    .replace(/^(- \*\*.+\*\*) \(clean, assigned, proof\)$/gm, "$1（検証済み、割り当て済み、証明）")
    .replace(/^ {2}Tactics: /gm, "  タクティク：")
    .replace(/^ {2}Library: /gm, "  ライブラリ：");
}
