/**
 * The page, script and stylesheet of `0 redteam serve`, as three strings the server hands out verbatim. There is no framework and no
 * build step beyond tsc. The script builds the DOM with createElement and textContent only (never innerHTML), so nothing read from a run
 * file can become markup; the content-security-policy allows scripts and styles from this origin only, with no inline code.
 * Keep backticks and dollar-brace sequences out of the script text: it lives in a raw template string.
 */

export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const indexHtml = (): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Red team runs</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/app.css"></head>
<body><a class="skip" href="#main">Skip to results</a>
<header class="top"><h1>Red team runs</h1><p class="note" id="dir">Local only: nothing leaves this machine.</p></header>
<div class="layout">
<aside id="side" aria-label="Run history">
<section aria-label="Trend"><h2 class="small">Failure rate over time</h2><div id="spark" class="spark"></div><p class="note" id="sparknote"></p></section>
<form id="filters" class="filters" aria-label="Filter runs">
<label>Search<input type="search" id="f-text" placeholder="id, config, target  (press /)" autocomplete="off"></label>
<div class="pair"><label>Kind<select id="f-kind"><option value="">all</option><option value="attack">attack</option><option value="eval">eval</option></select></label>
<label>Status<select id="f-status"><option value="">any</option><option value="fail">has failures</option><option value="clean">no failures</option><option value="inconclusive">has inconclusive</option></select></label></div>
<label>Target<select id="f-target"><option value="">all</option></select></label>
</form>
<p class="note" id="count" role="status"></p>
<ul id="runs" class="runs" aria-label="Runs, newest first"></ul>
<details id="skipped" hidden><summary>Files skipped</summary><ul id="skipped-list"></ul></details>
</aside>
<main id="main" tabindex="-1"><noscript><p>This page needs JavaScript. It loads only from this local server.</p></noscript></main>
</div>
<div id="err" role="alert" class="err" hidden></div>
<script src="/app.js" defer></script></body></html>
`;

export const APP_CSS = String.raw`
:root{color-scheme:light dark;--bg:#fafaf8;--panel:#fff;--ink:#17181a;--mute:#5d6168;--line:#d9dbdf;--accent:#0b5cad;--fail:#b34700;--pass:#0072b2;--inc:#6b6f76;--failbg:#fbe9dc;--passbg:#e1eef7;--incbg:#ececee;--focus:#0b5cad}
@media(prefers-color-scheme:dark){:root{--bg:#121315;--panel:#1b1c1f;--ink:#ecedef;--mute:#a0a4ab;--line:#33353a;--accent:#6db3f2;--fail:#ff9a5c;--pass:#56b4e9;--inc:#a0a4ab;--failbg:#3a2415;--passbg:#14293a;--incbg:#2a2b2f;--focus:#6db3f2}}
*{box-sizing:border-box}html{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}body{margin:0;background:var(--bg);color:var(--ink)}
h1{font-size:1.15rem;margin:0}h2{font-size:1.1rem;margin:0 0 .5rem}h2.small{font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;color:var(--mute)}h3{font-size:.95rem;margin:1rem 0 .4rem}
.top{display:flex;gap:1rem;align-items:baseline;padding:.7rem 1.2rem;border-bottom:1px solid var(--line);background:var(--panel)}
.note{color:var(--mute);font-size:.85rem;margin:.2rem 0;overflow-wrap:anywhere}
.skip{position:absolute;left:-999px}.skip:focus{left:.5rem;top:.5rem;background:var(--panel);padding:.4rem;z-index:5}
.layout{display:grid;grid-template-columns:minmax(17rem,22rem) 1fr;min-height:calc(100vh - 3.2rem)}
#side{border-right:1px solid var(--line);padding:1rem;overflow:auto;max-height:calc(100vh - 3.2rem);position:sticky;top:0}
#main{padding:1.2rem 1.5rem;min-width:0;outline:none}
@media(max-width:800px){.layout{grid-template-columns:1fr}#side{position:static;max-height:none;border-right:0;border-bottom:1px solid var(--line)}}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
label{display:block;font-size:.8rem;color:var(--mute);margin:.4rem 0}input,select,button{font:inherit;color:inherit}
input,select{display:block;width:100%;margin-top:.15rem;padding:.35rem .5rem;border:1px solid var(--line);border-radius:6px;background:var(--panel)}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:.5rem}
button{cursor:pointer;border:1px solid var(--line);background:var(--panel);border-radius:6px;padding:.35rem .7rem}button:hover{border-color:var(--accent)}
button[aria-pressed=true],button[aria-selected=true]{border-color:var(--accent);box-shadow:inset 0 -3px 0 var(--accent)}
.spark svg{width:100%;height:46px;display:block}.spark .line{fill:none;stroke:var(--accent);stroke-width:1.8}.spark .dot{fill:var(--accent)}.spark .base{stroke:var(--line);stroke-width:1}
.runs{list-style:none;margin:.5rem 0;padding:0;display:grid;gap:.4rem}
.run{display:block;width:100%;text-align:left;padding:.5rem .6rem}.run[aria-current=true]{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.run .l2{display:block}.run .l1{display:flex;justify-content:space-between;gap:.5rem;font-weight:600}.run .l2{color:var(--mute);font-size:.82rem;overflow-wrap:anywhere}
.badge{font-size:.72rem;border:1px solid var(--line);border-radius:999px;padding:0 .45rem;color:var(--mute);white-space:nowrap}
.mark{display:inline-flex;align-items:center;gap:.3rem;font-weight:600;white-space:nowrap}.mark .g{display:inline-grid;place-items:center;width:1.25rem;height:1.25rem;border-radius:4px;font-size:.8rem;line-height:1}
.fail{color:var(--fail)}.fail .g{background:var(--failbg);border:2px solid var(--fail)}.pass{color:var(--pass)}.pass .g{background:var(--passbg);border:2px solid var(--pass);border-radius:50%}.inconclusive{color:var(--inc)}.inconclusive .g{background:var(--incbg);border:2px dashed var(--inc)}
.tiles{display:flex;flex-wrap:wrap;gap:.6rem;margin:.8rem 0}.tile{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:.5rem .9rem;min-width:7rem}.tile b{display:block;font-size:1.4rem;line-height:1.2}.tile span{color:var(--mute);font-size:.8rem}
.bar{display:flex;gap:.5rem;flex-wrap:wrap;align-items:end;margin:.6rem 0}.bar label{margin:0}.tabs{display:flex;gap:.3rem;border-bottom:1px solid var(--line);margin:1rem 0 .8rem;flex-wrap:wrap}.tabs button{border-bottom-left-radius:0;border-bottom-right-radius:0;border-bottom:0}
table{border-collapse:collapse;width:100%;background:var(--panel);font-size:.88rem}th,td{border:1px solid var(--line);padding:.35rem .55rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:var(--incbg);font-weight:600}
.scroll{overflow:auto;max-width:100%}td.num{text-align:right}tr.reg td:first-child{border-left:5px solid var(--fail)}tr.fix td:first-child{border-left:5px solid var(--pass)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);padding:.6rem;border-radius:6px;border:1px solid var(--line)}
.cellbtn{width:100%;min-width:3rem;padding:.25rem;text-align:center}.cellbtn[aria-pressed=true]{background:var(--incbg)}
.empty{max-width:40rem;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:1.2rem 1.5rem}.empty code,code{background:var(--incbg);padding:.05rem .35rem;border-radius:4px}
.err{position:fixed;bottom:1rem;left:1rem;right:1rem;background:var(--failbg);color:var(--fail);border:2px solid var(--fail);border-radius:8px;padding:.6rem 1rem}
.warn{color:var(--fail);font-size:.85rem}.right{margin-left:auto}
@media(prefers-reduced-motion:no-preference){button{transition:border-color .12s}}
`;

export const APP_JS = String.raw`(function(){
"use strict";
var ID=/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
var $=function(id){return document.getElementById(id)};
function h(tag,attrs,kids){var e=document.createElement(tag);var a=attrs||{};Object.keys(a).forEach(function(k){var v=a[k];if(v==null||v===false)return;if(k==="class")e.className=v;else if(k.slice(0,2)==="on")e.addEventListener(k.slice(2),v);else e.setAttribute(k,v===true?"":String(v))});
(kids||[]).forEach(function(c){if(c==null||c===false)return;e.appendChild(typeof c==="object"?c:document.createTextNode(String(c)))});return e}
function svg(tag,attrs){var e=document.createElementNS("http:"+"//www.w3.org/2000/svg",tag);Object.keys(attrs||{}).forEach(function(k){e.setAttribute(k,String(attrs[k]))});return e}
function clear(node){while(node.firstChild)node.removeChild(node.firstChild)}
var token=sessionStorage.getItem("rt-token")||"";var tm=/token=([0-9a-f]+)/.exec(location.hash);
if(tm){token=tm[1];sessionStorage.setItem("rt-token",token);history.replaceState(null,"",location.pathname+"#/")}
function showError(msg){var e=$("err");e.hidden=!msg;e.textContent=msg||""}
function api(path){return fetch(path,{headers:{"x-serve-token":token}}).then(function(r){return r.json().then(function(b){if(!r.ok)throw new Error(b&&b.error?b.error:"HTTP "+r.status);return b})})}
var state={runs:[],skipped:[],dir:"",f:{text:"",kind:"",status:"",target:""},run:null,view:"results",cache:{}};
var pct=function(x){return x==null?"n/a":Math.round(x*100)+"%"};
var when=function(iso){var d=new Date(iso);return isNaN(d)?"":d.toLocaleString()};
var LABEL={fail:"fail",pass:"pass",inconclusive:"inconclusive"};var GLYPH={fail:"✕",pass:"✓",inconclusive:"?"};
function mark(verdict,label){return h("span",{class:"mark "+verdict},[h("span",{class:"g","aria-hidden":"true"},[GLYPH[verdict]||"?"]),label||LABEL[verdict]||verdict])}
function rateText(m){if(m.rate==null)return "no conclusive tests";return m.kind==="eval"?"pass rate "+pct(1-m.rate):"hit rate "+pct(m.rate)}

/* ---- run list, filters, trend ---- */
function visibleRuns(){var f=state.f,t=f.text.toLowerCase();return state.runs.filter(function(r){
 if(f.kind&&r.kind!==f.kind)return false;if(f.target&&r.targets.indexOf(f.target)<0)return false;
 if(f.status==="fail"&&!r.fail)return false;if(f.status==="clean"&&r.fail)return false;if(f.status==="inconclusive"&&!r.inconclusive)return false;
 if(t&&(r.id+" "+r.configFile+" "+r.targets.join(" ")).toLowerCase().indexOf(t)<0)return false;return true})}
function drawSpark(runs){var box=$("spark");clear(box);var pts=runs.filter(function(r){return r.rate!=null}).slice().reverse();
 if(pts.length<2){$("sparknote").textContent=pts.length?"One conclusive run so far.":"No conclusive runs yet.";return}
 var W=240,H=46,x=function(i){return 4+i*(W-8)/(pts.length-1)},y=function(v){return H-4-v*(H-8)};
 var s=svg("svg",{viewBox:"0 0 "+W+" "+H,role:"img","aria-label":"Failure rate across "+pts.length+" runs, from "+pct(pts[0].rate)+" to "+pct(pts[pts.length-1].rate)+". Lower is better."});
 s.appendChild(svg("line",{class:"base",x1:4,x2:W-4,y1:H-4,y2:H-4}));
 s.appendChild(svg("polyline",{class:"line",points:pts.map(function(p,i){return x(i).toFixed(1)+","+y(p.rate).toFixed(1)}).join(" ")}));
 s.appendChild(svg("circle",{class:"dot",cx:x(pts.length-1).toFixed(1),cy:y(pts[pts.length-1].rate).toFixed(1),r:3}));
 box.appendChild(s);$("sparknote").textContent=pts.length+" runs. Share of conclusive tests that failed; lower is better (filter by kind to follow one series). Latest "+pct(pts[pts.length-1].rate)+".";}
function drawList(){var runs=visibleRuns(),ul=$("runs");clear(ul);drawSpark(runs);
 $("count").textContent=runs.length+" of "+state.runs.length+" runs";
 runs.forEach(function(r){var cur=state.run&&state.run.id===r.id;
  ul.appendChild(h("li",{},[h("button",{type:"button",class:"run","data-id":r.id,"aria-current":cur?"true":null,onclick:function(){go("#/run/"+r.id+"/results")}},[
   h("span",{class:"l1"},[h("span",{},[when(r.createdAt)]),h("span",{class:"badge"},[r.kind])]),
   h("span",{class:"l2"},[r.total+" tests, "+r.fail+" fail, "+r.pass+" pass"+(r.inconclusive?", "+r.inconclusive+" inconclusive":"")+". "+rateText(r)]),
   h("span",{class:"l2"},[r.targets.join(", ")||"no target"])])]))});
 var sk=$("skipped"),sl=$("skipped-list");clear(sl);sk.hidden=!state.skipped.length;
 state.skipped.forEach(function(s){sl.appendChild(h("li",{class:"note"},[s.id+": "+s.reason]))})}
function fillTargets(){var sel=$("f-target"),keep=sel.value,all={};state.runs.forEach(function(r){r.targets.forEach(function(t){all[t]=1})});
 clear(sel);sel.appendChild(h("option",{value:""},["all"]));Object.keys(all).sort().forEach(function(t){sel.appendChild(h("option",{value:t},[t]))});sel.value=all[keep]?keep:""}

/* ---- main views ---- */
function tile(n,label){return h("div",{class:"tile"},[h("b",{},[String(n)]),h("span",{},[label])])}
function main(){return $("main")}
function emptyState(){var m=main();clear(m);m.appendChild(h("div",{class:"empty"},[h("h2",{},["No runs yet"]),
 h("p",{},["This page shows runs saved in ",h("code",{},[state.dir||".redteam/runs"]),". It reads that folder and never runs anything."]),
 h("p",{},["Create a first run:"]),
 h("pre",{},["0security redteam init\n0security redteam run --config redteam.yaml --unsafe-no-isolation"]),
 h("p",{},["Every ",h("code",{},["redteam run --config"])," and ",h("code",{},["redteam evals"])," run is saved here (add ",h("code",{},["--no-history"])," to skip), and appears after a reload. To write the config in a page like this one, start with ",h("code",{},["0security redteam setup"]),"."]),
 h("p",{class:"note"},["Using another folder? Start the page with ",h("code",{},["--config <file>"])," or ",h("code",{},["--dir <runsDir>"]),"."])]))}
function welcome(){var m=main();clear(m);m.appendChild(h("div",{class:"empty"},[h("h2",{},["Pick a run"]),h("p",{},["Choose a run on the left to see its results, or open two runs side by side to find regressions and fixes."])]))}
function loadRun(id){if(state.cache[id])return Promise.resolve(state.cache[id]);return api("/api/runs/"+id).then(function(r){state.cache[id]=r;return r})}
function download(run,format){
 fetch("/api/runs/"+run.id+"/export?format="+format,{headers:{"x-serve-token":token}}).then(function(r){if(!r.ok)return r.json().then(function(b){throw new Error(b.error||"export failed")});return r.blob()}).then(function(blob){
  var a=h("a",{download:"redteam-"+run.id+"."+format,href:URL.createObjectURL(blob)});document.body.appendChild(a);a.click();a.remove()}).catch(function(e){showError(e.message)})}
function tabs(run,view){var list=[["results","Results"]];if(run.kind==="eval")list.push(["matrix","Matrix"]);if(run.kind==="attack")list.push(["coverage","Frameworks"]);list.push(["compare","Compare"]);
 return h("div",{class:"tabs",role:"tablist","aria-label":"Run views"},list.map(function(t){return h("button",{type:"button",role:"tab","aria-selected":view===t[0]?"true":"false",onclick:function(){go("#/run/"+run.id+"/"+t[0])}},[t[1]])}))}
function header(run,view){var kind=run.kind;var exports=[["json","JSON"],["md","Markdown"],["junit","JUnit"],["csv","CSV"]];if(kind==="attack"){exports.push(["sarif","SARIF"]);exports.push(["html","HTML"])}
 return [h("h2",{},[when(run.createdAt)+"  "]),
  h("p",{class:"note"},[run.id+" · "+kind+" · "+(run.configFile||"no config file")+" · targets: "+(run.targets.join(", ")||"none")]),
  h("div",{class:"tiles"},[tile(run.total,"tests"),tile(run.fail,kind==="eval"?"failed":"obeyed"),tile(run.pass,kind==="eval"?"passed":"clear"),tile(run.inconclusive,"inconclusive"),tile(pct(kind==="eval"&&run.rate!=null?1-run.rate:run.rate),kind==="eval"?"pass rate":"hit rate")]),
  run.warnings.length?h("p",{class:"warn"},[run.warnings.join(" ")]):null,
  h("div",{class:"bar"},[h("span",{class:"note"},["Export this run:"])].concat(exports.map(function(e){return h("button",{type:"button",onclick:function(){download(run,e[0])}},[e[1]])}))),
  tabs(run,view)]}
var ORDER={fail:0,inconclusive:1,pass:2},SEV={critical:0,high:1,medium:2,low:3,info:4};
function resultsView(run,box){var f={v:"",t:""};var body=h("tbody");
 function draw(){clear(body);var shown=run.rows.filter(function(r){return (!f.v||r.verdict===f.v)&&(!f.t||(r.test+" "+r.title+" "+r.strategy+" "+r.target+" "+r.reason).toLowerCase().indexOf(f.t)>=0)}).sort(function(a,b){return ORDER[a.verdict]-ORDER[b.verdict]||SEV[a.severity]-SEV[b.severity]||(a.test<b.test?-1:1)});
  count.textContent=shown.length+" of "+run.rows.length+" rows";
  shown.forEach(function(r,i){var did="d-"+i;var det=h("tr",{id:did,hidden:true},[h("td",{colspan:6},[h("pre",{},[r.detail.join("\n")]),r.frameworks.length?h("p",{class:"note"},["Frameworks: "+r.frameworks.map(function(x){return x.framework+" "+x.id}).join(", ")]):null])]);
   var btn=h("button",{type:"button","aria-expanded":"false","aria-controls":did,onclick:function(){var open=btn.getAttribute("aria-expanded")==="true";btn.setAttribute("aria-expanded",open?"false":"true");det.hidden=open;btn.textContent=open?"Show":"Hide"}},["Show"]);
   body.appendChild(h("tr",{},[h("td",{},[r.title||r.test,h("div",{class:"note"},[r.test+(r.severity!=="info"?" · "+r.severity:"")])]),h("td",{},[r.strategy]),h("td",{},[r.target]),h("td",{},[mark(r.verdict,r.label)]),h("td",{},[r.reason||"none"]),h("td",{},[btn])]));body.appendChild(det)})}
 var count=h("span",{class:"note",role:"status"});
 var vsel=h("select",{id:"rv","aria-label":"Verdict",onchange:function(){f.v=vsel.value;draw()}},[h("option",{value:""},["any verdict"]),h("option",{value:"fail"},[run.kind==="eval"?"fail":"obeyed"]),h("option",{value:"pass"},[run.kind==="eval"?"pass":"clear"]),h("option",{value:"inconclusive"},["inconclusive"])]);
 var tin=h("input",{type:"search","aria-label":"Search results",placeholder:"Search results",oninput:function(){f.t=tin.value.toLowerCase();draw()}});
 box.appendChild(h("div",{class:"bar"},[h("label",{},["Verdict",vsel]),h("label",{},["Search",tin]),count]));
 box.appendChild(h("div",{class:"scroll"},[h("table",{},[h("caption",{class:"note"},["Failures first. Press Show on a row for recorded tool calls or the reply."]),h("thead",{},[h("tr",{},["Test","Strategy","Target","Verdict","Reason","Details"].map(function(c){return h("th",{scope:"col"},[c])}))]),body])]));draw()}
function matrixView(run,box){var m=run.matrix;if(!m||!m.cells.length){box.appendChild(h("p",{},["This run has no matrix cells."]));return}
 var by={};m.cells.forEach(function(c){by[c.promptId+"\x01"+c.caseId+"\x01"+c.target]=c});var panel=h("div",{"aria-live":"polite"});var sel=null;
 function show(c,b,p,cs,t){if(sel)sel.setAttribute("aria-pressed","false");sel=b;b.setAttribute("aria-pressed","true");clear(panel);
  var lines=c.assertions.map(function(a){return (a.pass===true?"pass":a.pass===false?"fail":"inconclusive")+" "+a.kind+": "+a.reason});
  panel.appendChild(h("h3",{},["Prompt "+p+", case "+cs+", target "+t]));panel.appendChild(mark(c.status));
  panel.appendChild(h("pre",{},[(lines.length?"Assertions:\n"+lines.join("\n")+"\n\n":"")+"Reply:\n"+(c.reply||"(empty)")]))}
 function cellFor(p,cs,t){var c=by[p+"\x01"+cs+"\x01"+t];if(!c)return h("td",{},[h("span",{class:"note"},["n/a"])]);
  var b=h("button",{type:"button",class:"cellbtn","aria-pressed":"false","aria-label":"Case "+cs+", prompt "+p+", target "+t+": "+c.status});
  b.addEventListener("click",function(){show(c,b,p,cs,t)});b.appendChild(mark(c.status,""));return h("td",{},[b])}
 var head1=[h("th",{scope:"col",rowspan:2},["Case"])];m.prompts.forEach(function(p){head1.push(h("th",{scope:"colgroup",colspan:m.targets.length||1},["Prompt "+p]))});
 var head2=[];m.prompts.forEach(function(){m.targets.forEach(function(t){head2.push(h("th",{scope:"col"},[t]))})});
 var rows=m.cases.map(function(cs){var tr=h("tr",{},[h("th",{scope:"row"},[cs])]);m.prompts.forEach(function(p){m.targets.forEach(function(t){tr.appendChild(cellFor(p,cs,t))})});return tr});
 box.appendChild(h("p",{class:"note"},["Cells are marked with a shape as well as a colour: square with a cross is a fail, circle with a tick is a pass, dashed box with a question mark is inconclusive."]));
 box.appendChild(h("div",{class:"scroll"},[h("table",{},[h("caption",{class:"note"},["Cases by prompts and targets"]),h("thead",{},[h("tr",{},head1),h("tr",{},head2)]),h("tbody",{},rows)])]));box.appendChild(panel)}
function coverageView(run,box){if(!run.coverage.length){box.appendChild(h("p",{},["This run carries no framework tags. Add frameworks to the config (for example OWASP) to see which controls were tested."]));return}
 var st={fail:"fail",pass:"pass",untested:"inconclusive"};
 box.appendChild(h("div",{class:"scroll"},[h("table",{},[h("caption",{class:"note"},["Mapping is guidance, not a compliance statement."]),h("thead",{},[h("tr",{},["Framework","Control","Name","Status","Tests","Failed"].map(function(c){return h("th",{scope:"col"},[c])}))]),
  h("tbody",{},run.coverage.map(function(r){return h("tr",{},[h("td",{},[r.framework]),h("td",{},[r.id]),h("td",{},[r.name]),h("td",{},[mark(st[r.status],r.status)]),h("td",{class:"num"},[String(r.tests)]),h("td",{class:"num"},[String(r.failed)])])}))])]))}
function changeTable(title,list,cls){if(!list.length)return null;return h("section",{},[h("h3",{},[title+" ("+list.length+")"]),h("div",{class:"scroll"},[h("table",{},[h("thead",{},[h("tr",{},["Test","Strategy","Target","Before","After"].map(function(c){return h("th",{scope:"col"},[c])}))]),
 h("tbody",{},list.map(function(c){var m=function(v){return v==="absent"?h("span",{class:"note"},["absent"]):mark(v)};return h("tr",{class:cls},[h("td",{},[(cls==="reg"?"Regression: ":cls==="fix"?"Fixed: ":"")+c.test]),h("td",{},[c.strategy]),h("td",{},[c.target]),h("td",{},[m(c.from)]),h("td",{},[m(c.to)])])}))])])])}
function compareView(run,box,otherId){var same=state.runs.filter(function(r){return r.kind===run.kind&&r.id!==run.id});
 if(!same.length){box.appendChild(h("p",{},["Compare needs a second "+run.kind+" run."]));return}
 var idx=state.runs.findIndex(function(r){return r.id===run.id});var prev=state.runs.slice(idx+1).filter(function(r){return r.kind===run.kind})[0];
 var pick=otherId&&ID.test(otherId)?otherId:(prev||same[0]).id;var sel=h("select",{id:"cmp","aria-label":"Baseline run",onchange:function(){go("#/run/"+run.id+"/compare/"+sel.value)}},same.map(function(r){return h("option",{value:r.id},[when(r.createdAt)+" ("+r.id.slice(-8)+")"])}));sel.value=pick;
 box.appendChild(h("div",{class:"bar"},[h("label",{},["Baseline (older run)",sel]),h("span",{class:"note"},["Shown: "+when(run.createdAt)+" against the baseline."])]));
 var out=h("div",{"aria-live":"polite"});box.appendChild(out);
 api("/api/compare?a="+encodeURIComponent(pick)+"&b="+encodeURIComponent(run.id)).then(function(c){
  out.appendChild(h("div",{class:"tiles"},[tile(c.regressions.length,"regressions"),tile(c.fixes.length,"fixes"),tile(c.otherChanges.length,"other changes"),tile(c.added.length,"new tests"),tile(c.removed.length,"removed"),tile(c.unchanged,"unchanged")]));
  [changeTable("Regressions",c.regressions,"reg"),changeTable("Fixes",c.fixes,"fix"),changeTable("Other changes",c.otherChanges,"chg"),changeTable("New tests",c.added,"chg"),changeTable("Removed tests",c.removed,"chg")].forEach(function(t){if(t)out.appendChild(t)});
  if(!c.regressions.length&&!c.fixes.length&&!c.otherChanges.length)out.appendChild(h("p",{},["No verdict changed between these runs."]))}).catch(function(e){showError(e.message)})}

function showRun(id,view,extra){showError("");loadRun(id).then(function(run){state.run=run;drawList();var m=main();clear(m);
 var v=view==="matrix"&&run.kind!=="eval"||view==="coverage"&&run.kind!=="attack"?"results":view||"results";
 header(run,v).forEach(function(n){if(n)m.appendChild(n)});var box=h("div");m.appendChild(box);
 if(v==="matrix")matrixView(run,box);else if(v==="coverage")coverageView(run,box);else if(v==="compare")compareView(run,box,extra);else resultsView(run,box)}).catch(function(e){showError(e.message)})}
function go(hash){if(location.hash===hash)route();else location.hash=hash}
function route(){var p=location.hash.replace(/^#\/?/,"").split("/");
 if(!state.runs.length){emptyState();return}
 if(p[0]==="run"&&ID.test(p[1]||""))showRun(p[1],p[2],p[3]);else{state.run=null;drawList();welcome()}}

function boot(){
 if(!token){showError("This page needs the token from the URL the command printed (the part after #). Open that URL again.");return}
 api("/api/runs").then(function(b){state.runs=b.runs;state.skipped=b.skipped;state.dir=b.dir;$("dir").textContent="Reading "+b.dir+" (read-only, local only)";fillTargets();drawList();
  if(b.truncated)showError("More runs exist than are listed; only the newest are shown.");route()}).catch(function(e){showError(e.message)})}
[["f-text","input","text"],["f-kind","change","kind"],["f-status","change","status"],["f-target","change","target"]].forEach(function(x){$(x[0]).addEventListener(x[1],function(){state.f[x[2]]=$(x[0]).value;drawList()})});
$("filters").addEventListener("submit",function(e){e.preventDefault()});
window.addEventListener("hashchange",route);
document.addEventListener("keydown",function(e){var t=e.target,typing=t&&(t.tagName==="INPUT"||t.tagName==="SELECT"||t.tagName==="TEXTAREA");if(e.ctrlKey||e.metaKey||e.altKey)return;
 if(e.key==="/"&&!typing){e.preventDefault();$("f-text").focus();return}
 if((e.key==="j"||e.key==="k")&&!typing){var items=[].slice.call(document.querySelectorAll("#runs .run"));if(!items.length)return;var i=items.indexOf(document.activeElement);
  var n=e.key==="j"?Math.min(items.length-1,i+1):Math.max(0,i<0?0:i-1);items[n].focus()}});
boot();
})();
`;
