import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
const dashboard = fileURLToPath(new URL("../packages/web/", import.meta.url));

export async function openSidebar(t, { backend, app, viewport }) {
  const directory = await mkdtemp(resolve(dashboard, ".sidebar-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stub = resolve(directory, "stub.tsx");
  await writeFile(stub, `import {useState} from "react";
      const host={id:"local",name:"My Mac",status:"connected",platform:{os:"darwin"}};
      export const useBackendSelection=()=>({backendId:"local",backends:[host]});
      export const useTeamAccess=()=>({enabled:false});
      export const usePersistentState=(_key,value)=>useState(value);
      export const CHAT_DRAG_MIME="application/x-chat";
      export const consoleSnapshotKey=(host,id)=>["console-snapshot",host,id];
      export const createChatOnExecutionHost=async()=>({id:"created"});
      const live=["alpha","beta"].map(id=>({id,title:id,target:"",status:"ready",messageCount:2,updatedAt:new Date().toISOString(),createdAt:new Date().toISOString()}));
      ${backend}
      export const createBackendApi=()=>api;
      export const localControlFetch=()=>Promise.resolve(Response.json({}));
  `);
  const bundle = await build({
    stdin: { contents: app, resolveDir: dashboard, loader: "tsx" },
    outfile: resolve(directory, "fixture.js"),
    write: false, bundle: true, platform: "browser", format: "esm", jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl" },
    alias: {
      "@/api": stub, "@/backend-context": stub, "@/components/team-access": stub,
      "@/lib/use-persistent-state": stub, "@/console/use-console-workspace": stub,
      "@/console/dock-workspace": stub, "@/console/model-source": stub,
      "@": resolve(dashboard, "src"),
    },
    logLevel: "silent",
  });
  let documents = 0;
  const server = createServer((request, response) => {
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "Content-Type": "application/javascript" });
      response.end(bundle.outputFiles[0].contents);
    } else {
      documents++;
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end('<div id="root"></div><script type="module" src="/fixture.js"></script>');
    }
  });
  await new Promise((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
  t.after(() => server[Symbol.asyncDispose]());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  return { page, errors, documentCount: () => documents };
}
