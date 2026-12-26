import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { check, violations } from "./check-ui-style.mjs";

test("生の色、標準色、任意値と理由付き例外", () => {
  const colors = "#abc #abcd #abcdef #abcdef01 rgb( rgba( hsl( hsla( oklch(";
  for (const file of ["a.css","b.ts","c.tsx"]) assert.equal(violations(file,colors).length,9);
  assert.deepEqual(violations("tokens.css",colors),[]);
  assert.equal(violations("a.tsx","hover:bg-zinc-100 text-red-600 min-w-[8px] p-[4px]").length,4);
  assert.deepEqual(violations("a.ts","// ap-ui-ignore: 互換性\n#abc\n#abc // ap-ui-ignore: 外部形式"),[]);
  assert.equal(violations("a.css","/* ap-ui-ignore: */\n#abc /* ap-ui-ignore: */").length,1);
  assert.equal(violations("a.ts","// ap-ui-ignore: 理由\n#abc\n#fff").length,1);
});

test("幅の閾値はクエリごとに区別する",()=>{
  assert.deepEqual(violations("a.css","@media (640px <= width < 1060px) {} @container workspace (400px < width < 600px) or (width >= 800px) {}"),[]);
  assert.equal(violations("a.css","@media\n(max-width:400px){} @container workspace (width < 640px){} @media (width > 45em){}").length,3);
});

test("既存上限の削減、新規ファイルと未登録 CSS の拒否", t=>{
  const root = mkdtempSync(join(tmpdir(),"lean-ui-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const put = (file,text)=>writeFileSync(join(root,file),text);
  put("old.css","#abc #fff");
  const initial = check(root,null,true).ledger;
  put("old.css","#abc");
  const lower = check(root,initial);
  assert.deepEqual(lower.errors,[]);
  assert.equal(lower.ledger.counts["old.css"],1);
  put("old.css","#abc\n#fff");
  put("new.ts","bg-blue-100");
  put("new.css","");
  const result = check(root,lower.ledger);
  assert.equal(result.errors.length,3);
  assert.ok(result.errors.some(error=>error.includes("old.css:2:")));
  assert.deepEqual(result.ledger,lower.ledger);
});

test("任意値のバリアント・重要指定・負号を検出し、添字と属性を除外する", () => {
  for (const token of ["bg-white/[0.04]", "hover:border-black/[12%]", "hover:bg-[var(--x)]", "sm:w-[1rem]", "!text-[13px]", "-mt-[2px]",
    "grid-cols-[1fr_2fr]", "top-[0]", "md:hover:!-translate-x-[8px]"]) {
    assert.equal(violations("view.tsx", 'class="' + token + '"').length, 1, token);
  }
  assert.deepEqual(violations("view.ts", 'items[i] [data-foo="bar"] list[index-1]'), []);
});

test("inline-size の両側と複数の幅条件を検査する", () => {
  const css = "@container workspace (400px <= inline-size < 800px) {}\n" +
    "@media (max-inline-size: 640px) and (width < 1060px) {}\n" +
    "@container workspace (401px < inline-size <= 799px) and\n(min-width: 601px) {}";
  assert.deepEqual(violations("a.css", css), ["a.css:2: (max-inline-size: 640px)","a.css:3: 401px","a.css:3: 799px","a.css:4: (min-width: 601px)"]);
});

test("白黒と角括弧・スラッシュ付きバリアントを重複なく検出する", () => {
  for (const token of ["bg-white","text-black","border-white/10","hover:bg-black/40",
    "text-white","bg-black/50","bg-white/[0.04]","[&>svg]:w-[14px]",
    "data-[state=open]:bg-zinc-900","data-[state=open]:w-[37px]","group-hover/item:text-[11px]"]) {
    assert.equal(violations("a.tsx",token).length,1,token);
  }
});

test("幅は workspace と viewport の固定ピクセル範囲だけを許可する", () => {
  for (const query of ["@media (max-width: 640px)", "@media (width: 640px)",
    "@container sidebar (width < 400px)", "@container (width < 400px)",
    "@media (width > calc(700px + 1px))", "@media ((width < 40rem) and (pointer: coarse))",
    "@container workspace (inline-size > var(--limit))","@media (640px < width > 1060px)"]) {
    assert.equal(violations("a.css", ".shell { "+query+" {} }").length,1,query);
  }
  assert.deepEqual(violations("a.css","@media (pointer: coarse) and ((width < 640px) or (1060px <= width)) {}"),[]);
});

test("CLI を直接実行すると新規ファイルの違反で失敗する", t=>{
  const cwd=mkdtempSync(join(tmpdir(),"lean-cli-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const src=join(cwd,"apps/web/src");
  mkdirSync(src,{recursive:true});
  writeFileSync(join(src,"new.ts"),"bg-white");
  const script=fileURLToPath(new URL("./check-ui-style.mjs",import.meta.url));
  const result=spawnSync(process.execPath,[script],{cwd,encoding:"utf8"});
  assert.equal(result.status,1);
  assert.match(result.stderr,/new\.ts:1:/);
});

test("任意幅バリアントとスラッシュ修飾子をクラスごとに一度だけ数える", () => {
  const tokens = [
    "max-[650px]:hidden", "min-[1060px]:flex", "@max-[500px]:grid",
    "text-[13px]/5", "bg-[var(--x)]/50", "text-[12px]/[18px]",
    "data-[state=open]:bg-zinc-900", "data-[state=open]:w-[37px]",
    "max-[650px]:bg-zinc-900", "hover:max-[650px]:w-[37px]",
  ];
  assert.deepEqual(violations("view.tsx", 'class="' + tokens.join(" ") + '"'),
    tokens.map(token => "view.tsx:1: " + token));
  assert.deepEqual(violations("view.tsx", 'data-[state=open]:flex items[i] [data-foo="bar"]'), []);
});

test("標準パレットの変数参照だけを拒否し、テーマの無効化を許可する", () => {
  assert.equal(violations("motion.css", "background: var(--color-zinc-800);").length, 1);
  assert.equal(violations("tokens.css", "color: var( --color-sky-500, transparent);").length, 1);
  assert.deepEqual(violations("styles.css", "@theme { --color-*: initial; }"), []);
});

test("複数行の色変数と省略記法を参照開始行で一度ずつ報告する", () => {
  const source = [
    "@theme { --color-*: initial; }",
    "var(--color-zinc-800)",
    "var(\n --color-zinc-800\n)",
    "var(\n --foo,\n var(\n --color-zinc-800\n )\n)",
    "bg-(--color-zinc-800)",
  ].join("\n");
  assert.deepEqual(violations("a.tsx", source).map(item => item.split(":")[1]), ["2","3","8","12"]);
});
