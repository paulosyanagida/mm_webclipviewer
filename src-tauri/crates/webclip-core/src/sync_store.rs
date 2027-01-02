//! Persistent sync outbox / conflicts / history store (REQ-SYNC-04, 03-raindrop-sync-spec.md §5).
//!
//! Design contract:
//! - Local user-intent mutations record into `sync_outbox` inside the SAME SQLite
//!   transaction as the `state.db` mutation itself — a crash can never leave the two
//!   disagreeing (03-raindrop-sync-spec.md §5.1).
//! - Content-authority projections (`project_catalog` — ingest, 30k seeds, patch and
//!   workspace imports) never write here; only user-intent mutation paths do.
//! - `file://` local-only items, empty-URL items, and the `unsorted` system collection
//!   are excluded at the enqueue boundary.
//! - Repeated changes to the same entity coalesce into one row via a deterministic
//!   transition table, so push ordering never inverts and redundant requests collapse.
//! - Marker deletion maps to `purge` (permanent removal of the highlight — markers have
//!   no trash semantics); note saves are `note`/`upsert` entries re-read at push time.
//! - Nothing in this module ever sees, stores, or logs token material (ADR-04).

use rusqlite::{Connection, Transaction, params};
use serde::{Deserialize, Serialize};

use crate::raindrop::rate_limit::{OUTBOX_RETRY_MAX_SECS, days_in_month, outbox_backoff_secs};
use crate::state::StateStore;
use crate::{CoreError, CoreResult};

/// Entity categories accepted by the DDL `entity_type` CHECK constraint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutboxEntityType {
    Collection,
    Item,
    Marker,
    Note,
}

impl OutboxEntityType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Collection => "collection",
            Self::Item => "item",
            Self::Marker => "marker",
            Self::Note => "note",
        }
    }

    fn parse(raw: &str) -> CoreResult<Self> {
        match raw {
            "collection" => Ok(Self::Collection),
            "item" => Ok(Self::Item),
            "marker" => Ok(Self::Marker),
            "note" => Ok(Self::Note),
            other => Err(CoreError::InvalidInput(format!(
                "unknown outbox entity type {other}"
            ))),
        }
    }
}

/// Operations accepted by the DDL `op` CHECK constraint. For markers — which have no
/// trash lifecycle — deletion is expressed as `purge` (permanent removal); `trash` and
/// `restore` are item-only semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutboxOp {
    Upsert,
    Trash,
    Restore,
    Purge,
}

impl OutboxOp {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Upsert => "upsert",
            Self::Trash => "trash",
            Self::Restore => "restore",
            Self::Purge => "purge",
        }
    }

    fn parse(raw: &str) -> CoreResult<Self> {
        match raw {
            "upsert" => Ok(Self::Upsert),
            "trash" => Ok(Self::Trash),
            "restore" => Ok(Self::Restore),
            "purge" => Ok(Self::Purge),
            other => Err(CoreError::InvalidInput(format!(
                "unknown outbox op {other}"
            ))),
        }
    }
}

