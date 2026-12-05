import type { invoke } from "@tauri-apps/api/core";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { decideEditing } from "../src/adapter.ts";
import type { Mention } from "../src/mentions.ts";
import { applyReply, beginSave, isDirty, openSession, reconcileBusy, recordTitleEdit, MAX_SUPPORTED_REVISION, type SaveState } from "../src/save-session.ts";

import { mentionHistory, mentionEffects, recordTransaction } from "../src/mention-history.ts";
import { connectEditor, type EntityContext, type EntityReveal, type EntitySummary } from "./connect.ts";
import {
  createCodexController,
  type CodexEntityEntry,
  type CodexIndex,
  type CreateDefinitionWithAssertionResponse,
  type CreateEntityNotesRequest,
  type EntityNotesCreated,
  type EntityNotesResponse,
  type NotesGuardDescriptor,
  type PersistedAssertion,
  type ReconcileCodexWriteResponse,
  type ReconcileEntityNotesCreateRequest,
  type ReconcileEntityNotesCreateResponse,
  type TypeIndexEntry,
} from "./codex.ts";

type PageIndexEntry = { id: string; title: string };
type OpenedUniverse = { token: string; pages: PageIndexEntry[] };
type PageContent = { id: string; title: string; body: string; revision: number | null; mentions: Mention[] };
type SaveResponse = { pageId: string; sessionId: string; requestId: number; body: string; title: string; mentions: Mention[]; revision: number };

