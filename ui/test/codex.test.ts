import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { EditorView } from "@codemirror/view";
import { initDesktop } from "../desktop/main.ts";

const tick = () => new Promise(resolve => setTimeout(resolve, 10));
function deferred<T = unknown>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function setup(
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  const dom = new JSDOM(
    readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8"),
    { pretendToBeVisual: true },
  );
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Window: dom.window.Window,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const doc = dom.window.document;
  const controller = initDesktop((async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "open_universe") {
      await invoke(cmd, args);
      return { token: (args?.databasePath as string) ?? "tok-1", pages: await invoke("page_index") };
    }
    return invoke(cmd, args);
  }) as unknown as typeof import("@tauri-apps/api/core").invoke);

  return {
    doc,
    win: dom.window,
    controller,
    open(path: string) {
      doc.querySelector<HTMLInputElement>("#database-path")!.value = path;
      doc
        .querySelector<HTMLFormElement>("#open-form")!
        .dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    },
    view() {
      const node = doc.querySelector(".cm-editor");
      return node ? EditorView.findFromDOM(node) : null;
    },
    close() {
      dom.window.close();
    },
  };
}

test("empty-document universe opens Codex without creating a page and supports custom types and entities", async () => {
  const types: { id: string; label: string }[] = [];
  const entities: {
    id: string;
    label: string;
    typeId: string | null;
    typeLabel: string | null;
    primaryPageTitle: string | null;
  }[] = [];
  const calls: string[] = [];

  const ui = setup(async (cmd, args) => {
    calls.push(cmd);
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") return { types: [...types], entities: [...entities] };
    if (cmd === "create_entity_type") {
      const entry = { id: String(args!.typeId), label: String(args!.label) };
      types.push(entry);
      return entry;
    }
    if (cmd === "create_entity") {
      const typeId = (args!.typeId as string | null) ?? null;
      const typeLabel = typeId ? (types.find(t => t.id === typeId)?.label ?? null) : null;
      const entry = {
        id: String(args!.entityId),
        label: String(args!.label),
        typeId,
        typeLabel,
        primaryPageTitle: null,
      };
      entities.push(entry);
      return entry;
    }
    if (cmd === "entity_context") {
      const id = String(args!.entityId);
      const found = entities.find(e => e.id === id)!;
      return {
        entity: { id: found.id, label: found.label },
        typeLabel: found.typeLabel,
        outgoingGroups: [],
        incomingGroups: [],
        archivedOutgoingGroups: [],
        archivedIncomingGroups: [],
      };
    }
    return undefined;
  });

  // Before opening universe, Codex mode switch is disabled.
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.disabled, true);

  ui.open("empty.sqlite");
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.disabled, false);
  assert.equal(calls.includes("codex_index"), false);

  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#context-name")!.textContent, "Codex");
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-workspace")!.hidden, false);
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-list-empty")!.hidden, false);
  assert.match(ui.doc.querySelector("#codex-list-empty-text")!.textContent!, /No entities/);

  // Create custom type "House"
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-type")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-type-label-input")!.value = "  House  ";
  ui.doc
    .querySelector<HTMLFormElement>("#codex-type-form")!
    .dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(types.length, 1);
  assert.equal(types[0]!.label, "House");

  // Type filter shows 0-entity type alongside Untyped (0)
  const filterOptions = [...ui.doc.querySelectorAll<HTMLOptionElement>("#codex-type-filter option")].map(
    o => o.textContent,
  );
  assert.deepEqual(filterOptions, ["All types (0)", "House (0)", "Untyped (0)"]);

  // Open New Entity dialog: default selection is always Untyped ("")
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.click();
  assert.equal(ui.doc.querySelector<HTMLSelectElement>("#codex-entity-type-select")!.value, "");
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "Ashfall Bell";
  ui.doc
    .querySelector<HTMLFormElement>("#codex-entity-form")!
    .dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();

  // Created entity is untyped, selected, and inspected immediately; no pages were created.
  assert.equal(entities[0]!.typeId, null);
  assert.equal(ui.doc.querySelector("#codex-detail-title")!.textContent, "Ashfall Bell");
  assert.equal(ui.doc.querySelector("#codex-detail-meta .codex-meta-item")!.textContent, "Untyped");
  const untypedIdDisclosure = ui.doc.querySelector<HTMLDetailsElement>("#codex-detail-meta .codex-id-disclosure")!;
  assert.equal(untypedIdDisclosure.open, false);
  assert.match(untypedIdDisclosure.querySelector(".codex-disclosure-body")!.textContent!, new RegExp(entities[0]!.id));
  assert.equal(calls.includes("create_page"), false);

  // Create typed entity
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "Mara Vey";
  ui.doc.querySelector<HTMLSelectElement>("#codex-entity-type-select")!.value = types[0]!.id;
  ui.doc
    .querySelector<HTMLFormElement>("#codex-entity-form")!
    .dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();

  assert.equal(entities[1]!.typeId, types[0]!.id);
  assert.equal(ui.doc.querySelector("#codex-detail-title")!.textContent, "Mara Vey");
  assert.equal(ui.doc.querySelector("#codex-detail-meta .codex-meta-item")!.textContent, "House");
  const typedIdDisclosure = ui.doc.querySelector<HTMLDetailsElement>("#codex-detail-meta .codex-id-disclosure")!;
  assert.equal(typedIdDisclosure.open, false);
  assert.match(typedIdDisclosure.querySelector(".codex-disclosure-body")!.textContent!, new RegExp(types[0]!.id));
  ui.close();
});

