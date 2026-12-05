# PA-I8/KA3-A Narrative Notes — Native Acceptance & Physical QA Checklist

## Automated Native Windows WebView2 Evidence

Script: `ui/scripts/webview2-notes.mjs` (uses shared `ui/scripts/webview2-harness.mjs` against fresh synthetic SQLite v3 databases, with CDP-dispatched DOM/keyboard events and programmatic resize; does not replace physical Windows keyboard/IME/DPI QA).

Verified end-to-end flows:
- Dirty Write scene (`A Night at the Ford`, containing a linked mention on `Mara Vey`) preserved across Codex browsing, notes creation, notes editing, `Ctrl+S` saving, and fact authoring on another entity (`Corin Hale`).
- Same-page dirty Write (`Mara Vey`) blocks Codex `Edit notes`, keeps existing `.entity-mention` readable, and offers `Switch to Write`.
- Shared document (`Atlas of Valdoria` linked to two `Valdoria` entities) renders exact sharing disclosure (`Shared document, also linked to 1 other entity`).
- `Start notes` on `Corin Hale` atomically creates and attaches a new document with initial title derived from `entity.label`, allows independent `Document title` editing (`Corin — Harbor Notes`) without mutating `entity.label`, saves via `Ctrl+S`, and keeps the active notes editor mounted across a KA2 `New property` + fact write.
- Newly created notes document appears in Write's `Documents` list without resetting the unrelated dirty Write scene.
- Full process relaunch recovers exact persisted prose, independent document title, and structured fact alongside notes, and passes `spike verify`.

Captured screenshots (`docs/evidence/notes-native/`):
- `01-codex-notes-edit-1600x900.png` — 1600×900 in-place notes editor alongside saved KA2 fact.
- `02-codex-notes-read-1120x780.png` — 1120×780 editorial read mode with prose above `Facts`.
- `03-codex-notes-shared-800x600.png` — 800×600 shared-document disclosure (`Valdoria` / `Atlas of Valdoria`).
- `04-codex-notes-narrow-560x760.png` — 560×760 narrow stacked Codex layout.

## Physical Windows QA Checklist (Valen / Ari)

- [ ] **Fresh synthetic universe:** Open a fresh synthetic v3 database (`spike seed` or `spike import-new`), enter Codex, select an entity with no notes, click **Start notes**, type multiline prose with accents/Unicode and IME composition, edit **Document title**, press physical **Ctrl+S**, click **Done**, close and reopen the app, and confirm exact prose and title recovery.
- [ ] **Editorial comfort & DPI:** Inspect at 100% and 125%+ Windows display scaling across wide (`1600×900`), medium (`1120×780`), compact (`800×600`), and narrow (`<= 620 px`) widths. Confirm prose feels like first-class editorial content above `Facts` with legible contrast, visible caret, and no horizontal overflow or clipped buttons.
- [ ] **Keyboard traversal:** Verify Tab / Shift+Tab focus flow across `Start notes`, `Edit notes`, `Document title`, CodeMirror prose, `Save notes`, `Done`, and `Open in Write`, and confirm `Escape` never silently discards a dirty notes draft.
- [ ] **Draft coordination & staged guards:** Dirty a Write scene (Page A), switch to Codex, verify Page A's entity blocks inline edit with **Switch to Write**, edit notes on Page B (dirty), press window close (`×`), choose **Discard changes** on Page B's guard and **Continue editing** on Page A's guard, and confirm **both** uncommitted drafts remain intact.
- [ ] **Open in Write & return:** Click **Open in Write** from a Codex entity's notes, verify the exact document opens in Write with the **← Back to \<Entity\>** button in the top strip, and return cleanly to Codex.