export function initDesktop(invokeCommand: typeof invoke): { requestClose: (token: string) => void } {
  const appShell = document.querySelector<HTMLElement>(".app-shell")!;
  const saveControls = document.querySelector<HTMLElement>(".save-controls")!;
  const modeWrite = document.querySelector<HTMLButtonElement>("#mode-write")!;
  const modeCodex = document.querySelector<HTMLButtonElement>("#mode-codex")!;
  const codexWorkspace = document.querySelector<HTMLElement>("#codex-workspace")!;
  const form = document.querySelector<HTMLFormElement>("#open-form")!;
  const input = document.querySelector<HTMLInputElement>("#database-path")!;
  const name = document.querySelector<HTMLElement>("#universe-name")!;
  const count = document.querySelector<HTMLElement>("#page-count")!;
  const list = document.querySelector<HTMLUListElement>("#page-list")!;
  const status = document.querySelector<HTMLElement>("#status")!;
  const title = document.querySelector<HTMLElement>("#page-title")!;
  const titleInput = document.querySelector<HTMLInputElement>("#title-input")!;
  const newButton = document.querySelector<HTMLButtonElement>("#new-page")!;
  const verifyCreate = document.querySelector<HTMLButtonElement>("#verify-create")!;
  const pane = document.querySelector<HTMLElement>(".reading-area")!;
  const body = document.querySelector<HTMLElement>("#page-body")!;
  const saveButton = document.querySelector<HTMLButtonElement>("#save")!;
  const verifyButton = document.querySelector<HTMLButtonElement>("#verify")!;
  const saveStatus = document.querySelector<HTMLElement>("#save-status")!;
  const dialog = document.querySelector<HTMLDialogElement>("#guard")!;
  const guardMessage = document.querySelector<HTMLElement>("#guard-message")!;
  const keep = document.querySelector<HTMLButtonElement>("#continue")!;
  const saveProceed = document.querySelector<HTMLButtonElement>("#save-proceed")!;
  const discard = document.querySelector<HTMLButtonElement>("#discard")!;
  const codexCloseDialog = document.querySelector<HTMLDialogElement>("#codex-close-guard")!;
  const codexCloseTitle = document.querySelector<HTMLElement>("#codex-close-guard-title")!;
  const codexCloseText = document.querySelector<HTMLElement>("#codex-close-guard-text")!;
  const codexCloseStay = document.querySelector<HTMLButtonElement>("#codex-close-stay")!;
  const codexCloseLeave = document.querySelector<HTMLButtonElement>("#codex-close-leave")!;
  const library = document.querySelector<HTMLElement>("#library")!;
  const toggleLibrary = document.querySelector<HTMLButtonElement>("#library-toggle")!;
  const backToCodex = document.querySelector<HTMLButtonElement>("#back-to-codex")!;
  const contextName = document.querySelector<HTMLElement>("#context-name")!;
  const windowUniverse = document.querySelector<HTMLElement>("#window-universe")!;
  let writingFocus: "title" | "body" | null = null;
  titleInput.addEventListener("focus", () => { writingFocus = "title"; });
  body.addEventListener("focusin", () => { writingFocus = "body"; });
  const narrow = () => window.innerWidth <= 900;
  function setLibrary(open: boolean, restore: boolean): void {
    library.hidden = !open; toggleLibrary.setAttribute("aria-expanded", String(open));
    if (restore) {
      if (writingFocus === "title" && !titleInput.hidden) titleInput.focus();
      else if (writingFocus === "body" && editor) editor.focus();
      else toggleLibrary.focus();
    }
  }
  let mode: "write" | "codex" = "write";
  let writeScroll: { paneTop: number; paneLeft: number; editorTop: number; editorLeft: number } | null = null;
  toggleLibrary.addEventListener("click", () => { if (mode !== "write") return; const opening = library.hidden; setLibrary(opening, !opening && narrow()); paint(); });
  document.addEventListener("keydown", event => { if (mode === "write" && event.key === "Escape" && narrow() && !library.hidden && !dialog.open) { event.preventDefault(); setLibrary(false, true); } });
  let universeToken = "";
  let session: SaveState | null = null;
  let selectedPageId: string | null = null;
  let editor: EditorView | null = null;
  const editability = new Compartment();
  let version = 0;
  let loading = false;
  let deciding = false;
  let transitioning = false;
  let saving: Promise<boolean> | null = null;
  let uncertain = false;
  let verifying = false;
  let pendingCreate: {token: string; id: string} | null = null;
  let pages: PageIndexEntry[] = [];
  let writeNeedsReload = false;
  let returnToCodexLabel: string | null = null;
  // An empty stored title is valid. Only its labels fall back; the title itself is never rewritten.
  const displayTitle = (value: string): string => value || "Untitled document";

  function hasUnsavedWrite(): boolean {
    return !!session && (isDirty(session) || !!session.inFlight || session.status !== "clean" || uncertain);
  }

  async function promptGuardDialog(opts: {
    message: string;
    saveDisabled: boolean;
    discardDisabled: boolean;
  }): Promise<"keep" | "save" | "discard"> {
    deciding = true;
    paint();
    guardMessage.textContent = opts.message;
    saveProceed.disabled = opts.saveDisabled;
    discard.disabled = opts.discardDisabled;
    try {
      return await new Promise<"keep" | "save" | "discard">(resolve => {
        const done = (value: "keep" | "save" | "discard") => {
          dialog.close();
          resolve(value);
        };
        keep.onclick = () => done("keep");
        saveProceed.onclick = () => done("save");
        discard.onclick = () => done("discard");
        dialog.oncancel = event => {
          event.preventDefault();
          done("keep");
        };
        dialog.showModal();
        keep.focus();
      });
    } finally {
      deciding = false;
      paint();
    }
  }

  function inspectWritePage(pageId: string): "none" | "clean" | "held" {
    if (!session || session.pageId !== pageId) return "none";
    return hasUnsavedWrite() ? "held" : "clean";
  }

  function releaseCleanWritePage(pageId: string): void {
    if (!session || session.pageId !== pageId || hasUnsavedWrite()) return;
    // Destroy the live Write editor and SaveState so Codex holds sole authority
    // for this PageId. Write reloads canonical state before re-enabling edits.
    clearPage();
    writeNeedsReload = true;
    title.hidden = false;
    titleInput.hidden = true;
    body.textContent = "This document was edited in Codex. Reloading the latest saved copy when you return to Write.";
  }

  function notifyPagesChanged(page: { id: string; title: string }, created: boolean): void {
    if (created) {
      if (!pages.some(p => p.id === page.id)) {
        pages.push({ id: page.id, title: page.title });
      }
    } else {
      pages = pages.map(p => (p.id === page.id ? { ...p, title: page.title } : p));
    }
    renderPages();
  }

  function renderWriteReloadFailure(pageId: string): void {
    clearPage();
    title.hidden = false;
    titleInput.hidden = true;
    saveStatus.textContent = "Could not reload the latest saved copy of this document. Editing is disabled until reload succeeds.";
    body.replaceChildren();
    const msg = document.createElement("p");
    msg.textContent = "This document could not be reloaded after editing in Codex. Editing remains disabled to prevent stale saves.";
    const retry = document.createElement("button");
    retry.id = "write-retry-reload";
    retry.type = "button";
    retry.textContent = "Retry loading document";
    retry.addEventListener("click", () => {
      void reloadHandedOffWritePage(pageId);
    });
    body.append(msg, retry);
  }

  async function reloadHandedOffWritePage(pageId: string): Promise<void> {
    if (!universeToken || !writeNeedsReload || selectedPageId !== pageId) return;
    const ok = await selectPage(pageId, false);
    if (ok) {
      writeNeedsReload = false;
    } else if (selectedPageId === pageId && writeNeedsReload) {
      renderWriteReloadFailure(pageId);
    }
  }

  const codex = createCodexController({
    root: codexWorkspace,
    activeToken: () => universeToken,
    isCodexActive: () => mode === "codex",
    isExternalTransitioning: () => transitioning || deciding || loading,
    loadIndex: token => invokeCommand<CodexIndex>("codex_index", { universeToken: token }),
    loadContext: (token, entityId) => invokeCommand<EntityContext>("entity_context", { universeToken: token, entityId }),
    loadNotes: (token, entityId) => invokeCommand<EntityNotesResponse>("read_entity_notes", { universeToken: token, entityId }),
    createNotes: (request: CreateEntityNotesRequest) =>
      invokeCommand<EntityNotesCreated>("create_entity_notes", { request }),
    reconcileNotesCreate: (request: ReconcileEntityNotesCreateRequest) =>
      invokeCommand<ReconcileEntityNotesCreateResponse>("reconcile_entity_notes_create", { request }),
    saveNotesPage: request => invokeCommand<SaveResponse>("save_entity_notes", { request }),
    readPage: (token, pageId) => invokeCommand<PageContent>("read_page", { pageId, universeToken: token }),
    inspectWritePage,
    releaseCleanWritePage,
    requestSwitchToWritePage: async (pageId: string, entityLabel: string) => {
      if (loading || deciding || transitioning || verifying || !!saving || codex.isBusy()) return;
      transitioning = true;
      paint();
      try {
        // Stage Codex notes leave guard first if Codex notes are dirty/unresolved.
        let discardCodex = false;
        const notesDesc = codex.notesGuardDescriptor();
        if (notesDesc) {
          const choice = await promptGuardDialog({
            message: `Codex notes "${notesDesc.label}" have unsaved changes. Discard loses this draft. What would you like to do?`,
            saveDisabled: notesDesc.saveDisabled,
            discardDisabled: notesDesc.discardDisabled,
          });
          if (choice === "keep") return;
          if (choice === "save") {
            if (!(await codex.saveNotes(true))) return;
          } else {
            discardCodex = true;
          }
        }
        // If Write holds an unrelated dirty draft (different pageId), stage Write guard before committing any discard.
        const switchingWriteTarget = selectedPageId !== pageId;
        if (switchingWriteTarget && hasUnsavedWrite()) {
          const writeChoice = await promptGuardDialog({
            message: `Write document "${displayTitle(session!.draftTitle)}" has unsaved changes, including any entity links. Discard loses this structured draft. What would you like to do?`,
            saveDisabled: !!session!.inFlight || ["stale", "busy", "error"].includes(session!.status),
            discardDisabled: !!session!.inFlight || uncertain,
          });
          if (writeChoice === "keep") return;
          if (writeChoice === "save") {
            if (!(await save(true))) return;
          }
        }
        // Prepare target page via read-only IPC BEFORE releasing Codex authority
        // or constructing Write's replacement SaveState/EditorView.
        let preparedPage: PageContent | null = null;
        if (selectedPageId !== pageId || writeNeedsReload) {
          const tokenAtStart = universeToken;
          const requestVersion = ++version;
          loading = true;
          paint();
          try {
            const loaded = await invokeCommand<PageContent>("read_page", {
              pageId,
              universeToken: tokenAtStart,
            });
            if (requestVersion !== version || universeToken !== tokenAtStart || loaded.id !== pageId) {
              return;
            }
            preparedPage = loaded;
          } catch {
            if (!discardCodex && selectedPageId === pageId && writeNeedsReload) {
              codex.closeCleanNotesEditor();
              returnToCodexLabel = entityLabel;
              applyModeSwitchToWrite();
              renderWriteReloadFailure(pageId);
            } else {
              const msg = "The target document could not be read. Your current draft is preserved.";
              status.textContent = msg;
              codex.showNotesNotice(msg);
            }
            return;
          } finally {
            if (requestVersion === version) loading = false;
            paint();
          }
        }
        // Release Codex authority FIRST so two live SaveStates never coexist
        // for the same PageId, then mount the prepared Write page.
        if (discardCodex) codex.commitDiscardNotes();
        else codex.closeCleanNotesEditor();

        if (preparedPage) {
          mountWritePage(preparedPage);
        }

        returnToCodexLabel = entityLabel;
        applyModeSwitchToWrite();
      } finally {
        transitioning = false;
        paint();
      }
    },
    promptNotesGuard: async (desc: NotesGuardDescriptor) =>
      promptGuardDialog({
        message: `Codex notes "${desc.label}" have unsaved changes. Discard loses this draft. What would you like to do?`,
        saveDisabled: desc.saveDisabled,
        discardDisabled: desc.discardDisabled,
      }),
    notifyPagesChanged,
    createType: (token, typeId, label) => invokeCommand<TypeIndexEntry>("create_entity_type", { typeId, label, universeToken: token }),
    createEntity: (token, entityId, label, typeId) => invokeCommand<CodexEntityEntry>("create_entity", { entityId, label, typeId, universeToken: token }),
    createDefinition: request => invokeCommand("create_definition", { request }),
    createAssertion: request => invokeCommand<PersistedAssertion>("create_assertion", { request }),
    createDefinitionWithAssertion: request =>
      invokeCommand<CreateDefinitionWithAssertionResponse>("create_definition_with_assertion", { request }),
    reconcileWrite: request =>
      invokeCommand<ReconcileCodexWriteResponse>("reconcile_codex_write", { request }),
  });

  const connect = connectEditor({session: () => session, view: () => editor, token: () => universeToken,
    allowed: () => mode === "write" && !(narrow() && !library.hidden) && !!session && !loading && !deciding && !transitioning && !verifying && !uncertain && !session.inFlight && session.baseRevision < MAX_SUPPORTED_REVISION && ["clean", "dirty"].includes(session.status),
    reveal: (token, entityId) => invokeCommand<EntityReveal>("entity_reveal", {universeToken: token, entityId}),
    context: (token, entityId) => invokeCommand<EntityContext>("entity_context", {universeToken: token, entityId}),
    entities: token => invokeCommand<EntitySummary[]>("entity_index", {universeToken: token}),
    message: text => { saveStatus.textContent = text; }, host: pane});

  function applyModeSwitchToWrite(): void {
    mode = "write";
    codex.deactivate();
    codexWorkspace.hidden = true;
    appShell.hidden = false;
    saveControls.hidden = false;
    toggleLibrary.disabled = false;
    modeWrite.setAttribute("aria-pressed", "true");
    modeCodex.setAttribute("aria-pressed", "false");
    if (returnToCodexLabel) {
      backToCodex.textContent = `← Back to ${returnToCodexLabel}`;
      backToCodex.hidden = false;
    } else {
      backToCodex.hidden = true;
    }
    contextName.textContent = session
      ? displayTitle(session.draftTitle)
      : selectedPageId
        ? displayTitle(title.textContent ?? "")
        : "No document selected";
    if (editor) {
      editor.requestMeasure();
    }
    if (writeScroll) {
      pane.scrollTop = writeScroll.paneTop;
      pane.scrollLeft = writeScroll.paneLeft;
      if (editor) {
        editor.scrollDOM.scrollTop = writeScroll.editorTop;
        editor.scrollDOM.scrollLeft = writeScroll.editorLeft;
      }
    }
    paint();
    // Refresh Write document list quietly without disturbing active Write state.
    if (universeToken) {
      const token = universeToken;
      void invokeCommand<PageIndexEntry[]>("page_index", { universeToken: token })
        .then(freshPages => {
          if (universeToken === token && Array.isArray(freshPages)) {
            pages = freshPages;
            renderPages();
          }
        })
        .catch(() => { /* Keep current page list if refresh fails. */ });
    }
  }

  async function setMode(next: "write" | "codex"): Promise<void> {
    if (next === mode) return;
    if (next === "codex" && !universeToken) return;
    if (loading || deciding || transitioning || verifying || !!saving) return;
    if (mode === "codex" && codex.isBusy()) return;
    if (next === "codex") {
      mode = "codex";
      returnToCodexLabel = null;
      backToCodex.hidden = true;
      writeScroll = {
        paneTop: pane.scrollTop,
        paneLeft: pane.scrollLeft,
        editorTop: editor?.scrollDOM.scrollTop ?? 0,
        editorLeft: editor?.scrollDOM.scrollLeft ?? 0,
      };
      appShell.hidden = true;
      saveControls.hidden = true;
      codexWorkspace.hidden = false;
      contextName.textContent = "Codex";
      modeWrite.setAttribute("aria-pressed", "false");
      modeCodex.setAttribute("aria-pressed", "true");
      toggleLibrary.disabled = true;
      paint();
      void codex.activate(universeToken);
    } else {
      // Guard leaving Codex while Codex notes are dirty/unresolved.
      const notesDesc = codex.notesGuardDescriptor();
      if (notesDesc) {
        transitioning = true;
        paint();
        try {
          const choice = await promptGuardDialog({
            message: `Codex notes "${notesDesc.label}" have unsaved changes. Discard loses this draft. What would you like to do?`,
            saveDisabled: notesDesc.saveDisabled,
            discardDisabled: notesDesc.discardDisabled,
          });
          if (choice === "keep") return;
          if (choice === "save") {
            if (!(await codex.saveNotes(true))) return;
            codex.closeCleanNotesEditor();
          } else {
            codex.commitDiscardNotes();
          }
        } finally {
          transitioning = false;
          paint();
        }
      } else {
        codex.closeCleanNotesEditor();
      }
      returnToCodexLabel = null;
      applyModeSwitchToWrite();
      if (writeNeedsReload && selectedPageId) {
        void reloadHandedOffWritePage(selectedPageId);
      }
    }
  }
  modeWrite.addEventListener("click", () => void setMode("write"));
  modeCodex.addEventListener("click", () => void setMode("codex"));
  backToCodex.addEventListener("click", () => void setMode("codex"));

  function paint(): void {
    connect.refresh();
    codex.syncExternalTransition();
    const busyAsync = loading || deciding || transitioning || verifying || !!saving;
    modeWrite.disabled = busyAsync;
    modeCodex.disabled = !universeToken || busyAsync;
    newButton.disabled = !universeToken || !!pendingCreate || transitioning || loading || deciding || verifying || !!saving;
    verifyCreate.hidden = !pendingCreate;
    titleInput.readOnly = !session || loading || deciding || transitioning || session.baseRevision >= MAX_SUPPORTED_REVISION;
    if (!session) { saveButton.disabled = true; verifyButton.hidden = true; return; }
    const labels = {clean: "Saved", dirty: "Unsaved", saving: "Saving…", stale: "Changed elsewhere. Structured draft retained in memory. Copying text does not include links.", busy: "Database busy. Your draft is preserved.", error: "Save could not be confirmed. Your draft is preserved."};
    saveStatus.textContent = session.baseRevision >= MAX_SUPPORTED_REVISION ? "Revision limit reached. Copy any unsaved draft; this page is read-only." : uncertain ? "Save could not be confirmed. Structured draft retained in memory. Copying text does not include links." : labels[session.status];
    saveButton.disabled = transitioning || deciding || loading || verifying || session.baseRevision >= MAX_SUPPORTED_REVISION || !isDirty(session) || session.inFlight !== null || ["stale", "error", "busy"].includes(session.status);
    if (session.detail?.startsWith("mention_mismatch")) saveStatus.textContent = "Links did not match the canonical reducer. Nothing was saved. Structured draft retained in memory; copying text does not include links. " + session.detail;
    verifyButton.hidden = session.status !== "busy" || !uncertain;
    verifyButton.disabled = transitioning || deciding || loading || verifying;
  }

  async function verifyBusy(): Promise<void> {
    if (!session || session.status !== "busy" || !uncertain || verifying || loading || deciding || transitioning) return;
    const identity = session.sessionId, pageId = session.pageId, token = universeToken;
    verifying = true; paint();
    try {
      const page = await invokeCommand<PageContent>("read_page", {pageId, universeToken: token});
      if (session && session.sessionId === identity && page.revision !== null) {
        session = reconcileBusy(session, {sessionId: identity, pageId: page.id, doc: page.body, title: page.title, mentions: page.mentions, revision: page.revision});
        uncertain = session.status !== "dirty";
      }
    } catch { /* Preserve the draft and allow another verification. */ }
    finally { verifying = false; paint(); }
  }

  async function save(fromGuard = false): Promise<boolean> {
    if (verifying || (!fromGuard && (deciding || transitioning || loading))) return false;
    if (saving) return saving;
    if (!session || ["stale", "error", "busy"].includes(session.status)) return false;
    if (!isDirty(session)) return true;
    let started;
    try { started = beginSave(session); } catch { saveStatus.textContent = "This edit cannot be saved. Your draft is preserved."; return false; }
    if (!started.ok) return false;
    const request = started.request;
    session = started.state;
    paint();
    saving = (async () => {
      try {
        const response = await invokeCommand<SaveResponse>("save_page", { request: { universeToken, pageId: request.pageId, sessionId: request.sessionId, requestId: request.requestId, expectedRevision: request.expectedRevision, title: request.titleChanged ? request.title : null, edits: request.ops, expectedBody: request.doc, expectedMentions: request.mentions } });
        if (!session || session.sessionId !== request.sessionId) return false;
        const outcome = applyReply(session, {status: "ok", requestId: response.requestId, sessionId: response.sessionId, pageId: response.pageId, doc: response.body, title: response.title, mentions: response.mentions, revision: response.revision});
        session = outcome.ignored ? {...outcome.state, status: "error", detail: "Save acknowledgement identity did not match."} : outcome.state;
        uncertain = !!outcome.ignored || !outcome.applied;
        if (outcome.applied && editor) editor.dispatch({});
        if (outcome.applied && request.titleChanged) { pages = pages.map(p => p.id === request.pageId ? {...p, title: request.title} : p); renderPages(); }
      } catch (error) {
        if (!session || session.sessionId !== request.sessionId) return false;
        const failure = typeof error === "object" && error !== null ? error as Partial<SaveResponse> & {kind?: unknown; message?: unknown} : {};
        if (failure.pageId !== request.pageId || failure.sessionId !== request.sessionId || failure.requestId !== request.requestId) {
          session = {...session, status: "error", detail: "Save outcome could not be identified."};
          uncertain = true;
          paint();
          return false;
        }
        const kind = String(failure.kind);
        const replyStatus = kind === "stale" ? "stale" : kind === "busy" ? "busy" : "error";
        uncertain = replyStatus !== "stale";
        session = applyReply(session, {status: replyStatus, requestId: request.requestId, sessionId: request.sessionId, pageId: request.pageId, detail: kind === "mention_mismatch" ? `${kind}: ${String(failure.message ?? "")}` : kind}).state;
        editor?.dispatch({});
        if (replyStatus === "busy") {
          try {
            const page = await invokeCommand<PageContent>("read_page", {pageId: request.pageId, universeToken});
            if (session && session.sessionId === request.sessionId && page.revision !== null) {
              session = reconcileBusy(session, {sessionId: request.sessionId, pageId: page.id, doc: page.body, title: page.title, mentions: page.mentions, revision: page.revision});
              uncertain = session.status !== "dirty";
            }
          } catch { /* Keep the busy state and draft. */ }
        }
      }
      if (session && session.baseRevision >= MAX_SUPPORTED_REVISION && editor) editor.dispatch({effects: editability.reconfigure([EditorState.readOnly.of(true), EditorView.editable.of(false)])});
      paint();
      return !!session && session.status === "clean" && !isDirty(session);
    })();
    try { return await saving; } finally { saving = null; paint(); }
  }

  async function mayLeave(): Promise<boolean> {
    if (deciding || loading || saving || verifying) return false;
    if (!hasUnsavedWrite()) return true;
    const choice = await promptGuardDialog({
      message: `Write document "${displayTitle(session!.draftTitle)}" has unsaved changes, including any entity links. Discard loses this structured draft. Copying text does not include links. What would you like to do?`,
      saveDisabled: !!session!.inFlight || ["stale", "busy", "error"].includes(session!.status),
      discardDisabled: !!session!.inFlight || uncertain,
    });
    if (choice === "discard") return true;
    if (choice === "save") return await save(true);
    return false;
  }

  /**
   * Stages leave guards across both Codex notes and Write (plus optional
   * unresolved-creation warnings) so discarding the first draft is never
   * committed if a later guard or target operation is cancelled or fails.
   */
  async function stageExitAllGuards(includeUnresolvedWarning: boolean): Promise<{
    ok: boolean;
    commitDiscards: () => void;
  }> {
    if (deciding || loading || saving || verifying) {
      return { ok: false, commitDiscards: () => {} };
    }
    let discardCodex = false;
    const notesDesc = codex.notesGuardDescriptor();
    if (notesDesc) {
      const choice = await promptGuardDialog({
        message: `Codex notes "${notesDesc.label}" have unsaved changes. Discard loses this draft. What would you like to do?`,
        saveDisabled: notesDesc.saveDisabled,
        discardDisabled: notesDesc.discardDisabled,
      });
      if (choice === "keep") return { ok: false, commitDiscards: () => {} };
      if (choice === "save") {
        if (!(await codex.saveNotes(true))) return { ok: false, commitDiscards: () => {} };
      } else {
        discardCodex = true;
      }
    }
    if (hasUnsavedWrite()) {
      const choice = await promptGuardDialog({
        message: `Write document "${displayTitle(session!.draftTitle)}" has unsaved changes, including any entity links. Discard loses this structured draft. Copying text does not include links. What would you like to do?`,
        saveDisabled: !!session!.inFlight || ["stale", "busy", "error"].includes(session!.status),
        discardDisabled: !!session!.inFlight || uncertain,
      });
      if (choice === "keep") return { ok: false, commitDiscards: () => {} };
      if (choice === "save") {
        if (!(await save(true))) return { ok: false, commitDiscards: () => {} };
      }
    }
    if (includeUnresolvedWarning) {
      if (codex.hasInFlightWrite()) return { ok: false, commitDiscards: () => {} };
      const warning = codex.unresolvedCloseWarning();
      if (warning && !(await confirmUnresolvedCodexClose(warning))) {
        return { ok: false, commitDiscards: () => {} };
      }
    }
    return {
      ok: true,
      commitDiscards: () => {
        if (discardCodex) codex.commitDiscardNotes();
      },
    };
  }

  function clearPage(): void { editor?.destroy(); editor = null; session = null; uncertain = false; body.replaceChildren(); saveStatus.textContent = ""; paint(); }

  function mountWritePage(page: PageContent): void {
    clearPage();
    writeNeedsReload = false;
    selectedPageId = page.id; if (mode === "write") contextName.textContent = displayTitle(page.title);
    title.textContent = page.title; titleInput.value = page.title; titleInput.hidden = false; title.hidden = true;
    pane.scrollTop = 0;
    for (const button of list.querySelectorAll<HTMLButtonElement>("button")) button.setAttribute("aria-current", String(button.dataset.pageId === selectedPageId));
    const decision = decideEditing(page.body, page.mentions.length);
    const titleDecision = decideEditing(page.title, 0);
    if (!decision.editable || !titleDecision.editable || page.title.includes("\n") || page.revision === null || page.revision >= MAX_SUPPORTED_REVISION) {
      title.hidden = false; titleInput.hidden = true;
      body.textContent = page.body;
      saveStatus.textContent = page.title.includes("\n") ? "This page title contains line breaks and is read-only." : !decision.editable ? ({carriage_return:"This page contains carriage returns and is read-only.", nul:"This page contains NUL and is read-only.", unpaired_surrogate:"This page contains unsupported text and is read-only."})[decision.reason] : !titleDecision.editable ? "This page title contains unsupported text and is read-only." : "This page revision is not editable.";
    } else {
      session = openSession({sessionId: crypto.randomUUID(), pageId: page.id, doc: page.body, title: page.title, revision: page.revision, mentions: page.mentions});
      editor = new EditorView({parent: body, state: EditorState.create({doc: page.body, extensions: [mentionHistory(page.mentions), connect.extensions, history(), keymap.of([...defaultKeymap, ...historyKeymap]), EditorView.lineWrapping, editability.of([])]}), dispatchTransactions(transactions, view) {
        if (!session || (transactions.some(transaction => transaction.docChanged || mentionEffects(transaction).length > 0) && (loading || deciding || transitioning || session.baseRevision >= MAX_SUPPORTED_REVISION))) return;
        let next = session;
        try { for (const transaction of transactions) next = recordTransaction(next, transaction); }
        catch { saveStatus.textContent = "This edit is not supported; the draft was not changed."; return; }
        session = next; view.update(transactions); paint();
      }});
      paint();
    }
    status.textContent = "";
    if (mode === "write" && narrow()) { setLibrary(false, false); if (editor) editor.focus(); else toggleLibrary.focus(); }
  }

  async function selectPage(id: string, guarded = true): Promise<boolean> {
    if (guarded) {
      if (transitioning) return false;
      transitioning = true;
      paint();
      if (!(await mayLeave())) { transitioning = false; paint(); return false; }
    }
    const requestVersion = ++version;
    loading = true;
    paint();
    try {
      const page = await invokeCommand<PageContent>("read_page", {pageId: id, universeToken});
      if (requestVersion !== version) return false;
      mountWritePage(page);
      return true;
    } catch {
      if (requestVersion === version) status.textContent = "The page could not be read. Your current draft is preserved.";
      return false;
    }
    finally { if (requestVersion === version) loading = false; if (guarded) transitioning = false; paint(); }
  }


  function renderPages(): void {
    // SQLite BINARY compares UTF-8 bytes; do not use locale-dependent sorting.
    const bytes = new TextEncoder();
    const compare = (a: string, b: string) => { const x = bytes.encode(a), y = bytes.encode(b); for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return x.length - y.length; };
    pages.sort((a,b) => compare(a.title,b.title) || compare(a.id,b.id));
    count.textContent = String(pages.length); list.replaceChildren();
    for (const page of pages) {
      const li = document.createElement("li"), button = document.createElement("button");
      button.type = "button"; button.className = "page-link"; button.textContent = displayTitle(page.title); button.dataset.pageId = page.id;
      button.setAttribute("aria-current", String(selectedPageId === page.id));
      button.addEventListener("click", () => void selectPage(page.id)); li.append(button); list.append(li);
    }
  }
  titleInput.addEventListener("input", () => {
    if (!session || titleInput.readOnly) return;
    try { session = recordTitleEdit(session, titleInput.value); if (mode === "write") contextName.textContent = displayTitle(titleInput.value); paint(); }
    catch { titleInput.value = session.draftTitle; saveStatus.textContent = "This title is not supported."; }
  });
  newButton.addEventListener("click", () => void (async () => {
    if (!universeToken || pendingCreate || transitioning) return;
    transitioning = true; paint();
    if (!(await mayLeave())) { transitioning = false; paint(); return; }
    const token = universeToken, id = crypto.randomUUID();
    loading = true; paint();
    try {
      const page = await invokeCommand<PageContent>("create_page", {universeToken: token, pageId: id});
      if (universeToken !== token || page.id !== id) throw new Error("Creation identity mismatch");
      pages.push({id: page.id, title: page.title}); renderPages();
      loading = false; await selectPage(id, false);
    } catch {
      pendingCreate = {token, id};
      status.textContent = "Creation could not be confirmed. Verify the page list before creating another page.";
    } finally { loading = false; transitioning = false; paint(); }
  })());
  verifyCreate.addEventListener("click", () => void (async () => {
    if (!pendingCreate || transitioning) return;
    const pending = pendingCreate; transitioning = true; paint();
    try {
      const index = await invokeCommand<PageIndexEntry[]>("page_index", {universeToken: pending.token});
      if (universeToken !== pending.token || pendingCreate !== pending) return;
      pages = index; renderPages(); pendingCreate = null;
      status.textContent = index.some(p => p.id === pending.id) ? "The new page exists. Select it when ready." : "The new page was not found in the refreshed list.";
    } catch { status.textContent = "Verification failed. Your draft is preserved; try verification again."; }
    finally { transitioning = false; paint(); }
  })());

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (transitioning || codex.isBusy()) return;
    transitioning = true;
    paint();
    const staged = await stageExitAllGuards(false);
    if (!staged.ok) { transitioning = false; paint(); return; }
    const notesSwitchWarning = codex.unresolvedNotesSwitchWarning();
    if (notesSwitchWarning && !(await confirmUnresolvedCodexClose(notesSwitchWarning, "Unresolved notes creation", "Switch universe anyway"))) {
      transitioning = false;
      paint();
      return;
    }
    const hadUnresolvedPrior = codex.unresolvedCloseWarning() !== null;
    const path = input.value;
    loading = true; ++version;
    paint();
    try {
      const opened = await invokeCommand<OpenedUniverse>("open_universe", {databasePath: path});
      staged.commitDiscards();
      universeToken = opened.token; pendingCreate = null; pages = opened.pages;
      selectedPageId = null; writeNeedsReload = false; returnToCodexLabel = null; backToCodex.hidden = true;
      const resetDisclosure = hadUnresolvedPrior
        ? "Switched universe. Unverified Codex write state from the previous session was cleared without durable recovery."
        : undefined;
      codex.resetForUniverse(universeToken);
      if (mode === "codex") void codex.activate(universeToken, resetDisclosure);
      clearPage(); renderPages();
      name.textContent = path.split(/[\\/]/).at(-1) || path; windowUniverse.textContent = ` · ${name.textContent}`;
      if (pages.length) { loading = false; await selectPage(pages[0]!.id, false); }
      else { title.hidden = false; titleInput.hidden = true; if (mode === "write") contextName.textContent = "No document selected"; title.textContent = "No document selected"; body.textContent = "This universe has no pages."; }
      if (resetDisclosure && !status.textContent) status.textContent = resetDisclosure;
    } catch { status.textContent = "The universe could not be opened."; }
    finally { loading = false; transitioning = false; paint(); }
  });
  saveButton.addEventListener("click", () => void save());
  verifyButton.addEventListener("click", () => void verifyBusy());
  document.addEventListener("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      if (mode === "write") {
        event.preventDefault();
        void save();
      } else if (
        mode === "codex" &&
        !deciding &&
        !transitioning &&
        !loading &&
        !dialog.open &&
        !codexCloseDialog.open &&
        !codex.isBusy() &&
        codex.handleCtrlS()
      ) {
        event.preventDefault();
      }
    }
  });
  async function confirmUnresolvedCodexClose(
    warning: string,
    heading = "Unresolved Codex write",
    leaveLabel = "Close anyway",
  ): Promise<boolean> {
    codexCloseTitle.textContent = heading;
    codexCloseLeave.textContent = leaveLabel;
    codexCloseText.textContent = warning;
    return new Promise<boolean>(resolve => {
      let settled = false;
      const done = (leave: boolean) => {
        if (settled) return;
        settled = true;
        codexCloseDialog.onclose = null;
        if (codexCloseDialog.open) codexCloseDialog.close();
        resolve(leave);
      };
      codexCloseStay.onclick = () => done(false);
      codexCloseLeave.onclick = () => done(true);
      codexCloseDialog.oncancel = event => {
        event.preventDefault();
        done(false);
      };
      codexCloseDialog.onclose = () => done(false);
      codexCloseDialog.showModal();
      codexCloseStay.focus();
    });
  }

  return {requestClose: (token: string) => { void (async () => {
    if (transitioning || codex.isBusy()) {
      await invokeCommand("cancel_close", {token});
      return;
    }
    transitioning = true;
    paint();
    try {
      const staged = await stageExitAllGuards(true);
      if (!staged.ok) {
        await invokeCommand("cancel_close", {token});
        return;
      }
      if (codex.hasInFlightWrite()) {
        await invokeCommand("cancel_close", {token});
        return;
      }
      // Do not destroy in-memory drafts before native close_window succeeds:
      // if close_window rejects and the window stays alive, drafts survive.
      try {
        await invokeCommand("close_window", {token});
      } catch {
        /* Window remained alive; preserve staged uncommitted drafts. */
      }
    } finally { transitioning = false; paint(); }
  })(); }};
}
