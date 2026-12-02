/**
 * PDF validation and merging helpers using `pdf-lib`.
 *
 * Preserves native vector/text PDF pages via `PDFDocument.copyPages` (no
 * rasterization or raw binary concatenation).
 */

import type { PDFDocument as PDFDocumentType } from 'pdf-lib';

async function loadPdfDocument(bytes: Buffer): Promise<PDFDocumentType> {
  const { PDFDocument } = await import('pdf-lib');
  return PDFDocument.load(bytes);
}

async function createPdfDocument(): Promise<PDFDocumentType> {
  const { PDFDocument } = await import('pdf-lib');
  return PDFDocument.create();
}

export interface PageDimensions {
  width: number;
  height: number;
}

export interface SlidePdfInput {
  slideId: string;
  pdfBytes: Buffer;
}

export interface MergedPdfResult {
  mergedBytes: Buffer;
  pageCount: number;
  pageDimensions: PageDimensions[];
}

const TARGET_ASPECT_RATIO = 16 / 9;
const ASPECT_RATIO_TOLERANCE = 0.05;

export function assertPdfSignatureAndEof(pdfBytes: Buffer, label = 'PDF'): void {
  if (pdfBytes.byteLength === 0) {
    throw new Error(`${label} is empty (0 bytes).`);
  }
  if (pdfBytes.byteLength < 5 || pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error(`${label} failed PDF signature check (missing "%PDF-" header).`);
  }
  const tailStart = Math.max(0, pdfBytes.byteLength - 1024);
  const tailText = pdfBytes.subarray(tailStart).toString('latin1');
  if (!tailText.includes('%%EOF')) {
    throw new Error(`${label} failed PDF EOF validation (missing "%%EOF" marker near end of file).`);
  }
}

export function assertAspectRatio16By9(width: number, height: number, label = 'PDF page'): void {
  if (!(width > 0 && height > 0)) {
    throw new Error(`${label} has invalid dimensions (${width}x${height}).`);
  }
  const ratio = width / height;
  if (Math.abs(ratio - TARGET_ASPECT_RATIO) > ASPECT_RATIO_TOLERANCE) {
    throw new Error(
      `${label} dimensions (${width.toFixed(2)}x${height.toFixed(2)}, ratio ${ratio.toFixed(3)}) do not match 16:9 presentation aspect ratio.`,
    );
  }
}

/**
 * Validate a single exported Slide PDF:
 * - non-empty, valid %PDF- header, valid %%EOF
 * - loadable by pdf-lib
 * - pageCount === 1
 * - 16:9 page aspect ratio
 */
export async function validateSingleSlidePdf(pdfBytes: Buffer, slideId: string): Promise<PageDimensions> {
  assertPdfSignatureAndEof(pdfBytes, `Slide ${slideId} PDF`);

  let doc: PDFDocumentType;
  let pageCount: number;
  try {
    doc = await loadPdfDocument(pdfBytes);
    pageCount = doc.getPageCount();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Slide ${slideId} PDF is corrupted or unreadable: ${msg}`);
  }

  if (pageCount !== 1) {
    throw new Error(`Slide ${slideId} PDF has ${pageCount} pages (expected exactly 1 page per native SLIDE).`);
  }

  const { width, height } = doc.getPage(0).getSize();
  assertAspectRatio16By9(width, height, `Slide ${slideId} PDF page`);

  return { width, height };
}

/**
 * Merge validated 1-page Slide PDFs into a single multi-page PDF in presentation order.
 */
export async function mergeSlidePdfs(slides: SlidePdfInput[]): Promise<MergedPdfResult> {
  if (slides.length === 0) {
    throw new Error('Cannot merge PDFs: no Slide PDFs provided.');
  }

  const mergedDoc = await createPdfDocument();
  const pageDimensions: PageDimensions[] = [];

  for (const entry of slides) {
    assertPdfSignatureAndEof(entry.pdfBytes, `Slide ${entry.slideId} PDF`);

    let srcDoc: PDFDocumentType;
    let srcCount: number;
    try {
      srcDoc = await loadPdfDocument(entry.pdfBytes);
      srcCount = srcDoc.getPageCount();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to parse Slide ${entry.slideId} PDF during merge: ${msg}`);
    }

    if (srcCount !== 1) {
      throw new Error(`Slide ${entry.slideId} PDF has ${srcCount} pages during merge (expected 1).`);
    }

    const { width, height } = srcDoc.getPage(0).getSize();
    assertAspectRatio16By9(width, height, `Slide ${entry.slideId} PDF page`);
    pageDimensions.push({ width, height });

    const [copiedPage] = await mergedDoc.copyPages(srcDoc, [0]);
    mergedDoc.addPage(copiedPage);
  }

  const saved = await mergedDoc.save();
  const mergedBytes = Buffer.from(saved);

  assertPdfSignatureAndEof(mergedBytes, 'Merged presentation PDF');

  // Re-verify merged PDF page count from the serialized output
  const verifiedDoc = await loadPdfDocument(mergedBytes);
  const finalPageCount = verifiedDoc.getPageCount();
  if (finalPageCount !== slides.length) {
    throw new Error(
      `Merged PDF page count (${finalPageCount}) does not match exported Slide count (${slides.length}).`,
    );
  }

  return {
    mergedBytes,
    pageCount: finalPageCount,
    pageDimensions,
  };
}