test("search, duplicate disambiguation, editorial Codex entry hierarchy, and progressive disclosures work cleanly", async () => {
  const TYPE_A = "33333333-3333-4333-8333-333333333331";
  const TYPE_B = "33333333-3333-4333-8333-333333333332";
  const TYPE_EMPTY = "33333333-3333-4333-8333-333333333333";
  const ENT_A = "55555555-5555-4555-8555-555555555551";
  const ENT_B = "55555555-5555-4555-8555-555555555552";
  const ENT_C = "55555555-5555-4555-8555-555555555553";
  const DEF_ALLEGIANCE = "44444444-4444-4444-8444-000000000001";
  const DEF_OATH = "44444444-4444-4444-8444-000000000003";
  const DEF_MENTION = "44444444-4444-4444-8444-000000000004";
  const CLAIM_WARDENS = "66666666-6666-4666-8666-000000000001";
  const CLAIM_MYSTERY = "66666666-6666-4666-8666-000000000002";
  const CLAIM_NO = "66666666-6666-4666-8666-000000000003";
  const CLAIM_INCOMING = "66666666-6666-4666-8666-000000000004";
  const inspected: string[] = [];

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") {
      return {
        types: [
          { id: TYPE_A, label: "Order" },
          { id: TYPE_B, label: "Order" },
          { id: TYPE_EMPTY, label: "Relic" },
        ],
        entities: [
          { id: ENT_A, label: "Mara Vey", typeId: TYPE_A, typeLabel: "Order", primaryPageTitle: "Harbor Note" },
          { id: ENT_B, label: "Mara Vey", typeId: TYPE_B, typeLabel: "Order", primaryPageTitle: null },
          { id: ENT_C, label: "Ash Lantern", typeId: null, typeLabel: null, primaryPageTitle: null },
        ],
      };
    }
    if (cmd === "entity_context") {
      const entityId = String(args!.entityId);
      inspected.push(entityId);
      if (entityId === ENT_B) throw { kind: "context_too_large" };
      return {
        entity: { id: ENT_A, label: "Mara Vey" },
        typeLabel: "Order",
        outgoingGroups: [
          {
            definition: {
              id: DEF_ALLEGIANCE,
              ownerKind: "type",
              ownerId: TYPE_A,
              propertyLabel: "Allegiance",
              valueClass: "text",
              cardinality: "singular",
              archived: false,
            },
            claims: [
              {
                id: CLAIM_WARDENS,
                value: { kind: "text", text: "Wardens" },
                canon: "ACORDADO",
                sourceStatusRaw: "draft-note",
                provenance: { externalRef: "Ledger", locator: "p.4", fragment: null, sourceRevision: null },
                scopeNote: "Harbor chapters",
                archived: false,
              },
              {
                id: CLAIM_MYSTERY,
                value: { kind: "unknown" },
                canon: "MISTERIO_INTENCIONAL",
                sourceStatusRaw: null,
                provenance: { externalRef: null, locator: null, fragment: null, sourceRevision: null },
                scopeNote: null,
                archived: false,
              },
            ],
            hasArchivedClaims: false,
          },
          {
            definition: {
              id: DEF_OATH,
              ownerKind: "entity",
              ownerId: ENT_A,
              propertyLabel: "Oath sworn",
              valueClass: "boolean",
              cardinality: "singular",
              archived: false,
            },
            claims: [],
            hasArchivedClaims: false,
          },
          {
            definition: {
              id: DEF_MENTION,
              ownerKind: "entity",
              ownerId: ENT_A,
              propertyLabel: "Broke seal",
              valueClass: "boolean",
              cardinality: "singular",
              archived: false,
            },
            claims: [
              {
                id: CLAIM_NO,
                value: { kind: "boolean", value: false },
                canon: "PROVISIONAL",
                sourceStatusRaw: null,
                provenance: { externalRef: null, locator: null, fragment: null, sourceRevision: null },
                scopeNote: null,
                archived: false,
              },
            ],
            hasArchivedClaims: false,
          },
        ],
        incomingGroups: [
          {
            subject: { id: ENT_C, label: "Ash Lantern" },
            definition: {
              id: "44444444-4444-4444-8444-000000000005",
              ownerKind: "entity",
              ownerId: ENT_C,
              propertyLabel: "Bearer",
              valueClass: "entity",
              cardinality: "singular",
              archived: false,
            },
            claims: [
              {
                id: CLAIM_INCOMING,
                value: { kind: "reference", target: { id: ENT_A, label: "Mara Vey" } },
                canon: "ABIERTO",
                sourceStatusRaw: null,
                provenance: { externalRef: null, locator: null, fragment: null, sourceRevision: null },
                scopeNote: null,
                archived: false,
              },
            ],
          },
        ],
        archivedOutgoingGroups: [
          {
            definition: {
              id: "44444444-4444-4444-8444-000000000002",
              ownerKind: "entity",
              ownerId: ENT_A,
              propertyLabel: "Former Title",
              valueClass: "text",
              cardinality: "singular",
              archived: true,
            },
            claims: [],
            hasArchivedClaims: false,
          },
        ],
        archivedIncomingGroups: [],
      };
    }
    return undefined;
  });

  ui.open("synth.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();

  // Quiet idle status on initial load
  assert.equal(ui.doc.querySelector("#codex-status")!.textContent, "");

  // Duplicate entity and type labels both disambiguated deterministically.
  const rows = [...ui.doc.querySelectorAll<HTMLButtonElement>(".codex-entity-item")];
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.querySelector(".codex-entity-label")!.textContent, "Ash Lantern");
  assert.equal(rows[1]!.querySelector(".codex-entity-label")!.textContent, "Mara Vey · …5551");
  assert.equal(rows[2]!.querySelector(".codex-entity-label")!.textContent, "Mara Vey · …5552");

  // Type filter distinguishes duplicate Order types and selects each independently.
  const typeSelect = ui.doc.querySelector<HTMLSelectElement>("#codex-type-filter")!;
  assert.ok([...typeSelect.options].some(o => o.value === TYPE_A && o.textContent === "Order · …3331 (1)"));
  assert.ok([...typeSelect.options].some(o => o.value === TYPE_B && o.textContent === "Order · …3332 (1)"));
  assert.ok([...typeSelect.options].some(o => o.value === TYPE_EMPTY && o.textContent === "Relic (0)"));

  typeSelect.value = TYPE_B;
  typeSelect.dispatchEvent(new ui.win.Event("change"));
  assert.deepEqual(
    [...ui.doc.querySelectorAll<HTMLButtonElement>(".codex-entity-item")].map(b => b.dataset.entityId),
    [ENT_B],
  );

  // Empty custom type shows explicit empty state without failing.
  typeSelect.value = TYPE_EMPTY;
  typeSelect.dispatchEvent(new ui.win.Event("change"));
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-list-empty")!.hidden, false);
  assert.match(ui.doc.querySelector("#codex-list-empty-text")!.textContent!, /No entities in this type/);

  // Clear filters and search with Enter key (must not create anything).
  ui.doc.querySelector<HTMLButtonElement>("#codex-clear-filters")!.click();
  const search = ui.doc.querySelector<HTMLInputElement>("#codex-search")!;
  search.value = "Harbor Note";
  search.dispatchEvent(new ui.win.Event("input"));
  search.dispatchEvent(new ui.win.KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  assert.deepEqual(
    [...ui.doc.querySelectorAll<HTMLButtonElement>(".codex-entity-item")].map(b => b.dataset.entityId),
    [ENT_A],
  );

  // Inspect ENT_A: read-only metadata, value-first assertions, one human canon gloss, hidden full UUIDs until opened.
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_A}"]`)!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#codex-detail-title")!.textContent, "Mara Vey · …5551");
  const metaEl = ui.doc.querySelector("#codex-detail-meta")!;
  assert.match(metaEl.textContent!, /Primary document: Harbor Note/);

  const ctx = ui.doc.querySelector("#codex-detail-context")!;
  // Banner removed; section names simplified; outgoing assertions don't repeat entity/predicate on every row
  assert.doesNotMatch(ctx.textContent!, /Persisted knowledge · point-in-time read/);
  assert.match(ctx.textContent!, /Facts/);
  assert.match(ctx.textContent!, /Referenced by/);
  const allegianceGroup = ctx.querySelector<HTMLElement>(`.codex-prop-group[data-definition-id="${DEF_ALLEGIANCE}"]`)!;
  const valueText = allegianceGroup.querySelector(".codex-assertion-value")!.textContent!;
  assert.equal(valueText, "Wardens");
  assert.equal(allegianceGroup.querySelector(".codex-canon-tag")!.textContent, "Agreed");

  // Full UUIDs, stored canon codes, and technical schema metadata stay tucked inside closed disclosures by default
  const idDisclosure = metaEl.querySelector<HTMLDetailsElement>(".codex-id-disclosure")!;
  const propDisclosure = allegianceGroup.querySelector<HTMLDetailsElement>(".codex-prop-disclosure")!;
  const claimDisclosure = allegianceGroup.querySelector<HTMLDetailsElement>(".codex-claim-disclosure")!;
  assert.equal(idDisclosure.open, false);
  assert.equal(propDisclosure.open, false);
  assert.equal(claimDisclosure.open, false);
  assert.match(propDisclosure.querySelector(".codex-disclosure-body")!.textContent!, new RegExp(`Type-owned · text · singular · Definition ID: ${DEF_ALLEGIANCE}`));
  assert.match(claimDisclosure.querySelector(".codex-disclosure-body")!.textContent!, /Source: Ledger · Locator: p\.4 · Source status: draft-note · Scope: Harbor chapters · Stored canon: ACORDADO/);
  assert.match(claimDisclosure.querySelector(".codex-disclosure-body")!.textContent!, new RegExp(CLAIM_WARDENS));

  // Distinguish Not recorded vs Unknown (recorded) vs No
  const oathGroup = ctx.querySelector<HTMLElement>(`.codex-prop-group[data-definition-id="${DEF_OATH}"]`)!;
  assert.equal(oathGroup.querySelector(".codex-unrecorded")!.textContent, "Not recorded");
  assert.ok([...allegianceGroup.querySelectorAll(".codex-assertion-value")].some(n => n.textContent === "Unknown (recorded)"));
  const boolGroup = ctx.querySelector<HTMLElement>(`.codex-prop-group[data-definition-id="${DEF_MENTION}"]`)!;
  assert.equal(boolGroup.querySelector(".codex-assertion-value")!.textContent, "No");
  assert.equal(boolGroup.querySelector(".codex-canon-tag")!.textContent, "Provisional");

  // Incoming reference preserves subject -> target orientation
  const incomingGroup = ctx.querySelector<HTMLElement>(".codex-incoming-group")!;
  assert.equal(incomingGroup.querySelector(".codex-prop-name")!.textContent, "Bearer");
  assert.equal(incomingGroup.querySelector(".codex-assertion-value")!.textContent, "Ash Lantern → Mara Vey · …5551");
  assert.equal(incomingGroup.querySelector(".codex-canon-tag")!.textContent, "Open");

  assert.equal(ctx.querySelector<HTMLDetailsElement>(".context-archived")!.open, false);
  assert.match(ctx.querySelector(".context-archived > summary")!.textContent!, /Archived \(1\)/);

  // Inspect ENT_B: bounded context error shown honestly without partial claims.
  ui.doc.querySelector<HTMLButtonElement>("#codex-clear-filters")!.click();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_B}"]`)!.click();
  await tick();
  assert.match(ui.doc.querySelector("#codex-detail-context")!.textContent!, /Context too large/);
  assert.deepEqual(inspected, [ENT_A, ENT_B]);
  ui.close();
});

