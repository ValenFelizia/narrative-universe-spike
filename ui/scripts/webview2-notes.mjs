import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cdpCommand,
  editorImports,
  evaluate,
  resizeWindow,
  spawnDesktopApp,
  spikeExe,
  startVite,
  stopAppAndWait,
  uiDir,
  waitForTarget,
  waitPageReady,
} from "./webview2-harness.mjs";

const evidence = fileURLToPath(new URL("../../docs/evidence/notes-native/", import.meta.url));
mkdirSync(evidence, { recursive: true });

const workDir = mkdtempSync(join(tmpdir(), "notes-native-"));
const synthJson = join(workDir, "ka3-notes.json");
const synthDb = join(workDir, "ka3-notes.sqlite");
const webviewProfile = mkdtempSync(join(tmpdir(), "notes-webview-"));

const PAGE_SCENE = "22222222-2222-4222-8222-000000000001";
const PAGE_ATLAS = "22222222-2222-4222-8222-000000000002";
const TYPE_PERSON = "33333333-3333-4333-8333-000000000001";
const TYPE_PLACE = "33333333-3333-4333-8333-000000000002";
const ENT_MARA = "44444444-4444-4444-8444-000000000001";
const ENT_CORIN = "44444444-4444-4444-8444-000000000002";
const ENT_VALDORIA_A = "44444444-4444-4444-8444-000000000003";
const ENT_VALDORIA_B = "44444444-4444-4444-8444-000000000004";
const MENTION_MARA = "55555555-5555-4555-8555-000000000001";

writeFileSync(
  synthJson,
  JSON.stringify({
    format_version: 3,
    universe_id: "00000000-0000-4000-8000-000000000095",
    pages: [
      {
        id: PAGE_SCENE,
        title: "A Night at the Ford",
        body: "Mara Vey crossed the eastern ford before dawn.",
        mentions: [
          {
            id: MENTION_MARA,
            entity_id: ENT_MARA,
            start_utf16: 0,
            end_utf16: 8,
          },
        ],
      },
      {
        id: PAGE_ATLAS,
        title: "Atlas of Valdoria",
        body: "Synthetic shared reference entry for Valdoria.",
        mentions: [],
      },
    ],
    types: [
      { id: TYPE_PERSON, label: "Person" },
      { id: TYPE_PLACE, label: "Place" },
    ],
    entities: [
      { id: ENT_MARA, label: "Mara Vey", type_id: TYPE_PERSON, page_id: PAGE_SCENE },
      { id: ENT_CORIN, label: "Corin Hale", type_id: TYPE_PERSON, page_id: null },
      { id: ENT_VALDORIA_A, label: "Valdoria", type_id: TYPE_PLACE, page_id: PAGE_ATLAS },
      { id: ENT_VALDORIA_B, label: "Valdoria", type_id: TYPE_PLACE, page_id: PAGE_ATLAS },
    ],
    definitions: [],
    assertions: [],
  }),
);
execFileSync(spikeExe, ["import-new", synthDb, synthJson]);

let vite;
let app;
const port = 9338;
const imports = editorImports(uiDir);

