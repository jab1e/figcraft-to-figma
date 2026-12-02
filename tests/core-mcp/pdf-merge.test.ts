import { PDFDocument, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { mergeSlidePdfs, validateSingleSlidePdf } from '../../packages/core-mcp/src/tools/pdf-merge.js';

async function makeSlidePdf(label: string, width = 1920, height = 1080, pageCount = 1): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([width, height]);
    page.drawRectangle({ x: 40, y: 40, width: 200, height: 100, color: rgb(0.16, 0.49, 0.51) });
    page.drawText(`${label} (p${i + 1})`, { x: 60, y: 120, size: 24 });
  }
  return Buffer.from(await doc.save());
}

describe('pdf-merge helpers', () => {
  it('validates a 1-page 16:9 Slide PDF and rejects >1 pages or invalid aspect ratio', async () => {
    const valid = await makeSlidePdf('Slide 1');
    const dims = await validateSingleSlidePdf(valid, '2:42');
    expect(dims).toEqual({ width: 1920, height: 1080 });

    const twoPages = await makeSlidePdf('Two Pages', 1920, 1080, 2);
    await expect(validateSingleSlidePdf(twoPages, '2:42')).rejects.toThrow(/2 pages/);

    const square = await makeSlidePdf('Square', 1000, 1000, 1);
    await expect(validateSingleSlidePdf(square, '2:42')).rejects.toThrow(/16:9/);
  });

  it('merges 1, 2, and 4 Slide PDFs in exact presentation order preserving 16:9 dimensions and vector streams', async () => {
    const s1 = await makeSlidePdf('Slide A');
    const s2 = await makeSlidePdf('Slide B');
    const s3 = await makeSlidePdf('Slide C');
    const s4 = await makeSlidePdf('Slide D');

    const res1 = await mergeSlidePdfs([{ slideId: '1:1', pdfBytes: s1 }]);
    expect(res1.pageCount).toBe(1);
    expect(res1.pageDimensions).toEqual([{ width: 1920, height: 1080 }]);

    const res2 = await mergeSlidePdfs([
      { slideId: '1:1', pdfBytes: s1 },
      { slideId: '1:2', pdfBytes: s2 },
    ]);
    expect(res2.pageCount).toBe(2);

    const res4 = await mergeSlidePdfs([
      { slideId: '1:1', pdfBytes: s1 },
      { slideId: '1:2', pdfBytes: s2 },
      { slideId: '2:1', pdfBytes: s3 },
      { slideId: '2:2', pdfBytes: s4 },
    ]);
    expect(res4.pageCount).toBe(4);
    expect(res4.pageDimensions).toHaveLength(4);
    expect(res4.mergedBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(res4.mergedBytes.subarray(res4.mergedBytes.byteLength - 64).toString('latin1')).toContain('%%EOF');

    const loaded = await PDFDocument.load(res4.mergedBytes);
    expect(loaded.getPageCount()).toBe(4);
    for (let i = 0; i < 4; i++) {
      expect(loaded.getPage(i).getSize()).toEqual({ width: 1920, height: 1080 });
    }
    // Verify no PNG XObject rasterization was introduced
    expect(res4.mergedBytes.toString('latin1')).not.toContain('/Subtype /Image');
  });

  it('rejects empty, corrupted, or multi-page source PDFs during merge', async () => {
    await expect(mergeSlidePdfs([])).rejects.toThrow(/no Slide PDFs/);
    await expect(
      mergeSlidePdfs([{ slideId: '1:1', pdfBytes: Buffer.from('%PDF-1.7\ncorrupt\n%%EOF\n') }]),
    ).rejects.toThrow(/Failed to parse/);
    const twoPage = await makeSlidePdf('Bad', 1920, 1080, 2);
    await expect(mergeSlidePdfs([{ slideId: '1:1', pdfBytes: twoPage }])).rejects.toThrow(/2 pages/);
  });
});