test("validation rejects invalid labels and ambiguous create failures lock creation until verified against codex_index", async () => {
  let typeCreates = 0;
  let entityCreates = 0;
  let failNextIndex = false;
  const serverTypes: { id: string; label: string }[] = [];
  const serverEntities: {
    id: string;
    label: string;
    typeId: string | null;
    typeLabel: string | null;
    primaryPageTitle: string | null;
  }[] = [];
  let entityOutcome: "ambiguous_committed" | "ambiguous_uncommitted" = "ambiguous_committed";
  let typeOutcome: "definite_busy" | "ambiguous_committed" = "definite_busy";

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") {
      if (failNextIndex) {
        failNextIndex = false;
        throw { kind: "busy" };
      }
      return { types: [...serverTypes], entities: [...serverEntities] };
    }
    if (cmd === "create_entity_type") {
      typeCreates++;
      if (typeOutcome === "definite_busy") throw { kind: "busy" };
      // Ambiguous failure AFTER server actually committed the row (response lost!)
      serverTypes.push({ id: String(args!.typeId), label: String(args!.label) });
      throw {};
    }
    if (cmd === "create_entity") {
      entityCreates++;
      if (entityOutcome === "ambiguous_committed") {
        serverEntities.push({
          id: String(args!.entityId),
          label: String(args!.label),
          typeId: null,
          typeLabel: null,
          primaryPageTitle: null,
        });
      }
      throw {};
    }
    if (cmd === "entity_context") {
      const found = serverEntities.find(e => e.id === args!.entityId)!;
      return {
        entity: { id: found.id, label: found.label },
        typeLabel: found.typeLabel,
        outgoingGroups: [],
        incomingGroups: [],
        archivedOutgoingGroups: [],
        archivedIncomingGroups: [],
      };
    }
    return undefined;
  });

  ui.open("val.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();

  const newTypeBtn = ui.doc.querySelector<HTMLButtonElement>("#codex-new-type")!;
  const newEntityBtn = ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!;
  const refreshBtn = ui.doc.querySelector<HTMLButtonElement>("#codex-refresh")!;
  const statusEl = ui.doc.querySelector("#codex-status")!;

  // Client-side validation rejects blank and >120 scalars before IPC.
  newTypeBtn.click();
  const typeDialog = ui.doc.querySelector<HTMLDialogElement>("#codex-type-dialog")!;
  const typeInput = ui.doc.querySelector<HTMLInputElement>("#codex-type-label-input")!;
  typeInput.value = "   \u00a0  ";
  ui.doc.querySelector<HTMLFormElement>("#codex-type-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(typeCreates, 0);
  assert.equal(typeDialog.open, true);
  assert.match(ui.doc.querySelector("#codex-type-error")!.textContent!, /nonblank/i);

  typeInput.value = "x".repeat(121);
  ui.doc.querySelector<HTMLFormElement>("#codex-type-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(typeCreates, 0);
  assert.match(ui.doc.querySelector("#codex-type-error")!.textContent!, /120/);

  // Definite non-commit keeps dialog open and entered value intact without locking creations.
  typeInput.value = "Faction";
  ui.doc.querySelector<HTMLFormElement>("#codex-type-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(typeCreates, 1);
  assert.equal(typeDialog.open, true);
  assert.equal(typeInput.value, "Faction");
  assert.match(ui.doc.querySelector("#codex-type-error")!.textContent!, /busy/i);

  // Ambiguous type outcome after commit locks BOTH create buttons until verified!
  typeOutcome = "ambiguous_committed";
  failNextIndex = true;
  ui.doc.querySelector<HTMLFormElement>("#codex-type-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(typeCreates, 2);
  assert.equal(typeDialog.open, false);
  assert.equal(newTypeBtn.disabled, true);
  assert.equal(newEntityBtn.disabled, true);
  assert.equal(refreshBtn.hidden, false);
  assert.match(statusEl.textContent!, /Refresh Codex/);

  // Failed verification keeps pending creation locked and reports "still unconfirmed" without auto-retrying
  refreshBtn.click();
  await tick();
  assert.equal(typeCreates, 2);
  assert.equal(newTypeBtn.disabled, true);
  assert.equal(newEntityBtn.disabled, true);
  assert.match(statusEl.textContent!, /still unconfirmed/);

  // Successful verification confirms the committed-but-response-lost type and unlocks creation
  refreshBtn.click();
  await tick();
  assert.equal(typeCreates, 2);
  assert.equal(newTypeBtn.disabled, false);
  assert.equal(newEntityBtn.disabled, false);
  assert.equal(refreshBtn.hidden, true);
  assert.match(statusEl.textContent!, /Confirmed type "Faction" was saved\./);
  assert.ok([...ui.doc.querySelectorAll<HTMLOptionElement>("#codex-type-filter option")].some(o => o.textContent === "Faction (0)"));

  // Ambiguous entity NOT saved: locks until verified, then unlocks and reports "was not saved"
  entityOutcome = "ambiguous_uncommitted";
  newEntityBtn.click();
  const entityDialog = ui.doc.querySelector<HTMLDialogElement>("#codex-entity-dialog")!;
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "Uncertain Bell";
  ui.doc.querySelector<HTMLFormElement>("#codex-entity-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(entityCreates, 1);
  assert.equal(entityDialog.open, false);
  assert.equal(newEntityBtn.disabled, true);
  assert.equal(newTypeBtn.disabled, true);
  assert.equal(refreshBtn.hidden, false);

  refreshBtn.click();
  await tick();
  assert.equal(entityCreates, 1);
  assert.equal(newEntityBtn.disabled, false);
  assert.equal(newTypeBtn.disabled, false);
  assert.equal(refreshBtn.hidden, true);
  assert.match(statusEl.textContent!, /was not saved/);

  // Committed-but-response-lost entity: locks until verified, then confirms, selects, and inspects it!
  entityOutcome = "ambiguous_committed";
  newEntityBtn.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "Lantern Echo";
  ui.doc.querySelector<HTMLFormElement>("#codex-entity-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(entityCreates, 2);
  assert.equal(newEntityBtn.disabled, true);

  refreshBtn.click();
  await tick();
  assert.equal(entityCreates, 2);
  assert.equal(newEntityBtn.disabled, false);
  assert.equal(refreshBtn.hidden, true);
  assert.match(statusEl.textContent!, /Confirmed entity "Lantern Echo" was saved\./);
  assert.equal(ui.doc.querySelector("#codex-detail-title")!.textContent, "Lantern Echo");

  // Switching universes clears unresolved pendingCreate and never leaks across tokens
  newEntityBtn.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "Other Echo";
  ui.doc.querySelector<HTMLFormElement>("#codex-entity-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(newEntityBtn.disabled, true);

  ui.open("second.sqlite");
  await tick();
  assert.equal(newEntityBtn.disabled, false);
  assert.equal(newTypeBtn.disabled, false);
  assert.equal(refreshBtn.hidden, true);
  ui.close();
});

test("opening a universe while in Codex preserves Codex workspace header and focus", async () => {
  let currentDb = "first.sqlite";
  const ui = setup(async (cmd, args) => {
    if (cmd === "open_universe") {
      currentDb = String(args!.databasePath);
      return undefined;
    }
    if (cmd === "page_index") {
      return currentDb === "first.sqlite"
        ? [{ id: "p1", title: "Chapter One" }]
        : [{ id: "p2", title: "Second Chronicle" }];
    }
    if (cmd === "read_page") {
      return currentDb === "first.sqlite"
        ? { id: "p1", title: "Chapter One", body: "Alpha.", revision: 0, mentions: [] }
        : { id: "p2", title: "Second Chronicle", body: "Beta.", revision: 0, mentions: [] };
    }
    if (cmd === "codex_index") {
      return {
        types: [],
        entities: [{ id: "e-next", label: currentDb, typeId: null, typeLabel: null, primaryPageTitle: null }],
      };
    }
    return undefined;
  });

  // Narrow viewport (<900px) so selectPage would call editor.focus() / toggleLibrary.focus() if unguarded
  Object.defineProperty(ui.win, "innerWidth", { value: 780, configurable: true });

  ui.open("first.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#context-name")!.textContent, "Codex");

  const searchInput = ui.doc.querySelector<HTMLInputElement>("#codex-search")!;
  searchInput.focus();

  ui.open("second.sqlite");
  await tick();
  assert.equal(ui.doc.querySelector("#context-name")!.textContent, "Codex");
  assert.equal(ui.doc.querySelector("#mode-codex")!.getAttribute("aria-pressed"), "true");
  assert.equal(ui.doc.activeElement, searchInput);

  // Switching back to Write restores the opened universe's selected document title cleanly.
  ui.doc.querySelector<HTMLButtonElement>("#mode-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#context-name")!.textContent, "Second Chronicle");
  ui.close();
});

test("Write <-> Codex preserves dirty draft, title, undo, scroll, close guard, and exposes newly created entities to Connect", async () => {
  const createdEntities: { id: string; label: string; typeId: string | null; typeLabel: string | null; primaryPageTitle: string | null }[] = [];
  let saves = 0;
  let closes = 0;

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") return [{ id: "p1", title: "Chapter One" }];
    if (cmd === "read_page") return { id: "p1", title: "Chapter One", body: "Mara entered Harbor.", revision: 0, mentions: [] };
    if (cmd === "codex_index") return { types: [], entities: [...createdEntities] };
    if (cmd === "create_entity") {
      const entry = { id: String(args!.entityId), label: String(args!.label), typeId: null, typeLabel: null, primaryPageTitle: null };
      createdEntities.push(entry);
      return entry;
    }
    if (cmd === "entity_context") {
      const found = createdEntities.find(e => e.id === args!.entityId)!;
      return {
        entity: { id: found.id, label: found.label },
        typeLabel: null,
        outgoingGroups: [],
        incomingGroups: [],
        archivedOutgoingGroups: [],
        archivedIncomingGroups: [],
      };
    }
    if (cmd === "entity_index") {
      return createdEntities.map(e => ({
        id: e.id,
        label: e.label,
        typeLabel: e.typeLabel,
        primaryPageTitle: e.primaryPageTitle,
      }));
    }
    if (cmd === "save_page") {
      saves++;
      return { pageId: "p1", sessionId: args!.request, requestId: 1, title: "Draft Title", body: "", mentions: [], revision: 1 };
    }
    if (cmd === "close_window") {
      closes++;
    }
    return undefined;
  });

  ui.open("draft.sqlite");
  await tick();
  const view = ui.view()!;
  const pane = ui.doc.querySelector<HTMLElement>(".reading-area")!;
  const titleInput = ui.doc.querySelector<HTMLInputElement>("#title-input")!;

  // Dirty both title and body + scroll pane
  titleInput.value = "Draft Title";
  titleInput.dispatchEvent(new ui.win.Event("input"));
  view.dispatch({ changes: { from: view.state.doc.length, insert: " Unsaved dusk." } });
  pane.scrollTop = 140;

  // Switch to Codex -> Ctrl+S must NOT save hidden Write draft
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.dispatchEvent(new ui.win.KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
  await tick();
  assert.equal(saves, 0);

  // Create an entity in Codex while Write draft sits dirty in memory
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "Red Harbor";
  ui.doc.querySelector<HTMLFormElement>("#codex-entity-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(saves, 0);

  // Window close guard STILL protects the hidden dirty Write draft while in Codex!
  ui.controller.requestClose("close-tok");
  await tick();
  assert.equal(ui.doc.querySelector<HTMLDialogElement>("#guard")!.open, true);
  assert.equal(closes, 0);
  ui.doc.querySelector<HTMLButtonElement>("#continue")!.click();
  await tick();

  // Return to Write: draft, title, scroll, and undo history are all intact
  ui.doc.querySelector<HTMLButtonElement>("#mode-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#context-name")!.textContent, "Draft Title");
  assert.equal(titleInput.value, "Draft Title");
  assert.equal(view.state.doc.toString(), "Mara entered Harbor. Unsaved dusk.");
  assert.equal(pane.scrollTop, 140);
  assert.match(ui.doc.querySelector("#save-status")!.textContent!, /Unsaved/);

  // Connect in Write sees "Red Harbor" immediately without reopen
  view.dispatch({ selection: { anchor: 13, head: 19 } }); // "Harbor"
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(".link-entity-action")!.click();
  await tick();
  const pickerOptions = [...ui.doc.querySelectorAll<HTMLButtonElement>("#entity-results button")].map(b => b.textContent);
  assert.ok(pickerOptions.some(text => text?.includes("Red Harbor")));
  ui.close();
});

test("KA2-A authoring validates strictly, supports empty/composite/existing flows, Unknown, self-ref, competing claims, and cancel focus", async () => {
  const TYPE_ORDER = "33333333-3333-4333-8333-000000000001";
  const ENT_KESTREL = "55555555-5555-4555-8555-000000000001";
  const ENT_KESTREL_DUP = "55555555-5555-4555-8555-000000000002";
  const ENT_UNTYPED = "55555555-5555-4555-8555-000000000003";
  const DEF_UNNAMED = "44444444-4444-4444-8444-000000000001";
  const DEF_ARCHIVED = "44444444-4444-4444-8444-000000000002";
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];

  const defs: Array<{
    id: string;
    ownerKind: "type" | "entity";
    ownerId: string;
    propertyLabel: string | null;
    valueClass: "text" | "boolean" | "reference";
    cardinality: "singular" | "multiple";
    archived: boolean;
  }> = [
    {
      id: DEF_UNNAMED,
      ownerKind: "entity",
      ownerId: ENT_KESTREL,
      propertyLabel: null,
      valueClass: "text",
      cardinality: "singular",
      archived: false,
    },
    {
      id: DEF_ARCHIVED,
      ownerKind: "entity",
      ownerId: ENT_KESTREL,
      propertyLabel: "Legacy",
      valueClass: "text",
      cardinality: "singular",
      archived: true,
    },
  ];
  const claimsByDef = new Map<string, Array<{
    id: string;
    value: unknown;
    canon: string;
    sourceStatusRaw: string | null;
    provenance: { externalRef: string | null; locator: string | null; fragment: string | null; sourceRevision: string | null };
    scopeNote: string | null;
    archived: boolean;
  }>>();
  claimsByDef.set(DEF_UNNAMED, [
    {
      id: "66666666-6666-4666-8666-000000000001",
      value: { kind: "text", text: "Existing claim" },
      canon: "PROVISIONAL",
      sourceStatusRaw: null,
      provenance: { externalRef: null, locator: null, fragment: null, sourceRevision: null },
      scopeNote: null,
      archived: false,
    },
  ]);

  const ui = setup(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") {
      return {
        types: [{ id: TYPE_ORDER, label: "Order" }],
        entities: [
          { id: ENT_KESTREL, label: "Kestrel", typeId: TYPE_ORDER, typeLabel: "Order", primaryPageTitle: null },
          { id: ENT_KESTREL_DUP, label: "Kestrel", typeId: TYPE_ORDER, typeLabel: "Order", primaryPageTitle: "Atlas" },
          { id: ENT_UNTYPED, label: "Ash Spire", typeId: null, typeLabel: null, primaryPageTitle: null },
        ],
      };
    }
    if (cmd === "entity_context") {
      const entityId = String(args!.entityId);
      const isUntyped = entityId === ENT_UNTYPED;
      const applicable = defs.filter(d => !d.archived && (d.ownerKind === "entity" ? d.ownerId === entityId : !isUntyped));
      const archived = defs.filter(d => d.archived && d.ownerKind === "entity" && d.ownerId === entityId);
      return {
        entity: { id: entityId, label: isUntyped ? "Ash Spire" : "Kestrel" },
        typeLabel: isUntyped ? null : "Order",
        outgoingGroups: applicable.map(d => ({
          definition: d,
          claims: claimsByDef.get(d.id) ?? [],
          hasArchivedClaims: false,
        })),
        incomingGroups: [
          {
            subject: { id: ENT_UNTYPED, label: "Ash Spire" },
            definition: defs[0],
            claims: [],
          },
        ],
        archivedOutgoingGroups: archived.map(d => ({
          definition: d,
          claims: [],
          hasArchivedClaims: false,
        })),
        archivedIncomingGroups: [],
      };
    }
    if (cmd === "create_definition") {
      const req = args!.request as { definition: { definitionId: string; ownerKind: "type" | "entity"; ownerId: string; label: string; valueClass: "text" | "boolean" | "reference"; cardinality: "singular" | "multiple" } };
      const d = {
        id: req.definition.definitionId,
        ownerKind: req.definition.ownerKind,
        ownerId: req.definition.ownerId,
        propertyLabel: req.definition.label,
        valueClass: req.definition.valueClass,
        cardinality: req.definition.cardinality,
        archived: false,
      };
      defs.push(d);
      return d;
    }
    if (cmd === "create_definition_with_assertion") {
      const req = args!.request as {
        definition: { definitionId: string; ownerKind: "type" | "entity"; ownerId: string; label: string; valueClass: "text" | "boolean" | "reference"; cardinality: "singular" | "multiple" };
        assertion: { assertionId: string; subjectId: string; definitionId: string; value: unknown; canon: string; sourceStatusRaw: string | null; provenance: { externalRef: string | null; locator: string | null; fragment: string | null; sourceRevision: string | null }; scopeNote: string | null };
      };
      const d = {
        id: req.definition.definitionId,
        ownerKind: req.definition.ownerKind,
        ownerId: req.definition.ownerId,
        propertyLabel: req.definition.label,
        valueClass: req.definition.valueClass,
        cardinality: req.definition.cardinality,
        archived: false,
      };
      defs.push(d);
      const a = {
        id: req.assertion.assertionId,
        subjectId: req.assertion.subjectId,
        definitionId: req.assertion.definitionId,
        value: req.assertion.value,
        canon: req.assertion.canon,
        sourceStatusRaw: req.assertion.sourceStatusRaw,
        provenance: req.assertion.provenance,
        scopeNote: req.assertion.scopeNote,
        archived: false,
      };
      claimsByDef.set(d.id, [
        {
          id: a.id,
          value: a.value,
          canon: a.canon,
          sourceStatusRaw: a.sourceStatusRaw,
          provenance: a.provenance,
          scopeNote: a.scopeNote,
          archived: false,
        },
      ]);
      return { definition: d, assertion: a };
    }
    if (cmd === "create_assertion") {
      const req = args!.request as {
        assertion: { assertionId: string; subjectId: string; definitionId: string; value: unknown; canon: string; sourceStatusRaw: string | null; provenance: { externalRef: string | null; locator: string | null; fragment: string | null; sourceRevision: string | null }; scopeNote: string | null };
      };
      const a = {
        id: req.assertion.assertionId,
        subjectId: req.assertion.subjectId,
        definitionId: req.assertion.definitionId,
        value: req.assertion.value,
        canon: req.assertion.canon,
        sourceStatusRaw: req.assertion.sourceStatusRaw,
        provenance: req.assertion.provenance,
        scopeNote: req.assertion.scopeNote,
        archived: false,
      };
      const list = claimsByDef.get(a.definitionId) ?? [];
      list.push({
        id: a.id,
        value: a.value,
        canon: a.canon,
        sourceStatusRaw: a.sourceStatusRaw,
        provenance: a.provenance,
        scopeNote: a.scopeNote,
        archived: false,
      });
      claimsByDef.set(a.definitionId, list);
      return a;
    }
    return undefined;
  });

  ui.open("ka2.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();

  // Select Kestrel (typed)
  const kestrelBtn = [...ui.doc.querySelectorAll<HTMLButtonElement>(".codex-entity-item")].find(
    b => b.dataset.entityId === ENT_KESTREL,
  )!;
  kestrelBtn.click();
  await tick();

  // Active outgoing unnamed property has Add value; incoming & archived groups do NOT.
  const addButtons = [...ui.doc.querySelectorAll<HTMLButtonElement>(".codex-add-value-btn")];
  assert.equal(addButtons.length, 1);
  assert.equal(addButtons[0]!.dataset.definitionId, DEF_UNNAMED);
  assert.equal(ui.doc.querySelectorAll(".codex-incoming-group .codex-add-value-btn").length, 0);
  assert.equal(ui.doc.querySelectorAll(".codex-archived .codex-add-value-btn").length, 0);

  // Open New property dialog -> verify defaults (Provisional canon, includeFact checked, entity owner default).
  const newPropBtn = ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!;
  newPropBtn.click();
  const propDialog = ui.doc.querySelector<HTMLDialogElement>("#codex-property-dialog")!;
  assert.equal(propDialog.open, true);
  assert.equal(ui.doc.querySelector<HTMLSelectElement>("#codex-prop-canon")!.value, "PROVISIONAL");
  assert.equal(ui.doc.querySelector<HTMLInputElement>("#codex-prop-include-fact")!.checked, true);
  assert.equal(ui.doc.querySelector<HTMLInputElement>("#codex-prop-owner-entity")!.checked, true);
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-prop-owner-type-wrap")!.hidden, false);

  // Leading/trailing whitespace on property label is REJECTED (never trimmed).
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "  Motto  ";
  ui.doc.querySelector<HTMLTextAreaElement>("#codex-prop-val-text")!.value = "Hold the lamp";
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(propDialog.open, true);
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-prop-error")!.hidden, false);
  assert.equal(calls.some(c => c.cmd === "create_definition_with_assertion"), false);

  // Cancel is nonmutating and restores focus to trigger.
  ui.doc.querySelector<HTMLButtonElement>("#codex-prop-cancel")!.click();
  assert.equal(propDialog.open, false);
  assert.equal(ui.doc.activeElement, newPropBtn);

  // Create intentionally empty type-owned Boolean property (uncheck include-fact).
  newPropBtn.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "Sworn";
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-owner-type")!.checked = true;
  ui.doc.querySelector<HTMLSelectElement>("#codex-prop-value-class")!.value = "boolean";
  ui.doc.querySelector<HTMLSelectElement>("#codex-prop-value-class")!.dispatchEvent(new ui.win.Event("change"));
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-include-fact")!.checked = false;
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-include-fact")!.dispatchEvent(new ui.win.Event("change"));
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-prop-submit")!.textContent, "Create property");
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(propDialog.open, false);
  assert.ok(calls.some(c => c.cmd === "create_definition"));
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Saved empty property "Sworn"/);

  // Add competing value on singular unnamed property: competing note visible, explicit Unknown works.
  const unnamedAddBtn = ui.doc.querySelector<HTMLButtonElement>(`.codex-add-value-btn[data-definition-id="${DEF_UNNAMED}"]`)!;
  unnamedAddBtn.click();
  const factDialog = ui.doc.querySelector<HTMLDialogElement>("#codex-fact-dialog")!;
  assert.equal(factDialog.open, true);
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-fact-competing-note")!.hidden, false);
  ui.doc.querySelector<HTMLInputElement>("#codex-fact-val-mode-unknown")!.checked = true;
  ui.doc.querySelector<HTMLInputElement>("#codex-fact-val-mode-unknown")!.dispatchEvent(new ui.win.Event("change"));
  ui.doc.querySelector<HTMLSelectElement>("#codex-fact-canon")!.value = "MISTERIO_INTENCIONAL";
  ui.doc.querySelector<HTMLInputElement>("#codex-fact-src-ref")!.value = "  Bible v1  ";
  ui.doc.querySelector<HTMLInputElement>("#codex-fact-src-status")!.value = "   ";
  ui.doc.querySelector<HTMLFormElement>("#codex-fact-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(factDialog.open, false);
  const createAssCall = calls.find(c => c.cmd === "create_assertion")!;
  const assPayload = (createAssCall.args!.request as { assertion: { value: { kind: string }; canon: string; sourceStatusRaw: string | null; provenance: { externalRef: string | null } } }).assertion;
  assert.deepEqual(assPayload.value, { kind: "unknown" });
  assert.equal(assPayload.canon, "MISTERIO_INTENCIONAL");
  assert.equal(assPayload.sourceStatusRaw, null);
  assert.equal(assPayload.provenance.externalRef, "  Bible v1  ");

  // Create composite reference property with self-reference and disambiguated duplicate labels.
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "Sworn ally";
  ui.doc.querySelector<HTMLSelectElement>("#codex-prop-value-class")!.value = "reference";
  ui.doc.querySelector<HTMLSelectElement>("#codex-prop-value-class")!.dispatchEvent(new ui.win.Event("change"));
  const refOpts = [...ui.doc.querySelectorAll<HTMLButtonElement>("#codex-prop-val-ref-list .codex-ref-option")];
  assert.ok(refOpts.some(b => b.textContent!.includes("(this entity)") && b.textContent!.includes("…0001")));
  assert.ok(refOpts.some(b => b.textContent!.includes("…0002")));
  // Select self-reference explicitly
  refOpts.find(b => b.dataset.entityId === ENT_KESTREL)!.click();
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(propDialog.open, false);
  assert.ok(calls.some(c => c.cmd === "create_definition_with_assertion"));

  // Switch to untyped entity: type ownership is hidden/disabled.
  const untypedBtn = [...ui.doc.querySelectorAll<HTMLButtonElement>(".codex-entity-item")].find(
    b => b.dataset.entityId === ENT_UNTYPED,
  )!;
  untypedBtn.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.click();
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-prop-owner-type-wrap")!.hidden, true);
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-prop-owner-untyped-note")!.hidden, false);
  ui.doc.querySelector<HTMLButtonElement>("#codex-prop-cancel")!.click();
  ui.close();
});

test("KA2-A reconciliation enforces finalized absence, partial anomaly lock, mutual exclusion with KA1, and post-write context_too_large", async () => {
  const ENT_A = "55555555-5555-4555-8555-000000000011";
  let mode: "uncertain_unfinalized" | "uncertain_finalized" | "uncertain_partial" | "context_too_large" =
    "uncertain_unfinalized";
  let lastCompositeReq: {
    operationId: string;
    definition: { definitionId: string; ownerKind: "type" | "entity"; ownerId: string; label: string; valueClass: string; cardinality: string };
    assertion: { assertionId: string; subjectId: string; definitionId: string; value: unknown; canon: string; sourceStatusRaw: string | null; provenance: unknown; scopeNote: string | null };
  } | null = null;
  let contextShouldOverflow = false;

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") {
      return {
        types: [],
        entities: [{ id: ENT_A, label: "Ash Spire", typeId: null, typeLabel: null, primaryPageTitle: null }],
      };
    }
    if (cmd === "entity_context") {
      if (contextShouldOverflow) throw { kind: "context_too_large" };
      return {
        entity: { id: ENT_A, label: "Ash Spire" },
        typeLabel: null,
        outgoingGroups: [],
        incomingGroups: [],
        archivedOutgoingGroups: [],
        archivedIncomingGroups: [],
      };
    }
    if (cmd === "create_definition_with_assertion") {
      lastCompositeReq = args!.request as typeof lastCompositeReq;
      if (mode === "context_too_large") {
        contextShouldOverflow = true;
        return {
          definition: {
            id: lastCompositeReq!.definition.definitionId,
            ownerKind: lastCompositeReq!.definition.ownerKind,
            ownerId: lastCompositeReq!.definition.ownerId,
            propertyLabel: lastCompositeReq!.definition.label,
            valueClass: lastCompositeReq!.definition.valueClass,
            cardinality: lastCompositeReq!.definition.cardinality,
            archived: false,
          },
          assertion: {
            id: lastCompositeReq!.assertion.assertionId,
            subjectId: lastCompositeReq!.assertion.subjectId,
            definitionId: lastCompositeReq!.assertion.definitionId,
            value: lastCompositeReq!.assertion.value,
            canon: lastCompositeReq!.assertion.canon,
            sourceStatusRaw: lastCompositeReq!.assertion.sourceStatusRaw,
            provenance: lastCompositeReq!.assertion.provenance,
            scopeNote: lastCompositeReq!.assertion.scopeNote,
            archived: false,
          },
        };
      }
      throw new Error("IPC transport dropped");
    }
    if (cmd === "reconcile_codex_write") {
      const req = args!.request as { operationId: string };
      if (mode === "uncertain_unfinalized") {
        return { operationId: req.operationId, finalized: false, definition: null, assertion: null };
      }
      if (mode === "uncertain_finalized") {
        return { operationId: req.operationId, finalized: true, definition: null, assertion: null };
      }
      // Partial composite state: definition present, assertion missing -> integrity anomaly!
      return {
        operationId: req.operationId,
        finalized: true,
        definition: {
          id: lastCompositeReq!.definition.definitionId,
          ownerKind: lastCompositeReq!.definition.ownerKind,
          ownerId: lastCompositeReq!.definition.ownerId,
          propertyLabel: lastCompositeReq!.definition.label,
          valueClass: lastCompositeReq!.definition.valueClass,
          cardinality: lastCompositeReq!.definition.cardinality,
          archived: false,
        },
        assertion: null,
      };
    }
    return undefined;
  });

  ui.open("reconcile.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(".codex-entity-item")!.click();
  await tick();

  // Trigger uncertain composite write.
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "Height";
  ui.doc.querySelector<HTMLTextAreaElement>("#codex-prop-val-text")!.value = "Forty spans";
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();

  // Mutual exclusion: BOTH KA1 (New type / New entity) AND KA2 (New property) are locked!
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-type")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.hidden, false);

  // Absence with finalized=false is NOT definitive noncommit -> stays locked!
  ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-type")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.hidden, false);
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /still unconfirmed/i);

  // Absence with finalized=true IS definitive noncommit -> unlocks writes!
  mode = "uncertain_finalized";
  ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-type")!.disabled, false);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.disabled, false);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.hidden, true);
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /nothing was saved/i);

  // Partial composite state -> integrity anomaly locks session writes permanently until universe reopen!
  mode = "uncertain_partial";
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "Age";
  ui.doc.querySelector<HTMLTextAreaElement>("#codex-prop-val-text")!.value = "Ancient";
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-type")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.disabled, true);
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Integrity anomaly: unexpected partial state/i);

  // Reopen universe clears anomaly lock; test post-write context_too_large preserves Saved confirmation!
  mode = "context_too_large";
  ui.open("reconcile-2.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(".codex-entity-item")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "Origin";
  ui.doc.querySelector<HTMLTextAreaElement>("#codex-prop-val-text")!.value = "First age";
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Saved property "Origin"/);
  assert.match(ui.doc.querySelector("#codex-detail-context")!.textContent!, /Context too large/i);
  assert.equal(ui.doc.querySelector("#codex-new-property"), null);
  ui.close();
});

