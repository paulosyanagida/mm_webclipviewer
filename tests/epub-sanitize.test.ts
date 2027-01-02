/**
 * REQ-INGEST-03 / REQ-DUAL-02 — strict EPUB chapter sanitization contract.
 * Red phase: src/core/epub/epubSanitize.ts does not exist yet.
 */
import { describe, expect, it } from 'vitest';
import { sanitizeChapterHtml } from '../src/ui/epub/epubSanitize';

/** Resolver that maps any in-archive path to a deterministic fake blob URL. */
const fakeResolve = (archivePath: string) => `blob:fake/${archivePath}`;
const noImages = () => null;

function sanitize(hostile: string, resolve: (p: string) => string | null = noImages): string {
  return sanitizeChapterHtml(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title><style>body{color:red}</style></head><body>${hostile}</body></html>`,
    'OEBPS',
    resolve,
  );
}

describe('sanitizeChapterHtml — active-content removal (REQ-INGEST-03)', () => {
  it('strips script/iframe/object/embed/form/style/link/base/meta/foreignObject entirely', () => {
    const out = sanitize(
      `<p>keep</p><script>alert(1)</script><iframe src="x"></iframe><object data="x"></object>` +
        `<embed src="x"/><form><input/></form><link rel="stylesheet" href="x"/><base href="x"/>` +
        `<meta http-equiv="refresh" content="0"/><svg><foreignObject><p>nested</p></foreignObject></svg>`,
    );
    expect(out).toContain('keep');
    for (const tag of [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'link',
      'base',
      'meta',
      'foreignObject',
    ]) {
      expect(out.toLowerCase()).not.toContain(`<${tag.toLowerCase()}`);
    }
    // The style element from the document head must never reach the output either.
    expect(out).not.toContain('color:red');
    expect(out).not.toContain('<style');
  });

  it('strips every on* event handler attribute and javascript:/data:text/html URLs', () => {
    const out = sanitize(
      `<p onclick="evil()" onerror="evil()">text</p><a href="javascript:evil()">link</a>` +
        `<a href="data:text/html,<script>evil()</script>">data</a><img src="x.png" onload="evil()" alt="a"/>`,
      fakeResolve,
    );
    expect(out).toContain('text');
    expect(out.toLowerCase()).not.toMatch(/on\w+\s*=/);
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('data:text/html');
  });

  it('keeps semantic reading markup intact', () => {
    const out = sanitize(
      `<h1 id="top">Heading</h1><p>para <em>em</em> <strong>strong</strong> <ruby>漢<rt>かん</rt></ruby></p>` +
        `<ul><li>item</li></ul><blockquote>quote</blockquote><pre>pre</pre><table><tr><td>cell</td></tr></table>`,
    );
    for (const tag of [
      'h1',
      'p',
      'em',
      'strong',
      'ruby',
      'rt',
      'ul',
      'li',
      'blockquote',
      'pre',
      'table',
      'td',
    ]) {
      expect(out).toContain(`<${tag}`);
    }
    expect(out).toContain('id="top"');
  });
});

describe('sanitizeChapterHtml — network zero-fetch (REQ-DUAL-02)', () => {
  it('removes external http/https/protocol-relative resource references', () => {
    const out = sanitize(
      `<img src="https://evil.example/pixel.png" alt="ext"/>` +
        `<img src="//evil.example/pr.png" alt="pr"/>` +
        `<img src="http://evil.example/h.png" alt="h"/>` +
        `<a href="https://evil.example/page">link</a>` +
        `<img srcset="https://evil.example/s.png 1x, images/ok.png 2x" alt="ss"/>`,
      fakeResolve,
    );
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('https://');
    expect(out).not.toContain('http://');
    expect(out).not.toContain('srcset');
  });

  it('resolves in-archive relative image paths through the resolver', () => {
    const out = sanitize(`<img src="images/cover.png" alt="cover"/>`, fakeResolve);
    expect(out).toContain('blob:fake/OEBPS/images/cover.png');
  });

  it('drops image elements whose archive path the resolver rejects', () => {
    const out = sanitize(`<img src="images/missing.png" alt="gone"/><p>stay</p>`, noImages);
    expect(out).not.toContain('missing.png');
    expect(out).toContain('stay');
  });

  it('rejects non-image media types even when in-archive', () => {
    const out = sanitize(
      `<img src="secret.txt" alt="txt"/><video src="clip.mp4"></video><audio src="a.mp3"></audio>`,
      fakeResolve,
    );
    expect(out).not.toContain('secret.txt');
    expect(out).not.toContain('clip.mp4');
    expect(out).not.toContain('a.mp3');
  });

  it('caps traversal games inside src attributes at the archive root', () => {
    const out = sanitize(`<img src="../../../etc/passwd.png" alt="t"/>`, fakeResolve);
    // Resolves within-archive or drops — but never keeps a raw ../ reference.
    expect(out).not.toContain('../');
  });
});

describe('SVG + all-element external resource blocking (P2 5117659058)', () => {
  it('strips external hrefs from svg <use> but keeps same-document fragments', () => {
    const out = sanitize(
      `<svg><use href="https://evil.example/sprite.svg#x"/><use href="#local-icon"/><use xlink:href="//evil.example/p.svg#y"/></svg>`,
    );
    expect(out).not.toContain('evil.example');
    // the fragment-only use survives sanitization with its href intact
    expect(out).toContain('href="#local-icon"');
  });

  it('strips external href from svg <feImage>', () => {
    const out = sanitize(
      `<svg><filter><feImage href="https://evil.example/fe.png"/></filter></svg>`,
    );
    expect(out).not.toContain('evil.example');
  });

  it('resolves in-archive svg <image> through href (never src), drops unresolvable ones', () => {
    const out = sanitize(`<svg><image href="images/cover.png"/></svg>`, fakeResolve);
    expect(out).toContain('blob:fake/OEBPS/images/cover.png');
    expect(out).toContain('href="blob:fake/OEBPS/images/cover.png"');
    expect(out).not.toContain('src=');
    const gone = sanitize(`<svg><image href="images/missing.png"/></svg><p>stay</p>`, noImages);
    expect(gone).not.toContain('<image');
    expect(gone).toContain('stay');
    const ext = sanitize(
      `<svg><image href="https://evil.example/x.png"/></svg><p>stay</p>`,
      fakeResolve,
    );
    expect(ext).not.toContain('evil.example');
    expect(ext).not.toContain('<image');
  });

  it('strips URL-bearing attributes carrying external URLs on any element', () => {
    const out = sanitize(
      `<blockquote cite="https://evil.example/q">quote</blockquote>` +
        `<a href="ch2.xhtml" ping="https://evil.example/t">link</a>` +
        `<table background="https://evil.example/bg.png"><tr><td>cell</td></tr></table>` +
        `<q cite="ch2.xhtml">in-archive cite stays inert but is metadata-only</q>`,
    );
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('ping=');
    expect(out).not.toContain('background=');
    // relative fragment/chapter navigation on anchors survives
    expect(out).toContain('href="ch2.xhtml"');
  });
});
