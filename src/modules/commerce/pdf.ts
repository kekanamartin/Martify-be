/**
 * Very small PDF writer (A4, Helvetica, text and lines) so invoices need no extra
 * dependency. Coordinates are in points from the top-left corner.
 */
const A4 = { w: 595.28, h: 841.89 };

type Op = string;

/** Characters outside Latin-1 are replaced, and PDF string specials are escaped. */
function pdfText(s: string) {
  const latin = s
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/[^\x20-\xff]/g, '?');
  return latin.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Approximate Helvetica width (good enough for right-aligning numbers). */
export function textWidth(s: string, size: number) {
  let w = 0;
  for (const ch of s) w += /[0-9]/.test(ch) ? 0.556 : /[il.,:;'|! ]/.test(ch) ? 0.28 : /[mwMW]/.test(ch) ? 0.85 : /[A-Z]/.test(ch) ? 0.68 : 0.52;
  return w * size;
}

export class PdfDoc {
  private pages: Op[][] = [[]];

  get page() {
    return this.pages[this.pages.length - 1];
  }

  addPage() {
    this.pages.push([]);
  }

  text(x: number, y: number, s: string, opts: { size?: number; bold?: boolean; align?: 'left' | 'right' } = {}) {
    const size = opts.size ?? 10;
    const tx = opts.align === 'right' ? x - textWidth(s, size) : x;
    this.page.push(`BT /${opts.bold ? 'F2' : 'F1'} ${size} Tf ${tx.toFixed(2)} ${(A4.h - y).toFixed(2)} Td (${pdfText(s)}) Tj ET`);
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 0.5) {
    this.page.push(`${width} w ${x1.toFixed(2)} ${(A4.h - y1).toFixed(2)} m ${x2.toFixed(2)} ${(A4.h - y2).toFixed(2)} l S`);
  }

  /** Filled black rectangle (used for barcode bars). */
  rect(x: number, y: number, w: number, h: number) {
    this.page.push(`0 g ${x.toFixed(2)} ${(A4.h - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }

  /** Wraps text to a width; returns the y after the last line. */
  paragraph(x: number, y: number, s: string, width: number, opts: { size?: number; bold?: boolean; leading?: number } = {}) {
    const size = opts.size ?? 9;
    const leading = opts.leading ?? size * 1.35;
    let lineText = '';
    for (const word of s.split(/\s+/)) {
      const test = lineText ? `${lineText} ${word}` : word;
      if (textWidth(test, size) > width && lineText) {
        this.text(x, y, lineText, { size, bold: opts.bold });
        y += leading;
        lineText = word;
      } else lineText = test;
    }
    if (lineText) {
      this.text(x, y, lineText, { size, bold: opts.bold });
      y += leading;
    }
    return y;
  }

  toBuffer(): Buffer {
    const objects: string[] = [];
    const add = (body: string) => objects.push(body) ;
    add('<< /Type /Catalog /Pages 2 0 R >>');
    add(''); // pages, filled below
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids: number[] = [];
    for (const ops of this.pages) {
      const stream = ops.join('\n');
      add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
      const contentId = objects.length;
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.w} ${A4.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`);
      kids.push(objects.length);
    }
    objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
    let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, 'latin1'));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, 'latin1');
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  }
}