test("KA2-A review regressions: persistent notices, duplicate property disambiguation in Add fact, native close guard, and reference picker focus", async () => {
  const ENT_A = "55555555-5555-4555-8555-000000000101";
  const ENT_B = "55555555-5555-4555-8555-000000000102";
  const DEF_DUP_1 = "44444444-4444-4444-8444-000000000001";
  const DEF_DUP_2 = "44444444-4444-4444-8444-000000000002";
  const DEF_NULL_1 = "44444444-4444-4444-8444-000000000003";
  const DEF_NULL_2 = "44444444-4444-4444-8444-000000000004";
  const persistedDefIds: string[] = [];
  const cancelCloseTokens: string[] = [];
  const closeWindowTokens: string[] = [];
  let inflightWrite: ReturnType<typeof deferred<unknown>> | null = null;
  let inflightVerify: ReturnType<typeof deferred<unknown>> | null = null;

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") {
      return {
        types: [],
        entities: [
          { id: ENT_A, label: "Kestrel", typeId: null, typeLabel: null, primaryPageTitle: null },
          { id: ENT_B, label: "Ash Spire", typeId: null, typeLabel: null, primaryPageTitle: null },
        ],
      };
    }
    if (cmd === "entity_context") {
      const entityId = String(args!.entityId);
      if (entityId === ENT_A) {
        return {
          entity: { id: ENT_A, label: "Kestrel" },
          typeLabel: null,
          outgoingGroups: [
            {
              definition: { id: DEF_DUP_1, ownerKind: "entity", ownerId: ENT_A, propertyLabel: "Allegiance", valueClass: "text", cardinality: "singular", archived: false },
              claims: [],
              hasArchivedClaims: false,
            },
            {
              definition: { id: DEF_DUP_2, ownerKind: "entity", ownerId: ENT_A, propertyLabel: "Allegiance", valueClass: "text", cardinality: "singular", archived: false },
              claims: [],
              hasArchivedClaims: false,
            },
            {
              definition: { id: DEF_NULL_1, ownerKind: "entity", ownerId: ENT_A, propertyLabel: null, valueClass: "text", cardinality: "singular", archived: false },
              claims: [],
              hasArchivedClaims: false,
            },
            {
              definition: { id: DEF_NULL_2, ownerKind: "entity", ownerId: ENT_A, propertyLabel: null, valueClass: "text", cardinality: "singular", archived: false },
              claims: [],
              hasArchivedClaims: false,
            },
          ],
          incomingGroups: [],
          archivedOutgoingGroups: [],
          archivedIncomingGroups: [],
        };
      }
      return {
        entity: { id: ENT_B, label: "Ash Spire" },
        typeLabel: null,
        outgoingGroups: [],
        incomingGroups: [],
        archivedOutgoingGroups: [],
        archivedIncomingGroups: [],
      };
    }
    if (cmd === "create_assertion") {
      const req = args!.request as { assertion: { assertionId: string; subjectId: string; definitionId: string; value: unknown; canon: string; sourceStatusRaw: string | null; provenance: unknown; scopeNote: string | null } };
      persistedDefIds.push(req.assertion.definitionId);
      return {
        id: req.assertion.assertionId,
        subjectId: req.assertion.subjectId,
        definitionId: req.assertion.definitionId,
        value: req.assertion.value,
        canon: req.assertion.canon,
        sourceStatusRaw: req.assertion.sourceStatusRaw,
        provenance: req.assertion.provenance,
        scopeNote: req.assertion.scopeNote,
        archived: false,
      };
    }
    if (cmd === "create_definition_with_assertion") {
      inflightWrite = deferred();
      return inflightWrite.promise;
    }
    if (cmd === "reconcile_codex_write") {
      inflightVerify = deferred();
      return inflightVerify.promise;
    }
    if (cmd === "cancel_close") {
      cancelCloseTokens.push(String(args!.token));
      return undefined;
    }
    if (cmd === "close_window") {
      closeWindowTokens.push(String(args!.token));
      return undefined;
    }
    return undefined;
  });

  ui.open("review.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_A}"]`)!.click();
  await tick();

  // 1. Duplicate property identity disambiguation in Add fact (both named and unnamed).
  ui.doc.querySelector<HTMLButtonElement>(`.codex-add-value-btn[data-definition-id="${DEF_DUP_2}"]`)!.click();
  assert.match(ui.doc.querySelector("#codex-fact-subtitle")!.textContent!, /Allegiance · …0002/);
  ui.doc.querySelector<HTMLTextAreaElement>("#codex-fact-val-text")!.value = "Lantern";
  ui.doc.querySelector<HTMLFormElement>("#codex-fact-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.deepEqual(persistedDefIds, [DEF_DUP_2]);

  ui.doc.querySelector<HTMLButtonElement>(`.codex-add-value-btn[data-definition-id="${DEF_NULL_1}"]`)!.click();
  assert.match(ui.doc.querySelector("#codex-fact-subtitle")!.textContent!, /Unnamed property · …0003/);
  ui.doc.querySelector<HTMLButtonElement>("#codex-fact-cancel")!.click();

  // 2. Reference picker uses native button aria-pressed (no listbox/option) and keeps focus on select.
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-property")!.click();
  ui.doc.querySelector<HTMLSelectElement>("#codex-prop-value-class")!.value = "reference";
  ui.doc.querySelector<HTMLSelectElement>("#codex-prop-value-class")!.dispatchEvent(new ui.win.Event("change"));
  const refList = ui.doc.querySelector<HTMLElement>("#codex-prop-val-ref-list")!;
  assert.equal(refList.getAttribute("role"), "group");
  const targetBtn = refList.querySelector<HTMLButtonElement>(`.codex-ref-option[data-entity-id="${ENT_B}"]`)!;
  assert.equal(targetBtn.getAttribute("role"), null);
  assert.equal(targetBtn.getAttribute("aria-pressed"), "false");
  targetBtn.focus();
  targetBtn.click();
  assert.equal(targetBtn.getAttribute("aria-pressed"), "true");
  assert.equal(ui.doc.activeElement, targetBtn);

  // 3. In-flight Codex write blocks ordinary native window close without opening close guard.
  ui.doc.querySelector<HTMLInputElement>("#codex-prop-label-input")!.value = "Ally";
  ui.doc.querySelector<HTMLFormElement>("#codex-prop-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  ui.controller.requestClose("close-inflight-write");
  await tick();
  assert.deepEqual(cancelCloseTokens, ["close-inflight-write"]);
  assert.deepEqual(closeWindowTokens, []);
  assert.equal(ui.doc.querySelector<HTMLDialogElement>("#codex-close-guard")!.open, false);

  // Fail write ambiguously -> pendingKnowledgeWrite active.
  inflightWrite!.reject(new Error("transport dropped"));
  await tick();
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Could not confirm/);
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-entry-status")!.dataset.severity, "warning");

  // 4. Persistent uncertainty notice survives entity navigation, search filtering, and Write <-> Codex reactivation!
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_B}"]`)!.click();
  await tick();
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Could not confirm/);
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Could not confirm/);

  const searchInput = ui.doc.querySelector<HTMLInputElement>("#codex-search")!;
  searchInput.value = "nomatch";
  searchInput.dispatchEvent(new ui.win.Event("input"));
  await tick();
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Could not confirm/);

  ui.doc.querySelector<HTMLButtonElement>("#mode-write")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Could not confirm/);
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Could not confirm/);

  // 5. In-flight verification blocks ordinary native window close.
  ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.click();
  await tick();
  ui.controller.requestClose("close-inflight-verify");
  await tick();
  assert.ok(cancelCloseTokens.includes("close-inflight-verify"));
  assert.deepEqual(closeWindowTokens, []);

  // Resolve verify with partial anomaly -> persistent anomaly survives navigation & prompts explicit close warning!
  inflightVerify!.resolve({
    operationId: "mismatch-op",
    finalized: true,
    definition: null,
    assertion: null,
  });
  await tick();
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Integrity anomaly/);
  ui.doc.querySelector<HTMLButtonElement>("#mode-write")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Integrity anomaly/);
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Integrity anomaly/);

  // Unresolved close guard: Stay cancels close; Close anyway permits close.
  ui.controller.requestClose("close-stay");
  await tick();
  const closeGuard = ui.doc.querySelector<HTMLDialogElement>("#codex-close-guard")!;
  assert.equal(closeGuard.open, true);
  assert.match(ui.doc.querySelector("#codex-close-guard-text")!.textContent!, /Integrity anomaly/);
  ui.doc.querySelector<HTMLButtonElement>("#codex-close-stay")!.click();
  await tick();
  assert.ok(cancelCloseTokens.includes("close-stay"));
  assert.deepEqual(closeWindowTokens, []);

  ui.controller.requestClose("close-leave");
  await tick();
  assert.equal(closeGuard.open, true);
  ui.doc.querySelector<HTMLButtonElement>("#codex-close-leave")!.click();
  await tick();
  assert.deepEqual(closeWindowTokens, ["close-leave"]);
  ui.close();
});

