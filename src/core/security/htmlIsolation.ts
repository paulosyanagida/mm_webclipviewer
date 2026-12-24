import DOMPurify from 'dompurify';
import type { ThemeMode } from '../types/clip';

/**
 * Strict HTML isolation & CSP builder for untrusted clipped web pages (REQ-INGEST-03,
 * 07-security-and-benchmarks.md §1.2–1.3).
 *
 * Guarantees:
 * - Zero `<script>`, `<iframe>`, `<object>`, `<embed>`, `<foreignObject>`, `<form>`, or `on*` handlers.
 * - Zero `javascript:` / `vbscript:` URLs.
 * - Zero external `http(s)://` or protocol-relative `//` embedded media/CSS `@import`/CSS `url(...)`
 *   to eliminate tracking beacons and remote resource exfiltration.
 * - Prepends `<meta http-equiv="Content-Security-Policy">` inside `srcdoc` rendered in `<iframe sandbox="">`.
 */

export const SINGLEHTML_IFRAME_CSP =
  "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; connect-src 'none';";

export const DESKTOP_PROTOCOL_ORIGIN = 'webclip-clip://localhost';

const FORBID_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'meta',
  'link',
  'form',
  'foreignobject',
  'noscript',
  'audio',
  'video',
  'source',
];

const FORBID_ATTR = ['srcdoc', 'formaction', 'xlink:href', 'ping'];

function sanitizeCssBlocks(html: string): string {
  return html.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_full, cssText: string) => {
    const cleaned = cssText
      .replace(/@import\b[^;]*;?/gi, '')
      .replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/|javascript:)[^)]*\)/gi, 'none');
    return `<style>${cleaned}</style>`;
  });
}

function stripExternalMediaAttributes(html: string): string {
  // Strip remote image/media src & srcset attributes (keep data:image/ and blob: only)
  return html
    .replace(/\s(?:src|poster)\s*=\s*(?:"(?:https?:|\/\/)[^"]*"|'(?:https?:|\/\/)[^']*')/gi, '')
    .replace(/\ssrcset\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/|javascript:)[^)]*\)/gi, 'none');
}

/**
 * Sanitizes untrusted clipped HTML strictly for isolated `<iframe sandbox="">` rendering.
 */
export function sanitizeClipHtml(rawHtml: string): string {
  if (!rawHtml.trim()) return '';

  let sanitized: string;
  if (typeof window !== 'undefined' && DOMPurify.isSupported) {
    sanitized = DOMPurify.sanitize(rawHtml, {
      FORBID_TAGS,
      FORBID_ATTR,
      ALLOW_UNKNOWN_PROTOCOLS: false,
      WHOLE_DOCUMENT: false,
      RETURN_TRUSTED_TYPE: false,
    });
  } else {
    // Pure fallback for non-DOM environments: strip active tags and event handlers defensively
    sanitized = rawHtml
      .replace(
        /<(script|iframe|object|embed|foreignobject|form|meta|link)\b[^>]*>[\s\S]*?<\/\1>/gi,
        '',
      )
      .replace(/<(script|iframe|object|embed|foreignobject|form|meta|link)\b[^>]*\/?>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/javascript\s*:/gi, '');
  }

  return stripExternalMediaAttributes(sanitizeCssBlocks(sanitized));
}

/**
 * Builds a complete, CSP-hardened `srcdoc` HTML string for `<iframe sandbox="" referrerpolicy="no-referrer">`.
 */
export function buildIsolatedHtmlSrcdoc(rawHtml: string, theme: ThemeMode): string {
  const safeBody = sanitizeClipHtml(rawHtml);
  const bg = theme === 'Light' ? '#F8F8F8' : '#161616';
  const fg = theme === 'Light' ? '#1E1E1E' : '#E0E0E0';
  const muted = theme === 'Light' ? '#626262' : '#969696';
  const border = theme === 'Light' ? '#E4E4E4' : '#2E2E2E';
  const codeBg = theme === 'Light' ? '#EFEFEF' : '#1E1E1E';

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SINGLEHTML_IFRAME_CSP}">
<meta name="referrer" content="no-referrer">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: ${bg};
    color: ${fg};
    font: 16px/1.75 "Noto Sans", "Noto Sans JP", system-ui, -apple-system, sans-serif;
    overflow-wrap: anywhere;
  }
  main {
    max-width: 68ch;
    margin: 0 auto;
    padding: 28px 24px 64px;
  }
  h1, h2, h3, h4 { line-height: 1.35; margin: 1.4em 0 0.6em; color: ${fg}; }
  h1 { font-size: 1.5rem; margin-top: 0; }
  p { margin: 0 0 1em; }
  blockquote {
    margin: 1em 0;
    padding: 8px 14px;
    border-left: 3px solid ${border};
    color: ${muted};
  }
  pre, code {
    font-family: Menlo, ui-monospace, SFMono-Regular, monospace;
    background: ${codeBg};
    border-radius: 4px;
  }
  code { padding: 1px 5px; font-size: 0.9em; }
  pre { padding: 12px 14px; overflow-x: auto; }
  pre code { padding: 0; background: transparent; }
  img { max-width: 100%; height: auto; border-radius: 4px; }
  hr { border: 0; border-top: 1px solid ${border}; margin: 1.5em 0; }
  a { color: ${fg}; text-decoration: underline; }
</style>
</head>
<body>
<main>${safeBody}</main>
</body>
</html>`;
}

/**
 * Constructs the Desktop-only isolated custom protocol URL (`webclip-clip://localhost/<itemId>/original.html`).
 */
export function buildDesktopClipProtocolUrl(itemId: string, relPath = 'original.html'): string {
  const safeId = encodeURIComponent(itemId);
  const safeRel = relPath
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${DESKTOP_PROTOCOL_ORIGIN}/${safeId}/${safeRel || 'original.html'}`;
}

/**
 * Resolves the displayable image source for an image item (REQ-DOC-03c, Slice 1F-1):
 * a remote `coverUrl` always wins, while a locally persisted original (`coverPath`)
 * is only reachable through the Desktop `webclip-clip://` protocol — outside the tauri
 * runtime there is no binary backing store, so the caller falls back to the placeholder.
 */
export function resolveImageDisplaySrc(
  item: {
    readonly coverUrl?: string;
    readonly coverPath?: string;
    readonly path?: string;
    readonly id: string;
  },
  runtime: 'tauri' | 'singlehtml-fs' | 'singlehtml-memory' | null | undefined,
): string | null {
  if (item.coverUrl) return item.coverUrl;
  if (runtime === 'tauri' && item.coverPath) {
    // Rows can carry either the clip-relative asset name (`original.png`) or a
    // workspace-relative path (`clips/.../<id>-slug/original.png`). Normalize the
    // latter through the item's own clip directory prefix; anything else cannot be
    // trusted to resolve inside the clip, so fall back to the placeholder.
    let rel = item.coverPath;
    if (item.path && rel.startsWith(item.path)) {
      rel = rel.slice(item.path.length);
    }
    if (rel.includes('/') || rel.includes('..') || rel.length === 0) {
      return null;
    }
    return buildDesktopClipProtocolUrl(item.id, rel);
  }
  return null;
}
