import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearActiveTransfersForTest,
  EXPORT_TRANSFER_LIMITS,
  getActiveTransferCountForTest,
  pruneExpiredTransfers,
  registerExportTransferHandlers,
} from '../../packages/adapter-figma/src/handlers/export-transfer.js';
import { handlers } from '../../packages/adapter-figma/src/registry.js';
import { Bridge } from '../../packages/core-mcp/src/bridge.js';

describe('adapter-figma export-transfer handlers', () => {
  const originalFigma = (globalThis as Record<string, unknown>).figma;

  beforeEach(() => {
    handlers.clear();
    clearActiveTransfersForTest();
    registerExportTransferHandlers();
  });

  afterEach(() => {
    clearActiveTransfersForTest();
    if (originalFigma === undefined) {
      delete (globalThis as Record<string, unknown>).figma;
    } else {
      (globalThis as Record<string, unknown>).figma = originalFigma;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makePdfBytes(size: number): Uint8Array {
    const bytes = new Uint8Array(size);
    const header = Buffer.from('%PDF-1.7\n', 'ascii');
    const footer = Buffer.from('\n%%EOF\n', 'ascii');
    bytes.set(header, 0);
    for (let i = header.length; i < size - footer.length; i++) {
      bytes[i] = 65 + (i % 26);
    }
    bytes.set(footer, Math.max(header.length, size - footer.length));
    return bytes;
  }

  function installMockFigma(nodeMap: Record<string, unknown>, editorType = 'slides') {
    (globalThis as Record<string, unknown>).figma = {
      editorType,
      currentPage: { id: '0:1', name: 'Page 1', children: [] },
      getNodeByIdAsync: vi.fn(async (id: string) => nodeMap[id] ?? null),
      base64Encode: vi.fn((bytes: Uint8Array) => Buffer.from(bytes).toString('base64')),
    };
  }

  it('starts transfer with metadata only, chunks sequentially at <=16 KiB under 50k guard, and releases', async () => {
    const pdf = makePdfBytes(40_000); // > 2 chunks (16384 + 16384 + 7232)
    installMockFigma({
      '0:3': {
        id: '0:3',
        type: 'SLIDE_GRID',
        exportAsync: vi.fn(async () => pdf),
      },
    });

    const start = (await handlers.get('export_file_start')!({ nodeId: '0:3', format: 'PDF' })) as Record<
      string,
      unknown
    >;
    expect(start.transferId).toEqual(expect.any(String));
    expect(start.byteLength).toBe(40_000);
    expect(start.nodeType).toBe('SLIDE_GRID');
    expect(start.base64).toBeUndefined();
    expect(getActiveTransferCountForTest()).toBe(1);

    const chunks: Buffer[] = [];
    let offset = 0;
    let done = false;
    while (!done) {
      const chunk = (await handlers.get('export_file_chunk')!({
        transferId: start.transferId,
        offset,
        chunkSize: 100_000, // caller tries oversized chunk — must clamp to 16 KiB
      })) as Record<string, unknown>;

      // Must pass response-size guard without truncation
      const guarded = Bridge.guardResponseSize(chunk, 'export_file_chunk') as Record<string, unknown>;
      expect(guarded._error).toBeUndefined();
      expect(JSON.stringify(chunk).length).toBeLessThan(Bridge.MAX_RESPONSE_CHARS);

      const buf = Buffer.from(chunk.base64 as string, 'base64');
      expect(buf.byteLength).toBe(chunk.byteCount);
      expect(buf.byteLength).toBeLessThanOrEqual(EXPORT_TRANSFER_LIMITS.CHUNK_SIZE_BYTES);
      chunks.push(buf);
      offset = chunk.nextOffset as number;
      done = chunk.done as boolean;
    }

    expect(chunks).toHaveLength(3);
    expect(chunks[2]!.byteLength).toBe(7232);
    expect(Buffer.concat(chunks).equals(Buffer.from(pdf))).toBe(true);

    const rel1 = (await handlers.get('export_file_release')!({ transferId: start.transferId })) as Record<
      string,
      unknown
    >;
    expect(rel1).toMatchObject({ ok: true, released: true });
    expect(getActiveTransferCountForTest()).toBe(0);

    // Repeated release is safe/idempotent
    const rel2 = (await handlers.get('export_file_release')!({ transferId: start.transferId })) as Record<
      string,
      unknown
    >;
    expect(rel2).toMatchObject({ ok: true, released: false });
  });

  it('rejects wrong editorType, unsupported node type, missing node, and empty export', async () => {
    installMockFigma({}, 'figma');
    await expect(handlers.get('export_file_start')!({ nodeId: '0:3' })).rejects.toThrow(/Figma Slides editor/);

    installMockFigma({
      '9:1': { id: '9:1', type: 'FRAME', exportAsync: vi.fn(async () => makePdfBytes(100)) },
      '2:42': { id: '2:42', type: 'SLIDE', exportAsync: vi.fn(async () => new Uint8Array(0)) },
    });

    await expect(handlers.get('export_file_start')!({ nodeId: 'missing' })).rejects.toThrow(/Node not found/);
    await expect(handlers.get('export_file_start')!({ nodeId: '9:1' })).rejects.toThrow(/Unsupported node type/);
    await expect(handlers.get('export_file_start')!({ nodeId: '2:42' })).rejects.toThrow(/empty PDF/);
    expect(getActiveTransferCountForTest()).toBe(0);
  });

  it('enforces max PDF size and max concurrent transfers', async () => {
    const oversized = new Uint8Array(EXPORT_TRANSFER_LIMITS.MAX_PDF_BYTES + 1);
    installMockFigma({
      '2:42': { id: '2:42', type: 'SLIDE', exportAsync: vi.fn(async () => oversized) },
      '2:43': { id: '2:43', type: 'SLIDE', exportAsync: vi.fn(async () => makePdfBytes(1024)) },
    });

    await expect(handlers.get('export_file_start')!({ nodeId: '2:42' })).rejects.toThrow(/exceeds maximum/);
    expect(getActiveTransferCountForTest()).toBe(0);

    await handlers.get('export_file_start')!({ nodeId: '2:43' });
    await expect(handlers.get('export_file_start')!({ nodeId: '2:43' })).rejects.toThrow(/Transfer map full/);
  });

  it('rejects unknown transferId, out-of-order offset, and expired transfers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));

    installMockFigma({
      '2:42': { id: '2:42', type: 'SLIDE', exportAsync: vi.fn(async () => makePdfBytes(20_000)) },
    });

    await expect(handlers.get('export_file_chunk')!({ transferId: 'nope', offset: 0 })).rejects.toThrow(
      /Unknown transfer ID/,
    );

    const start = (await handlers.get('export_file_start')!({ nodeId: '2:42' })) as { transferId: string };
    await expect(handlers.get('export_file_chunk')!({ transferId: start.transferId, offset: 100 })).rejects.toThrow(
      /Out-of-order/,
    );

    vi.advanceTimersByTime(EXPORT_TRANSFER_LIMITS.IDLE_TTL_MS + 1000);
    await expect(handlers.get('export_file_chunk')!({ transferId: start.transferId, offset: 0 })).rejects.toThrow(
      /expired/,
    );
    expect(pruneExpiredTransfers()).toBe(0);
    expect(getActiveTransferCountForTest()).toBe(0);
  });

  it('export_resolve_targets resolves SLIDE_GRID in row-major order, handles SLIDE_ROW/SLIDE, and filters skipped slides', async () => {
    const slideA = {
      id: '2:42',
      name: 'A',
      type: 'SLIDE',
      isSkippedSlide: false,
      parent: { id: '2:46', type: 'SLIDE_ROW' },
    };
    const slideB = {
      id: '2:43',
      name: 'B',
      type: 'SLIDE',
      isSkippedSlide: true,
      parent: { id: '2:46', type: 'SLIDE_ROW' },
    };
    const slideC = {
      id: '2:44',
      name: 'C',
      type: 'SLIDE',
      isSkippedSlide: false,
      parent: { id: '2:47', type: 'SLIDE_ROW' },
    };
    const row0 = {
      id: '2:46',
      name: 'Row 0',
      type: 'SLIDE_ROW',
      parent: { id: '0:3', type: 'SLIDE_GRID' },
      children: [slideA, slideB],
    };
    const row1 = {
      id: '2:47',
      name: 'Row 1',
      type: 'SLIDE_ROW',
      parent: { id: '0:3', type: 'SLIDE_GRID' },
      children: [slideC],
    };
    const grid = { id: '0:3', name: 'Presentation', type: 'SLIDE_GRID', children: [row0, row1] };
    const emptyRow = {
      id: '2:48',
      name: 'Empty Row',
      type: 'SLIDE_ROW',
      parent: { id: '0:3', type: 'SLIDE_GRID' },
      children: [],
    };

    installMockFigma({
      '0:3': grid,
      '2:46': row0,
      '2:42': slideA,
      '2:48': emptyRow,
      '9:1': { id: '9:1', type: 'FRAME' },
    });

    const gridDefault = (await handlers.get('export_resolve_targets')!({ nodeId: '0:3' })) as Record<string, unknown>;
    expect(gridDefault.targetNodeType).toBe('SLIDE_GRID');
    expect((gridDefault.slidesToExport as Array<{ id: string }>).map((s) => s.id)).toEqual(['2:42', '2:44']);
    expect(gridDefault.skippedSlideIds).toEqual(['2:43']);

    const gridWithSkipped = (await handlers.get('export_resolve_targets')!({
      nodeId: '0:3',
      includeSkippedSlides: true,
    })) as Record<string, unknown>;
    expect((gridWithSkipped.slidesToExport as Array<{ id: string }>).map((s) => s.id)).toEqual([
      '2:42',
      '2:43',
      '2:44',
    ]);
    expect(gridWithSkipped.skippedSlideIds).toEqual([]);

    const rowRes = (await handlers.get('export_resolve_targets')!({ nodeId: '2:46' })) as Record<string, unknown>;
    expect(rowRes.targetNodeType).toBe('SLIDE_ROW');
    expect((rowRes.slidesToExport as Array<{ id: string }>).map((s) => s.id)).toEqual(['2:42']);

    const slideRes = (await handlers.get('export_resolve_targets')!({ nodeId: '2:42' })) as Record<string, unknown>;
    expect(slideRes.targetNodeType).toBe('SLIDE');
    expect((slideRes.slidesToExport as Array<{ id: string }>).map((s) => s.id)).toEqual(['2:42']);

    await expect(handlers.get('export_resolve_targets')!({ nodeId: '2:48' })).rejects.toThrow(/No native SLIDE/);
    await expect(handlers.get('export_resolve_targets')!({ nodeId: '9:1' })).rejects.toThrow(/Unsupported node type/);
  });
});