test("KA3-A: Start notes, edit title/body, Ctrl+S routing, shared/legacy mentions, D1 drop+Undo, and independent facts", async () => {
  const ENT_NEW = "55555555-5555-4555-8555-555555555561";
  const ENT_SCENE = "55555555-5555-4555-8555-555555555562";
  const ENT_SHARED = "55555555-5555-4555-8555-555555555563";
  const PAGE_WRITE = "66666666-6666-4666-8666-666666666601";
  const PAGE_SCENE = "66666666-6666-4666-8666-666666666602";
  const PAGE_SHARED = "66666666-6666-4666-8666-666666666603";
  const MENTION_ID = "77777777-7777-4777-8777-777777777701";

  const pages = new Map<
    string,
    { id: string; title: string; body: string; revision: number; mentions: { id: string; entityId: string; startUtf16: number; endUtf16: number }[] }
  >([
    [PAGE_WRITE, { id: PAGE_WRITE, title: "A Scene One", body: "Opening line.", revision: 0, mentions: [] }],
    [
      PAGE_SCENE,
      {
        id: PAGE_SCENE,
        title: "Night at the ford",
        body: "Mara Vey crossed.",
        revision: 2,
        mentions: [{ id: MENTION_ID, entityId: ENT_SCENE, startUtf16: 0, endUtf16: 8 }],
      },
    ],
    [PAGE_SHARED, { id: PAGE_SHARED, title: "Atlas", body: "Shared atlas text.", revision: 0, mentions: [] }],
  ]);

  const entities = [
    { id: ENT_NEW, label: "Corin Hale", typeId: null, typeLabel: null, pageId: null as string | null, primaryPageTitle: null as string | null },
    { id: ENT_SCENE, label: "Mara Vey", typeId: null, typeLabel: null, pageId: PAGE_SCENE, primaryPageTitle: "Night at the ford" },
    { id: ENT_SHARED, label: "Valdoria", typeId: null, typeLabel: null, pageId: PAGE_SHARED, primaryPageTitle: "Atlas" },
  ];

  const writeSaves: string[] = [];
  const notesSaves: string[] = [];

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") {
      return [...pages.values()].map(p => ({ id: p.id, title: p.title }));
    }
    if (cmd === "read_page") {
      return { ...pages.get(String(args!.pageId))! };
    }
    if (cmd === "codex_index") {
      return { types: [], entities: entities.map(e => ({ ...e })) };
    }
    if (cmd === "entity_context") {
      const id = String(args!.entityId);
      // Simulate context_too_large on ENT_NEW to verify notes independence!
      if (id === ENT_NEW) throw { kind: "context_too_large" };
      const e = entities.find(x => x.id === id)!;
      return {
        entity: { id: e.id, label: e.label },
        typeLabel: null,
        outgoingGroups: [],
        incomingGroups: [],
        archivedOutgoingGroups: [],
        archivedIncomingGroups: [],
      };
    }
    if (cmd === "read_entity_notes") {
      const id = String(args!.entityId);
      const e = entities.find(x => x.id === id)!;
      if (!e.pageId) {
        return { entityId: id, pageId: null, linkedEntityCount: 0, sharedWith: [], page: null, tooLarge: false };
      }
      const p = pages.get(e.pageId)!;
      const isShared = e.pageId === PAGE_SHARED;
      return {
        entityId: id,
        pageId: e.pageId,
        linkedEntityCount: isShared ? 2 : 1,
        sharedWith: isShared ? [{ id: "55555555-5555-4555-8555-555555555599", label: "Valdoria" }] : [],
        page: { ...p, mentions: [...p.mentions] },
        tooLarge: false,
      };
    }
    if (cmd === "create_entity_notes") {
      const req = args!.request as { entityId: string; pageId: string; title: string };
      const p = { id: req.pageId, title: req.title, body: "", revision: 0, mentions: [] };
      pages.set(p.id, p);
      const e = entities.find(x => x.id === req.entityId)!;
      e.pageId = p.id;
      e.primaryPageTitle = p.title;
      return { entityId: req.entityId, page: { ...p } };
    }
    if (cmd === "save_page") {
      const req = args!.request as { pageId: string; sessionId: string; requestId: number; title: string | null; expectedBody: string; expectedMentions: [] };
      writeSaves.push(req.pageId);
      const p = pages.get(req.pageId)!;
      if (req.title !== null) p.title = req.title;
      p.body = req.expectedBody;
      p.revision += 1;
      return { pageId: p.id, sessionId: req.sessionId, requestId: req.requestId, title: p.title, body: p.body, mentions: [], revision: p.revision };
    }
    if (cmd === "save_entity_notes") {
      const req = args!.request as { pageId: string; sessionId: string; requestId: number; title: string | null; expectedBody: string; expectedMentions: { id: string; entityId: string; startUtf16: number; endUtf16: number }[] };
      notesSaves.push(req.pageId);
      const p = pages.get(req.pageId)!;
      if (req.title !== null) p.title = req.title;
      p.body = req.expectedBody;
      p.mentions = req.expectedMentions;
      p.revision += 1;
      return { pageId: p.id, sessionId: req.sessionId, requestId: req.requestId, title: p.title, body: p.body, mentions: p.mentions, revision: p.revision };
    }
    return undefined;
  });

  // Open universe -> Write opens Scene One -> make Write dirty.
  ui.open("notes.sqlite");
  await tick();
  const writeView = ui.view()!;
  writeView.dispatch({ changes: { from: 0, to: 0, insert: "Draft: " } });
  assert.equal(ui.doc.querySelector("#save-status")!.textContent, "Unsaved");

  // Switch to Codex (Write stays dirty and untouched).
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();

  // Ctrl+S in Codex read mode must NOT save hidden Write draft.
  ui.doc.dispatchEvent(new ui.win.KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
  await tick();
  assert.equal(writeSaves.length, 0);

  // Select ENT_NEW (even though entity_context fails with context_too_large, notes work!).
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_NEW}"]`)!.click();
  await tick();
  assert.match(ui.doc.querySelector("#codex-detail-context")!.textContent!, /Context too large/);
  const startBtn = ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!;
  assert.ok(startBtn);
  startBtn.click();
  await tick();

  // Notes editor is mounted with initial title = entity.label ("Corin Hale").
  const notesTitle = ui.doc.querySelector<HTMLInputElement>("#codex-notes-title-input")!;
  assert.equal(notesTitle.value, "Corin Hale");
  notesTitle.value = "Corin's Chronicle";
  notesTitle.dispatchEvent(new ui.win.Event("input"));

  const notesEditorNode = ui.doc.querySelector("#codex-notes-editor .cm-editor")!;
  const notesView = EditorView.findFromDOM(notesEditorNode)!;
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "Freeform lore about Corin." } });
  assert.equal(ui.doc.querySelector("#codex-notes-status")!.textContent, "Unsaved");

  // Ctrl+S saves ONLY Codex notes, never hidden Write!
  ui.doc.dispatchEvent(new ui.win.KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
  await tick();
  assert.equal(notesSaves.length, 1);
  assert.equal(writeSaves.length, 0);
  assert.equal(ui.doc.querySelector("#codex-notes-status")!.textContent, "Saved");
  // Entity label stays "Corin Hale" (never synced with document title).
  assert.equal(ui.doc.querySelector("#codex-detail-title")!.textContent, "Corin Hale");
  assert.match(ui.doc.querySelector("#codex-detail-meta")!.textContent!, /Corin's Chronicle/);

  // Inspect shared document disclosure on ENT_SHARED.
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_SHARED}"]`)!.click();
  await tick();
  assert.match(ui.doc.querySelector(".codex-notes-shared")!.textContent!, /Shared document, also linked to 1 other entity/);

  // Inspect legacy scene with mention on ENT_SCENE: read mode renders .entity-mention.
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_SCENE}"]`)!.click();
  await tick();
  assert.equal(ui.doc.querySelectorAll("#codex-notes-prose .entity-mention").length, 1);
  // Enter edit mode, edit inside mention -> D1 drop notice appears.
  ui.doc.querySelector<HTMLButtonElement>("#codex-edit-notes")!.click();
  await tick();
  const sceneNotesView = EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!;
  sceneNotesView.dispatch({ changes: { from: 2, to: 4, insert: "XX" } });
  const dropNotice = ui.doc.querySelector<HTMLElement>(".codex-notes-drop-notice")!;
  assert.equal(dropNotice.hidden, false);
  assert.match(dropNotice.textContent!, /1 entity link was removed/);

  // Discard edit via Done -> guard -> Discard -> returns cleanly to read mode, then switch back to Write.
  ui.doc.querySelector<HTMLButtonElement>("#codex-notes-done")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLDialogElement>("#guard")!.open, true);
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();

  ui.doc.querySelector<HTMLButtonElement>("#mode-write")!.click();
  await tick();
  // Unrelated dirty Write draft survived untouched!
  assert.equal(writeView.state.doc.toString(), "Draft: Opening line.");
  assert.equal(ui.doc.querySelector("#save-status")!.textContent, "Unsaved");
  ui.close();
});

