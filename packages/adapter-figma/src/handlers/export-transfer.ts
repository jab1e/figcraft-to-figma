/**
 * Plugin-internal chunked binary export transfer handlers:
 *   - export_file_start
 *   - export_file_chunk
 *   - export_file_release
 *
 * These methods are NOT exposed as user-facing MCP tools. They are orchestrated
 * by the MCP server's `export_to_file` tool so large PDFs never cross the
 * 50,000-character MCP response-size guard in a single message.
 */

import { registerHandler } from '../registry.js';
import { assertHandler, HandlerError } from '../utils/handler-error.js';
import { findNodeByIdAsync } from '../utils/node-lookup.js';

export const EXPORT_TRANSFER_LIMITS = {
  MAX_PDF_BYTES: 50 * 1024 * 1024, // 50 MiB
  MAX_CONCURRENT_TRANSFERS: 1,
  IDLE_TTL_MS: 5 * 60 * 1000, // 5 minutes
  TOTAL_TTL_MS: 15 * 60 * 1000, // 15 minutes
  CHUNK_SIZE_BYTES: 16 * 1024, // 16 KiB (~21.8 KB base64)
  EXPORT_ASYNC_TIMEOUT_MS: 45_000, // 45s (< 60s MCP bridge timeout)
} as const;

const ALLOWED_SLIDE_TARGET_TYPES = new Set(['SLIDE_GRID', 'SLIDE_ROW', 'SLIDE']);

interface ActiveTransfer {
  id: string;
  nodeId: string;
  nodeType: string;
  format: 'PDF';
  bytes: Uint8Array;
  byteLength: number;
  nextOffset: number;
  createdAt: number;
  lastAccessedAt: number;
}

const activeTransfers = new Map<string, ActiveTransfer>();
let transferCounter = 0;

function isTransferExpired(transfer: ActiveTransfer, now: number): boolean {
  if (now - transfer.lastAccessedAt > EXPORT_TRANSFER_LIMITS.IDLE_TTL_MS) return true;
  if (now - transfer.createdAt > EXPORT_TRANSFER_LIMITS.TOTAL_TTL_MS) return true;
  return false;
}

export function pruneExpiredTransfers(now = Date.now()): number {
  let pruned = 0;
  for (const [id, transfer] of activeTransfers.entries()) {
    if (isTransferExpired(transfer, now)) {
      activeTransfers.delete(id);
      pruned++;
    }
  }
  return pruned;
}

/** Visible for unit tests. */
export function clearActiveTransfersForTest(): void {
  activeTransfers.clear();
  transferCounter = 0;
}

/** Visible for unit tests. */
export function getActiveTransferCountForTest(): number {
  return activeTransfers.size;
}

function generateTransferId(now: number): string {
  transferCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `xfer-${now.toString(36)}-${transferCounter}-${rand}`;
}

interface SlideLikeNode {
  id: string;
  name?: string;
  type: string;
  isSkippedSlide?: boolean;
  parent?: { id?: string; type?: string } | null;
  children?: ReadonlyArray<SlideLikeNode>;
}

export interface ResolvedExportSlide {
  id: string;
  name: string;
  rowIndex: number;
  colIndex: number;
  parentId: string | null;
  isSkippedSlide: boolean;
}

