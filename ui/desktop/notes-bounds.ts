import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { decideEditing } from "../src/adapter.ts";
import { mentionField } from "../src/mention-history.ts";
import type { Mention } from "../src/mentions.ts";

export const MAX_NOTES_TITLE_BYTES = 1_024;
export const MAX_NOTES_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_NOTES_MENTIONS = 2_000;
export const MAX_NOTES_WIRE_BYTES = 3 * 1024 * 1024;
export const MAX_NOTES_PAGE_WIRE_BYTES = MAX_NOTES_WIRE_BYTES - 65_536;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function jsonStringWireBytes(text: string): number {
  const bytes = utf8Encoder.encode(text);
  let total = 2;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (
      b === 0x22 ||
      b === 0x5c ||
      b === 0x08 ||
      b === 0x09 ||
      b === 0x0a ||
      b === 0x0c ||
      b === 0x0d
    ) {
      total += 2;
    } else if (b < 0x20) {
      total += 6;
    } else {
      total += 1;
    }
  }
  return total;
}

export function pageContentWireBytes(opts: {
  id: string;
  title: string;
  body: string;
  revision: number | null;
  mentions: readonly Mention[];
}): number {
  const revBytes = opts.revision === null ? 4 : String(opts.revision).length;
  let mentionsBytes = 2;
  for (let i = 0; i < opts.mentions.length; i++) {
    if (i > 0) mentionsBytes += 1;
    const m = opts.mentions[i]!;
    mentionsBytes +=
      45 +
      jsonStringWireBytes(m.id) +
      jsonStringWireBytes(m.entityId) +
      String(m.startUtf16).length +
      String(m.endUtf16).length;
  }
  return (
    48 +
    jsonStringWireBytes(opts.id) +
    jsonStringWireBytes(opts.title) +
    jsonStringWireBytes(opts.body) +
    revBytes +
    mentionsBytes
  );
}

/**
 * Derives the initial document title for a newly created notes page from
 * `entityLabel` without mutating or normalizing accepted bytes. Falls back to
 * `"Notes"` when `entityLabel` violates single-line editability or the 1,024
 * UTF-8 byte notes title bound.
 */
export function deriveInitialNotesTitle(entityLabel: string): string {
  if (
    entityLabel.includes("\n") ||
    utf8ByteLength(entityLabel) > MAX_NOTES_TITLE_BYTES ||
    !decideEditing(entityLabel, 0).editable
  ) {
    return "Notes";
  }
  return entityLabel;
}

export function checkNotesSaveBounds(opts: {
  pageId: string;
  title: string;
  body: string;
  nextRevision: number;
  mentions: readonly Mention[];
}): { ok: true } | { ok: false; message: string } {
  if (opts.title.includes("\n")) {
    return {
      ok: false,
      message: "Document title must stay on a single line. Your draft is preserved.",
    };
  }
  if (utf8ByteLength(opts.title) > MAX_NOTES_TITLE_BYTES) {
    return {
      ok: false,
      message: `Document title exceeds the ${MAX_NOTES_TITLE_BYTES}-byte inline notes limit. Shorten the title to save here.`,
    };
  }
  if (utf8ByteLength(opts.body) > MAX_NOTES_BODY_BYTES) {
    return {
      ok: false,
      message: "Notes exceed the 2 MiB inline size limit. Shorten the text to save in Codex, or open in Write.",
    };
  }
  if (opts.mentions.length > MAX_NOTES_MENTIONS) {
    return {
      ok: false,
      message: `Notes exceed the ${MAX_NOTES_MENTIONS}-mention inline limit. Your draft is preserved.`,
    };
  }
  const wire = pageContentWireBytes({
    id: opts.pageId,
    title: opts.title,
    body: opts.body,
    revision: opts.nextRevision,
    mentions: opts.mentions,
  });
  if (wire > MAX_NOTES_PAGE_WIRE_BYTES) {
    return {
      ok: false,
      message: "Notes exceed the inline wire size limit after JSON escaping. Shorten the text to save in Codex.",
    };
  }
  return { ok: true };
}

/**
 * Renders read-only prose with dotted mention underlines without using
 * innerHTML or mutating exact text.
 */
export function renderProseWithMentions(
  container: HTMLElement,
  body: string,
  mentions: readonly Mention[],
): void {
  container.replaceChildren();
  if (!body.length) {
    const empty = document.createElement("p");
    empty.className = "codex-notes-empty-body";
    empty.textContent = "This document has no prose yet.";
    container.append(empty);
    return;
  }
  const ordered = [...mentions].sort(
    (a, b) => a.startUtf16 - b.startUtf16 || a.endUtf16 - b.endUtf16,
  );
  let cursor = 0;
  for (const mention of ordered) {
    if (
      mention.startUtf16 < cursor ||
      mention.endUtf16 > body.length ||
      mention.startUtf16 >= mention.endUtf16
    ) {
      continue;
    }
    if (mention.startUtf16 > cursor) {
      container.append(document.createTextNode(body.slice(cursor, mention.startUtf16)));
    }
    const span = document.createElement("span");
    span.className = "entity-mention";
    span.dataset.mentionId = mention.id;
    span.dataset.entityId = mention.entityId;
    span.textContent = body.slice(mention.startUtf16, mention.endUtf16);
    container.append(span);
    cursor = mention.endUtf16;
  }
  if (cursor < body.length) {
    container.append(document.createTextNode(body.slice(cursor)));
  }
}

export function mentionDecorationExtension(): Extension {
  return EditorView.decorations.from(mentionField, mentions => {
    const builder = new RangeSetBuilder<Decoration>();
    for (const mention of mentions) {
      builder.add(
        mention.startUtf16,
        mention.endUtf16,
        Decoration.mark({ class: "entity-mention" }),
      );
    }
    return builder.finish();
  });
}
