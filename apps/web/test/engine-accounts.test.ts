import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it } from "vitest";

const chrome =
  process.env.CHROME_PATH ??
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome");
const fixture = `
import "/src/styles.css";
import {createSignal} from "solid-js";
import {render} from "solid-js/web";
import {ProjectEngineAccounts} from "/src/components/SettingsPanels.tsx";
import {EngineUsagePopover} from "/src/components/EngineUsagePopover.tsx";
import {setLocalePreference} from "/src/i18n/index.ts";
setLocalePreference("ja");
const [active,setActive]=createSignal("default");
const calls=[];
const client={engineAuth:()=>({ok:true}),authRequestId:()=>null,workspaceVerified:()=>true,isMobileWorkspaceCurrent:()=>true,requestEngineAuth:action=>{
  if(action.kind==="resume")return;
  calls.push(action);
  if(action.kind==="select_account")setActive(action.accountId);
}};
const usage={engines:{},refreshingEngines:[],authActions:{login:["codex"],logout:[]},
  auth:{codex:{state:"login_required",nextAction:"login",profilePath:"~/.codex"}},
  accounts:{codex:{supportsMultiple:true,get activeAccountId(){return active()},accounts:[
    {id:"default",label:"Default",isDefault:true,authState:"authenticated"},
    {id:"work",label:"W".repeat(48),isDefault:false,authState:"reauth_required"}
  ]}}};
render(()=><EngineUsagePopover authClient={client} usage={usage} engineCircuits={{}} isConnected={true} nowMs={0}/>,document.body);
try{
if(innerWidth!==390)throw Error(String(innerWidth));
const root=document.querySelector('[data-engine-accounts=codex]');
const fits=()=>[root,root.closest('dialog'),root.closest('.ap-usage-list')].every(el=>{
  if(el.scrollWidth>el.clientWidth || el.getBoundingClientRect().right>390)throw Error([innerWidth,el.className,el.scrollWidth,el.clientWidth,el.getBoundingClientRect().right].join(" "));
  return true;
});
const click=name=>root.querySelector(name).click();
const enter=label=>{
  const input=root.querySelector('[data-engine-account-label-input=codex]');
  input.value=label;
  input.dispatchEvent(new Event("input",{bubbles:true}));
  if(!fits())throw Error("editor overflow");
  click('button[type=submit]');
};
const work='[data-engine-account-select=work]';
click(work);
if(root.querySelector(work).getAttribute("aria-pressed")!=="true"||calls.length!==1||!fits())throw Error("switch");
click('[data-engine-account-add=codex]');
enter("  仕事  ");
click('[data-engine-account-rename=codex]');
enter("個人");
window.confirm=()=>false;
click('[data-engine-account-delete=codex]');
window.confirm=()=>true;
click('[data-engine-account-delete=codex]');
const settings = document.createElement("div");
document.body.append(settings);
const [pin,setPin]=createSignal("work");
const [accounts,setAccounts]=createSignal();
const [editable,setEditable]=createSignal(true);
const changes=[];
render(()=><ProjectEngineAccounts project={{id:"p",engineAccountOverrides:{codex:pin()}}}
  engineAccounts={accounts()} canEditProjectSettings={editable()} onUpdateProjectSettings={input=>{
    changes.push(input);
    setPin(input.engineAccountOverrides.codex ?? "");
  }}/>,settings);
const rows=settings.querySelectorAll("section[data-project-engine-accounts=true] select[data-project-engine-account]");
if(Array.from(rows,el=>el.dataset.projectEngineAccount).join()!=="claude,codex,grok")throw Error("providers");
const select=rows[1];
const clearPin=()=>settings.querySelector("button[data-clear-project-engine-account=codex]");
const chosen=()=>select.selectedOptions[0]?.textContent;
const choose=value=>{
  select.value=value;
  select.dispatchEvent(new Event("change",{bubbles:true}));
};
if(select.value!=="work"||chosen()!=="固定中のアカウント"||clearPin())throw Error("loading "+chosen());
setAccounts(usage.accounts);
if(select.value!=="work"||chosen()!=="W".repeat(48)||clearPin())throw Error("loaded "+chosen());
if(!select.options[0].textContent.includes("W".repeat(48))||select.options.length!==3)throw Error("host");
choose("default");
if(select.value!=="default"||chosen()!=="既定")throw Error("default "+chosen());
choose("work");
setAccounts({codex:{activeAccountId:"default",accounts:[usage.accounts.codex.accounts[0]]}});
if(select.value!=="work"||!chosen()?.includes("未登録")||!select.getAttribute("aria-describedby"))throw Error("deleted "+chosen());
if(clearPin()?.textContent!=="固定を解除"||clearPin().type!=="button"||clearPin().dataset.size!=="sm")throw Error("clear button");
if(settings.scrollWidth>settings.clientWidth)throw Error("warning overflow");
setEditable(false);
if(!clearPin().disabled||!select.disabled)throw Error("disabled");
clearPin().click();
choose("default");
if(changes.length!==2||select.value!=="work")throw Error("read only");
setEditable(true);
clearPin().click();
if(clearPin()||select.hasAttribute("aria-describedby")||select.value!==""||!chosen()?.includes("（既定）"))throw Error("one click");
choose("default");
choose("");
if(select.value!==""||!chosen()?.includes("（既定）")||select.options.length!==2)throw Error("clear "+chosen());
if(changes.some(input=>input.targetProjectId!=="p")||
  JSON.stringify(changes.map(input=>input.engineAccountOverrides))!==JSON.stringify([{codex:"default"},{codex:"work"},{codex:null},{codex:"default"},{codex:null}]))throw Error("patch");
if(settings.scrollWidth>settings.clientWidth)throw Error("settings overflow");
parent.document.body.dataset.result=encodeURIComponent(JSON.stringify(calls));
}catch(e){parent.document.body.dataset.failure=String(e)}
`;