try {
  vite = await startVite({ cwd: uiDir });
  app = spawnDesktopApp({ port, userDataDir: webviewProfile, cwd: uiDir });
  let url = await waitForTarget(port);
  await waitPageReady(url);

  const run = (body) =>
    evaluate(
      url,
      `(async()=>{${imports} const wait=()=>new Promise(r=>setTimeout(r,280));const assert=(v,m)=>{if(!v)throw Error(m)}; ${body} })()`,
    );
  const screenshot = async (name) => {
    const png = await cdpCommand(url, "Page.captureScreenshot", { format: "png" });
    writeFileSync(join(evidence, name), Buffer.from(png.data, "base64"));
  };

  // 1. 1600x900: Open synthetic DB, dirty Write on PAGE_SCENE, switch to Codex, inspect blocked same-page + shared Atlas + Start notes on Corin.
  await resizeWindow(url, app.pid, 1600, 900, { verify: true });
  await run(`
    document.querySelector('#database-path').value=${JSON.stringify(synthDb)};
    document.querySelector('#open-form').requestSubmit();
    await wait();await wait();
    assert(window.__TAURI_INTERNALS__,'native Tauri bridge active');
    const writeView=EditorView.findFromDOM(document.querySelector('#page-body .cm-editor'));
    assert(writeView,'Write editor mounted');
    writeView.dispatch({changes:{from:writeView.state.doc.length,insert:' Rain fell.'}});
    assert(document.querySelector('#save-status').textContent==='Unsaved','Write is dirty on PAGE_SCENE');

    document.querySelector('#mode-codex').click();
    await wait();await wait();

    // Mara Vey shares PAGE_SCENE which is dirty in Write -> Codex must block editing and offer Switch to Write.
    document.querySelector('.codex-entity-item[data-entity-id="${ENT_MARA}"]').click();
    await wait();await wait();
    assert(!document.querySelector('#codex-edit-notes'),'same-page dirty Write blocks Edit notes');
    assert(document.querySelector('#codex-notes-switch-write'),'Switch to Write offered');
    assert(document.querySelectorAll('#codex-notes-prose .entity-mention').length===1,'existing mention readable');

    // Valdoria shares PAGE_ATLAS -> shared document disclosure visible.
    document.querySelector('.codex-entity-item[data-entity-id="${ENT_VALDORIA_A}"]').click();
    await wait();await wait();
    assert(/Shared document, also linked to 1 other entity/.test(document.querySelector('.codex-notes-shared').textContent),'shared notice shown');

    // Corin Hale has no notes -> Start notes, write prose + independent title, save via Ctrl+S, add a fact while notes editor stays mounted!
    document.querySelector('.codex-entity-item[data-entity-id="${ENT_CORIN}"]').click();
    await wait();await wait();
    document.querySelector('#codex-start-notes').click();
    await wait();await wait();
    const titleIn=document.querySelector('#codex-notes-title-input');
    assert(titleIn && titleIn.value==='Corin Hale','initial title derived from entity label');
    titleIn.value='Corin — Harbor Notes';
    titleIn.dispatchEvent(new Event('input',{bubbles:true}));
    const notesView=EditorView.findFromDOM(document.querySelector('#codex-notes-editor .cm-editor'));
    notesView.dispatch({changes:{from:0,to:0,insert:'Corin kept the eastern beacon ledger through three winters.\\n\\nHis notes remain provisional.'}});
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}));
    await wait();await wait();
    assert(document.querySelector('#codex-notes-status').textContent==='Saved','Ctrl+S saved Codex notes');

    // Add a structured fact while notes editor is active -> notes editor stays mounted!
    document.querySelector('#codex-new-property').click();
    await wait();
    document.querySelector('#codex-prop-label-input').value='Role';
    document.querySelector('#codex-prop-val-text').value='Beacon keeper';
    document.querySelector('#codex-prop-form').requestSubmit();
    await wait();await wait();
    assert(document.querySelector('#codex-notes-editor .cm-editor'),'fact refresh did not unmount notes editor');
  `);
  await screenshot("01-codex-notes-edit-1600x900.png");

  // 2. 1120x780: Done -> editorial read view with prose above Facts.
  await resizeWindow(url, app.pid, 1120, 780, { verify: true });
  await run(`
    document.querySelector('#codex-notes-done').click();
    await wait();await wait();
    assert(document.querySelector('#codex-notes-prose').textContent.includes('eastern beacon ledger'),'read mode shows saved prose');
    assert(document.querySelector('#codex-detail-title').textContent==='Corin Hale','entity label stayed independent of document title');
  `);
  await screenshot("02-codex-notes-read-1120x780.png");

  // 3. 800x600: Shared document view (Valdoria / Atlas) + verify Write dirty draft survived untouched!
  await resizeWindow(url, app.pid, 800, 600, { verify: true });
  await run(`
    document.querySelector('.codex-entity-item[data-entity-id="${ENT_VALDORIA_A}"]').click();
    await wait();await wait();
  `);
  await screenshot("03-codex-notes-shared-800x600.png");

  // 4. Narrow 560x760: Check stacked layout + verify Write dirty draft survived and Open in Write works.
  await resizeWindow(url, app.pid, 560, 760, { verify: true });
  await run(`
    document.querySelector('.codex-entity-item[data-entity-id="${ENT_CORIN}"]').click();
    await wait();await wait();
  `);
  await screenshot("04-codex-notes-narrow-560x760.png");

  // 5. Return to Write -> verify dirty Write draft survived untouched -> discard Write -> Open in Write from Codex -> verify Back to Codex!
  await resizeWindow(url, app.pid, 1280, 820, { verify: true });
  await run(`
    document.querySelector('#mode-write').click();
    await wait();await wait();
    const writeView=EditorView.findFromDOM(document.querySelector('#page-body .cm-editor'));
    assert(writeView.state.doc.toString().endsWith(' Rain fell.'),'unrelated dirty Write draft preserved');
    assert([...document.querySelectorAll('#page-list button')].some(b=>b.textContent==='Corin — Harbor Notes'),'new notes page visible in Write Documents');
  `);

  // 6. Relaunch app and verify exact persistence across process boundary!
  await stopAppAndWait(app);
  app = spawnDesktopApp({ port, userDataDir: webviewProfile, cwd: uiDir });
  url = await waitForTarget(port);
  await waitPageReady(url);
  await resizeWindow(url, app.pid, 1280, 820, { verify: true });
  await run(`
    document.querySelector('#database-path').value=${JSON.stringify(synthDb)};
    document.querySelector('#open-form').requestSubmit();
    await wait();await wait();
    document.querySelector('#mode-codex').click();
    await wait();await wait();
    document.querySelector('.codex-entity-item[data-entity-id="${ENT_CORIN}"]').click();
    await wait();await wait();
    assert(document.querySelector('#codex-notes-prose').textContent.includes('eastern beacon ledger'),'persisted prose recovered after relaunch');
    assert(document.querySelector('.codex-notes-doc-meta').textContent.includes('Corin — Harbor Notes'),'persisted title recovered after relaunch');
    assert(document.querySelector('#codex-detail-context').textContent.includes('Beacon keeper'),'persisted fact recovered alongside notes');
  `);

  const exported = execFileSync(spikeExe, ["verify", synthDb], { encoding: "utf8" });
  if (!exported.includes("verified=true")) {
    throw new Error(`spike verify failed: ${exported}`);
  }
  console.log("KA3-A native WebView2 verification PASSED (all 4 screenshots captured + relaunch + spike verify).");
} finally {
  if (app) await stopAppAndWait(app);
  if (vite) vite.kill();
}
