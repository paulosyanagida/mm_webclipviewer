//! Conflict resolution API (Slice 5B spec §2). Resolutions are deliberate user actions
//! over rows in `sync_conflicts`; none of them ever weaken the no-data-loss guarantees:
//!
//! - `field_conflict` — `keep_local` advances the field baseline to the *freshest*
//!   remote value (re-fetched, never the display-truncated witness) and re-enqueues the
//!   item so the next push converges upstream to the local truth; `accept_remote`
//!   applies the fresh remote field value into the local primary stores (catalog,
//!   state.db, companion files, index) and converges the baseline without touching the
//!   outbox.
//! - `remote_deleted` — `keep_local_unlink` detaches the item from sync scope with its
//!   local bytes untouched; `reupload_local` detaches and enqueues a fresh upsert so the
//!   next cycle recreates the bookmark upstream; `trash_local` moves the item to the
//!   local logical trash (`trashed_by = 'Raindrop 同期'`) — files, quotes and notes are
//!   preserved inside the trash exactly as for user-initiated trashing.
//! - `note_truncated` — `retry_after_edit`/`dismiss` re-enqueue the note iff the body now
//!   fits the 10,000-character contract (still-oversized bodies are a hard error — never
//!   an automatic truncation); `keep_local_only` simply dissolves the conflict row while
//!   the local `_note.md` remains byte-identical.
//!
//! Network access happens only for `field_conflict` re-fetch; every other path is pure
//! local state work. Tokens never enter any persisted structure here.

use crate::raindrop::client::RaindropClient;
use crate::raindrop::merge::{SyncBaseSnapshot, SyncField};
use crate::raindrop::sync_engine::SyncCycle;
use crate::raindrop::token::SecretToken;
use crate::raindrop::types::RAINDROP_NOTE_MAX_CHARS;
use crate::state::StateStore;
use crate::sync_store;
use crate::workspace::LibraryWorkspace;
use crate::{CoreError, CoreResult};

/// Parses the wire-level resolution string. Unknown or kind-mismatched resolutions are
/// hard input errors — silently accepting them would hide UI contract bugs.
fn parse_resolution(kind: &str, resolution: &str) -> CoreResult<()> {
    let valid: &[&str] = match kind {
        "field_conflict" => &["keep_local", "accept_remote"],
        "remote_deleted" => &["keep_local_unlink", "reupload_local", "trash_local"],
        "note_truncated" => &["retry_after_edit", "dismiss", "keep_local_only"],
        other => {
            return Err(CoreError::InvalidInput(format!(
                "unknown conflict kind: {other}"
            )));
        }
    };
    if valid.contains(&resolution) {
        Ok(())
    } else {
        Err(CoreError::InvalidInput(format!(
            "resolution '{resolution}' is not valid for conflict kind '{kind}'"
        )))
    }
}

fn field_from_name(name: &str) -> CoreResult<SyncField> {
    match name {
        "title" => Ok(SyncField::Title),
        "url" => Ok(SyncField::Url),
        "collection" => Ok(SyncField::Collection),
        "tags" => Ok(SyncField::Tags),
        "fav" => Ok(SyncField::Fav),
        "note" => Ok(SyncField::Note),
        "trashed" => Ok(SyncField::Trashed),
        "highlights" => Ok(SyncField::Highlights),
        other => Err(CoreError::InvalidInput(format!(
            "unknown conflict field: {other}"
        ))),
    }
}

fn read_base(state: &StateStore, item_id: &str) -> CoreResult<Option<SyncBaseSnapshot>> {
    let linkage = state.get_item_sync_linkage(item_id)?;
    let Some((_, base_json)) = linkage else {
        return Ok(None);
    };
    match base_json {
        Some(json) => serde_json::from_str(&json)
            .map(Some)
            .map_err(|e| CoreError::InvalidInput(format!("corrupt sync base: {e}"))),
        None => Ok(None),
    }
}

fn write_base(state: &mut StateStore, item_id: &str, base: &SyncBaseSnapshot) -> CoreResult<()> {
    let json = serde_json::to_string(base).map_err(|e| CoreError::InvalidInput(e.to_string()))?;
    state.with_transaction(|tx| sync_store::set_item_sync_base_conn(tx, item_id, &json))
}

fn apply_field_to_base(base: &mut SyncBaseSnapshot, field: SyncField, remote: &SyncBaseSnapshot) {
    match field {
        SyncField::Title => base.title = remote.title.clone(),
        SyncField::Url => base.url = remote.url.clone(),
        SyncField::Collection => base.collection_raindrop_id = remote.collection_raindrop_id,
        SyncField::Tags => base.tags = remote.tags.clone(),
        SyncField::Fav => base.fav = remote.fav,
        SyncField::Note => base.note = remote.note.clone(),
        SyncField::Trashed => base.trashed = remote.trashed,
        SyncField::Highlights => base.highlights = remote.highlights.clone(),
    }
}

/// Resolves one conflict row. Returns after the row is deleted — any failure leaves the
/// row in place so the user can retry without state corruption.
pub fn resolve_sync_conflict(
    ws: &mut LibraryWorkspace,
    client: &RaindropClient,
    token: &SecretToken,
    conflict_id: &str,
    resolution: &str,
    now_iso: &str,
) -> CoreResult<()> {
    let row = ws
        .state()
        .list_sync_conflicts()?
        .into_iter()
        .find(|r| r.id == conflict_id)
        .ok_or_else(|| CoreError::NotFound(format!("sync conflict {conflict_id}")))?;
    parse_resolution(&row.kind, resolution)?;

    match row.kind.as_str() {
        "field_conflict" => resolve_field_conflict(ws, client, token, &row, resolution, now_iso),
        "remote_deleted" => resolve_remote_deleted(ws, &row, resolution, now_iso),
        "note_truncated" => resolve_note_truncated(ws, &row, resolution, now_iso),
        other => Err(CoreError::InvalidInput(format!(
            "unknown conflict kind: {other}"
        ))),
    }
}