test("KA3-A: exclusive PageId authority, clean handoff + failed reload safety, and staged dual-draft close/open guards", async () => {
  const ENT_A = "55555555-5555-4555-8555-555555555571";
  const ENT_B = "55555555-5555-4555-8555-555555555572";
  const PAGE_A = "66666666-6666-4666-8666-666666666611";
  const PAGE_B = "66666666-6666-4666-8666-666666666612";

  const pages = new Map([
    [PAGE_A, { id: PAGE_A, title: "Alpha Doc", body: "Alpha body.", revision: 0, mentions: [] }],
    [PAGE_B, { id: PAGE_B, title: "Beta Doc", body: "Beta body.", revision: 0, mentions: [] }],
  ]);
  const entities = [
    { id: ENT_A, label: "Alpha", typeId: null, typeLabel: null, pageId: PAGE_A, primaryPageTitle: "Alpha Doc" },
    { id: ENT_B, label: "Beta", typeId: null, typeLabel: null, pageId: PAGE_B, primaryPageTitle: "Beta Doc" },
  ];

  let failNextReadPage = false;
  let failNextOpenUniverse = false;
  const closeCalls: string[] = [];

  const ui = setup(async (cmd, args) => {
    if (cmd === "open_universe") {
      if (failNextOpenUniverse) throw { kind: "read_failed" };
      return undefined;
    }
    if (cmd === "page_index") return [...pages.values()].map(p => ({ id: p.id, title: p.title }));
    if (cmd === "read_page") {
      if (failNextReadPage) {
        failNextReadPage = false;
        throw { kind: "busy" };
      }
      return { ...pages.get(String(args!.pageId))! };
    }
    if (cmd === "codex_index") return { types: [], entities: entities.map(e => ({ ...e })) };
    if (cmd === "entity_context") {
      const e = entities.find(x => x.id === String(args!.entityId))!;
      return { entity: { id: e.id, label: e.label }, typeLabel: null, outgoingGroups: [], incomingGroups: [], archivedOutgoingGroups: [], archivedIncomingGroups: [] };
    }
    if (cmd === "read_entity_notes") {
      const e = entities.find(x => x.id === String(args!.entityId))!;
      const p = pages.get(e.pageId)!;
      return { entityId: e.id, pageId: p.id, linkedEntityCount: 1, sharedWith: [], page: { ...p }, tooLarge: false };
    }
    if (cmd === "cancel_close" || cmd === "close_window") {
      closeCalls.push(cmd);
      return undefined;
    }
    return undefined;
  });

  ui.open("auth.sqlite");
  await tick();
  // Write opens Alpha Doc (PAGE_A) cleanly.
  assert.ok(ui.doc.querySelector("#page-body .cm-editor"));

  // Switch to Codex -> open ENT_A -> click Edit notes -> releases clean Write editor!
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_A}"]`)!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-edit-notes")!.click();
  await tick();
  // Write's live CodeMirror editor was actually destroyed!
  assert.equal(ui.doc.querySelector("#page-body .cm-editor"), null);

  // Return to Write while reload fails -> Write stays read-only with Retry button, NEVER stale editing!
  failNextReadPage = true;
  ui.doc.querySelector<HTMLButtonElement>("#mode-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#page-body .cm-editor"), null);
  const retryBtn = ui.doc.querySelector<HTMLButtonElement>("#write-retry-reload")!;
  assert.ok(retryBtn);

  // Retry reload succeeds -> Write editor restored.
  retryBtn.click();
  await tick();
  const writeView = EditorView.findFromDOM(ui.doc.querySelector("#page-body .cm-editor")!)!;
  assert.equal(writeView.state.doc.toString(), "Alpha body.");

  // Now make Write dirty on PAGE_A -> switch to Codex -> ENT_A blocks Edit notes and offers Switch to Write!
  writeView.dispatch({ changes: { from: 0, to: 0, insert: "Dirty " } });
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_A}"]`)!.click();
  await tick();
  assert.equal(ui.doc.querySelector("#codex-edit-notes"), null);
  assert.ok(ui.doc.querySelector("#codex-notes-switch-write"));

  // Select ENT_B (PAGE_B) -> edit notes and make Codex notes dirty too (dual dirty drafts!).
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_B}"]`)!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-edit-notes")!.click();
  await tick();
  const betaView = EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!;
  betaView.dispatch({ changes: { from: 0, to: 0, insert: "Unsaved note " } });

  // Staged dual-draft close guard: choose Discard on Codex notes, then Cancel at Write guard -> BOTH drafts survive!
  ui.controller.requestClose("close-tok-1");
  await tick();
  assert.match(ui.doc.querySelector("#guard-message")!.textContent!, /Beta Doc/);
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  assert.match(ui.doc.querySelector("#guard-message")!.textContent!, /Alpha Doc/);
  ui.doc.querySelector<HTMLButtonElement>("#continue")!.click();
  await tick();
  assert.deepEqual(closeCalls, ["cancel_close"]);
  // Codex notes draft was NOT prematurely destroyed!
  assert.equal(
    EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!.state.doc.toString(),
    "Unsaved note Beta body.",
  );
  assert.equal(writeView.state.doc.toString(), "Dirty Alpha body.");

  // Staged dual-draft universe switch: Discard both, then open_universe fails -> BOTH drafts survive!
  failNextOpenUniverse = true;
  ui.open("broken.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  assert.equal(
    EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!.state.doc.toString(),
    "Unsaved note Beta body.",
  );
  assert.equal(writeView.state.doc.toString(), "Dirty Alpha body.");
  ui.close();
});