it.skipIf(!existsSync(chrome))(
  "390px でホストの切替・追加・改名・削除とプロジェクトの固定・読込・削除後の解除ができる",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-accounts-dom-"));
    try {
      const entry = join(dir, "accounts.tsx");
      writeFileSync(entry, fixture);
      await build({
        root: fileURLToPath(new URL("../", import.meta.url)),
        configFile: false,
        logLevel: "silent",
        resolve: { conditions: ["browser"] },
        plugins: [tailwindcss(), solidPlugin()],
        build: {
          outDir: dir,
          emptyOutDir: false,
          lib: {
            entry,
            formats: ["iife"],
            name: "accounts",
            fileName: () => "accounts.js",
            cssFileName: "accounts",
          },
        },
      });
      const page = join(dir, "index.html");
      writeFileSync(
        page,
        '<!doctype html><meta charset="utf-8"><body><iframe width="390" height="844" srcdoc="<link rel=stylesheet href=accounts.css><body><script src=accounts.js></script>"></iframe></body>',
      );
      const html = execFileSync(
        chrome,
        [
          "--headless",
          "--no-first-run",
          "--disable-background-networking",
          "--window-size=600,960",
          `--user-data-dir=${join(dir, "profile")}`,
          "--dump-dom",
          pathToFileURL(page).href,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 12000 },
      );
      const result = html.match(/data-result="([^"]+)"/)?.[1];
      expect(result, html.slice(0, 1200)).toBeDefined();
      expect(JSON.parse(decodeURIComponent(result ?? ""))).toEqual([
        { kind: "select_account", engine: "codex", accountId: "work" },
        { kind: "create_account", engine: "codex", label: "仕事" },
        { kind: "rename_account", engine: "codex", accountId: "work", label: "個人" },
        { kind: "delete_account", engine: "codex", accountId: "work" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  20000,
);
