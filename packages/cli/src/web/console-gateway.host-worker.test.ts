import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** Resolve a bare specifier to a package whose `exports` only carry an `import` condition (createRequire cannot). */
function resolveEsmOnlyPackage(specifier: string, importer: string): string | undefined {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const subpath = parts.slice(specifier.startsWith("@") ? 2 : 1).join("/");
  for (let dir = dirname(importer); ; dir = dirname(dir)) {
    const root = join(dir, "node_modules", name);
    if (existsSync(join(root, "package.json"))) {
      const exportsMap = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports as Record<string, unknown> | undefined;
      const key = subpath ? `./${subpath}` : ".";
      for (const [pattern, target] of Object.entries(exportsMap ?? {})) {
        const star = pattern.indexOf("*");
        const hit = star < 0 ? pattern === key : key.startsWith(pattern.slice(0, star)) && key.endsWith(pattern.slice(star + 1));
        if (!hit) continue;
        const value = typeof target === "string" ? target : (target as { import?: string; default?: string }).import ?? (target as { default?: string }).default;
        if (!value) return undefined;
        return join(root, star < 0 ? value : value.replaceAll("*", key.slice(star, key.length - (pattern.length - star - 1))));
      }
      return undefined;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

// Timing-sensitive: stop confirmation polls a real process table under CI load. A real regression fails every attempt, so it retries.

const bunAvailable = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;

it.skipIf(process.platform === "win32" || !bunAvailable)("qualifies Bun gateway → real worker → owned tool → force stop → same chat continuation", { timeout: 65_000, retry: 2 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "0-gateway-host-"));
  const repository = fileURLToPath(new URL("../../../..", import.meta.url));
  const entry = join(root, "qualification.ts"), sentinel = join(root, "effects");
  const aliases = Object.fromEntries([["@0/engine", "index.ts"], ["@0/engine/storage", "storage/index.ts"], ["@0/engine/shared", "shared/index.ts"]].map(([name, file]) => [name, resolve(repository, `packages/engine/src/${file}`)]));
  writeFileSync(entry, `
import{appendFileSync,existsSync,readFileSync,writeFileSync}from'node:fs';import assert from'node:assert/strict';

const root=${JSON.stringify(root)},sentinel=${JSON.stringify(sentinel)};
// Installed independently in both processes. No real fetch remains reachable.
const realFetchFixture=async(url,init)=>{const body=init?.body?JSON.parse(String(init.body)):{};
 if(String(url).endsWith('/models'))return Response.json({data:[{id:'gpt-fixture'},{id:'gpt-fixture-two'}]});
 assert.equal(String(url),'https://api.openai.com/v1/responses');
 const transcript=JSON.stringify(body.input??[]),hang=transcript.includes('OWNED-HANG')&&!transcript.includes('CONTINUE-SAFELY');
 if(transcript.includes('PROGRAM-BLUE')&&!transcript.includes('PROGRAM-CLEAR'))assert.equal(body.access_programs?.cyber,'daybreak_blue');
 if(transcript.includes('PROGRAM-CLEAR'))assert.equal(body.access_programs,undefined);
 if(transcript.includes('MODEL-TWO'))assert.equal(body.model,'gpt-fixture-two');
 if(transcript.includes('IMPACT-ONLY')){assert(process.argv.includes('--host-console-worker'));assert.equal(body.tools?.length??0,0);assert.equal(body.model,'gpt-6-luna');assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-reconnected');}
 if(transcript.includes('ACCOUNT-B'))assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-reconnected');
 if(transcript.includes('CONTINUE-SAFELY')){assert(transcript.includes('owned-tool'));assert(transcript.includes('interrupted'));assert(transcript.includes('function_call_output'));}
 if(transcript.includes('CANCEL-IMPACT')&&!transcript.includes('RESUME-IMPACT')){
  writeFileSync(root+'/impact-in-flight','started');
  await new Promise((_,reject)=>{const abort=()=>{writeFileSync(root+'/impact-aborted','cancelled');reject(init.signal.reason)};
   if(init.signal.aborted)abort();else init.signal.addEventListener('abort',abort,{once:true})});
 }
 const output=hang?[{type:'function_call',call_id:'owned-tool',name:'bash',arguments:JSON.stringify({command:${JSON.stringify(`trap '' TERM; while true; do printf x >> '${sentinel}'; sleep 0.02; done`)},timeout:60000})}]:[{type:'message',content:[{type:'output_text',text:'Continued safely'}]}];
 // The pi-ai Responses parser builds content from the item events, so stream the full sequence a provider sends.
 const events=[{type:'response.created',response:{id:'synthetic',status:'in_progress',output:[]}}];
 output.forEach((item,index)=>{const id='item-'+index,full={...item,id,status:'completed'},start=item.type==='function_call'?{...full,status:'in_progress',arguments:''}:{...full,status:'in_progress',content:[]};
  events.push({type:'response.output_item.added',output_index:index,item:start});
  if(item.type==='function_call')events.push({type:'response.function_call_arguments.delta',item_id:id,output_index:index,delta:item.arguments},{type:'response.function_call_arguments.done',item_id:id,output_index:index,arguments:item.arguments});
  else events.push({type:'response.content_part.added',item_id:id,output_index:index,content_index:0,part:{type:'output_text',text:''}},{type:'response.output_text.delta',item_id:id,output_index:index,content_index:0,delta:item.content[0].text},{type:'response.output_text.done',item_id:id,output_index:index,content_index:0,text:item.content[0].text},{type:'response.content_part.done',item_id:id,output_index:index,content_index:0,part:item.content[0]});
  events.push({type:'response.output_item.done',output_index:index,item:{...full,role:'assistant'}})});
 events.push({type:'response.completed',response:{id:'synthetic',status:'completed',output,...(body.access_programs?{access_programs:body.access_programs}:{}),usage:{input_tokens:7,output_tokens:2}}});
 return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\\n\\n').join(''),{headers:{'content-type':'text/event-stream'}})};
globalThis.fetch=async(url,init)=>{try{return await realFetchFixture(url,init)}catch(error){appendFileSync(root+'/fetch-errors',process.pid+' '+String(url)+' '+String(error&&error.stack||error)+'\\n');throw error}};
if(process.argv.includes('--host-console-worker')){await(await import(${JSON.stringify(resolve(repository, "packages/cli/src/host-console-worker.ts"))})).runHostConsoleWorker()}
else{
 const{ConsoleGateway}=await import(${JSON.stringify(resolve(repository, "packages/cli/src/web/console-gateway.ts"))});const{osecDB}=await import('@0/engine/storage');
 const g=new ConsoleGateway({homeDir:root,projectPath:root,dbPath:root+'/selected.db'});
 process.once('SIGTERM',()=>{void g.closeAll().finally(()=>process.exit(1))});
 const wait=async(check)=>{const end=Date.now()+15000;while(!check()){if(Date.now()>end)throw Error('qualification timed out: '+JSON.stringify(g.list())+' fetch-errors: '+(existsSync(root+'/fetch-errors')?readFileSync(root+'/fetch-errors','utf8'):'none')+' failures: '+JSON.stringify(g.list().filter(x=>x.status==='failed'||x.lastTurnFailed).map(x=>{try{const v=g.get(x.id);return{id:x.id,outcome:v.lastOutcome,error:v.session.error,errors:v.events.filter(e=>e.type==='error').map(e=>e.message)}}catch(e){return{id:x.id,read:String(e)}}})));await Bun.sleep(20)}};
 const runtime={providerId:'openai',model:'gpt-fixture',singleModel:true,cyberAccessProgram:'daybreak_blue'};
 const chat=g.create({title:'Retain chat',autonomyMode:'yolo',runtime}),other=g.create({title:'Other chat',runtime});
 try{await g.send(chat.id,'OWNED-HANG');await wait(()=>existsSync(sentinel));
 await g.send(chat.id,{text:'Retain queued message',mode:'queue'});assert.equal((await g.forceStop(chat.id)).status,'ready');
 const after=readFileSync(sentinel,'utf8');await Bun.sleep(150);assert.equal(readFileSync(sentinel,'utf8'),after);
 assert.equal(g.get(chat.id).session.runtime.accessProgram.requested,'daybreak_blue');
 assert.equal(g.get(chat.id).queuedMessages.length,1);assert.equal(g.get(chat.id).usage.costUnavailable,true);
 await g.send(other.id,'OTHER-HEALTHY');await wait(()=>g.get(other.id).session.status==='ready');
 await g.send(chat.id,'CONTINUE-SAFELY');await wait(()=>g.get(chat.id).session.status==='ready');
 const continued=g.get(chat.id);assert.equal(continued.session.id,chat.id);assert.equal(readFileSync(sentinel,'utf8'),after);
 const messages=JSON.stringify(continued.messages);assert(messages.includes('OWNED-HANG'));assert(messages.includes('Continued safely'));assert(messages.includes('Retain queued message'));
 await g.setRuntime(chat.id,{cyberAccessProgram:'daybreak_blue'});
 await g.send(chat.id,'PROGRAM-BLUE');await wait(()=>g.get(chat.id).session.status==='ready');
 assert.equal(g.get(chat.id).session.runtime.accessProgram.requested,'daybreak_blue');
 assert.equal(g.get(chat.id).session.runtime.accessProgram.confirmed,'daybreak_blue');
 await g.setRuntime(chat.id,{cyberAccessProgram:null});
 await g.send(chat.id,'PROGRAM-CLEAR');await wait(()=>g.get(chat.id).session.status==='ready');
 await g.setRuntime(chat.id,{model:'gpt-fixture-two'});
 await g.send(chat.id,'MODEL-TWO');await wait(()=>g.get(chat.id).session.status==='ready');
 await g.reloadConnection(chat.id);
 process.env.OPENAI_API_KEY='synthetic-reconnected';await g.reloadConnection(chat.id);
 await g.send(chat.id,'ACCOUNT-B');await wait(()=>g.get(chat.id).session.status==='ready');
 assert.equal(readFileSync(sentinel,'utf8'),after);
 const db=new osecDB(root+'/selected.db');assert.equal(db.getScan(chat.id)?.status,'failed');db.createScan({target:'source:fixture',depth:'default',format:'json'},'impact-scan');
 db.saveFinding('impact-scan',{id:'impact-finding',templateId:'fixture',title:'Retention documentation',description:'Retention period is unspecified.',severity:'low',category:'other',status:'discovered',evidence:{request:'Static review',response:'No retention duration configured'},timestamp:Date.now()});db.close();
 const impact=g.create({findingId:'impact-finding',findingIntent:'impact',runtime:{providerId:'openai',model:'gpt-6-luna',singleModel:true}});
 await g.send(impact.id,'IMPACT-ONLY Explain the data retention impact.');await wait(()=>g.get(impact.id).session.status==='ready');
 const impactDetail=g.get(impact.id);
 assert.equal(impactDetail.session.role,'report');
 assert.equal(impactDetail.usage.inputTokens,7);assert.equal(impactDetail.usage.outputTokens,2);
 assert(impactDetail.usage.costUsd>0);assert(JSON.stringify(impactDetail.messages).includes('Continued safely'));
 await g.send(impact.id,'CANCEL-IMPACT');await wait(()=>existsSync(root+'/impact-in-flight'));
 await g.cancel(impact.id);await wait(()=>existsSync(root+'/impact-aborted')&&g.get(impact.id).session.status==='ready');
 assert.equal(g.get(impact.id).usage.inputTokens,7);
 await g.send(impact.id,'RESUME-IMPACT');await wait(()=>g.get(impact.id).session.status==='ready');
 assert.equal(g.get(impact.id).usage.inputTokens,14);
 console.log(JSON.stringify({ok:true,retainedQueue:true,remainingQueue:continued.queuedMessages.length,isolatedImpact:true}));
 }finally{await g.closeAll()}}
`);
  const bundle = join(repository, "packages/cli", `.host-worker-qualification-${Date.now()}.mjs`);
  const { build } = await import("esbuild");
  try {
  await build({ entryPoints: [entry], outfile: bundle, bundle: true, packages: "external", platform: "node", format: "esm", external: ["bun", "./tree-sitter-compiled/*"], plugins: [{ name: "qualified-dependency-paths", setup(builder) {
    builder.onResolve({ filter: /^[^./]/ }, args => {
      if (Object.hasOwn(aliases, args.path)) return { path: aliases[args.path] };
      if (args.path.startsWith("@0/") || args.path.startsWith("node:") || args.path === "bun") return;
      try { return { path: createRequire(import.meta.url).resolve(args.path, { paths: [dirname(args.importer)] }), external: true }; } catch { /* ESM-only exports (no "require" condition): resolve by hand below */ }
      const found = resolveEsmOnlyPackage(args.path, args.importer);
      return found ? { path: found, external: true } : undefined;
    });
  } }], logLevel: "silent" });
    const result = await promisify(execFile)("bun", [bundle], { cwd: repository, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: root, OPENAI_API_KEY: "synthetic", OPENAI_BASE_URL: "https://api.openai.com/v1", OPENAI_WIRE_API: "responses", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_DISABLE_HUNT_MEMORY: "1", DO_NOT_TRACK: "1", ZERO_0VERSE_MCP: "0" },
    });
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toMatchObject({ ok: true, retainedQueue: true, remainingQueue: 0, isolatedImpact: true });
  } finally { rmSync(bundle, { force: true }); rmSync(root, { recursive: true, force: true }); }
});
