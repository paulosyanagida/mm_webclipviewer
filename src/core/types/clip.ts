export type ClipFormat = 'html' | 'pdf' | 'image' | 'video' | 'epub' | 'bundle';

export const MARKER_COLORS = [
  'yellow',
  'orange',
  'red',
  'pink',
  'purple',
  'indigo',
  'blue',
  'cyan',
  'teal',
  'green',
  'brown',
  'gray',
] as const;

export type MarkerColor = (typeof MARKER_COLORS)[number];

const LEGACY_MARKER_COLOR_ALIASES: Readonly<Record<string, MarkerColor>> = {
  amber: 'yellow',
  violet: 'purple',
};

/**
 * Normalizes canonical Raindrop 12-color names and legacy 4-color aliases (ADR-01).
 */
export function normalizeMarkerColor(raw: string): MarkerColor {
  const key = raw.trim().toLowerCase();
  const aliased = LEGACY_MARKER_COLOR_ALIASES[key];
  if (aliased) return aliased;
  if ((MARKER_COLORS as readonly string[]).includes(key)) {
    return key as MarkerColor;
  }
  return 'yellow';
}

export type ThemeMode = 'Dark' | 'Light';

export type SortOption = 'saved-desc' | 'saved-asc' | 'title-asc' | 'title-desc';

export type ListViewMode = 'list' | 'card';

export type DocViewMode = 'md' | 'html' | 'split';

export type InspectorTab = 'info' | 'outline' | 'quotes' | 'note' | 'links';

export type NavFilter =
  | 'all'
  | 'unread'
  | 'fav'
  | 'noted'
  | 'trash'
  | `col-${string}`
  | `tag-${string}`
  | `color-${MarkerColor}`;

export type MatchReason = '' | 'タイトル' | 'URL' | '引用' | 'メモ' | '本文' | 'タグ' | '抜粋';

export interface CollectionNode {
  readonly id: string;
  readonly name: string;
  readonly isSystem?: boolean;
  readonly children: readonly CollectionNode[];
}

export interface ClipItem {
  readonly id: string;
  readonly title: string;
  readonly host: string;
  readonly url: string;
  readonly format: ClipFormat;
  readonly saved: string;
  readonly updated: string;
  readonly collection: string;
  readonly tags: readonly string[];
  readonly unread: boolean;
  readonly fav: boolean;
  readonly path: string;
  readonly fileStem?: string;
  readonly excerpt: string;
  readonly coverUrl?: string;
  readonly coverPath?: string;
  readonly thumbPath?: string;
  readonly size: string;
  readonly body: string;
  readonly originalHtml?: string;
  readonly pages?: number;
  readonly duration?: string;
  readonly dimensions?: string;
  readonly linkOnly?: boolean;
  readonly trashedAt?: string;
  readonly trashedBy?: string;
}

export interface Marker {
  readonly id: string;
  readonly itemId: string;
  readonly order: number;
  readonly color: MarkerColor;
  readonly quote: string;
  readonly note?: string;
  readonly anchor: string;
  readonly created: string;
  readonly manual?: boolean;
}

export interface ListEntry {
  readonly item: ClipItem;
  readonly quoteCount: number;
  readonly hasNote: boolean;
  readonly matchReason: MatchReason;
  readonly matchSnippet: string;
}

export interface ParsedSearchQuery {
  readonly types: readonly string[];
  readonly cols: readonly string[];
  readonly tags: readonly string[];
  readonly flags: readonly ('unread' | 'fav' | 'local' | 'link')[];
  readonly savedDays: number | null;
  readonly text: readonly string[];
  readonly unknown: readonly string[];
}

export interface ListQuery {
  readonly nav: NavFilter;
  readonly search: string;
  readonly sort: SortOption;
  readonly formats?: readonly ClipFormat[];
  readonly tags?: readonly string[];
  readonly colors?: readonly MarkerColor[];
  readonly limit?: number;
  readonly offset?: number;
}

export const DEFAULT_LIST_PAGE_SIZE = 50;
export const MAX_LIST_PAGE_SIZE = 200;

export type QueryCompleteness = 'final' | 'provisional';

export type ProvisionalReason = 'index-rebuilding' | 'body-index-pending' | 'index-degraded';

export interface ListPage {
  readonly items: readonly ListEntry[];
  readonly totalCount: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly completeness: QueryCompleteness;
  readonly provisionalReason?: ProvisionalReason;
}

export type IndexRebuildPhase =
  'idle' | 'queued' | 'phase-a-meta' | 'phase-b-body' | 'ready' | 'failed';

export interface IndexRebuildStatus {
  readonly phase: IndexRebuildPhase;
  readonly generation: number;
  readonly totalItems: number;
  readonly metaIndexed: number;
  readonly bodyIndexed: number;
  readonly degradedItems: number;
  readonly error?: string;
  readonly canRetry: boolean;
}