test("KA3-A: ambiguous Start notes reconciliation unlocks on finalized absence and locks on integrity anomaly", async () => {
  const ENT_R = "55555555-5555-4555-8555-555555555581";
  const entities = [
    { id: ENT_R, label: "Sable", typeId: null, typeLabel: null, pageId: null as string | null, primaryPageTitle: null as string | null },
  ];
  let reconcileMode: "absent" | "anomaly" = "absent";
  let lastCreatedReq: { operationId: string; pageId: string } | null = null;

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") return [];
    if (cmd === "codex_index") return { types: [], entities: entities.map(e => ({ ...e })) };
    if (cmd === "entity_context") {
      return { entity: { id: ENT_R, label: "Sable" }, typeLabel: null, outgoingGroups: [], incomingGroups: [], archivedOutgoingGroups: [], archivedIncomingGroups: [] };
    }
    if (cmd === "read_entity_notes") {
      return { entityId: ENT_R, pageId: null, linkedEntityCount: 0, sharedWith: [], page: null, tooLarge: false };
    }
    if (cmd === "create_entity_notes") {
      const req = args!.request as { operationId: string; pageId: string };
      lastCreatedReq = req;
      throw { kind: "io" }; // Ambiguous failure -> must lock and require Verify write.
    }
    if (cmd === "reconcile_entity_notes_create") {
      const req = args!.request as { operationId: string; pageId: string };
      if (reconcileMode === "absent") {
        return { operationId: req.operationId, finalized: true, entityExists: true, entityPageId: null, page: null };
      }
      // Partial orphan page anomaly!
      return {
        operationId: req.operationId,
        finalized: true,
        entityExists: true,
        entityPageId: null,
        page: { id: req.pageId, revision: 0, bodyIsEmpty: true, mentionCount: 0, titleIfInitial: "Sable" },
      };
    }
    return undefined;
  });

  ui.open("reconcile-notes.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_R}"]`)!.click();
  await tick();

  // Ambiguous Start notes locks KA1/KA2/KA3 creation and reveals Verify write.
  ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!.click();
  await tick();
  assert.ok(lastCreatedReq);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!.disabled, true);
  const verifyBtn = ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!;
  assert.equal(verifyBtn.hidden, false);

  // Finalized absence unlocks creation cleanly.
  verifyBtn.click();
  await tick();
  assert.equal(verifyBtn.hidden, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!.disabled, false);
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /was not created/);

  // Second ambiguous attempt -> orphan page anomaly keeps session writes permanently locked.
  reconcileMode = "anomaly";
  ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!.click();
  await tick();
  verifyBtn.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.disabled, true);
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!.disabled, true);
  assert.match(ui.doc.querySelector("#codex-entry-status")!.textContent!, /Integrity anomaly/);
  ui.close();
});

test("KA3-A review regressions: New entity preserves dirty notes draft and failed Open in Write preserves staged discard", async () => {
  const ENT_A = "55555555-5555-4555-8555-555555555591";
  const PAGE_A = "66666666-6666-4666-8666-666666666691";
  const PAGE_W = "66666666-6666-4666-8666-666666666690";

  const entities = [
    { id: ENT_A, label: "Kestrel", typeId: null, typeLabel: null, pageId: PAGE_A, primaryPageTitle: "Kestrel Notes" },
  ];
  let failReadPageA = false;

  const ui = setup(async (cmd, args) => {
    if (cmd === "page_index") {
      return [
        { id: PAGE_W, title: "A First Scene" },
        { id: PAGE_A, title: "Kestrel Notes" },
      ];
    }
    if (cmd === "read_page") {
      const pid = String(args!.pageId);
      if (pid === PAGE_A && failReadPageA) throw { kind: "busy" };
      return { id: pid, title: pid === PAGE_W ? "A First Scene" : "Kestrel Notes", body: "Initial.", revision: 0, mentions: [] };
    }
    if (cmd === "codex_index") return { types: [], entities: entities.map(e => ({ ...e })) };
    if (cmd === "create_entity") {
      const created = { id: String(args!.entityId), label: String(args!.label), typeId: null, typeLabel: null, pageId: null, primaryPageTitle: null };
      entities.push(created);
      return created;
    }
    if (cmd === "entity_context") {
      const e = entities.find(x => x.id === String(args!.entityId))!;
      return { entity: { id: e.id, label: e.label }, typeLabel: null, outgoingGroups: [], incomingGroups: [], archivedOutgoingGroups: [], archivedIncomingGroups: [] };
    }
    if (cmd === "read_entity_notes") {
      const e = entities.find(x => x.id === String(args!.entityId))!;
      return {
        entityId: e.id,
        pageId: e.pageId,
        linkedEntityCount: e.pageId ? 1 : 0,
        sharedWith: [],
        page: e.pageId ? { id: e.pageId, title: "Kestrel Notes", body: "Initial.", revision: 0, mentions: [] } : null,
        tooLarge: false,
      };
    }
    return undefined;
  });

  ui.open("rev-reg.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_A}"]`)!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-edit-notes")!.click();
  await tick();
  const notesView = EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!;
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "Unsaved lore. " } });

  // Creating a new entity while notes are dirty must NOT switch selection or destroy the dirty notes draft.
  ui.doc.querySelector<HTMLButtonElement>("#codex-new-entity")!.click();
  ui.doc.querySelector<HTMLInputElement>("#codex-entity-label-input")!.value = "New Harbor";
  ui.doc.querySelector<HTMLFormElement>("#codex-entity-form")!.dispatchEvent(new ui.win.Event("submit", { cancelable: true }));
  await tick();
  assert.equal(
    EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!.state.doc.toString(),
    "Unsaved lore. Initial.",
  );
  assert.equal(entities.length, 2);

  // Open in Write -> Discard -> target read_page fails -> Codex notes draft remains intact and user stays in Codex!
  failReadPageA = true;
  ui.doc.querySelector<HTMLButtonElement>("#codex-notes-open-write")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLDialogElement>("#guard")!.open, true);
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLElement>("#codex-workspace")!.hidden, false);
  assert.equal(
    EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!.state.doc.toString(),
    "Unsaved lore. Initial.",
  );
  ui.close();
});