export function registerExportTransferHandlers(): void {
  registerHandler('export_resolve_targets', async (params) => {
    const editorType = (figma as unknown as { editorType?: string }).editorType;
    assertHandler(
      editorType === 'slides',
      `export_resolve_targets requires Figma Slides editor (current editorType: "${editorType ?? 'unknown'}").`,
      'WRONG_EDITOR_TYPE',
    );

    const nodeId = params.nodeId;
    assertHandler(
      typeof nodeId === 'string' && nodeId.trim().length > 0,
      'nodeId must be a non-empty string.',
      'INVALID_PARAM',
    );
    const includeSkippedSlides = Boolean(params.includeSkippedSlides);

    const node = await findNodeByIdAsync(nodeId);
    assertHandler(node !== null, `Node not found: ${nodeId}`, 'NOT_FOUND');
    assertHandler(
      ALLOWED_SLIDE_TARGET_TYPES.has(node.type),
      `Unsupported node type "${node.type}" for slide PDF export. Allowed types: SLIDE_GRID, SLIDE_ROW, SLIDE.`,
      'UNSUPPORTED_NODE_TYPE',
    );

    const target = node as unknown as SlideLikeNode;
    const slidesToExport: ResolvedExportSlide[] = [];
    const skippedSlideIds: string[] = [];
    let totalSlideCount = 0;

    const collectSlide = (slide: SlideLikeNode, rowIndex: number, colIndex: number, expectedRowId: string | null) => {
      assertHandler(
        slide.type === 'SLIDE',
        `Expected SLIDE node inside SLIDE_ROW, got "${slide.type}" (${slide.id}).`,
        'INVALID_HIERARCHY',
      );
      if (expectedRowId !== null && slide.parent?.id) {
        assertHandler(
          slide.parent.id === expectedRowId,
          `SLIDE ${slide.id} parent mismatch (expected ${expectedRowId}, got ${slide.parent.id}).`,
          'INVALID_HIERARCHY',
        );
      }

      totalSlideCount++;
      const skipped = Boolean(slide.isSkippedSlide);
      if (skipped && !includeSkippedSlides) {
        skippedSlideIds.push(slide.id);
        return;
      }

      slidesToExport.push({
        id: slide.id,
        name: typeof slide.name === 'string' ? slide.name : '',
        rowIndex,
        colIndex,
        parentId: slide.parent?.id ?? expectedRowId,
        isSkippedSlide: skipped,
      });
    };

    if (target.type === 'SLIDE_GRID') {
      const rows = target.children ?? [];
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        const rowNode = rows[rowIndex]!;
        assertHandler(
          rowNode.type === 'SLIDE_ROW',
          `Expected SLIDE_ROW inside SLIDE_GRID ${target.id}, got "${rowNode.type}" (${rowNode.id}).`,
          'INVALID_HIERARCHY',
        );
        const slideNodes = rowNode.children ?? [];
        for (let colIndex = 0; colIndex < slideNodes.length; colIndex++) {
          collectSlide(slideNodes[colIndex]!, rowIndex, colIndex, rowNode.id);
        }
      }
    } else if (target.type === 'SLIDE_ROW') {
      const slideNodes = target.children ?? [];
      for (let colIndex = 0; colIndex < slideNodes.length; colIndex++) {
        collectSlide(slideNodes[colIndex]!, 0, colIndex, target.id);
      }
    } else {
      // Single SLIDE
      assertHandler(
        target.parent?.type === 'SLIDE_ROW',
        `SLIDE ${target.id} has unexpected parent type "${target.parent?.type ?? 'null'}" (expected "SLIDE_ROW").`,
        'INVALID_HIERARCHY',
      );
      collectSlide(target, 0, 0, target.parent?.id ?? null);
    }

    assertHandler(
      slidesToExport.length > 0,
      totalSlideCount === 0
        ? `No native SLIDE nodes found under ${target.type} ${target.id}.`
        : `All ${totalSlideCount} native SLIDE(s) under ${target.type} ${target.id} are marked as skipped (pass includeSkippedSlides: true to include them).`,
      'NO_EXPORTABLE_SLIDES',
    );

    return {
      targetNodeId: target.id,
      targetNodeType: target.type,
      totalSlideCount,
      slidesToExport,
      skippedSlideIds,
    };
  });

  registerHandler('export_file_start', async (params) => {
    const now = Date.now();
    pruneExpiredTransfers(now);

    const editorType = (figma as unknown as { editorType?: string }).editorType;
    assertHandler(
      editorType === 'slides',
      `export_file_start requires Figma Slides editor (current editorType: "${editorType ?? 'unknown'}").`,
      'WRONG_EDITOR_TYPE',
    );

    const format = typeof params.format === 'string' ? params.format.toUpperCase() : 'PDF';
    assertHandler(
      format === 'PDF',
      `Unsupported export format "${format}". Only "PDF" is supported.`,
      'UNSUPPORTED_FORMAT',
    );

    const nodeId = params.nodeId;
    assertHandler(
      typeof nodeId === 'string' && nodeId.trim().length > 0,
      'nodeId must be a non-empty string.',
      'INVALID_PARAM',
    );

    if (activeTransfers.size >= EXPORT_TRANSFER_LIMITS.MAX_CONCURRENT_TRANSFERS) {
      const existing = activeTransfers.values().next().value as ActiveTransfer | undefined;
      const idleRemainingSec = existing
        ? Math.max(0, Math.ceil((EXPORT_TRANSFER_LIMITS.IDLE_TTL_MS - (now - existing.lastAccessedAt)) / 1000))
        : 0;
      throw new HandlerError(
        `Transfer map full (max ${EXPORT_TRANSFER_LIMITS.MAX_CONCURRENT_TRANSFERS} concurrent transfer). ` +
          `Active transfer "${existing?.id ?? 'unknown'}" expires in ~${idleRemainingSec}s.`,
        'TRANSFER_BUSY',
      );
    }

    const node = await findNodeByIdAsync(nodeId);
    assertHandler(node !== null, `Node not found: ${nodeId}`, 'NOT_FOUND');
    assertHandler(
      ALLOWED_SLIDE_TARGET_TYPES.has(node.type),
      `Unsupported node type "${node.type}" for slide PDF export. Allowed types: SLIDE_GRID, SLIDE_ROW, SLIDE.`,
      'UNSUPPORTED_NODE_TYPE',
    );
    assertHandler(
      'exportAsync' in node && typeof (node as { exportAsync?: unknown }).exportAsync === 'function',
      `Node ${nodeId} does not support exportAsync.`,
      'NOT_EXPORTABLE',
    );

    const exportNode = node as SceneNode & { exportAsync: (settings: ExportSettings) => Promise<Uint8Array> };

    let timer: ReturnType<typeof setTimeout> | undefined;
    let bytes: Uint8Array;
    try {
      bytes = await Promise.race([
        exportNode.exportAsync({ format: 'PDF' }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new HandlerError(
                  `PDF export timed out after ${EXPORT_TRANSFER_LIMITS.EXPORT_ASYNC_TIMEOUT_MS / 1000}s for node ${nodeId}.`,
                  'EXPORT_TIMEOUT',
                ),
              ),
            EXPORT_TRANSFER_LIMITS.EXPORT_ASYNC_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err) {
      if (err instanceof HandlerError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new HandlerError(`exportAsync({ format: "PDF" }) failed for ${nodeId}: ${msg}`, 'EXPORT_FAILED');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    assertHandler(
      bytes instanceof Uint8Array && bytes.byteLength > 0,
      `exportAsync({ format: "PDF" }) returned an empty PDF for node ${nodeId}.`,
      'EMPTY_EXPORT',
    );
    assertHandler(
      bytes.byteLength <= EXPORT_TRANSFER_LIMITS.MAX_PDF_BYTES,
      `Exported PDF (${bytes.byteLength} bytes) exceeds maximum allowed size (${EXPORT_TRANSFER_LIMITS.MAX_PDF_BYTES} bytes).`,
      'PDF_TOO_LARGE',
    );

    const transferId = generateTransferId(now);
    const createdAt = new Date(now).toISOString();

    activeTransfers.set(transferId, {
      id: transferId,
      nodeId,
      nodeType: node.type,
      format: 'PDF',
      bytes,
      byteLength: bytes.byteLength,
      nextOffset: 0,
      createdAt: now,
      lastAccessedAt: now,
    });

    return {
      transferId,
      nodeId,
      nodeType: node.type,
      format: 'PDF',
      byteLength: bytes.byteLength,
      mimeType: 'application/pdf',
      chunkSize: EXPORT_TRANSFER_LIMITS.CHUNK_SIZE_BYTES,
      createdAt,
    };
  });

  registerHandler('export_file_chunk', async (params) => {
    const now = Date.now();
    const transferId = params.transferId;
    assertHandler(typeof transferId === 'string' && transferId.length > 0, 'transferId is required.', 'INVALID_PARAM');

    const transfer = activeTransfers.get(transferId);
    assertHandler(transfer !== undefined, `Unknown transfer ID: ${transferId}`, 'UNKNOWN_TRANSFER');

    if (isTransferExpired(transfer, now)) {
      activeTransfers.delete(transferId);
      throw new HandlerError(`Transfer "${transferId}" has expired.`, 'TRANSFER_EXPIRED');
    }

    const offset = params.offset;
    assertHandler(
      typeof offset === 'number' && Number.isInteger(offset) && offset >= 0,
      `Invalid offset: ${JSON.stringify(offset)}. Expected a non-negative integer.`,
      'INVALID_OFFSET',
    );
    assertHandler(
      offset === transfer.nextOffset,
      `Out-of-order or repeated chunk offset ${offset} (expected ${transfer.nextOffset}).`,
      'INVALID_OFFSET',
    );
    assertHandler(
      offset < transfer.byteLength,
      `Offset ${offset} is at or beyond byteLength ${transfer.byteLength}.`,
      'INVALID_OFFSET',
    );

    const requestedSize = params.chunkSize;
    let effectiveSize: number = EXPORT_TRANSFER_LIMITS.CHUNK_SIZE_BYTES;
    if (requestedSize !== undefined) {
      assertHandler(
        typeof requestedSize === 'number' && Number.isInteger(requestedSize) && requestedSize > 0,
        `Invalid chunkSize: ${JSON.stringify(requestedSize)}. Expected a positive integer.`,
        'INVALID_CHUNK_SIZE',
      );
      effectiveSize = Math.min(requestedSize, EXPORT_TRANSFER_LIMITS.CHUNK_SIZE_BYTES);
    }

    const end = Math.min(offset + effectiveSize, transfer.byteLength);
    const slice = transfer.bytes.subarray(offset, end);
    const base64 = figma.base64Encode(slice);

    transfer.nextOffset = end;
    transfer.lastAccessedAt = now;

    return {
      transferId,
      offset,
      nextOffset: end,
      byteCount: end - offset,
      base64,
      done: end >= transfer.byteLength,
    };
  });

  registerHandler('export_file_release', async (params) => {
    const transferId = params.transferId;
    assertHandler(typeof transferId === 'string' && transferId.length > 0, 'transferId is required.', 'INVALID_PARAM');

    const existed = activeTransfers.delete(transferId);
    return {
      ok: true,
      released: existed,
      transferId,
    };
  });
}