export interface NavCounts {
  readonly all: number;
  readonly unread: number;
  readonly fav: number;
  readonly noted: number;
  readonly trash: number;
  readonly collections: Readonly<Record<string, number>>;
  readonly tags: Readonly<Record<string, number>>;
  readonly colors: Readonly<Record<MarkerColor, number>>;
}

export interface RuntimeCapabilities {
  readonly runtime: 'tauri' | 'singlehtml-fs' | 'singlehtml-memory';
  readonly canRevealInFileManager: boolean;
  readonly canOpenExternalEditor: boolean;
  readonly canWatchFilesystem: boolean;
  readonly canSyncRaindrop: boolean;
  readonly canExportSingleHtml: boolean;
  readonly canOpenLocalFolder: boolean;
  readonly canImportSnapshot: boolean;
}

/**
 * Machine-consumable classification of a Raindrop connection failure (Phase 5A).
 * `not_configured` means no token is stored; the other kinds mirror the core
 * `RaindropHttpError` families. Never carries credential material.
 */
export type RaindropConnectionErrorKind =
  'auth' | 'retryable' | 'client' | 'invalid_payload' | 'not_configured';

export interface RaindropConnectionTestResult {
  readonly ok: boolean;
  readonly userDisplayName: string | null;
  readonly errorKind: RaindropConnectionErrorKind | null;
  readonly errorMessage: string | null;
}

export interface RaindropSyncHistoryEntry {
  readonly status: string;
  readonly summary: string;
  readonly createdAt: string;
}

/**
 * Raindrop sync status snapshot (Phase 5A, REQ-SYNC-04). By construction this shape
 * has no field capable of carrying token material — the token never crosses IPC.
 */
export interface RaindropSyncStatus {
  readonly configured: boolean;
  readonly pendingOutbox: number;
  readonly unresolvedConflicts: number;
  readonly syncCursor: string | null;
  readonly lastReconcileAt: string | null;
  readonly history: readonly RaindropSyncHistoryEntry[];
}

/**
 * One sync-cycle execution report (Phase 5B, REQ-SYNC-04). `status` is the tri-state
 * cycle outcome; the nested snapshot is the post-cycle status exactly as
 * `getRaindropSyncStatus` would return it. No field can carry token material.
 */
export interface RaindropSyncRunResult {
  readonly status: 'ok' | 'partial' | 'error';
  readonly pulledCollections: number;
  readonly pulledItems: number;
  readonly pushedEntries: number;
  readonly newConflicts: number;
  readonly reconciled: boolean;
  readonly summary: string;
  readonly statusSnapshot: RaindropSyncStatus;
}

/**
 * One unresolved sync conflict row (Phase 5B). The value fields are display-grade
 * witnesses — resolution always re-fetches fresh upstream truth, never these strings.
 */
export interface RaindropSyncConflict {
  readonly id: string;
  readonly itemId: string | null;
  readonly raindropId: number | null;
  readonly kind: 'field_conflict' | 'remote_deleted' | 'note_truncated' | string;
  readonly fieldName: string | null;
  readonly localValue: string | null;
  readonly remoteValue: string | null;
  readonly localUpdatedAt: string | null;
  readonly remoteUpdatedAt: string | null;
  readonly createdAt: string;
}

export interface SetRaindropTokenOutcome {
  readonly configured: boolean;
  readonly connection: RaindropConnectionTestResult | null;
}

export interface BundleChild {
  readonly id: string;
  readonly bundleId: string;
  readonly sortOrder: number;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly fileRelPath: string;
  readonly excerpt: string;
  readonly headings: readonly string[];
  readonly saved: string;
  readonly updated: string;
  readonly sizeBytes: number;
  readonly unread: boolean;
  readonly fav: boolean;
  readonly body?: string;
  readonly originalHtml?: string;
  readonly trashedAt?: string;
}

export interface WebclipPatchItemChange {
  readonly itemId: string;
  readonly updatedAt: string;
  readonly fav?: boolean;
  readonly unread?: boolean;
  readonly collection?: string;
  readonly tagsAdd?: readonly string[];
  readonly tagsRemove?: readonly string[];
  readonly trashedAt?: string | null;
  readonly markers?: readonly Marker[];
  readonly note?: string;
  readonly baseNoteHash?: string;
}

export interface WebclipPatchOutOfScope {
  readonly newItems: number;
  readonly contentItems: number;
  readonly removedItems: number;
  readonly structureChanges: number;
}

export interface WebclipPatch {
  readonly schema: 1;
  readonly exportedAt: string;
  readonly baseSnapshotAt: string;
  readonly sourceRuntime: RuntimeCapabilities['runtime'];
  readonly items: readonly WebclipPatchItemChange[];
  readonly outOfScope?: WebclipPatchOutOfScope;
}

export interface PatchConflict {
  readonly itemId: string;
  readonly field: 'note';
  readonly conflictFile: string;
  readonly reason: string;
}

