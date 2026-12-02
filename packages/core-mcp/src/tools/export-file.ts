/**
 * Local chunked PDF export tool (`export_to_file`).
 *
 * Resolves SLIDE_GRID / SLIDE_ROW / SLIDE targets in presentation order,
 * exports each native SLIDE individually via plugin-internal chunked transfer
 * (`export_file_start` -> `export_file_chunk` -> `export_file_release`),
 * validates each 1-page 16:9 PDF, merges them locally with `pdf-lib`, and
 * atomically publishes the final multi-page PDF to `~/Downloads/FigCraft Exports`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Bridge } from '../bridge.js';
import type { McpResponse } from './logic/node-logic.js';
import {
  assertPdfSignatureAndEof,
  mergeSlidePdfs,
  type PageDimensions,
  type SlidePdfInput,
  validateSingleSlidePdf,
} from './pdf-merge.js';

const CHUNK_SIZE_BYTES = 16 * 1024;
const MAX_DECK_PDF_BYTES = 50 * 1024 * 1024; // 50 MiB total deck cap
const RESOLVE_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 60_000;
const CHUNK_TIMEOUT_MS = 30_000;
const RELEASE_TIMEOUT_MS = 10_000;

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

export interface ResolvedExportSlide {
  id: string;
  name: string;
  rowIndex: number;
  colIndex: number;
  parentId: string | null;
  isSkippedSlide: boolean;
}

export interface ExportResolveTargetsResult {
  targetNodeId: string;
  targetNodeType: string;
  totalSlideCount: number;
  slidesToExport: ResolvedExportSlide[];
  skippedSlideIds: string[];
}

export interface ExportFileStartResult {
  transferId: string;
  nodeId: string;
  nodeType: string;
  format: string;
  byteLength: number;
  mimeType: string;
  chunkSize?: number;
  createdAt?: string;
}

export interface ExportFileChunkResult {
  transferId: string;
  offset: number;
  nextOffset: number;
  byteCount: number;
  base64: string;
  done: boolean;
}

export interface PerSlideExportSummary {
  slideId: string;
  name: string;
  rowIndex: number;
  colIndex: number;
  pageNumber: number;
  bytes: number;
  pageDimensions: PageDimensions;
}

export interface ExportToFileResult {
  ok: true;
  outputPath: string;
  filePath: string;
  filename: string;
  format: 'PDF';
  targetNodeId: string;
  targetNodeType: string;
  slideCount: number;
  exportedSlideIds: string[];
  skippedSlideIds: string[];
  pageCount: number;
  pageCountVerified: true;
  totalBytes: number;
  bytesWritten: number;
  sha256: string;
  pdfHeaderValid: true;
  pdfEofValid: true;
  pageDimensions: PageDimensions[];
  perSlideExportSummary: PerSlideExportSummary[];
}

export function getDefaultExportDir(): string {
  return path.join(os.homedir(), 'Downloads', 'FigCraft Exports');
}

function formatTimestampForFilename(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`;
}

export function sanitizeOutputFilename(rawFilename?: string): string {
  if (rawFilename === undefined || rawFilename.trim() === '') {
    return `figcraft-presentation-${formatTimestampForFilename()}.pdf`;
  }

  const trimmed = rawFilename.trim();
  if (trimmed.includes('..')) {
    throw new Error(`Invalid filename "${rawFilename}": path traversal ("..") is not allowed.`);
  }
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`Invalid filename "${rawFilename}": directory separators and absolute paths are not allowed.`);
  }
  if (INVALID_FILENAME_CHARS.test(trimmed) || hasControlChar(trimmed)) {
    throw new Error(`Invalid filename "${rawFilename}": contains unsupported filename characters.`);
  }

  const stem = trimmed.toLowerCase().endsWith('.pdf') ? trimmed.slice(0, -4) : trimmed;
  const cleanStem = stem.trim().replace(/\.+$/, '');
  if (!cleanStem || WINDOWS_RESERVED_NAMES.test(cleanStem)) {
    throw new Error(`Invalid filename "${rawFilename}": empty or reserved system filename.`);
  }

  return `${cleanStem}.pdf`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveCollisionSafePath(
  dir: string,
  filename: string,
): Promise<{ finalPath: string; finalName: string }> {
  const ext = path.extname(filename);
  const stem = filename.slice(0, -ext.length);

  let candidateName = filename;
  let candidatePath = path.join(dir, candidateName);
  let suffix = 1;

  while (await fileExists(candidatePath)) {
    candidateName = `${stem}-${suffix}${ext}`;
    candidatePath = path.join(dir, candidateName);
    suffix++;
  }

  return { finalPath: candidatePath, finalName: candidateName };
}

async function transferSingleSlidePdf(
  bridge: Bridge,
  slide: ResolvedExportSlide,
  stagingDir: string,
  index: number,
  remainingBudgetBytes: number,
): Promise<{ slidePdfPath: string; pdfBytes: Buffer; pageDimensions: PageDimensions }> {
  const start = (await bridge.request(
    'export_file_start',
    { nodeId: slide.id, format: 'PDF' },
    START_TIMEOUT_MS,
  )) as ExportFileStartResult;

  if (!start || typeof start.transferId !== 'string' || typeof start.byteLength !== 'number' || start.byteLength <= 0) {
    throw new Error(`export_file_start returned invalid transfer metadata for slide ${slide.id}.`);
  }
  if (start.nodeType !== 'SLIDE') {
    throw new Error(`Expected target type SLIDE for ${slide.id}, got "${start.nodeType}".`);
  }
  if (start.format.toUpperCase() !== 'PDF') {
    throw new Error(`Expected format PDF for slide ${slide.id}, got "${start.format}".`);
  }
  if (start.byteLength > remainingBudgetBytes) {
    throw new Error(
      `Slide ${slide.id} PDF (${start.byteLength} bytes) exceeds remaining deck size budget (${remainingBudgetBytes} bytes of ${MAX_DECK_PDF_BYTES} max).`,
    );
  }

  const transferId = start.transferId;
  const expectedLength = start.byteLength;
  const slidePdfPath = path.join(stagingDir, `slide-${String(index).padStart(4, '0')}.pdf`);
  let fileHandle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    fileHandle = await open(slidePdfPath, 'wx');
    let offset = 0;

    while (offset < expectedLength) {
      const chunk = (await bridge.request(
        'export_file_chunk',
        { transferId, offset, chunkSize: CHUNK_SIZE_BYTES },
        CHUNK_TIMEOUT_MS,
      )) as ExportFileChunkResult;

      if (!chunk || chunk.transferId !== transferId) {
        throw new Error(`Chunk response transferId mismatch for slide ${slide.id} (expected ${transferId}).`);
      }
      if (chunk.offset !== offset) {
        throw new Error(`Chunk offset mismatch for slide ${slide.id}: expected ${offset}, got ${chunk.offset}.`);
      }
      if (typeof chunk.base64 !== 'string' || typeof chunk.byteCount !== 'number' || chunk.byteCount <= 0) {
        throw new Error(`Invalid chunk payload for slide ${slide.id} at offset ${offset}.`);
      }
      if (chunk.nextOffset !== offset + chunk.byteCount) {
        throw new Error(
          `Invalid nextOffset ${chunk.nextOffset} for slide ${slide.id} (offset ${offset} + byteCount ${chunk.byteCount}).`,
        );
      }

      const decoded = Buffer.from(chunk.base64, 'base64');
      if (decoded.byteLength !== chunk.byteCount) {
        throw new Error(
          `Decoded chunk length ${decoded.byteLength} does not match reported byteCount ${chunk.byteCount} for slide ${slide.id}.`,
        );
      }
      if (offset + decoded.byteLength > expectedLength) {
        throw new Error(
          `Received bytes (${offset + decoded.byteLength}) exceed announced byteLength (${expectedLength}) for slide ${slide.id}.`,
        );
      }

      await fileHandle.write(decoded, 0, decoded.byteLength, offset);
      offset = chunk.nextOffset;
      if (chunk.done && offset !== expectedLength) {
        throw new Error(`Transfer reported done=true at ${offset}/${expectedLength} bytes for slide ${slide.id}.`);
      }
    }

    if (offset !== expectedLength) {
      throw new Error(`Incomplete transfer for slide ${slide.id}: wrote ${offset} of ${expectedLength} bytes.`);
    }

    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = null;

    const slideStats = await stat(slidePdfPath);
    if (slideStats.size !== expectedLength) {
      throw new Error(
        `Staged slide ${slide.id} file size ${slideStats.size} does not match expected ${expectedLength} bytes.`,
      );
    }

    const pdfBytes = await readFile(slidePdfPath);
    const pageDimensions = await validateSingleSlidePdf(pdfBytes, slide.id);

    return { slidePdfPath, pdfBytes, pageDimensions };
  } finally {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    await bridge.request('export_file_release', { transferId }, RELEASE_TIMEOUT_MS).catch(() => {});
  }
}

export async function exportToFileLogic(
  bridge: Bridge,
  params: { nodeId: string; format?: string; filename?: string; includeSkippedSlides?: boolean },
  options?: { outputDir?: string },
): Promise<McpResponse> {
  const format = (params.format ?? 'PDF').toUpperCase();
  if (format !== 'PDF') {
    throw new Error(`Unsupported format "${format}". Only "PDF" is currently supported by export_to_file.`);
  }

  const safeFilename = sanitizeOutputFilename(params.filename);
  const outputDir = options?.outputDir ?? getDefaultExportDir();
  await mkdir(outputDir, { recursive: true });

  const resolved = (await bridge.request(
    'export_resolve_targets',
    { nodeId: params.nodeId, includeSkippedSlides: Boolean(params.includeSkippedSlides) },
    RESOLVE_TIMEOUT_MS,
  )) as ExportResolveTargetsResult;

  if (!resolved || !Array.isArray(resolved.slidesToExport) || resolved.slidesToExport.length === 0) {
    throw new Error(`No exportable slides resolved for target node ${params.nodeId}.`);
  }

  const stagingDir = await mkdtemp(path.join(outputDir, '.figcraft-stage-'));
  let mergedHandle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    const slideInputs: SlidePdfInput[] = [];
    const perSlideExportSummary: PerSlideExportSummary[] = [];
    let totalRawSlideBytes = 0;

    for (let i = 0; i < resolved.slidesToExport.length; i++) {
      const slide = resolved.slidesToExport[i]!;
      const remainingBudget = MAX_DECK_PDF_BYTES - totalRawSlideBytes;
      const { pdfBytes, pageDimensions } = await transferSingleSlidePdf(bridge, slide, stagingDir, i, remainingBudget);

      totalRawSlideBytes += pdfBytes.byteLength;
      slideInputs.push({ slideId: slide.id, pdfBytes });
      perSlideExportSummary.push({
        slideId: slide.id,
        name: slide.name,
        rowIndex: slide.rowIndex,
        colIndex: slide.colIndex,
        pageNumber: i + 1,
        bytes: pdfBytes.byteLength,
        pageDimensions,
      });
    }

    const merged = await mergeSlidePdfs(slideInputs);
    if (merged.pageCount !== resolved.slidesToExport.length) {
      throw new Error(
        `Merged PDF page count (${merged.pageCount}) does not match exported Slide count (${resolved.slidesToExport.length}).`,
      );
    }

    const mergedTempPath = path.join(stagingDir, `merged-${randomUUID()}.pdf`);
    mergedHandle = await open(mergedTempPath, 'wx');
    await mergedHandle.write(merged.mergedBytes, 0, merged.mergedBytes.byteLength, 0);
    await mergedHandle.sync();
    await mergedHandle.close();
    mergedHandle = null;

    const mergedTempStats = await stat(mergedTempPath);
    if (mergedTempStats.size !== merged.mergedBytes.byteLength) {
      throw new Error(
        `Merged temp file size ${mergedTempStats.size} does not match expected ${merged.mergedBytes.byteLength} bytes.`,
      );
    }

    assertPdfSignatureAndEof(merged.mergedBytes, 'Merged presentation PDF');
    const sha256 = createHash('sha256').update(merged.mergedBytes).digest('hex');

    const { finalPath, finalName } = await resolveCollisionSafePath(outputDir, safeFilename);
    await rename(mergedTempPath, finalPath);

    const finalStats = await stat(finalPath);
    if (finalStats.size !== merged.mergedBytes.byteLength) {
      throw new Error(
        `Published file size ${finalStats.size} does not match expected ${merged.mergedBytes.byteLength} bytes.`,
      );
    }

    const payload: ExportToFileResult = {
      ok: true,
      outputPath: finalPath,
      filePath: finalPath,
      filename: finalName,
      format: 'PDF',
      targetNodeId: resolved.targetNodeId,
      targetNodeType: resolved.targetNodeType,
      slideCount: resolved.slidesToExport.length,
      exportedSlideIds: resolved.slidesToExport.map((s) => s.id),
      skippedSlideIds: resolved.skippedSlideIds ?? [],
      pageCount: merged.pageCount,
      pageCountVerified: true,
      totalBytes: finalStats.size,
      bytesWritten: finalStats.size,
      sha256,
      pdfHeaderValid: true,
      pdfEofValid: true,
      pageDimensions: merged.pageDimensions,
      perSlideExportSummary,
    };

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    };
  } finally {
    if (mergedHandle) {
      await mergedHandle.close().catch(() => {});
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function registerExportFileTools(server: McpServer, bridge: Bridge): void {
  server.tool(
    'export_to_file',
    'Export a native Figma Slides target (SLIDE_GRID, SLIDE_ROW, or SLIDE) as a multi-page PDF ' +
      '(one 16:9 page per included Slide) written locally to ~/Downloads/FigCraft Exports. Returns metadata only.',
    {
      nodeId: z.string().describe('Target SLIDE_GRID, SLIDE_ROW, or SLIDE node ID to export'),
      format: z.enum(['PDF']).optional().describe('Export format (only PDF is supported)'),
      filename: z
        .string()
        .optional()
        .describe('Optional output filename (no path separators or ".."; .pdf extension enforced)'),
      includeSkippedSlides: z.boolean().optional().describe('Include Slides marked as isSkippedSlide (default: false)'),
    },
    async ({ nodeId, format, filename, includeSkippedSlides }) => {
      return exportToFileLogic(bridge, { nodeId, format, filename, includeSkippedSlides });
    },
  );
}