test("KA3-A P2 regressions: external transitions freeze notes, Open in Write transfers exclusively, failed close preserves drafts, and pending notes universe-switch discloses reset", async () => {
  const ENT_A = "55555555-5555-4555-8555-5555555555a1";
  const ENT_B = "55555555-5555-4555-8555-5555555555a2";
  const PAGE_A = "66666666-6666-4666-8666-6666666666a1";
  const PAGE_W = "66666666-6666-4666-8666-6666666666a0";

  const entities = [
    { id: ENT_A, label: "Lira", typeId: null, typeLabel: null, pageId: PAGE_A, primaryPageTitle: "Lira Notes" },
    { id: ENT_B, label: "Orin", typeId: null, typeLabel: null, pageId: null as string | null, primaryPageTitle: null as string | null },
  ];

  let delayedReadPage: ReturnType<typeof deferred<unknown>> | null = null;
  let delayedOpenUniverse: ReturnType<typeof deferred<unknown>> | null = null;
  let rejectCloseWindow = false;
  let failStartNotes = false;

  const ui = setup(async (cmd, args) => {
    if (cmd === "open_universe") {
      if (delayedOpenUniverse) return delayedOpenUniverse.promise;
      return undefined;
    }
    if (cmd === "page_index") {
      return [
        { id: PAGE_W, title: "A Opening" },
        { id: PAGE_A, title: "Lira Notes" },
      ];
    }
    if (cmd === "read_page") {
      const pid = String(args!.pageId);
      if (pid === PAGE_A && delayedReadPage) return delayedReadPage.promise;
      return { id: pid, title: pid === PAGE_W ? "A Opening" : "Lira Notes", body: "Base body.", revision: 0, mentions: [] };
    }
    if (cmd === "codex_index") return { types: [], entities: entities.map(e => ({ ...e })) };
    if (cmd === "entity_context") {
      const e = entities.find(x => x.id === String(args!.entityId))!;
      return { entity: { id: e.id, label: e.label }, typeLabel: null, outgoingGroups: [], incomingGroups: [], archivedOutgoingGroups: [], archivedIncomingGroups: [] };
    }
    if (cmd === "read_entity_notes") {
      const e = entities.find(x => x.id === String(args!.entityId))!;
      return {
        entityId: e.id,
        pageId: e.pageId,
        linkedEntityCount: e.pageId ? 1 : 0,
        sharedWith: [],
        page: e.pageId ? { id: e.pageId, title: "Lira Notes", body: "Base body.", revision: 0, mentions: [] } : null,
        tooLarge: false,
      };
    }
    if (cmd === "create_entity_notes") {
      if (failStartNotes) throw { kind: "io" };
      const req = args!.request as { entityId: string; pageId: string; title: string };
      return { entityId: req.entityId, page: { id: req.pageId, title: req.title, body: "", revision: 0, mentions: [] } };
    }
    if (cmd === "close_window") {
      if (rejectCloseWindow) throw { kind: "state_unavailable" };
      return undefined;
    }
    if (cmd === "cancel_close") return undefined;
    return undefined;
  });

  ui.open("p2.sqlite");
  await tick();
  const writeView = EditorView.findFromDOM(ui.doc.querySelector("#page-body .cm-editor")!)!;
  writeView.dispatch({ changes: { from: 0, to: 0, insert: "Write draft. " } });

  // Switch to Codex, edit ENT_A notes, make dirty.
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_A}"]`)!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-edit-notes")!.click();
  await tick();
  const notesView = EditorView.findFromDOM(ui.doc.querySelector("#codex-notes-editor .cm-editor")!)!;
  const notesTitle = ui.doc.querySelector<HTMLInputElement>("#codex-notes-title-input")!;
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "Notes draft. " } });

  // 1. P2 freeze during external transition + delayed IPC:
  // Start Open in Write -> Discard notes -> Discard Write -> pause on delayed read_page!
  delayedReadPage = deferred();
  let codexEditorExistedWhenWriteMounted: boolean | null = null;
  const pageBody = ui.doc.querySelector("#page-body")!;
  const observer = new ui.win.MutationObserver(() => {
    if (pageBody.querySelector(".cm-editor") && codexEditorExistedWhenWriteMounted === null) {
      codexEditorExistedWhenWriteMounted = ui.doc.querySelector("#codex-notes-editor .cm-editor") !== null;
    }
  });
  observer.observe(pageBody, { childList: true, subtree: true });

  ui.doc.querySelector<HTMLButtonElement>("#codex-notes-open-write")!.click();
  await tick();
  // While #guard is open for Codex notes, editing notes is frozen!
  assert.equal(notesTitle.readOnly, true);
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "BLOCKED " } });
  assert.equal(notesView.state.doc.toString(), "Notes draft. Base body.");
  notesTitle.value = "Blocked Title";
  notesTitle.dispatchEvent(new ui.win.Event("input"));
  assert.equal(notesTitle.value, "Lira Notes");

  // Authorize discard on Codex notes -> Write guard opens -> notes STILL frozen!
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  assert.equal(notesTitle.readOnly, true);
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "BLOCKED2 " } });
  assert.equal(notesView.state.doc.toString(), "Notes draft. Base body.");

  // Authorize discard on Write -> now waiting on delayedReadPage!
  // Neither draft has been destroyed yet, and notes remain frozen.
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  assert.ok(ui.doc.querySelector("#codex-notes-editor .cm-editor"));
  assert.equal(notesTitle.readOnly, true);
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "BLOCKED3 " } });
  assert.equal(notesView.state.doc.toString(), "Notes draft. Base body.");

  // Reject delayedReadPage -> transition aborts, BOTH drafts preserved, and normal editing is restored!
  delayedReadPage.reject({ kind: "busy" });
  delayedReadPage = null;
  await tick();
  assert.equal(notesTitle.readOnly, false);
  assert.equal(notesView.state.doc.toString(), "Notes draft. Base body.");
  assert.equal(writeView.state.doc.toString(), "Write draft. Base body.");
  notesView.dispatch({ changes: { from: 0, to: 0, insert: "Resumed. " } });
  assert.equal(notesView.state.doc.toString(), "Resumed. Notes draft. Base body.");

  // 2. P2 failed native close preserves staged discards:
  rejectCloseWindow = true;
  ui.controller.requestClose("close-fail-tok");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  // close_window rejected -> window is still alive and BOTH drafts survive, editable again!
  assert.equal(notesView.state.doc.toString(), "Resumed. Notes draft. Base body.");
  assert.equal(writeView.state.doc.toString(), "Write draft. Base body.");
  assert.equal(notesTitle.readOnly, false);

  // 3. P2 exclusive PageId transfer during successful Open in Write:
  delayedReadPage = deferred();
  codexEditorExistedWhenWriteMounted = null;
  ui.doc.querySelector<HTMLButtonElement>("#codex-notes-open-write")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#discard")!.click();
  await tick();
  delayedReadPage.resolve({ id: PAGE_A, title: "Lira Notes", body: "Base body.", revision: 0, mentions: [] });
  delayedReadPage = null;
  await tick();
  observer.disconnect();
  // Codex notes editor was ALREADY destroyed before Write's new EditorView mounted!
  assert.equal(codexEditorExistedWhenWriteMounted, false);
  assert.equal(ui.doc.querySelector("#codex-notes-editor .cm-editor"), null);
  assert.ok(ui.doc.querySelector("#page-body .cm-editor"));

  // 4. Universe switching with pending KA3 notes creation discloses loss of verification state:
  ui.doc.querySelector<HTMLButtonElement>("#mode-codex")!.click();
  await tick();
  ui.doc.querySelector<HTMLButtonElement>(`.codex-entity-item[data-entity-id="${ENT_B}"]`)!.click();
  await tick();
  failStartNotes = true;
  ui.doc.querySelector<HTMLButtonElement>("#codex-start-notes")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.hidden, false);

  // Submit universe switch -> confirmation dialog discloses loss of session verification.
  delayedOpenUniverse = deferred();
  ui.open("second-p2.sqlite");
  await tick();
  const closeDialog = ui.doc.querySelector<HTMLDialogElement>("#codex-close-guard")!;
  assert.equal(closeDialog.open, true);
  assert.match(ui.doc.querySelector("#codex-close-guard-text")!.textContent!, /Switching universes ends verification/);

  // Cancel -> pendingNotesCreate remains intact!
  ui.doc.querySelector<HTMLButtonElement>("#codex-close-stay")!.click();
  await tick();
  assert.equal(ui.doc.querySelector<HTMLButtonElement>("#codex-verify-write")!.hidden, false);

  // Confirm switch -> opens new universe and discloses cleared verification state in status!
  ui.open("second-p2.sqlite");
  await tick();
  ui.doc.querySelector<HTMLButtonElement>("#codex-close-leave")!.click();
  await tick();
  delayedOpenUniverse.resolve(undefined);
  delayedOpenUniverse = null;
  await tick();
  assert.match(ui.doc.querySelector("#codex-status")!.textContent!, /Unverified Codex write state from the previous session was cleared/);
  ui.close();
});