export interface PatchApplyReport {
  readonly appliedItems: number;
  readonly skippedItems: number;
  readonly updatedMarkers: number;
  readonly updatedNotes: number;
  readonly conflicts: readonly PatchConflict[];
}

export interface ItemLinkRef {
  readonly id: string;
  readonly title: string;
  readonly host: string;
  readonly format: ClipFormat;
}

export interface ItemLinksData {
  readonly outgoing: readonly ItemLinkRef[];
  readonly backlinks: readonly ItemLinkRef[];
}

export type ReadingFontSize = 16 | 17 | 18;
export type ReadingFontFamily = 'sans' | 'serif' | 'custom';

/** UI-4: cap for the custom reading-font family name (defense in depth, mirrors Rust). */
export const READING_FONT_CUSTOM_MAX_LENGTH = 128;

/**
 * Normalizes an untrusted reading-font-family value to the valid tri-state.
 * Unknown or missing values fall back to 'sans' so a corrupt payload never sticks.
 */
export function normalizeReadingFontFamily(value: unknown): ReadingFontFamily {
  return value === 'serif' || value === 'custom' ? value : 'sans';
}

/**
 * Sanitizes the user-supplied custom font family name. The value is injected into a
 * CSS custom property, so anything that could break the declaration structure —
 * semicolons, braces, backslashes, quotes — plus control characters (incl. newlines)
 * is stripped outright; the result is trimmed and length-capped. Kept in sync with
 * the Rust sanitizer in `webclip-core/src/state.rs`.
 */
export function sanitizeReadingFontCustom(raw: string): string {
  return raw
    .replace(READING_FONT_CUSTOM_STRIP_PATTERN, '')
    .trim()
    .slice(0, READING_FONT_CUSTOM_MAX_LENGTH);
}

// Control characters (incl. newlines) and CSS structure-breakers stripped from font names.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — stripping control characters is the entire purpose of this pattern
const READING_FONT_CUSTOM_STRIP_PATTERN = /[\u0000-\u001f\u007f;{}\\"']/g;

export interface AppSettings {
  readonly theme: ThemeMode;
  readonly readingFontSize: ReadingFontSize;
  readonly readingFontFamily: ReadingFontFamily;
  readonly readingFontCustom: string;
  readonly externalEditorCommand: string;
  readonly watchDebounceMs: number;
  readonly maxImportSizeMb: number;
  /**
   * ADR-06 automatic read marking — the DEFAULT IS ALWAYS OFF (manual-only is the
   * product default). `autoMarkReadOnScrollEnd` is inert while the master switch
   * is off; the delay is clamped to integer `1..=60` at every boundary.
   */
  readonly autoMarkRead: boolean;
  readonly autoMarkReadDelaySec: number;
  readonly autoMarkReadOnScrollEnd: boolean;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'Dark',
  readingFontSize: 17,
  readingFontFamily: 'sans',
  readingFontCustom: '',
  externalEditorCommand: '',
  watchDebounceMs: 300,
  maxImportSizeMb: 100,
  autoMarkRead: false,
  autoMarkReadDelaySec: 3,
  autoMarkReadOnScrollEnd: true,
};

export type DuplicatePolicy = 'detect' | 'update' | 'create_new';

export interface IngestClipInput {
  readonly title: string;
  readonly url: string;
  readonly format: ClipFormat;
  readonly collection?: string;
  readonly tags?: readonly string[];
  readonly body?: string;
  readonly originalHtml?: string;
  readonly originalFileBytes?: Uint8Array;
  readonly assetToken?: string;
  readonly excerpt?: string;
  readonly sizeBytes?: number;
  readonly fileName?: string;
  readonly linkOnly?: boolean;
  readonly failureReason?: string;
  readonly duplicatePolicy?: DuplicatePolicy;
}

export interface IngestClipResult {
  readonly status: 'created' | 'updated' | 'duplicate_found';
  readonly item: ClipItem;
  readonly canonicalUrl: string;
  readonly warning?: string;
}

export interface ExternalNoteChange {
  readonly itemId: string;
  readonly diskNote: string;
  readonly diskHash: string;
  readonly changed: boolean;
}

export type ConflictResolution = 'keep_external' | 'keep_viewer';

export interface ConflictResolutionResult {
  readonly activeNote: string;
  readonly activeHash: string;
  readonly conflictFile: string;
}

export interface BackupResult {
  readonly destination: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
  readonly snapshotJson?: string;
}

export interface PortableSnapshot {
  readonly schema: 1;
  readonly exportedAt: string;
  readonly collections: readonly CollectionNode[];
  readonly items: readonly ClipItem[];
  readonly bundleChildren?: Readonly<Record<string, readonly BundleChild[]>>;
  readonly links?: readonly (readonly [string, string])[];
  readonly markers: readonly Marker[];
  readonly notes: Readonly<Record<string, string>>;
}
