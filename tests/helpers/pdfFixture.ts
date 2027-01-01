/**
 * Deterministic minimal valid PDF 1.4 generator (Phase 4 Slice 4A test infrastructure).
 *
 * Produces byte-accurate xref tables so `pdfjs-dist` actually renders the pages and
 * `getTextContent()` surfaces the per-page text — without committing binary fixtures
 * to the repository. Pages use the standard-14 Helvetica font so no font embedding,
 * CMap, or network fetch is ever required (REQ-DUAL-02 friendly).
 */

export interface PdfFixtureOptions {
  readonly pages: number;
  /** Paper size in PDF points — defaults to US Letter. */
  readonly width?: number;
  readonly height?: number;
}

function escapePdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Builds a valid PDF byte sequence with `pages` pages, each carrying the unique text
 * `Page <n> Marker` near the top so tests can assert per-page rendering and extraction.
 */
export function generatePdfFixture(options: PdfFixtureOptions): Uint8Array {
  const pageCount = Math.max(1, Math.floor(options.pages));
  const width = options.width ?? 612;
  const height = options.height ?? 792;

  // Object layout: 1=Catalog, 2=Pages, 3=Font, then per page i: 4+2i=Page, 5+2i=Contents.
  const chunks: string[] = [];
  const offsets: number[] = []; // 1-based object id → byte offset (index 0 unused)
  let position = 0;

  const push = (text: string) => {
    chunks.push(text);
    position += text.length;
  };
  const beginObject = (id: number) => {
    offsets[id] = position;
    push(`${id} 0 obj\n`);
  };

  push('%PDF-1.4\n');

  beginObject(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  const kids = Array.from({ length: pageCount }, (_, i) => `${4 + 2 * i} 0 R`).join(' ');
  beginObject(2);
  push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj\n`);

  beginObject(3);
  push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
  );

  for (let i = 0; i < pageCount; i += 1) {
    const pageNumber = i + 1;
    const pageObjId = 4 + 2 * i;
    const contentObjId = 5 + 2 * i;

    beginObject(pageObjId);
    push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );

    const lines = [
      `BT /F1 24 Tf 72 ${height - 72} Td (${escapePdfString(`Page ${pageNumber} Marker`)}) Tj ET`,
      `BT /F1 12 Tf 72 ${height - 100} Td (${escapePdfString(`Slice 4A fixture page ${pageNumber} of ${pageCount}.`)}) Tj ET`,
      `BT /F1 12 Tf 72 ${height - 130} Td (${escapePdfString(`Continuous scroll lazy render regression body ${pageNumber}.`)}) Tj ET`,
    ].join('\n');
    const stream = `${lines}\n`;

    beginObject(contentObjId);
    push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`);
  }

  const objectCount = 3 + 2 * pageCount;
  const xrefOffset = position;
  push(`xref\n0 ${objectCount + 1}\n`);
  push('0000000000 65535 f \n');
  for (let id = 1; id <= objectCount; id += 1) {
    const offset = offsets[id];
    if (offset === undefined) throw new Error(`missing object offset for ${id}`);
    push(`${String(offset).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const bytes = new Uint8Array(position);
  const text = chunks.join('');
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  return bytes;
}