fn resolve_field_conflict(
    ws: &mut LibraryWorkspace,
    client: &RaindropClient,
    token: &SecretToken,
    row: &crate::sync_store::SyncConflictRow,
    resolution: &str,
    now_iso: &str,
) -> CoreResult<()> {
    let item_id = row
        .item_id
        .clone()
        .ok_or_else(|| CoreError::InvalidInput("field conflict lacks item id".into()))?;
    let rid = row
        .raindrop_id
        .ok_or_else(|| CoreError::InvalidInput("field conflict lacks raindrop id".into()))?;
    let field_name = row
        .field_name
        .clone()
        .ok_or_else(|| CoreError::InvalidInput("field conflict lacks field name".into()))?;
    let field = field_from_name(&field_name)?;

    // always re-fetch — witnesses in the row are display-grade and possibly stale
    let bookmark = client
        .get_raindrop(token, rid)
        .map_err(|e| CoreError::InvalidInput(format!("remote re-fetch failed: {e}")))?;
    let remote = crate::raindrop::sync_engine::snapshot_from_remote(&bookmark);

    let mut base = read_base(ws.state(), &item_id)?.unwrap_or_else(|| remote.clone());
    apply_field_to_base(&mut base, field, &remote);

    match resolution {
        "keep_local" => {
            write_base(ws.state_mut(), &item_id, &base)?;
            ws.state_mut().with_transaction(|tx| {
                sync_store::enqueue_item_outbox_tx(
                    tx,
                    &item_id,
                    sync_store::OutboxOp::Upsert,
                    now_iso,
                )
                .map(|_| ())
            })?;
        }
        "accept_remote" => {
            // delegate the per-field write to the cycle machinery — identical writes to
            // what a clean pull adoption would perform, companions and index included
            let mut cycle = SyncCycle::new(
                client,
                token,
                now_iso,
                crate::raindrop::sync_engine::SyncRunOptions::default(),
            );
            cycle.apply_single_remote_field(ws, &item_id, &bookmark, &remote, field)?;
            write_base(ws.state_mut(), &item_id, &base)?;
        }
        other => {
            return Err(CoreError::InvalidInput(format!(
                "unsupported resolution: {other}"
            )));
        }
    }
    ws.state_mut().delete_sync_conflict(&row.id)?;
    Ok(())
}

fn resolve_remote_deleted(
    ws: &mut LibraryWorkspace,
    row: &crate::sync_store::SyncConflictRow,
    resolution: &str,
    now_iso: &str,
) -> CoreResult<()> {
    let item_id = row
        .item_id
        .clone()
        .ok_or_else(|| CoreError::InvalidInput("remote_deleted conflict lacks item id".into()))?;

    match resolution {
        "keep_local_unlink" => {
            ws.state_mut()
                .with_transaction(|tx| sync_store::unlink_item_remote_conn(tx, &item_id))?;
        }
        "reupload_local" => {
            ws.state_mut().with_transaction(|tx| {
                sync_store::unlink_item_remote_conn(tx, &item_id)?;
                sync_store::enqueue_item_outbox_tx(
                    tx,
                    &item_id,
                    sync_store::OutboxOp::Upsert,
                    now_iso,
                )
                .map(|_| ())
            })?;
        }
        "trash_local" => {
            // logical trash ONLY — files/notes/quotes survive inside the trash exactly as
            // they do for user-initiated trashing; the remote is already gone so there is
            // nothing to push, hence no outbox entry.
            ws.state_mut().with_transaction(|tx| {
                tx.execute(
                    "UPDATE items SET trashed_at = COALESCE(trashed_at, ?2), trashed_by = 'Raindrop 同期' WHERE id = ?1",
                    rusqlite::params![item_id, now_iso],
                )?;
                sync_store::unlink_item_remote_conn(tx, &item_id)
            })?;
        }
        other => {
            return Err(CoreError::InvalidInput(format!(
                "unsupported resolution: {other}"
            )));
        }
    }
    ws.state_mut().delete_sync_conflict(&row.id)?;
    Ok(())
}

fn resolve_note_truncated(
    ws: &mut LibraryWorkspace,
    row: &crate::sync_store::SyncConflictRow,
    resolution: &str,
    now_iso: &str,
) -> CoreResult<()> {
    let item_id = row
        .item_id
        .clone()
        .ok_or_else(|| CoreError::InvalidInput("note_truncated conflict lacks item id".into()))?;

    match resolution {
        "retry_after_edit" | "dismiss" => {
            let body = crate::raindrop::sync_engine::read_note_body_for_item(ws, &item_id)?;
            let chars = body.chars().count();
            if chars > RAINDROP_NOTE_MAX_CHARS {
                return Err(CoreError::InvalidInput(format!(
                    "note body is still {chars} characters — edit it to at most {RAINDROP_NOTE_MAX_CHARS} before retrying (automatic truncation is never performed)"
                )));
            }
            ws.state_mut().with_transaction(|tx| {
                sync_store::enqueue_note_outbox_tx(tx, &item_id, now_iso).map(|_| ())
            })?;
        }
        "keep_local_only" => {
            // nothing to do — the conflict row deletion below is the entire resolution;
            // the local _note.md stays byte-identical and simply never syncs upstream.
        }
        other => {
            return Err(CoreError::InvalidInput(format!(
                "unsupported resolution: {other}"
            )));
        }
    }
    ws.state_mut().delete_sync_conflict(&row.id)?;
    Ok(())
}
