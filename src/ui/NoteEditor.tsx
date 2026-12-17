import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { useEffect, useRef } from 'react';
import type { SaveNoteOptions } from '../state/useViewerController';

export interface NoteEditorProps {
  readonly itemId: string;
  readonly value: string;
  readonly onSave: (
    itemId: string,
    markdownText: string,
    options?: SaveNoteOptions,
  ) => Promise<boolean>;
  readonly onDraftChange?: (draft: string, isDirty: boolean) => void;
}

const CALLOUT_RE = /^>\s*\[!(NOTE|TIP|WARNING|CAUTION)\]/i;

const h2Line = Decoration.line({ class: 'cm-live-h2' });
const h3Line = Decoration.line({ class: 'cm-live-h3' });
const bulletLine = Decoration.line({ class: 'cm-live-bullet' });
const quoteLine = Decoration.line({ class: 'cm-live-blockquote' });
const codeLine = Decoration.line({ class: 'cm-live-code' });

function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  let inFence = false;
  let activeCallout: string | null = null;

  for (let lineNo = 1; lineNo <= doc.lines; lineNo += 1) {
    const line = doc.line(lineNo);
    const text = line.text;

    if (text.trimStart().startsWith('```')) {
      inFence = !inFence;
      activeCallout = null;
      builder.add(line.from, line.from, codeLine);
      continue;
    }

    if (inFence) {
      builder.add(line.from, line.from, codeLine);
      continue;
    }

    const calloutMatch = text.match(CALLOUT_RE);
    if (calloutMatch?.[1]) {
      activeCallout = calloutMatch[1].toLowerCase();
      builder.add(
        line.from,
        line.from,
        Decoration.line({
          class: `cm-live-callout cm-live-callout-head is-${activeCallout}`,
        }),
      );
      continue;
    }

    if (activeCallout && text.startsWith('>')) {
      builder.add(
        line.from,
        line.from,
        Decoration.line({
          class: `cm-live-callout is-${activeCallout}`,
        }),
      );
      continue;
    }
    activeCallout = null;

    if (text.startsWith('### ')) {
      builder.add(line.from, line.from, h3Line);
    } else if (text.startsWith('## ')) {
      builder.add(line.from, line.from, h2Line);
    } else if (/^[-*]\s+/.test(text)) {
      builder.add(line.from, line.from, bulletLine);
    } else if (text.startsWith('>')) {
      builder.add(line.from, line.from, quoteLine);
    }
  }

  return builder.finish();
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLivePreviewDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

function wrapSelection(view: EditorView, marker: string): boolean {
  const changes = view.state.changeByRange((range) => {
    const selected = view.state.sliceDoc(range.from, range.to);
    const wrapped = `${marker}${selected}${marker}`;
    const anchor = range.from + marker.length;
    const head = anchor + selected.length;
    return {
      changes: { from: range.from, to: range.to, insert: wrapped },
      range: EditorSelection.range(anchor, head),
    };
  });
  view.dispatch(changes);
  return true;
}

const inlineFormatKeymap = keymap.of([
  { key: 'Mod-b', run: (view) => wrapSelection(view, '**') },
  { key: 'Mod-i', run: (view) => wrapSelection(view, '*') },
  { key: 'Mod-e', run: (view) => wrapSelection(view, '`') },
]);

const neutralTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--surface-base)',
    color: 'var(--text-primary)',
    height: '100%',
    fontSize: 'var(--typescale-ui-body-size, 13px)',
    fontFamily: 'var(--font-ui)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--font-ui)',
    lineHeight: '1.7',
    padding: '12px 14px 48px',
  },
  '.cm-content': {
    caretColor: 'var(--text-primary)',
    minHeight: '100%',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--text-primary)',
  },
  '.cm-activeLine': {
    backgroundColor: 'transparent',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--state-selected)',
  },
});

/**
 * CodeMirror 6 Live-Preview Markdown canvas for `<file_stem>_note.md` (REQ-INSP-04, Phase 0.5 Spike 3).
 * Lossless Markdown source with live decorations for headings, lists, blockquotes, and Obsidian 4 callouts.
 */
export function NoteEditor({ itemId, value, onSave, onDraftChange }: NoteEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onSaveRef = useRef(onSave);
  const onDraftChangeRef = useRef(onDraftChange);
  const itemIdRef = useRef(itemId);
  const initialValueRef = useRef(value);
  const lastCommittedRef = useRef(value);
  const sessionStartRef = useRef(value);
  const debounceRef = useRef<number | null>(null);

  onSaveRef.current = onSave;
  onDraftChangeRef.current = onDraftChange;
  itemIdRef.current = itemId;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const initialDoc = initialValueRef.current;
    sessionStartRef.current = initialDoc;
    lastCommittedRef.current = initialDoc;
    onDraftChangeRef.current?.(initialDoc, false);

    const flushSave = (recordUndo: boolean) => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (recordUndo) {
        if (current.trim() !== sessionStartRef.current.trim()) {
          const previousNote = sessionStartRef.current;
          void Promise.resolve(
            onSaveRef.current(itemIdRef.current, current, {
              recordUndo: true,
              previousNote,
            }),
          )
            .then((saved) => {
              if (!saved) {
                onDraftChangeRef.current?.(current, true);
                return;
              }
              sessionStartRef.current = current;
              lastCommittedRef.current = current;
              onDraftChangeRef.current?.(current, false);
            })
            .catch(() => {
              onDraftChangeRef.current?.(current, true);
            });
        }
      } else if (current !== lastCommittedRef.current) {
        void Promise.resolve(onSaveRef.current(itemIdRef.current, current, { recordUndo: false }))
          .then((saved) => {
            if (saved) {
              lastCommittedRef.current = current;
            } else {
              onDraftChangeRef.current?.(current, true);
            }
          })
          .catch(() => {
            onDraftChangeRef.current?.(current, true);
          });
      }
    };

    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        history(),
        markdown(),
        EditorView.lineWrapping,
        livePreviewPlugin,
        inlineFormatKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        neutralTheme,
        EditorView.contentAttributes.of({
          'aria-label': '独立メモ（Markdown ライブ編集）',
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          const draft = update.state.doc.toString();
          onDraftChangeRef.current?.(draft, draft.trim() !== sessionStartRef.current.trim());
          if (update.view.composing) return;
          if (debounceRef.current !== null) {
            window.clearTimeout(debounceRef.current);
          }
          debounceRef.current = window.setTimeout(() => {
            flushSave(false);
          }, 180);
        }),
        EditorView.domEventHandlers({
          compositionend: () => {
            flushSave(false);
            return false;
          },
          focus: () => {
            const view = viewRef.current;
            if (!view) return false;
            const current = view.state.doc.toString();
            if (current.trim() === lastCommittedRef.current.trim()) {
              sessionStartRef.current = current;
            }
            return false;
          },
          blur: () => {
            flushSave(true);
            return false;
          },
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      flushSave(true);
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Synchronize external updates (e.g. Undo `Z`, conflict resolution, or `メモをクリア`)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current.trim() !== value.trim()) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
      lastCommittedRef.current = value;
      sessionStartRef.current = value;
      onDraftChangeRef.current?.(value, false);
    }
  }, [value]);

  return <div ref={hostRef} className="vw-cm-host" data-testid="note-editor-cm6" />;
}
