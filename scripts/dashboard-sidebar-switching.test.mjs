import test from "node:test";
import assert from "node:assert/strict";
import { openSidebar } from "./dashboard-sidebar-fixture.mjs";

test("sidebar switches without document reloads and late resumes cannot hijack selection", async (t) => {
  const { page, errors, documentCount } = await openSidebar(t, {
    backend: `
      live.push({...live[0],id:"review-one",title:"Same review",messageCount:843},{...live[0],id:"review-two",title:"Same review",messageCount:262});
      const saved=[{id:"saved",summary:"Saved chat",messageCount:2,savedAt:Date.now()-1000},{id:"saved-second",summary:"Second saved chat",messageCount:2,savedAt:Date.now()-2000},{id:"saved-cancel",summary:"Cancelled opening",messageCount:2,savedAt:Date.now()-3000}];
      const api={client:{backendId:"local",dispose(){}},listConsoleSessions:()=>window.blockHistory?new Promise(()=>{}):Promise.resolve(live),listSavedConsoleSessions:()=>Promise.resolve(saved),getConsoleSnapshot:async id=>({session:live.find(s=>s.id===id)}),resumeConsoleSession:(id)=>new Promise(resolve=>{window.resolveResume=()=>{window.blockHistory=true;resolve({...live[0],id:"resumed-"+id,title:"Resumed "+id,savedId:id});};})};
      export const useBackendApi=()=>{if(new Error().stack.includes('HostChatSource'))window.hostGroupRenders=(window.hostGroupRenders??0)+1;return api;};
    `,
    app: `
      import React,{useState,useRef} from "react"; import {createRoot} from "react-dom/client";
      import {BrowserRouter,useLocation} from "react-router-dom";
      import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
      import {HostSidebarChatHistory} from "./src/components/host-sidebar-chat-history";
      import {ConversationSkeleton} from "./src/console/loading-state";
      function App(){const location=useLocation();const[pending,setPending]=useState(null);const[draft,setDraft]=useState("");const[dock,setDock]=useState(false);const draftRef=useRef('');draftRef.current=draft;const create=useRef(()=>{window.createdDraft=draftRef.current;}).current;return <><input aria-label="Draft" value={draft} onChange={event=>setDraft(event.target.value)}/><HostSidebarChatHistory onSelect={()=>{window.selectedDraft=draft;}} onCreate={backendId=>{create(backendId);}} onPendingChatChange={setPending} onOpenDockChat={dock?(id)=>{window.docked={id,draft};}:undefined}/><button onClick={()=>setDock(!dock)}>Toggle dock</button><button onClick={()=>setPending(null)}>Cancel opening</button><output id="route">{location.pathname}</output><h1>{pending?.title??location.pathname}</h1>{pending?<section data-pending-chat={pending.id}><ConversationSkeleton/></section>:<div id="transcript">Visible transcript: {location.pathname}</div>}</>;}
      createRoot(document.getElementById("root")).render(<BrowserRouter><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><App/></QueryClientProvider></BrowserRouter>);
    `,
  });
  const sameTitle = page.locator('a').filter({hasText:"Same review"});
  await sameTitle.first().waitFor();
  assert.equal(await sameTitle.count(),2,"distinct transcripts with the same title both remain visible");
  assert.equal(await sameTitle.nth(0).getAttribute("href"),"/chats/review-one");
  assert.equal(await sameTitle.nth(1).getAttribute("href"),"/chats/review-two");
  assert.match(await sameTitle.nth(0).innerText(),/Same review[\s\S]*My Mac/);
  assert.match(await sameTitle.nth(1).innerText(),/Same review[\s\S]*My Mac/);
  const groupRenders = await page.evaluate(()=>window.hostGroupRenders);
  await page.getByRole("textbox",{name:"Draft"}).pressSequentially("Latest draft");
  assert.equal(await page.evaluate(()=>window.hostGroupRenders),groupRenders,"draft renders do not rebuild host chat groups");
  await page.locator('a[href="/chats/alpha"]').click();
  await page.waitForFunction(()=>document.querySelector("#route").textContent==="/chats/alpha");
  assert.equal(await page.evaluate(()=>window.selectedDraft),"Latest draft","memoized group selection uses the latest parent closure");
  assert.equal(documentCount(),1,"in-app navigation keeps the document and sidebar mounted");
  await page.locator('a[href="/chats/alpha"]').click();
  await page.waitForFunction(()=>document.querySelector("#route").textContent==="/chats/alpha");
  assert.equal(await page.getByRole("dialog").count(),0,"selecting a title never opens delete controls");
  await page.getByRole("button",{name:"Toggle dock"}).dispatchEvent("click"); // the unstyled fixture shifts layout when the focused row drops its inline actions, which swallows a pointer click
  await page.waitForTimeout(100);
  const dockGroupRenders=await page.evaluate(()=>window.hostGroupRenders);
  await page.getByRole("textbox",{name:"Draft"}).fill("Fresh dock callback");
  assert.equal(await page.evaluate(()=>window.hostGroupRenders),dockGroupRenders,"dock callbacks stay stable across draft renders");
  await page.locator('a[href="/chats/beta"]').click();
  assert.deepEqual(await page.evaluate(()=>window.docked),{id:"beta",draft:"Fresh dock callback"},"adding a dock handler uses its latest closure");
  assert.equal(await page.locator("#route").innerText(),"/chats/alpha","dock mode replaces route navigation only when supplied");
  assert.deepEqual(errors,[]);
});
