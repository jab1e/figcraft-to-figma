import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bridge } from '../../packages/core-mcp/src/bridge.js';
import { exportToFileLogic, sanitizeOutputFilename } from '../../packages/core-mcp/src/tools/export-file.js';

async function makeRealSlidePdf(label: string, width = 1920, height = 1080, pageCount = 1): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([width, height]);
    page.drawRectangle({ x: 80, y: 80, width: 320, height: 120, color: rgb(0.09, 0.17, 0.3) });
    page.drawText(label, { x: 100, y: 140, size: 28 });
  }
  return Buffer.from(await doc.save());
}

describe('core-mcp export_to_file (multi-slide PDF)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'figcraft-export-file-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createMockBridgeForSlides(
    slideMap: Record<string, { name: string; pdfBytes: Buffer; rowIndex?: number; colIndex?: number }>,
    options: { targetNodeId?: string; targetNodeType?: string; skippedSlideIds?: string[] } = {},
  ) {
    const CHUNK = 16 * 1024;
    const calls: Array<{ method: string; nodeId?: string }> = [];
    const activeTransfers = new Map<string, { slideId: string; bytes: Buffer }>();
    let xferSeq = 0;

    const bridge = {
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, nodeId: params.nodeId as string | undefined });

        if (method === 'export_resolve_targets') {
          const slides = Object.entries(slideMap).map(([id, info], idx) => ({
            id,
            name: info.name,
            rowIndex: info.rowIndex ?? 0,
            colIndex: info.colIndex ?? idx,
            parentId: '2:46',
            isSkippedSlide: false,
          }));
          return {
            targetNodeId: options.targetNodeId ?? '0:3',
            targetNodeType: options.targetNodeType ?? 'SLIDE_GRID',
            totalSlideCount: slides.length + (options.skippedSlideIds?.length ?? 0),
            slidesToExport: slides,
            skippedSlideIds: options.skippedSlideIds ?? [],
          };
        }

        if (method === 'export_file_start') {
          const slideId = params.nodeId as string;
          const entry = slideMap[slideId];
          if (!entry) throw new Error(`Unknown slide ${slideId}`);
          const transferId = `xfer-${++xferSeq}`;
          activeTransfers.set(transferId, { slideId, bytes: entry.pdfBytes });
          return {
            transferId,
            nodeId: slideId,
            nodeType: 'SLIDE',
            format: 'PDF',
            byteLength: entry.pdfBytes.byteLength,
            mimeType: 'application/pdf',
          };
        }

        if (method === 'export_file_chunk') {
          const xfer = activeTransfers.get(params.transferId as string)!;
          const offset = params.offset as number;
          const end = Math.min(offset + CHUNK, xfer.bytes.byteLength);
          const slice = xfer.bytes.subarray(offset, end);
          return {
            transferId: params.transferId,
            offset,
            nextOffset: end,
            byteCount: slice.byteLength,
            base64: slice.toString('base64'),
            done: end >= xfer.bytes.byteLength,
          };
        }

        if (method === 'export_file_release') {
          activeTransfers.delete(params.transferId as string);
          return { ok: true, released: true, transferId: params.transferId };
        }

        throw new Error(`Unexpected bridge method: ${method}`);
      }),
    } as unknown as Bridge;

    return { bridge, calls, activeTransfers };
  }

  it('exports 2 native Slides individually, merges into 2-page PDF, publishes atomically, and cleans staging dir', async () => {
    const pdf1 = await makeRealSlidePdf('Slide 1');
    const pdf2 = await makeRealSlidePdf('Slide 2');
    const { bridge, calls, activeTransfers } = createMockBridgeForSlides(
      {
        '2:42': { name: '1', pdfBytes: pdf1, rowIndex: 0, colIndex: 0 },
        '7:100': { name: 'T-003 Integration Test Slide', pdfBytes: pdf2, rowIndex: 0, colIndex: 1 },
      },
      { skippedSlideIds: ['9:99'] },
    );

    const res = await exportToFileLogic(bridge, { nodeId: '0:3', filename: 'deck-export' }, { outputDir: tempDir });
    const text = res.content[0]!.text!;
    expect(text).not.toContain(pdf1.toString('base64'));
    expect(text).not.toContain(pdf2.toString('base64'));

    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      filename: 'deck-export.pdf',
      format: 'PDF',
      targetNodeId: '0:3',
      targetNodeType: 'SLIDE_GRID',
      slideCount: 2,
      exportedSlideIds: ['2:42', '7:100'],
      skippedSlideIds: ['9:99'],
      pageCount: 2,
      pageCountVerified: true,
      pdfHeaderValid: true,
      pdfEofValid: true,
    });

    const diskBytes = await readFile(parsed.outputPath as string);
    expect(diskBytes.byteLength).toBe(parsed.totalBytes);
    expect(createHash('sha256').update(diskBytes).digest('hex')).toBe(parsed.sha256);

    const loaded = await PDFDocument.load(diskBytes);
    expect(loaded.getPageCount()).toBe(2);
    expect(activeTransfers.size).toBe(0);
    // No residual staging directory
    expect(await readdir(tempDir)).toEqual(['deck-export.pdf']);
    // Never called export_file_start on SLIDE_GRID 0:3 directly
    const startTargets = calls.filter((c) => c.method === 'export_file_start').map((c) => c.nodeId);
    expect(startTargets).toEqual(['2:42', '7:100']);
  });

  it('handles filename collisions without overwriting existing PDFs', async () => {
    const pdf1 = await makeRealSlidePdf('Single');
    await writeFile(path.join(tempDir, 'report.pdf'), Buffer.from('%PDF-1.4\nexisting\n%%EOF\n'));
    const { bridge } = createMockBridgeForSlides(
      { '2:42': { name: '1', pdfBytes: pdf1 } },
      { targetNodeId: '2:42', targetNodeType: 'SLIDE' },
    );

    const res = await exportToFileLogic(bridge, { nodeId: '2:42', filename: 'report.pdf' }, { outputDir: tempDir });
    const parsed = JSON.parse(res.content[0]!.text!) as Record<string, unknown>;
    expect(parsed.filename).toBe('report-1.pdf');
    expect(parsed.pageCount).toBe(1);
    expect((await readdir(tempDir)).sort()).toEqual(['report-1.pdf', 'report.pdf']);
  });

  it('rejects path traversal, separators, absolute paths, and reserved names', () => {
    expect(() => sanitizeOutputFilename('../secret.pdf')).toThrow(/traversal/);
    expect(() => sanitizeOutputFilename('sub/file.pdf')).toThrow(/separators/);
    expect(() => sanitizeOutputFilename('C:\\temp\\file.pdf')).toThrow(/separators/);
    expect(() => sanitizeOutputFilename('bad<name>.pdf')).toThrow(/unsupported/);
    expect(() => sanitizeOutputFilename('CON.pdf')).toThrow(/reserved/);
  });

  it('cleans up staging dir and releases plugin transfer on mid-transfer failure', async () => {
    const calls: string[] = [];
    const bridge = {
      request: vi.fn(async (method: string) => {
        calls.push(method);
        if (method === 'export_resolve_targets') {
          return {
            targetNodeId: '0:3',
            targetNodeType: 'SLIDE_GRID',
            totalSlideCount: 1,
            slidesToExport: [
              { id: '2:42', name: '1', rowIndex: 0, colIndex: 0, parentId: '2:46', isSkippedSlide: false },
            ],
            skippedSlideIds: [],
          };
        }
        if (method === 'export_file_start') {
          return {
            transferId: 'xfer-fail-1',
            nodeId: '2:42',
            nodeType: 'SLIDE',
            format: 'PDF',
            byteLength: 32_768,
            mimeType: 'application/pdf',
          };
        }
        if (method === 'export_file_chunk') {
          throw new Error('Bridge disconnected mid-transfer');
        }
        if (method === 'export_file_release') {
          return { ok: true, released: true };
        }
        return {};
      }),
    } as unknown as Bridge;

    await expect(exportToFileLogic(bridge, { nodeId: '0:3' }, { outputDir: tempDir })).rejects.toThrow(/disconnected/);
    expect(calls).toEqual(['export_resolve_targets', 'export_file_start', 'export_file_chunk', 'export_file_release']);
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('rejects individual slide PDF with >1 page or invalid header/EOF and leaves no staging files', async () => {
    const twoPagePdf = await makeRealSlidePdf('Two Pages', 1920, 1080, 2);
    const { bridge: b1 } = createMockBridgeForSlides({ '2:42': { name: '1', pdfBytes: twoPagePdf } });
    await expect(exportToFileLogic(b1, { nodeId: '0:3' }, { outputDir: tempDir })).rejects.toThrow(/2 pages/);
    expect(await readdir(tempDir)).toEqual([]);

    const badHeader = Buffer.from('NOT-A-PDF\n%%EOF\n', 'ascii');
    const { bridge: b2 } = createMockBridgeForSlides({ '2:42': { name: '1', pdfBytes: badHeader } });
    await expect(exportToFileLogic(b2, { nodeId: '0:3' }, { outputDir: tempDir })).rejects.toThrow(/%PDF-/);
    expect(await readdir(tempDir)).toEqual([]);
  });
});
