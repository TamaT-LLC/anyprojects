import { readFileSync } from "node:fs";

const kit = new URL("../docs/store/play-store-and-app-store.md", import.meta.url);

export function parseReleaseNotes(markdown, version) {
  const sections = markdown.replaceAll("\r\n", "\n").split(/^## /m);
  const notes = {};
  for (const locale of ["ja-JP", "en-US"]) {
    const matches = sections.filter((section) => section.startsWith(locale + "\n"));
    const blocks = matches[0]?.matchAll(
      /^### Play リリースノート \/ Apple 新機能（(\d+)\/500 文字）\n\n```text\n([\s\S]*?)\n```$/gm,
    );
    const [block, duplicate] = Array.from(blocks ?? []);
    if (matches.length !== 1 || !block || duplicate) {
      throw new Error(`${locale} のリリースノートを一意に取得できません。`);
    }
    const [, count, text] = block;
    if (!text.trim() || text.length > 500 || text.length !== Number(count)) {
      throw new Error(`${locale} の文字数を確認してください（1〜500 文字、見出しと一致）。`);
    }
    if (version !== undefined && text.split("\n", 1)[0] !== "v" + version) {
      throw new Error(`${locale} のリリースノートのバージョンが一致しません。`);
    }
    notes[locale] = text;
  }
  return notes;
}

export function readReleaseNotes(version) {
  return parseReleaseNotes(readFileSync(kit, "utf8"), version);
}

if (process.argv[1] === import.meta.filename) {
  readReleaseNotes(process.argv[2]);
  console.log("日英のリリースノートを確認しました。");
}
