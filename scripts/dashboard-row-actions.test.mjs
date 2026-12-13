/** Browser check: sidebar thread-row actions are mounted (not faded) on hover and focus, reachable by keyboard. Geometry (no layout shift) needs the real stylesheet and is covered by the preview audit. */
import test from "node:test";
import assert from "node:assert/strict";
import { openSidebar } from "./dashboard-sidebar-fixture.mjs";

test("thread row actions mount on hover and focus", async (t) => {
  const { page } = await openSidebar(t, {
    viewport: { width: 600, height: 500 },
    backend: `
      const api={client:{backendId:"local",dispose(){}},listConsoleSessions:()=>Promise.resolve(live),listSavedConsoleSessions:()=>Promise.resolve([]),getConsoleSnapshot:async id=>({session:live.find(s=>s.id===id)})};
      export const useBackendApi=()=>api;
    `,
    app: `
      import React from "react"; import {createRoot} from "react-dom/client";
      import {BrowserRouter} from "react-router-dom";
      import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
      import {HostSidebarChatHistory} from "./src/components/host-sidebar-chat-history";
      createRoot(document.getElementById("root")).render(<BrowserRouter><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><div style={{width:240}}><button id="before">before</button><HostSidebarChatHistory onSelect={()=>{}} onCreate={()=>{}} onPendingChatChange={()=>{}}/></div></QueryClientProvider></BrowserRouter>);
    `,
  });
  const rows = page.locator('[role=list] > [role=listitem]');
  await rows.first().waitFor();
  const actions = page.locator('[data-slot=sidebar-thread-actions]');
  assert.equal(await actions.count(), 0, "actions are not mounted at rest");
  await rows.nth(1).hover();
  await actions.first().waitFor({ timeout: 2000 });
  assert.equal(await actions.count(), 1, "only the hovered row mounts actions");
  assert.equal(await actions.first().evaluate(el => el.closest("[role=listitem]") === el.parentElement), true, "actions belong to the hovered row");
  await page.mouse.move(2, 2);
  await page.waitForFunction(() => !document.querySelector("[data-slot=sidebar-thread-actions]"), null, { timeout: 2000 });
  await page.locator("#before").focus();
  await page.keyboard.press("Tab"); // thread list sort/search buttons, then rows
  for (let i = 0; i < 8 && !(await actions.count()); i++) await page.keyboard.press("Tab");
  assert.equal(await actions.count(), 1, "keyboard focus mounts the row actions");
  await page.keyboard.press("Tab");
  assert.match(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? ""), /^Delete /, "the action button is reachable by keyboard");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.closest("[role=listitem]")?.querySelector("a")?.getAttribute("href")), "/chats/beta", "focus moves on to the next row");
});
