/**
 * Deterministic EPUB/ZIP fixture generator (Phase 4 Slice 4B test infrastructure).
 *
 * Builds byte-accurate ZIP archives in-process — no binary fixtures in the repo —
 * supporting both Store (method 0) and Deflate (method 8) entries via the web-standard
 * CompressionStream. The EPUB helpers layer valid EPUB 3 (nav.xhtml) and EPUB 2
 * (toc.ncx) package structures on top, including deliberately hostile content for
 * sanitization and fail-closed rejection tests.
 */

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, table-driven) — required by the ZIP format.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Minimal ZIP writer — little-endian, no data descriptors, no zip64.
// ---------------------------------------------------------------------------
export interface ZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
  readonly compress?: 'store' | 'deflate';
}

function u16(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff];
}

function u32(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

/** Blob.stream() is missing in jsdom — push the bytes through a manual ReadableStream. */
function singleChunkStream(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate-raw') as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >;
  const stream = singleChunkStream(data).pipeThrough(cs);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function buildZip(entries: readonly ZipEntryInput[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const chunks: number[] = [];
  const central: number[] = [];

  const push = (bytes: readonly number[]) => {
    for (const b of bytes) chunks.push(b);
  };
  const pushTo = (target: number[], bytes: readonly number[]) => {
    for (const b of bytes) target.push(b);
  };

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const compressed = entry.compress === 'deflate' ? await deflateRaw(entry.data) : entry.data;
    const method = entry.compress === 'deflate' ? 8 : 0;
    const crc = crc32(entry.data);
    const localOffset = chunks.length;

    // Local file header.
    push(u32(0x04034b50));
    push(u16(20)); // version needed
    push(u16(0x0800)); // UTF-8 filename flag
    push(u16(method));
    push(u16(0)); // mod time
    push(u16(0x21)); // mod date (1980-01-01)
    push(u32(crc));
    push(u32(compressed.length));
    push(u32(entry.data.length));
    push(u16(nameBytes.length));
    push(u16(0)); // extra length
    push(Array.from(nameBytes));
    push(Array.from(compressed));

    // Central directory record.
    pushTo(central, u32(0x02014b50));
    pushTo(central, u16(20)); // version made by
    pushTo(central, u16(20)); // version needed
    pushTo(central, u16(0x0800));
    pushTo(central, u16(method));
    pushTo(central, u16(0));
    pushTo(central, u16(0x21));
    pushTo(central, u32(crc));
    pushTo(central, u32(compressed.length));
    pushTo(central, u32(entry.data.length));
    pushTo(central, u16(nameBytes.length));
    pushTo(central, u16(0)); // extra
    pushTo(central, u16(0)); // comment
    pushTo(central, u16(0)); // disk number
    pushTo(central, u16(0)); // internal attrs
    pushTo(central, u32(0)); // external attrs
    pushTo(central, u32(localOffset));
    pushTo(central, Array.from(nameBytes));
  }

  const centralOffset = chunks.length;
  push(central);
  // End of central directory.
  push(u32(0x06054b50));
  push(u16(0));
  push(u16(0));
  push(u16(entries.length));
  push(u16(entries.length));
  push(u32(central.length));
  push(u32(centralOffset));
  push(u16(0));

  return new Uint8Array(chunks);
}

// ---------------------------------------------------------------------------
// EPUB package fixtures — valid EPUB 3 / EPUB 2 structures plus hostile content.
// ---------------------------------------------------------------------------

const CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

export interface EpubFixtureOptions {
  /** Include the hostile XSS/external-resource chapter (default true). */
  readonly hostile?: boolean;
  /** Number of ordinary chapters before the hostile one (default 4). */
  readonly chapters?: number;
  /** Include EPUB 3 nav.xhtml (default true; false emits EPUB 2 toc.ncx instead). */
  readonly epub3Nav?: boolean;
  /** Omit both nav and ncx to exercise the spine-title fallback. */
  readonly noToc?: boolean;
}

function chapterXhtml(index: number, extra = ''): string {
  // Chapter 2 carries filler before its section anchor so the `#ch2-sec` fragment
  // target starts below the fold — fragment-jump assertions stay non-vacuous.
  const filler =
    index === 2
      ? Array.from(
          { length: 40 },
          (_, i) => `<p>Chapter 2 filler paragraph ${i + 1} padding the scroll measure.</p>`,
        ).join('\n')
      : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter ${index}</title></head>
<body>
<h1 id="ch${index}-top">Chapter ${index} Heading</h1>
<p>Chapter ${index} opening paragraph with deterministic marker text EPUBCH${index}A.</p>
${filler}
<h2 id="ch${index}-sec">Section ${index}.1</h2>
<p>Second block of chapter ${index} with marker EPUBCH${index}B for selection tests.</p>
${index === 1 ? '<p class="fmt"><em>italic</em> plain tail EPUBFMT1</p><p class="xlink">Cross-chapter link: <a href="ch2.xhtml#ch2-sec">EPUBXLINK12</a></p>' : ''}
${extra}
</body>
</html>`;
}

/** Extra payload of the hostile chapter: script, handlers, external resources. */
const HOSTILE_EXTRA = `<script>window.__EPUB_XSS_PWNED = true;</script>
<img src="https://evil.example/pixel.png" alt="external beacon"/>
<img src="//evil.example/proto-rel.png" alt="protocol relative"/>
<p onerror="window.__EPUB_XSS_PWNED = true" onclick="window.__EPUB_XSS_PWNED = true">hostile handlers</p>
<a href="javascript:window.__EPUB_XSS_PWNED = true">evil link</a>
<iframe src="https://evil.example/frame.html"></iframe>
<object data="https://evil.example/obj"></object>
<img src="images/cover.png" alt="in-archive image"/>
<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.example/sprite.svg#x"/><feImage href="https://evil.example/fe.png"/><image href="https://evil.example/svgimg.png"/></svg>
<p>Hostile chapter marker EPUBHOSTILE for sanitization assertions.</p>`;

function buildOpf(chapters: number, opts: EpubFixtureOptions): string {
  const chapterIds = Array.from({ length: chapters }, (_, i) => i + 1);
  const manifestItems = chapterIds
    .map((i) => `<item id="ch${i}" href="ch${i}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('\n    ');
  const spineItems = chapterIds.map((i) => `<itemref idref="ch${i}"/>`).join('\n    ');
  const navItem =
    opts.epub3Nav !== false && !opts.noToc
      ? '\n    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
      : '';
  const ncxItem =
    opts.epub3Nav === false && !opts.noToc
      ? '\n    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
      : '';
  const spineAttrs = opts.epub3Nav === false && !opts.noToc ? ' toc="ncx"' : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${opts.epub3Nav === false ? '2.0' : '3.0'}" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">fixture-epub-4b</dc:identifier>
    <dc:title>Fixture EPUB Title</dc:title>
    <dc:language>ja</dc:language>
  </metadata>
  <manifest>
    ${manifestItems}${navItem}${ncxItem}
    <item id="img" href="images/cover.png" media-type="image/png"/>
  </manifest>
  <spine${spineAttrs}>
    ${spineItems}
  </spine>
</package>`;
}

function buildNavXhtml(chapters: number): string {
  // Three-level nesting: chapter 1 → level-2 branch → level-3 leaf, others level 1.
  return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Navigation</title></head>
<body>
<nav epub:type="toc" id="toc">
  <ol>
    <li><a href="ch1.xhtml">Chapter 1 Heading</a>
      <ol>
        <li><a href="ch1.xhtml#ch1-sec">Section 1.1</a>
          <ol>
            <li><a href="ch2.xhtml#ch2-sec">Deep Section 2.1</a></li>
          </ol>
        </li>
      </ol>
    </li>
    ${Array.from({ length: chapters - 1 }, (_, i) => `<li><a href="ch${i + 2}.xhtml">Chapter ${i + 2} Heading</a></li>`).join('\n    ')}
  </ol>
</nav>
</body>
</html>`;
}

function buildTocNcx(chapters: number): string {
  const point = (i: number, playOrder: number, fragment = '') =>
    `<navPoint id="np${playOrder}" playOrder="${playOrder}"><navLabel><text>Chapter ${i} Heading${fragment ? ' Section' : ''}</text></navLabel><content src="ch${i}.xhtml${fragment}"/></navPoint>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="fixture-epub-4b"/></head>
<docTitle><text>Fixture EPUB Title</text></docTitle>
<navMap>
  ${Array.from({ length: chapters }, (_, i) => point(i + 1, i + 1, i === 0 ? '#ch1-sec' : '')).join('\n  ')}
</navMap>
</ncx>`;
}

/** Tiny valid PNG (1×1 transparent) — well-known constant bytes. */
const PNG_1PX = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/**
 * Generates a complete EPUB archive. Chapter layout: chapters 1..N-1 ordinary,
 * chapter N hostile (when enabled) so sanitization can be asserted per-chapter.
 */
export async function generateEpubFixture(options: EpubFixtureOptions = {}): Promise<Uint8Array> {
  const hostile = options.hostile !== false;
  const total = Math.max(2, options.chapters ?? 4);
  const encoder = new TextEncoder();
  const entries: ZipEntryInput[] = [
    // mimetype must be the first entry and stored uncompressed per the EPUB spec.
    { name: 'mimetype', data: encoder.encode('application/epub+zip'), compress: 'store' },
    { name: 'META-INF/container.xml', data: encoder.encode(CONTAINER_XML), compress: 'deflate' },
  ];
  for (let i = 1; i <= total; i += 1) {
    const isHostileChapter = hostile && i === total;
    const xhtml = chapterXhtml(i, isHostileChapter ? HOSTILE_EXTRA : '');
    entries.push({
      name: `OEBPS/ch${i}.xhtml`,
      data: encoder.encode(xhtml),
      compress: i % 2 === 0 ? 'deflate' : 'store',
    });
  }
  entries.push({
    name: 'OEBPS/content.opf',
    data: encoder.encode(buildOpf(total, options)),
    compress: 'deflate',
  });
  if (!options.noToc) {
    if (options.epub3Nav !== false) {
      entries.push({
        name: 'OEBPS/nav.xhtml',
        data: encoder.encode(buildNavXhtml(total)),
        compress: 'deflate',
      });
    } else {
      entries.push({
        name: 'OEBPS/toc.ncx',
        data: encoder.encode(buildTocNcx(total)),
        compress: 'deflate',
      });
    }
  }
  entries.push({ name: 'OEBPS/images/cover.png', data: PNG_1PX, compress: 'store' });
  return buildZip(entries);
}

/** Corrupt byte sequence that is definitively not a valid archive. */
export function generateCorruptEpub(): Uint8Array {
  return new Uint8Array([0x50, 0x4b, 0xff, 0xff, 0x00, 0x01, 0xde, 0xad]);
}
