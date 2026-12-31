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
import {Badge,Button} from "/src/components/ui/index.ts";
import {setLocalePreference,t} from "/src/i18n/index.ts";
setLocalePreference("ja");
const [active,setActive]=createSignal("default");
const [authState,setAuthState]=createSignal("authenticated");
const [loginEngines,setLoginEngines]=createSignal(["codex"]);
const calls=[];
const client={engineAuth:()=>({ok:true}),authRequestId:()=>null,workspaceVerified:()=>true,isMobileWorkspaceCurrent:()=>true,requestEngineAuth:action=>{
  if(action.kind==="resume")return;
  calls.push(action);
  if(action.kind==="select_account")setActive(action.accountId);
}};
const buttons=document.createElement("div");
document.body.append(buttons);
render(()=><>
  <Button variant="primary"><Badge tone="success">OK</Badge></Button>
  <Button variant="secondary" aria-pressed={true}><Badge tone="success">OK</Badge></Button>
  <Button variant="secondary" aria-pressed={false}><Badge tone="success">OK</Badge></Button>
</>,buttons);
const defaultAccount={id:"default",label:"Default",isDefault:true,authState:"authenticated"};
const usage={
  engines:{claude:{pools:[{modelHint:null,meters:[{window:"PT5H",usedPercent:19,resetsAt:3600000}]}]}},
  refreshingEngines:[],authActions:{get login(){return loginEngines()},logout:["claude","codex"]},
  auth:{
    claude:{state:"authenticated",nextAction:"none",profilePath:"~/.claude"},
    codex:{
      get state(){return active()==="default"?authState():"reauth_required"},
      get nextAction(){return this.state==="authenticated"?"none":this.state==="unknown"?"refresh":"login"},
      profilePath:"~/.codex"
    }
  },
  accounts:{
    claude:{supportsMultiple:true,activeAccountId:"default",accounts:[defaultAccount]},
    codex:{supportsMultiple:true,get activeAccountId(){return active()},accounts:[
      defaultAccount,
      {id:"work",label:"W".repeat(48),isDefault:false,authState:"reauth_required"}
    ]}
  }
};
render(()=><EngineUsagePopover authClient={client} usage={usage} engineCircuits={{}} isConnected={true} canRefresh={true} nowMs={0}/>,document.body);
try{
if(innerWidth!==390||innerHeight!==844)throw Error([innerWidth,innerHeight].join("x"));
const root=document.querySelector('[data-engine-accounts=codex]');
const dialog=root.closest('dialog');
const fits=()=>[dialog,...dialog.querySelectorAll('.ap-usage-list,.ap-usage-card,.ap-ui-body,[data-engine-accounts],button,form,summary')].every(el=>{
  if(el.scrollWidth>el.clientWidth || el.getBoundingClientRect().right>390)throw Error([innerWidth,el.className,el.scrollWidth,el.clientWidth,el.getBoundingClientRect().right].join(" "));
  return true;
});

// Chrome に半透明トークンと color-mix を祖先の背景から順に合成させる。
const ctx=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
const paint=color=>{
  ctx.fillStyle=color;
  ctx.fillRect(0,0,1,1);
};
// キャンバス上でもアカウント欄外のトグルには背景が透けないこと。
const pressed=buttons.querySelector('[aria-pressed=true]');
const idle=buttons.querySelector('[aria-pressed=false]');
const background=el=>getComputedStyle(el).backgroundColor;
paint(background(pressed));
if(ctx.getImageData(0,0,1,1).data[3]!==255 ||
  background(pressed)!==background(idle) ||
  background(pressed.querySelector('.ap-ui-badge'))!==background(idle.querySelector('.ap-ui-badge')))
  throw Error("account styles leaked to other toggles");
const luminance=()=>{
  const [r,g,b]=Array.from(ctx.getImageData(0,0,1,1).data,c=>{
    const v=c/255;
    return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;
  });
  return 0.2126*r+0.7152*g+0.0722*b;
};
const checkContrast=(selector,min=4.5)=>{
  const elements=document.querySelectorAll(selector);
  if(!elements.length)throw Error("missing "+selector);
  for(const el of elements){
    if(!el.getClientRects().length)throw Error("hidden "+selector);
    const layers=[];
    for(let node=el;node;node=node.parentElement)layers.push(getComputedStyle(node).backgroundColor);
    ctx.clearRect(0,0,1,1);
    layers.reverse().forEach(paint);
    const bg=luminance();
    paint(getComputedStyle(el).color);
    const fg=luminance();
    const ratio=(Math.max(bg,fg)+0.05)/(Math.min(bg,fg)+0.05);
    if(!(ratio>=min))throw Error([document.documentElement.lang,selector,ratio,min].join(" "));
  }
};
const checkUsage=tone=>{
  for(const locale of ["en","ja"]){
    setLocalePreference(locale);
    fits();
    const selected='[data-engine-accounts=codex] [data-engine-account-select][aria-pressed=true]';
    checkContrast(selected,10);
    checkContrast(selected+" > span:first-child",10);
    checkContrast(selected+" .ap-ui-badge[data-tone="+tone+"]",10);
    checkContrast('.ap-ui-button[data-variant=primary] .ap-ui-badge',8);
    checkContrast('.ap-usage-updated',7);
    checkContrast('.ap-usage-meter-reset',7);
    checkContrast('[data-auth-state]');
    checkContrast('[data-engine-logout]');
    const claude=dialog.querySelector('[data-usage-engine=claude]');
    if(claude.querySelectorAll('[data-auth-state=authenticated]').length!==1 ||
      claude.querySelector('summary .ap-auth-badge'))throw Error("single account status");
    const top=selector=>claude.querySelector(selector).getBoundingClientRect().top;
    if(top('[data-engine-account-select]')!==top('[data-engine-account-add]') ||
      !(top('[data-engine-account-add]')<top('.ap-usage-track') &&
        top('.ap-usage-track')<top('.ap-usage-consumption') &&
        top('.ap-usage-consumption')<top('[data-engine-logout]')))throw Error("usage order "+locale);
  }
};
checkUsage("success");
const codex=root.closest('[data-usage-engine=codex]');
for(const locale of ["en","ja"]){
  setLocalePreference(locale);
  const wait=t("New Codex turns will wait until sign-in ends.");
  const refresh=t("Check the CLI settings on this host and refresh.");
  for(const state of ["login_required","reauth_required","unknown"]){
    setAuthState(state);
    const login=codex.querySelector('[data-engine-login]');
    const guidance=codex.innerText;
    if(!login || login.disabled || !guidance.includes(wait) || guidance.includes("codex login") ||
      guidance.includes(refresh)!==(state==="unknown") ||
      login.getBoundingClientRect().bottom>codex.querySelector('.ap-usage-no-quota').getBoundingClientRect().top)
      throw Error("sign-in guidance "+locale+" "+state);
    fits();
  }
  setAuthState("login_required");
  setLoginEngines([]);
  if(codex.querySelector('[data-engine-login]') || codex.innerText.includes(wait) ||
    !codex.innerText.includes("codex login"))throw Error("CLI fallback "+locale);
  fits();
  setLoginEngines(["codex"]);
}
setAuthState("authenticated");
const click=name=>root.querySelector(name).click();
const enter=label=>{
  const input=root.querySelector('[data-engine-account-label-input=codex]');
  input.value=label;
  input.dispatchEvent(new Event("input",{bubbles:true}));
  for(const locale of ["en","ja"]){setLocalePreference(locale);fits()}
  click('button[type=submit]');
};
const work='[data-engine-account-select=work]';
click(work);
checkUsage("privileged");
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
  "390px で日英の使用量のコントラストと配置、アカウント操作、プロジェクトの固定と解除を検証する",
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
