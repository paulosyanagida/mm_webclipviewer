import { describe, expect, it } from 'vitest';
import {
  buildDesktopClipProtocolUrl,
  buildIsolatedHtmlSrcdoc,
  SINGLEHTML_IFRAME_CSP,
  sanitizeClipHtml,
} from '../src/core/security/htmlIsolation';

describe('REQ-INGEST-03 / 07-security-and-benchmarks: HTML Isolation & CSP Sanitizer', () => {
  it('strips active XSS payloads, SVG scripts, foreignObject, javascript: URLs, and external beacons', () => {
    const hostile = [
      '<h1>Clip Title</h1>',
      '<script>window.__XSS_PWNED__ = true;</script>',
      '<img src="https://evil.example.invalid/pixel.png" onerror="alert(1)" alt="tracker">',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="local">',
      '<svg onload="alert(2)"><script>alert(3)</script><foreignObject><div>x</div></foreignObject></svg>',
      '<a href="javascript:alert(4)">bad link</a>',
      '<style>@import url("https://evil.example.invalid/x.css"); body { background: url(https://evil.example.invalid/bg.png); color: inherit; }</style>',
      '<iframe src="https://evil.example.invalid/"></iframe>',
      '<p>Safe body text</p>',
    ].join('\n');

    const safe = sanitizeClipHtml(hostile);

    expect(safe).toContain('Clip Title');
    expect(safe).toContain('Safe body text');
    expect(safe).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(safe).not.toMatch(/<script/i);
    expect(safe).not.toMatch(/<iframe/i);
    expect(safe).not.toMatch(/foreignObject/i);
    expect(safe).not.toMatch(/onerror\s*=/i);
    expect(safe).not.toMatch(/onload\s*=/i);
    expect(safe).not.toMatch(/javascript:/i);
    expect(safe).not.toContain('evil.example.invalid');
    expect(safe).not.toMatch(/@import/i);
  });

  it('builds a CSP-hardened srcdoc matching Dark and Light themes', () => {
    const darkDoc = buildIsolatedHtmlSrcdoc('<p>Hello</p><script>bad()</script>', 'Dark');
    expect(darkDoc).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${SINGLEHTML_IFRAME_CSP}">`,
    );
    expect(darkDoc).toContain('<meta name="referrer" content="no-referrer">');
    expect(darkDoc).toContain('background: #161616');
    expect(darkDoc).not.toContain('bad()');

    const lightDoc = buildIsolatedHtmlSrcdoc('<p>Hello</p>', 'Light');
    expect(lightDoc).toContain('background: #F8F8F8');
  });

  it('constructs path-traversal-safe webclip-clip:// desktop protocol URLs', () => {
    expect(buildDesktopClipProtocolUrl('wc-20261031-0142', 'original.html')).toBe(
      'webclip-clip://localhost/wc-20261031-0142/original.html',
    );
    expect(buildDesktopClipProtocolUrl('wc-1', '../../etc/passwd')).toBe(
      'webclip-clip://localhost/wc-1/etc/passwd',
    );
  });
});