/// Deterministic coalescing transition table for repeated changes to one entity.
///
/// Rationale per row (push re-reads current state at send time, so the merged op only
/// needs to capture the *kind* of remote reconciliation required):
/// - `purge` always dominates: the entity ceases to exist locally and the remote copy
///   must be destroyed regardless of what came before.
/// - `trash → restore` collapses to `upsert`: the trash was never pushed, so the remote
///   never entered Trash — a plain upsert converges fields without a restore round-trip.
/// - `upsert → restore` stays `upsert` for the same reason (no pushed trash exists).
/// - `trash → upsert` stays `trash`: the item is still trashed locally; field edits do
///   not change the required remote operation.
pub fn merge_outbox_ops(existing: OutboxOp, incoming: OutboxOp) -> OutboxOp {
    use OutboxOp::{Purge, Restore, Trash, Upsert};
    match (existing, incoming) {
        (_, Purge) => Purge,
        (Purge, _) => Purge,
        (Upsert, Upsert) => Upsert,
        (Upsert, Trash) => Trash,
        (Upsert, Restore) => Upsert,
        (Trash, Upsert) | (Trash, Trash) => Trash,
        (Trash, Restore) => Upsert,
        (Restore, Upsert) | (Restore, Restore) => Restore,
        (Restore, Trash) => Trash,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxEntry {
    pub id: i64,
    pub entity_type: OutboxEntityType,
    pub entity_id: String,
    pub op: OutboxOp,
    pub payload_json: String,
    pub attempts: u32,
    pub next_retry_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewOutboxEntry {
    pub entity_type: OutboxEntityType,
    pub entity_id: String,
    pub op: OutboxOp,
    pub payload_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncConflictRow {
    pub id: String,
    pub item_id: Option<String>,
    pub raindrop_id: Option<i64>,
    pub kind: String,
    pub field_name: Option<String>,
    pub local_value: Option<String>,
    pub remote_value: Option<String>,
    pub local_updated_at: Option<String>,
    pub remote_updated_at: Option<String>,
    pub created_at: String,
}

/// `(id, parent_id, raindrop_id, name)` collection linkage row.
pub type CollectionLinkageRow = (String, Option<String>, Option<i64>, String);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncHistoryRow {
    pub id: i64,
    pub ran_at: String,
    pub status: String,
    pub summary: String,
}

// ---------------------------------------------------------------------------
// transaction-composable enqueue primitives
// ---------------------------------------------------------------------------

/// Enqueues (or coalesces into) the pending row for `(entity_type, entity_id)` inside
/// an existing transaction. Retry bookkeeping of an existing row is preserved — a new
/// local change must not reset backoff timing and invite request hammering.
pub fn enqueue_outbox_tx(
    tx: &Transaction<'_>,
    entry: &NewOutboxEntry,
    _now_iso: &str,
) -> CoreResult<()> {
    let existing: Option<(i64, String)> = tx
        .query_row(
            "SELECT id, op FROM sync_outbox WHERE entity_type = ?1 AND entity_id = ?2 ORDER BY id LIMIT 1",
            params![entry.entity_type.as_str(), entry.entity_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((id, existing_op_raw)) = existing {
        let existing_op = OutboxOp::parse(&existing_op_raw)?;
        let merged = merge_outbox_ops(existing_op, entry.op);
        tx.execute(
            "UPDATE sync_outbox SET op = ?2, payload_json = ?3 WHERE id = ?1",
            params![id, merged.as_str(), entry.payload_json],
        )?;
    } else {
        // canonical UTC ISO-8601 (`...T...Z`) like every other table: the caller's
        // timestamp passes through when present, otherwise SQLite's own clock in
        // strftime form — never `datetime('now')`'s space-separated variant.
        let explicit: Option<&str> = if _now_iso.is_empty() {
            None
        } else {
            Some(_now_iso)
        };
        tx.execute(
            "INSERT INTO sync_outbox (entity_type, entity_id, op, payload_json, attempts, next_retry_at, last_error, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, NULL, NULL, COALESCE(?5, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))",
            params![
                entry.entity_type.as_str(),
                entry.entity_id,
                entry.op.as_str(),
                entry.payload_json,
                explicit,
            ],
        )?;
    }
    Ok(())
}

use rusqlite::OptionalExtension;

/// True when the URL belongs to the syncable population: anything except `file://`
/// local-only items and empty URLs (03-raindrop-sync-spec.md §3).
fn url_is_syncable(url: &str) -> bool {
    let trimmed = url.trim();
    // ASCII case-insensitive scheme check: `FILE://` is as local-only as `file://`,
    // and bare `file:` relative forms are excluded alike.
    !trimmed.is_empty() && !trimmed.to_ascii_lowercase().starts_with("file:")
}

struct ItemSyncSnapshot {
    raindrop_id: Option<i64>,
    title: String,
    url: String,
    collection_id: String,
    fav: bool,
    tags: Vec<String>,
    trashed: bool,
}

fn read_item_snapshot_conn(
    conn: &Connection,
    item_id: &str,
) -> CoreResult<Option<ItemSyncSnapshot>> {
    type ItemIdentityRow = (Option<i64>, String, String, String, i64, Option<String>);
    let row: Option<ItemIdentityRow> = conn
        .query_row(
            "SELECT raindrop_id, title, url, collection_id, fav, trashed_at FROM items WHERE id = ?1",
            params![item_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some((raindrop_id, title, url, collection_id, fav, trashed_at)) = row else {
        return Ok(None);
    };
    let mut tags = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT tag_name FROM item_tags WHERE item_id = ?1 ORDER BY tag_name",
        )?;
        let rows = stmt.query_map(params![item_id], |row| row.get::<_, String>(0))?;
        for tag in rows {
            tags.push(tag?);
        }
    }
    Ok(Some(ItemSyncSnapshot {
        raindrop_id,
        title,
        url,
        collection_id,
        fav: fav == 1,
        tags,
        trashed: trashed_at.is_some(),
    }))
}

fn item_payload_json(snapshot: &ItemSyncSnapshot) -> String {
    serde_json::json!({
        "raindropId": snapshot.raindrop_id,
        "title": snapshot.title,
        "url": snapshot.url,
        "collectionId": snapshot.collection_id,
        "fav": snapshot.fav,
        "tags": snapshot.tags,
        "trashed": snapshot.trashed,
    })
    .to_string()
}

/// Enqueues an item-scoped op with a fresh snapshot payload, inside an existing
/// transaction. Returns `Ok(false)` — skipping silently — for `file://` items,
/// empty-URL items, and ids that do not exist (e.g. already purged rows, where the
/// caller passes an explicit snapshot payload instead).
pub fn enqueue_item_outbox_tx(
    tx: &Transaction<'_>,
    item_id: &str,
    op: OutboxOp,
    now_iso: &str,
) -> CoreResult<bool> {
    let Some(snapshot) = read_item_snapshot_conn(tx, item_id)? else {
        return Ok(false);
    };
    if !url_is_syncable(&snapshot.url) {
        return Ok(false);
    }
    enqueue_outbox_tx(
        tx,
        &NewOutboxEntry {
            entity_type: OutboxEntityType::Item,
            entity_id: item_id.to_string(),
            op,
            payload_json: item_payload_json(&snapshot),
        },
        now_iso,
    )?;
    Ok(true)
}

/// Enqueues a purge op for an item whose row no longer exists, using a caller-captured
/// snapshot. Still excluded when the item was `file://`-local.
pub fn enqueue_item_purge_tx(
    tx: &Transaction<'_>,
    item_id: &str,
    raindrop_id: Option<i64>,
    url: &str,
    now_iso: &str,
) -> CoreResult<bool> {
    if !url_is_syncable(url) {
        return Ok(false);
    }
    let payload = serde_json::json!({
        "raindropId": raindrop_id,
        "url": url,
    })
    .to_string();
    enqueue_outbox_tx(
        tx,
        &NewOutboxEntry {
            entity_type: OutboxEntityType::Item,
            entity_id: item_id.to_string(),
            op: OutboxOp::Purge,
            payload_json: payload,
        },
        now_iso,
    )?;
    Ok(true)
}

/// Enqueues a collection upsert. The `unsorted` system collection is structurally
/// syncable as Raindrop `-1` but is never itself created/renamed/deleted — callers
/// must not enqueue it, and this boundary enforces that defensively.
pub fn enqueue_collection_outbox_tx(
    tx: &Transaction<'_>,
    collection_id: &str,
    op: OutboxOp,
    now_iso: &str,
) -> CoreResult<bool> {
    if collection_id == crate::state::UNSORTED_COLLECTION_ID {
        return Ok(false);
    }
    let row: Option<(Option<i64>, String, Option<String>)> = tx
        .query_row(
            "SELECT raindrop_id, name, parent_id FROM collections WHERE id = ?1",
            params![collection_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let payload = match row {
        Some((raindrop_id, name, parent_id)) => serde_json::json!({
            "raindropId": raindrop_id,
            "name": name,
            "parentId": parent_id,
        })
        .to_string(),
        None => serde_json::json!({ "raindropId": null }).to_string(),
    };
    enqueue_outbox_tx(
        tx,
        &NewOutboxEntry {
            entity_type: OutboxEntityType::Collection,
            entity_id: collection_id.to_string(),
            op,
            payload_json: payload,
        },
        now_iso,
    )?;
    Ok(true)
}

/// Enqueues a marker upsert. The payload carries the owning item context so push can
/// resolve the remote bookmark even when the highlight itself has no remote id yet.
pub fn enqueue_marker_outbox_tx(
    tx: &Transaction<'_>,
    marker_id: &str,
    op: OutboxOp,
    now_iso: &str,
) -> CoreResult<bool> {
    let row: Option<(String, Option<String>, String, String, String)> = tx
        .query_row(
            "SELECT item_id, raindrop_highlight_id, color, quote, note FROM markers WHERE id = ?1",
            params![marker_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?;
    let Some((item_id, raindrop_highlight_id, color, quote, note)) = row else {
        return Ok(false);
    };
    // markers of file:// items are local-only, same boundary as the item itself
    let item_url: Option<String> = tx
        .query_row(
            "SELECT url FROM items WHERE id = ?1",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    if !item_url.as_deref().is_some_and(url_is_syncable) {
        return Ok(false);
    }
    let payload = serde_json::json!({
        "itemId": item_id,
        "raindropHighlightId": raindrop_highlight_id,
        "color": color,
        "quote": quote,
        "note": note,
    })
    .to_string();
    enqueue_outbox_tx(
        tx,
        &NewOutboxEntry {
            entity_type: OutboxEntityType::Marker,
            entity_id: marker_id.to_string(),
            op,
            payload_json: payload,
        },
        now_iso,
    )?;
    Ok(true)
}

/// Enqueues a marker deletion (`purge` — permanent removal). The deletion-time payload
/// must be supplied by the caller because the row is already gone.
pub fn enqueue_marker_purge_tx(
    tx: &Transaction<'_>,
    marker_id: &str,
    item_id: &str,
    item_url: &str,
    raindrop_highlight_id: Option<&str>,
    now_iso: &str,
) -> CoreResult<bool> {
    if !url_is_syncable(item_url) {
        return Ok(false);
    }
    let payload = serde_json::json!({
        "itemId": item_id,
        "raindropHighlightId": raindrop_highlight_id,
    })
    .to_string();
    enqueue_outbox_tx(
        tx,
        &NewOutboxEntry {
            entity_type: OutboxEntityType::Marker,
            entity_id: marker_id.to_string(),
            op: OutboxOp::Purge,
            payload_json: payload,
        },
        now_iso,
    )?;
    Ok(true)
}

/// Enqueues a note upsert for an item. The note body itself is deliberately NOT copied
/// into the payload — push re-reads the companion `_note.md` at send time so edits are
/// never lost to a stale snapshot.
pub fn enqueue_note_outbox_tx(
    tx: &Transaction<'_>,
    item_id: &str,
    now_iso: &str,
) -> CoreResult<bool> {
    let item_url: Option<String> = tx
        .query_row(
            "SELECT url FROM items WHERE id = ?1",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    if !item_url.as_deref().is_some_and(url_is_syncable) {
        return Ok(false);
    }
    let payload = serde_json::json!({ "itemId": item_id }).to_string();
    enqueue_outbox_tx(
        tx,
        &NewOutboxEntry {
            entity_type: OutboxEntityType::Note,
            entity_id: item_id.to_string(),
            op: OutboxOp::Upsert,
            payload_json: payload,
        },
        now_iso,
    )?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// ISO-8601 arithmetic for retry scheduling (UTC `Z` form used across state.db)
// ---------------------------------------------------------------------------

/// Adds `secs` to a `YYYY-MM-DDTHH:MM:SSZ` timestamp. Returns `None` for inputs outside
/// the canonical shape rather than silently producing garbage retry instants.
pub fn iso8601_add_secs(iso: &str, secs: u64) -> Option<String> {
    let bytes = iso.as_bytes();
    if bytes.len() != 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'Z'
    {
        return None;
    }
    let year: u64 = iso[0..4].parse().ok()?;
    let month: u64 = iso[5..7].parse().ok()?;
    let day: u64 = iso[8..10].parse().ok()?;
    let hour: u64 = iso[11..13].parse().ok()?;
    let minute: u64 = iso[14..16].parse().ok()?;
    let second: u64 = iso[17..19].parse().ok()?;
    // Strict civil validation — pre-epoch years underflow the u64 subtraction in
    // days-from-civil, impossible dates must never normalize silently, and a poisoned
    // input must degrade to None rather than panic the retry scheduler forever.
    if year < 1970
        || day == 0
        || day > days_in_month(year, month)?
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    // days-from-civil (Howard Hinnant)
    let y = if month <= 2 { year - 1 } else { year } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (i64::try_from(month).ok()? + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::try_from(day).ok()? - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    // checked throughout: `secs` is caller-controlled (a clamped-but-still-large retry
    // hint) and must never overflow-wrap into a timestamp in the past.
    let unix = u64::try_from(days)
        .ok()?
        .checked_mul(86_400)?
        .checked_add(hour.checked_mul(3_600)?)?
        .checked_add(minute.checked_mul(60)?)?
        .checked_add(second)?
        .checked_add(secs)?;
    // civil-from-days (inverse transform)
    let unix = i64::try_from(unix).ok()?;
    let z = unix / 86_400 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let out_year = if m <= 2 { y + 1 } else { y };
    let secs_of_day = unix % 86_400;
    Some(format!(
        "{out_year:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60
    ))
}

// ---------------------------------------------------------------------------
// engine-internal conn-level writers (Slice 5B) — echo-free by construction:
// none of these touch sync_outbox; only user-mutation wiring does.
// ---------------------------------------------------------------------------

pub fn set_item_raindrop_linkage_conn(
    conn: &Connection,
    item_id: &str,
    raindrop_id: Option<i64>,
    sync_base_json: Option<&str>,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET raindrop_id = ?2, sync_base_json = ?3 WHERE id = ?1",
        params![item_id, raindrop_id, sync_base_json],
    )?;
    Ok(())
}

/// Writes the upstream highlight identity onto a local marker row — echo-free: never
/// enqueues anything. Matching is the caller's concern (content-key pairing after a
/// successful push response).
pub fn set_marker_raindrop_highlight_id_conn(
    conn: &Connection,
    marker_id: &str,
    raindrop_highlight_id: Option<&str>,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE markers SET raindrop_highlight_id = ?2 WHERE id = ?1",
        params![marker_id, raindrop_highlight_id],
    )?;
    Ok(())
}

/// Detaches an item from its upstream identity WITHOUT touching the outbox — the
/// `remote_deleted` resolution primitive. The local entity (files, companions, rows)
/// is never modified here.
pub fn unlink_item_remote_conn(conn: &Connection, item_id: &str) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET raindrop_id = NULL, sync_base_json = NULL WHERE id = ?1",
        params![item_id],
    )?;
    Ok(())
}

pub fn set_item_sync_base_conn(
    conn: &Connection,
    item_id: &str,
    sync_base_json: &str,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET sync_base_json = ?2 WHERE id = ?1",
        params![item_id, sync_base_json],
    )?;
    Ok(())
}

pub fn set_collection_raindrop_id_conn(
    conn: &Connection,
    collection_id: &str,
    raindrop_id: Option<i64>,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE collections SET raindrop_id = ?2 WHERE id = ?1",
        params![collection_id, raindrop_id],
    )?;
    Ok(())
}

pub fn set_marker_remote_id_conn(
    conn: &Connection,
    marker_id: &str,
    raindrop_highlight_id: Option<&str>,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE markers SET raindrop_highlight_id = ?2 WHERE id = ?1",
        params![marker_id, raindrop_highlight_id],
    )?;
    Ok(())
}

pub fn read_item_sync_base_conn(conn: &Connection, item_id: &str) -> CoreResult<Option<String>> {
    // outer Option = item existence, inner = the nullable column — flattened because the
    // engine only cares about the snapshot value itself.
    let row: Option<Option<String>> = conn
        .query_row(
            "SELECT sync_base_json FROM items WHERE id = ?1",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(row.flatten())
}

// ---------------------------------------------------------------------------
// StateStore API surface
// ---------------------------------------------------------------------------

impl StateStore {
    /// Runs `f` inside a single SQLite transaction, committing only when it succeeds.
    /// This is the composition primitive that lets workspace mutation paths record
    /// entity changes and outbox entries atomically (REQ-SYNC-04).
    pub fn with_transaction<T>(
        &mut self,
        f: impl FnOnce(&Transaction<'_>) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let tx = self.connection_mut().transaction()?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Standalone enqueue for tests and engine-level replay. Mutation paths should
    /// prefer the `_tx` composables inside their own transaction.
    pub fn enqueue_outbox(&mut self, entry: &NewOutboxEntry, now_iso: &str) -> CoreResult<()> {
        self.with_transaction(|tx| enqueue_outbox_tx(tx, entry, now_iso))
    }

    fn outbox_row_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxEntry> {
        Ok(OutboxEntry {
            id: row.get(0)?,
            entity_type: OutboxEntityType::parse(&row.get::<_, String>(1)?)
                .map_err(|err| rusqlite::Error::InvalidParameterName(err.to_string()))?,
            entity_id: row.get(2)?,
            op: OutboxOp::parse(&row.get::<_, String>(3)?)
                .map_err(|err| rusqlite::Error::InvalidParameterName(err.to_string()))?,
            payload_json: row.get(4)?,
            attempts: u32::try_from(row.get::<_, i64>(5)?).unwrap_or(0),
            next_retry_at: row.get(6)?,
            last_error: row.get(7)?,
            created_at: row.get(8)?,
        })
    }

    /// Entries due for processing: never-retried rows plus rows whose backoff instant
    /// has passed, in insertion order (push ordering guarantee).
    pub fn list_due_outbox(&self, now_iso: &str, limit: u32) -> CoreResult<Vec<OutboxEntry>> {
        let conn = self.connection();
        let mut stmt = conn.prepare_cached(
            "SELECT id, entity_type, entity_id, op, payload_json, attempts, next_retry_at, last_error, created_at
             FROM sync_outbox
             WHERE next_retry_at IS NULL OR next_retry_at <= ?1
             ORDER BY id
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![now_iso, i64::from(limit)], Self::outbox_row_from)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Reads one entry regardless of due state — engine bookkeeping helper.
    pub fn outbox_entry(&self, id: i64) -> CoreResult<Option<OutboxEntry>> {
        Ok(self
            .connection()
            .query_row(
                "SELECT id, entity_type, entity_id, op, payload_json, attempts, next_retry_at, last_error, created_at
                 FROM sync_outbox WHERE id = ?1",
                params![id],
                Self::outbox_row_from,
            )
            .optional()?)
    }

    /// Successful push: the entry leaves the outbox entirely (03-raindrop-sync-spec.md §5.3).
    pub fn mark_outbox_succeeded(&mut self, id: i64) -> CoreResult<()> {
        self.connection()
            .execute("DELETE FROM sync_outbox WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Retryable failure: increments `attempts`, records the error text, and schedules
    /// the next retry with deterministic capped exponential backoff. `error` must never
    /// contain token material — callers pass classified error text only (client errors
    /// are already structurally token-free).
    /// Records a failed delivery attempt. `retry_after_secs` carries the server's own
    /// pacing demand (429 `Retry-After` / rate-reset): it acts as a FLOOR under the
    /// local exponential ladder — never a reduction of it — and clamps to
    /// `OUTBOX_RETRY_MAX_SECS` so absurd upstream values cannot schedule weeks out.
    pub fn mark_outbox_retry(
        &mut self,
        id: i64,
        error: &str,
        now_iso: &str,
        retry_after_secs: Option<u64>,
    ) -> CoreResult<()> {
        let attempts = self
            .outbox_entry(id)?
            .map(|entry| entry.attempts)
            .unwrap_or(0)
            .saturating_add(1);
        let server_floor = retry_after_secs.unwrap_or(0).min(OUTBOX_RETRY_MAX_SECS);
        let backoff = outbox_backoff_secs(attempts).max(server_floor);
        let next = iso8601_add_secs(now_iso, backoff).ok_or_else(|| {
            CoreError::InvalidInput(format!(
                "non-canonical ISO timestamp for retry base: {now_iso}"
            ))
        })?;
        self.connection().execute(
            "UPDATE sync_outbox SET attempts = ?2, last_error = ?3, next_retry_at = ?4 WHERE id = ?1",
            params![id, i64::from(attempts), error, next],
        )?;
        Ok(())
    }

    pub fn count_pending_outbox(&self) -> CoreResult<u64> {
        let count: i64 =
            self.connection()
                .query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0))?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    // ——— conflicts ———

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_sync_conflict(
        &mut self,
        id: &str,
        item_id: Option<&str>,
        raindrop_id: Option<i64>,
        kind: &str,
        field_name: Option<&str>,
        local_value: Option<&str>,
        remote_value: Option<&str>,
        local_updated_at: Option<&str>,
        remote_updated_at: Option<&str>,
        now_iso: &str,
    ) -> CoreResult<()> {
        self.connection().execute(
            "INSERT INTO sync_conflicts (id, item_id, raindrop_id, kind, field_name, local_value, remote_value, local_updated_at, remote_updated_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                item_id = excluded.item_id,
                raindrop_id = excluded.raindrop_id,
                kind = excluded.kind,
                field_name = excluded.field_name,
                local_value = excluded.local_value,
                remote_value = excluded.remote_value,
                local_updated_at = excluded.local_updated_at,
                remote_updated_at = excluded.remote_updated_at",
            params![
                id, item_id, raindrop_id, kind, field_name, local_value, remote_value,
                local_updated_at, remote_updated_at, now_iso
            ],
        )?;
        Ok(())
    }

    pub fn list_sync_conflicts(&self) -> CoreResult<Vec<SyncConflictRow>> {
        let conn = self.connection();
        let mut stmt = conn.prepare_cached(
            "SELECT id, item_id, raindrop_id, kind, field_name, local_value, remote_value, local_updated_at, remote_updated_at, created_at
             FROM sync_conflicts ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SyncConflictRow {
                id: row.get(0)?,
                item_id: row.get(1)?,
                raindrop_id: row.get(2)?,
                kind: row.get(3)?,
                field_name: row.get(4)?,
                local_value: row.get(5)?,
                remote_value: row.get(6)?,
                local_updated_at: row.get(7)?,
                remote_updated_at: row.get(8)?,
                created_at: row.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn delete_sync_conflict(&mut self, id: &str) -> CoreResult<()> {
        self.connection()
            .execute("DELETE FROM sync_conflicts WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ——— history ———

    pub fn append_sync_history(
        &mut self,
        status: &str,
        summary: &str,
        now_iso: &str,
    ) -> CoreResult<()> {
        self.connection().execute(
            "INSERT INTO sync_history (ran_at, status, summary) VALUES (?1, ?2, ?3)",
            params![now_iso, status, summary],
        )?;
        Ok(())
    }

    /// Newest-first history listing — the sync center renders recent runs first.
    pub fn list_sync_history(&self, limit: u32) -> CoreResult<Vec<SyncHistoryRow>> {
        let conn = self.connection();
        let mut stmt = conn.prepare_cached(
            "SELECT id, ran_at, status, summary FROM sync_history ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![i64::from(limit)], |row| {
            Ok(SyncHistoryRow {
                id: row.get(0)?,
                ran_at: row.get(1)?,
                status: row.get(2)?,
                summary: row.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    // ——— cursors (app_settings keys — never token material, ADR-04) ———

    fn get_setting_text(&self, key: &str) -> CoreResult<Option<String>> {
        let raw: Option<String> = self
            .connection()
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|json| serde_json::from_str::<String>(&json).map_err(Into::into))
            .transpose()
    }

    fn set_setting_text(&mut self, key: &str, value: &str) -> CoreResult<()> {
        let json = serde_json::to_string(value)?;
        self.connection().execute(
            "INSERT INTO app_settings (key, value_json) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![key, json],
        )?;
        Ok(())
    }

    /// Delta-pull high-water mark (`raindrop_sync_cursor`).
    pub fn get_sync_cursor(&self) -> CoreResult<Option<String>> {
        self.get_setting_text("raindrop_sync_cursor")
    }

    pub fn set_sync_cursor(&mut self, cursor: &str) -> CoreResult<()> {
        self.set_setting_text("raindrop_sync_cursor", cursor)
    }

    /// Last full-ID reconciliation instant (`raindrop_last_reconcile_at`, ADR-03).
    pub fn get_last_reconcile_at(&self) -> CoreResult<Option<String>> {
        self.get_setting_text("raindrop_last_reconcile_at")
    }

    pub fn set_last_reconcile_at(&mut self, at: &str) -> CoreResult<()> {
        self.set_setting_text("raindrop_last_reconcile_at", at)
    }

    // ——— sync engine support accessors (Slice 5B) ———

    /// Reverse lookup: local item id carrying this upstream identity, if any.
    pub fn get_item_id_by_raindrop_id(&self, raindrop_id: i64) -> CoreResult<Option<String>> {
        self.connection()
            .query_row(
                "SELECT id FROM items WHERE raindrop_id = ?1",
                params![raindrop_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Reads `(raindrop_id, sync_base_json)` for one item.
    pub fn get_item_sync_linkage(
        &self,
        item_id: &str,
    ) -> CoreResult<Option<(Option<i64>, Option<String>)>> {
        self.connection()
            .query_row(
                "SELECT raindrop_id, sync_base_json FROM items WHERE id = ?1",
                params![item_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Every item carrying an upstream identity — the reconcile universe.
    pub fn list_items_with_raindrop_id(&self) -> CoreResult<Vec<(String, i64)>> {
        let conn = self.connection();
        let mut stmt =
            conn.prepare_cached("SELECT id, raindrop_id FROM items WHERE raindrop_id IS NOT NULL")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Upstream identity of a collection, if it has ever been pushed/pulled.
    pub fn get_collection_raindrop_id(&self, collection_id: &str) -> CoreResult<Option<i64>> {
        self.connection()
            .query_row(
                "SELECT raindrop_id FROM collections WHERE id = ?1",
                params![collection_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Reverse lookup: local collection id mapped to this upstream collection.
    pub fn get_collection_id_by_raindrop_id(&self, raindrop_id: i64) -> CoreResult<Option<String>> {
        self.connection()
            .query_row(
                "SELECT id FROM collections WHERE raindrop_id = ?1",
                params![raindrop_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// `(id, parent_id, raindrop_id, name)` for every non-system collection plus unsorted.
    pub fn list_collection_linkage(&self) -> CoreResult<Vec<CollectionLinkageRow>> {
        let conn = self.connection();
        let mut stmt = conn.prepare_cached(
            "SELECT id, parent_id, raindrop_id, name FROM collections ORDER BY sort_order, id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Marker remote identities for one item: `(marker_id, raindrop_highlight_id)`.
    pub fn list_marker_remote_ids(
        &self,
        item_id: &str,
    ) -> CoreResult<Vec<(String, Option<String>)>> {
        let conn = self.connection();
        let mut stmt = conn
            .prepare_cached("SELECT id, raindrop_highlight_id FROM markers WHERE item_id = ?1")?;
        let rows = stmt.query_map(params![item_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::url_is_syncable;

    /// Scheme matching is ASCII case-insensitive: `FILE://` is as local-only as
    /// `file://` — a case-sensitive check would let uppercase-scheme locals leak
    /// upstream (Slice 5A final-fix Block 5).
    #[test]
    fn file_scheme_is_excluded_regardless_of_ascii_case() {
        for local in [
            "file:///Users/test/local.pdf",
            "FILE:///Users/test/local.pdf",
            "File:///Users/test/local.pdf",
            "file:relative-path",
            "FILE:relative",
        ] {
            assert!(!url_is_syncable(local), "must exclude: {local}");
        }
        for remote in [
            "https://example.com/a",
            "http://example.com",
            "https://example.com/file-is-in-the-path",
        ] {
            assert!(url_is_syncable(remote), "must include: {remote}");
        }
        assert!(!url_is_syncable(""), "empty is never syncable");
        assert!(!url_is_syncable("   "), "blank is never syncable");
    }
}
