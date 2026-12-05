use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use narrative_universe::{
    import_new_json, Entity, EntityId, Error, Mention, MentionEdit, MentionId, NotesPageData, Page,
    PageEdit, PageId, PageRevision, Store, UniverseId, ValidationReason, MAX_NOTES_BODY_BYTES,
    MAX_NOTES_MENTIONS, MAX_NOTES_TITLE_BYTES,
};

static COUNTER: AtomicU64 = AtomicU64::new(1);

fn temp_db(name: &str) -> PathBuf {
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut path = std::env::temp_dir();
    path.push(format!(
        "narrative-universe-notes-{name}-{}-{seq}.sqlite",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);
    path
}

fn fixture_bytes(name: &str) -> Vec<u8> {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push(name);
    std::fs::read(&path).expect("read fixture")
}

#[test]
fn create_entity_page_commits_atomically_and_survives_reopen() {
    let path = temp_db("atomic-reopen");
    let universe = UniverseId::parse("10000000-0000-4000-8000-000000000001").unwrap();
    let entity_id = EntityId::parse("10000000-0000-4000-8000-000000000011").unwrap();
    let page_id = PageId::parse("10000000-0000-4000-8000-000000000021").unwrap();

    {
        let mut store = Store::create(&path, universe).unwrap();
        store
            .create_entity(Entity {
                id: entity_id.clone(),
                label: "Mara Vey".to_string(),
                type_id: None,
                page_id: None,
            })
            .unwrap();

        let created = store
            .create_entity_page(
                &entity_id,
                Page {
                    id: page_id.clone(),
                    title: "Mara Vey".to_string(),
                    body: String::new(),
                },
            )
            .unwrap();
        assert_eq!(created.id, page_id);
        assert_eq!(created.title, "Mara Vey");
        assert_eq!(created.body.body, "");
        assert_eq!(created.revision, PageRevision::ZERO);
        assert!(created.body.mentions.is_empty());

        let edited = store
            .save_page_edits(
                &page_id,
                PageRevision::ZERO,
                &[
                    PageEdit::SetTitle {
                        title: "Notes on Mara — áéíóú 📚".to_string(),
                    },
                    PageEdit::Mention(MentionEdit::ReplaceText {
                        start_utf16: 0,
                        end_utf16: 0,
                        inserted_text: "Freeform lore with Unicode ñ and 📚.".to_string(),
                    }),
                ],
            )
            .unwrap();
        assert_eq!(edited.revision, PageRevision::new(1).unwrap());
    }

    let reopened = Store::open(&path).unwrap();
    let index = reopened.codex_index().unwrap();
    assert_eq!(index.entities.len(), 1);
    assert_eq!(index.entities[0].id, entity_id);
    assert_eq!(index.entities[0].label, "Mara Vey");
    assert_eq!(index.entities[0].page_id, Some(page_id.clone()));
    assert_eq!(
        index.entities[0].primary_page_title.as_deref(),
        Some("Notes on Mara — áéíóú 📚")
    );

    let notes = reopened.entity_page_notes(&entity_id).unwrap();
    assert_eq!(notes.page_id, Some(page_id));
    assert_eq!(notes.linked_entity_count, 1);
    assert!(notes.shared_with.is_empty());
    match notes.page {
        NotesPageData::Loaded(doc) => {
            assert_eq!(doc.title, "Notes on Mara — áéíóú 📚");
            assert_eq!(doc.body.body, "Freeform lore with Unicode ñ and 📚.");
            assert_eq!(doc.revision, PageRevision::new(1).unwrap());
        }
        other => panic!("expected loaded notes, got {other:?}"),
    }

    let _ = std::fs::remove_file(&path);
}

#[test]
fn create_entity_page_rolls_back_on_precondition_and_conflict_failures() {
    let path = temp_db("rollback");
    let universe = UniverseId::parse("10000000-0000-4000-8000-000000000002").unwrap();
    let entity_id = EntityId::parse("10000000-0000-4000-8000-000000000012").unwrap();
    let missing_entity = EntityId::parse("10000000-0000-4000-8000-000000000099").unwrap();
    let existing_page = PageId::parse("10000000-0000-4000-8000-000000000022").unwrap();
    let fresh_page = PageId::parse("10000000-0000-4000-8000-000000000023").unwrap();
    let second_page = PageId::parse("10000000-0000-4000-8000-000000000024").unwrap();

    let mut store = Store::create(&path, universe).unwrap();
    store
        .create_page(Page {
            id: existing_page.clone(),
            title: "Existing".to_string(),
            body: "Already here".to_string(),
        })
        .unwrap();
    store
        .create_entity(Entity {
            id: entity_id.clone(),
            label: "Corin".to_string(),
            type_id: None,
            page_id: None,
        })
        .unwrap();

    // Missing entity -> NotFound, no orphan page created.
    let err = store
        .create_entity_page(
            &missing_entity,
            Page {
                id: fresh_page.clone(),
                title: "Orphan?".to_string(),
                body: String::new(),
            },
        )
        .unwrap_err();
    assert!(matches!(
        err,
        Error::Validation {
            reason: ValidationReason::NotFound,
            ..
        }
    ));
    assert_eq!(store.counts().unwrap().pages, 1);

    // Duplicate page ID -> DuplicateId, entity stays unlinked.
    let err = store
        .create_entity_page(
            &entity_id,
            Page {
                id: existing_page.clone(),
                title: "Collision".to_string(),
                body: String::new(),
            },
        )
        .unwrap_err();
    assert!(matches!(
        err,
        Error::Validation {
            reason: ValidationReason::DuplicateId,
            ..
        }
    ));
    assert_eq!(store.entity(&entity_id).unwrap().page_id, None);
    assert_eq!(store.counts().unwrap().pages, 1);

    // Attach fresh_page successfully.
    store
        .create_entity_page(
            &entity_id,
            Page {
                id: fresh_page.clone(),
                title: "Corin".to_string(),
                body: String::new(),
            },
        )
        .unwrap();
    assert_eq!(store.counts().unwrap().pages, 2);

    // Existing association -> EntityAlreadyHasPage, no second orphan page inserted.
    let err = store
        .create_entity_page(
            &entity_id,
            Page {
                id: second_page.clone(),
                title: "Competing".to_string(),
                body: String::new(),
            },
        )
        .unwrap_err();
    assert!(matches!(
        err,
        Error::Validation {
            reason: ValidationReason::EntityAlreadyHasPage,
            ..
        }
    ));
    assert_eq!(store.counts().unwrap().pages, 2);
    assert_eq!(store.entity(&entity_id).unwrap().page_id, Some(fresh_page));

    let _ = std::fs::remove_file(&path);
}

#[test]
fn legacy_shared_and_scene_fixtures_preserve_semantics_and_mentions() {
    let shared_path = temp_db("shared-atlas");
    let (mut shared_store, _) =
        import_new_json(&shared_path, &fixture_bytes("connect-smoke.json")).unwrap();
    let valdoria_a = EntityId::parse("00000000-0000-4000-8000-000000000014").unwrap();
    let valdoria_b = EntityId::parse("00000000-0000-4000-8000-000000000016").unwrap();
    let atlas_page = PageId::parse("00000000-0000-4000-8000-000000000003").unwrap();

    let notes_a = shared_store.entity_page_notes(&valdoria_a).unwrap();
    assert_eq!(notes_a.page_id, Some(atlas_page.clone()));
    assert_eq!(notes_a.linked_entity_count, 2);
    assert_eq!(notes_a.shared_with.len(), 1);
    assert_eq!(notes_a.shared_with[0].id, valdoria_b);
    assert_eq!(notes_a.shared_with[0].label, "Valdoria");

    // Editing shared page is observed identically through both entities.
    shared_store
        .save_page_edits(
            &atlas_page,
            PageRevision::ZERO,
            &[PageEdit::Mention(MentionEdit::ReplaceText {
                start_utf16: 0,
                end_utf16: 0,
                inserted_text: "Updated ".to_string(),
            })],
        )
        .unwrap();
    let notes_b = shared_store.entity_page_notes(&valdoria_b).unwrap();
    match notes_b.page {
        NotesPageData::Loaded(doc) => {
            assert_eq!(doc.body.body, "Updated Synthetic reference page.");
            assert_eq!(doc.revision, PageRevision::new(1).unwrap());
        }
        other => panic!("expected loaded shared page, got {other:?}"),
    }
    drop(shared_store);
    let _ = std::fs::remove_file(&shared_path);

    let scene_path = temp_db("scene-mentions");
    let (mut scene_store, _) =
        import_new_json(&scene_path, &fixture_bytes("reveal-facts.json")).unwrap();
    let mara_id = EntityId::parse("00000000-0000-4000-8000-000000000011").unwrap();
    let ford_page = PageId::parse("00000000-0000-4000-8000-000000000001").unwrap();

    let mara_notes = scene_store.entity_page_notes(&mara_id).unwrap();
    assert_eq!(mara_notes.page_id, Some(ford_page.clone()));
    assert_eq!(mara_notes.linked_entity_count, 1);
    let loaded = match mara_notes.page {
        NotesPageData::Loaded(doc) => doc,
        other => panic!("expected loaded scene page, got {other:?}"),
    };
    assert_eq!(loaded.title, "Night at the ford");
    assert_eq!(loaded.body.mentions.len(), 2);

    // Appending prose after existing mentions preserves both mentions verbatim.
    let end = loaded.body.body.encode_utf16().count() as u32;
    scene_store
        .save_page_edits(
            &ford_page,
            loaded.revision,
            &[PageEdit::Mention(MentionEdit::ReplaceText {
                start_utf16: end,
                end_utf16: end,
                inserted_text: " Rain fell at dusk.".to_string(),
            })],
        )
        .unwrap();
    drop(scene_store);

    let reopened = Store::open(&scene_path).unwrap();
    let after = reopened.entity_page_notes(&mara_id).unwrap();
    match after.page {
        NotesPageData::Loaded(doc) => {
            assert_eq!(doc.body.mentions, loaded.body.mentions);
            assert!(doc.body.body.ends_with(" Rain fell at dusk."));
        }
        other => panic!("expected loaded scene after reopen, got {other:?}"),
    }
    let _ = std::fs::remove_file(&scene_path);
}

#[test]
fn bounded_notes_read_and_probe_handle_oversized_pages_without_truncation() {
    let path = temp_db("oversized");
    let universe = UniverseId::parse("10000000-0000-4000-8000-000000000003").unwrap();
    let entity_body = EntityId::parse("10000000-0000-4000-8000-000000000013").unwrap();
    let entity_title = EntityId::parse("10000000-0000-4000-8000-000000000014").unwrap();
    let entity_mentions = EntityId::parse("10000000-0000-4000-8000-000000000015").unwrap();
    let huge_body_page = PageId::parse("10000000-0000-4000-8000-000000000031").unwrap();
    let huge_title_page = PageId::parse("10000000-0000-4000-8000-000000000032").unwrap();
    let huge_mentions_page = PageId::parse("10000000-0000-4000-8000-000000000033").unwrap();

    let mut store = Store::create(&path, universe).unwrap();
    store
        .create_page(Page {
            id: huge_body_page.clone(),
            title: "Huge body".to_string(),
            body: "a".repeat(MAX_NOTES_BODY_BYTES + 1),
        })
        .unwrap();
    store
        .create_page(Page {
            id: huge_title_page.clone(),
            title: "t".repeat(MAX_NOTES_TITLE_BYTES + 1),
            body: "short".to_string(),
        })
        .unwrap();
    store
        .create_page(Page {
            id: huge_mentions_page.clone(),
            title: "Many mentions".to_string(),
            body: "x ".repeat(MAX_NOTES_MENTIONS + 1),
        })
        .unwrap();
    store
        .create_entity(Entity {
            id: entity_body.clone(),
            label: "Huge Body Entity".to_string(),
            type_id: None,
            page_id: Some(huge_body_page.clone()),
        })
        .unwrap();
    store
        .create_entity(Entity {
            id: entity_title.clone(),
            label: "Huge Title Entity".to_string(),
            type_id: None,
            page_id: Some(huge_title_page.clone()),
        })
        .unwrap();
    store
        .create_entity(Entity {
            id: entity_mentions.clone(),
            label: "Huge Mentions Entity".to_string(),
            type_id: None,
            page_id: Some(huge_mentions_page.clone()),
        })
        .unwrap();

    // Add MAX_NOTES_MENTIONS + 1 mentions to huge_mentions_page.
    let mention_edits: Vec<PageEdit> = (0..=MAX_NOTES_MENTIONS)
        .map(|i| {
            let start = (i * 2) as u32;
            let raw_id = format!("20000000-0000-4000-8000-{:012x}", i + 1);
            PageEdit::Mention(MentionEdit::Link {
                mention: Mention {
                    id: MentionId::parse(&raw_id).unwrap(),
                    entity_id: entity_mentions.clone(),
                    start_utf16: start,
                    end_utf16: start + 1,
                },
            })
        })
        .collect();
    store
        .save_page_edits(&huge_mentions_page, PageRevision::ZERO, &mention_edits)
        .unwrap();

    assert_eq!(
        store.entity_page_notes(&entity_body).unwrap().page,
        NotesPageData::TooLarge
    );
    assert_eq!(
        store.entity_page_notes(&entity_title).unwrap().page,
        NotesPageData::TooLarge
    );
    assert_eq!(
        store.entity_page_notes(&entity_mentions).unwrap().page,
        NotesPageData::TooLarge
    );

    // Bounded probe succeeds cleanly even on oversized pages.
    let probe_body = store
        .probe_entity_page(&entity_body, &huge_body_page)
        .unwrap();
    assert!(probe_body.entity_exists);
    assert_eq!(probe_body.entity_page_id, Some(huge_body_page));
    let page_probe = probe_body.page.unwrap();
    assert_eq!(page_probe.revision, PageRevision::ZERO);
    assert!(!page_probe.body_is_empty);
    assert_eq!(page_probe.mention_count, 0);
    assert_eq!(page_probe.title_if_initial.as_deref(), Some("Huge body"));

    let probe_mentions = store
        .probe_entity_page(&entity_mentions, &huge_mentions_page)
        .unwrap();
    let mentions_page_probe = probe_mentions.page.unwrap();
    assert_eq!(mentions_page_probe.revision, PageRevision::new(1).unwrap());
    assert_eq!(mentions_page_probe.mention_count, MAX_NOTES_MENTIONS + 1);
    // Modified page (revision > 0) does not materialize title_if_initial.
    assert_eq!(mentions_page_probe.title_if_initial, None);

    let _ = std::fs::remove_file(&path);
}

#[test]
fn create_entity_page_rejects_orphan_mentions_and_notes_reads_fail_closed_on_corruption() {
    let path = temp_db("corruption");
    let universe = UniverseId::parse("10000000-0000-4000-8000-000000000004").unwrap();
    let entity_id = EntityId::parse("10000000-0000-4000-8000-000000000016").unwrap();
    let orphan_page = PageId::parse("10000000-0000-4000-8000-000000000034").unwrap();
    let corrupt_entity = EntityId::parse("10000000-0000-4000-8000-000000000017").unwrap();
    let dangling_page = "10000000-0000-4000-8000-000000000098";

    let mut store = Store::create(&path, universe).unwrap();
    store
        .create_entity(Entity {
            id: entity_id.clone(),
            label: "Orphan target".to_string(),
            type_id: None,
            page_id: None,
        })
        .unwrap();
    store
        .create_entity(Entity {
            id: corrupt_entity.clone(),
            label: "Corrupt link".to_string(),
            type_id: None,
            page_id: None,
        })
        .unwrap();
    drop(store);

    // Inject an orphan mention and a dangling entity.page_id with foreign keys disabled.
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        conn.execute(
            "INSERT INTO mentions (id, page_id, entity_id, start_utf16, end_utf16) VALUES (?1, ?2, ?3, 0, 1)",
            rusqlite::params![
                "20000000-0000-4000-8000-000000000999",
                orphan_page.as_str(),
                entity_id.as_str()
            ],
        )
        .unwrap();
        conn.execute(
            "UPDATE entities SET page_id = ?1 WHERE id = ?2",
            rusqlite::params![dangling_page, corrupt_entity.as_str()],
        )
        .unwrap();
    }

    let mut reopened = Store::open(&path).unwrap();
    // Orphan mentions prevent page creation and leave entity unlinked.
    let err = reopened
        .create_entity_page(
            &entity_id,
            Page {
                id: orphan_page.clone(),
                title: "Blocked".to_string(),
                body: String::new(),
            },
        )
        .unwrap_err();
    assert!(matches!(err, Error::Storage { .. }));
    assert_eq!(reopened.entity(&entity_id).unwrap().page_id, None);
    assert_eq!(reopened.counts().unwrap().pages, 0);

    // Dangling entity.page_id fails closed without echoing raw stored strings.
    let err = reopened.entity_page_notes(&corrupt_entity).unwrap_err();
    assert!(matches!(err, Error::Storage { .. }));
    assert!(!err.to_string().contains(dangling_page));

    let _ = std::fs::remove_file(&path);
}
