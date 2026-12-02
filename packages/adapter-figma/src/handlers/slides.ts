/**
 * Native Figma Slides handlers — get_canvas_grid, create_slide, create_slide_row.
 *
 * Uses official Figma Slides Plugin APIs:
 *   - figma.getCanvasGrid()
 *   - figma.createSlide(row?, col?)
 *   - figma.createSlideRow(row?)
 */

import { registerHandler } from '../registry.js';
import { assertHandler, HandlerError } from '../utils/handler-error.js';

interface SlideCellNode {
  id: string;
  name: string;
  type: string;
  width?: number;
  height?: number;
  isSkippedSlide?: boolean;
  parent?: { id?: string; type?: string } | null;
}

interface SlideGridApi {
  editorType?: string;
  getCanvasGrid?: () => Array<Array<SlideCellNode | null | undefined>>;
  createSlide?: (row?: number, col?: number) => SlideCellNode;
  createSlideRow?: (row?: number) => SlideCellNode & { children?: ReadonlyArray<SlideCellNode> };
}

function getSlidesApi(): SlideGridApi {
  return figma as unknown as SlideGridApi;
}

function assertSlidesEditor(api: SlideGridApi): void {
  assertHandler(
    api.editorType === 'slides',
    `Operation requires Figma Slides editor (current editorType: "${api.editorType ?? 'unknown'}").`,
    'WRONG_EDITOR_TYPE',
  );
}

function parseOptionalNonNegativeInt(value: unknown, paramName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  assertHandler(
    typeof value === 'number' && Number.isInteger(value) && value >= 0,
    `${paramName} must be a non-negative integer (got ${JSON.stringify(value)}).`,
    'INVALID_PARAM',
  );
  return value;
}

function readNormalizedGrid(api: SlideGridApi) {
  assertHandler(
    typeof api.getCanvasGrid === 'function',
    'figma.getCanvasGrid() is not available in this Figma runtime.',
    'UNSUPPORTED_API',
  );
  const rawGrid = api.getCanvasGrid();
  assertHandler(Array.isArray(rawGrid), 'figma.getCanvasGrid() did not return an array.', 'UNEXPECTED_API_RESULT');

  const rows: Array<{
    rowIndex: number;
    slides: Array<{
      rowIndex: number;
      colIndex: number;
      id: string;
      name: string;
      type: string;
      width: number | null;
      height: number | null;
      isSkippedSlide: boolean;
      parentId: string | null;
      parentType: string | null;
    }>;
  }> = [];

  let slideCount = 0;

  for (let rowIndex = 0; rowIndex < rawGrid.length; rowIndex++) {
    const rawRow = rawGrid[rowIndex];
    if (!Array.isArray(rawRow)) continue;

    const slides: (typeof rows)[number]['slides'] = [];
    for (let colIndex = 0; colIndex < rawRow.length; colIndex++) {
      const cell = rawRow[colIndex];
      if (!cell || typeof cell !== 'object' || typeof cell.id !== 'string') continue;

      slideCount++;
      slides.push({
        rowIndex,
        colIndex,
        id: cell.id,
        name: typeof cell.name === 'string' ? cell.name : '',
        type: typeof cell.type === 'string' ? cell.type : 'UNKNOWN',
        width: typeof cell.width === 'number' ? cell.width : null,
        height: typeof cell.height === 'number' ? cell.height : null,
        isSkippedSlide: Boolean(cell.isSkippedSlide),
        parentId: cell.parent && typeof cell.parent.id === 'string' ? cell.parent.id : null,
        parentType: cell.parent && typeof cell.parent.type === 'string' ? cell.parent.type : null,
      });
    }

    rows.push({ rowIndex, slides });
  }

  return {
    editorType: api.editorType ?? 'slides',
    rowCount: rows.length,
    slideCount,
    rows,
  };
}

function findSlidePositionInGrid(
  grid: ReturnType<typeof readNormalizedGrid>,
  slideId: string,
): { rowIndex: number; colIndex: number } | null {
  for (const row of grid.rows) {
    for (const slide of row.slides) {
      if (slide.id === slideId) {
        return { rowIndex: slide.rowIndex, colIndex: slide.colIndex };
      }
    }
  }
  return null;
}

export function registerSlideHandlers(): void {
  registerHandler('get_canvas_grid', async () => {
    const api = getSlidesApi();
    assertSlidesEditor(api);
    return readNormalizedGrid(api);
  });

  registerHandler('create_slide', async (params) => {
    const api = getSlidesApi();
    assertSlidesEditor(api);
    assertHandler(
      typeof api.createSlide === 'function',
      'figma.createSlide() is not available in this Figma runtime.',
      'UNSUPPORTED_API',
    );

    const row = parseOptionalNonNegativeInt(params.row, 'row');
    const col = parseOptionalNonNegativeInt(params.col, 'col');
    if (col !== undefined && row === undefined) {
      throw new HandlerError('col cannot be specified without row.', 'INVALID_PARAM');
    }

    const name = params.name !== undefined && params.name !== null ? String(params.name) : undefined;

    let created: SlideCellNode;
    try {
      if (row !== undefined && col !== undefined) {
        created = api.createSlide(row, col);
      } else if (row !== undefined) {
        created = api.createSlide(row);
      } else {
        created = api.createSlide();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HandlerError(`figma.createSlide failed: ${msg}`, 'FIGMA_API_ERROR');
    }

    assertHandler(
      created && typeof created === 'object',
      'figma.createSlide() returned no node.',
      'UNEXPECTED_API_RESULT',
    );

    if (name !== undefined) {
      created.name = name;
    }

    assertHandler(
      created.type === 'SLIDE',
      `Created node ${created.id} has unexpected type "${created.type}" (expected "SLIDE").`,
      'UNEXPECTED_NODE_TYPE',
    );
    assertHandler(
      created.parent?.type === 'SLIDE_ROW',
      `Created SLIDE ${created.id} has unexpected parent type "${created.parent?.type ?? 'null'}" (expected "SLIDE_ROW").`,
      'UNEXPECTED_PARENT_TYPE',
    );

    const grid = readNormalizedGrid(api);
    const pos = findSlidePositionInGrid(grid, created.id);
    assertHandler(
      pos !== null,
      `Created SLIDE ${created.id} was not found in figma.getCanvasGrid() (grid rowCount=${grid.rowCount}, slideCount=${grid.slideCount}).`,
      'GRID_VERIFICATION_FAILED',
    );

    return {
      id: created.id,
      name: created.name,
      type: created.type,
      width: typeof created.width === 'number' ? created.width : null,
      height: typeof created.height === 'number' ? created.height : null,
      parentId: created.parent?.id ?? null,
      parentType: created.parent?.type ?? null,
      rowIndex: pos.rowIndex,
      colIndex: pos.colIndex,
      rowCount: grid.rowCount,
      slideCount: grid.slideCount,
    };
  });

  registerHandler('create_slide_row', async (params) => {
    const api = getSlidesApi();
    assertSlidesEditor(api);
    assertHandler(
      typeof api.createSlideRow === 'function',
      'figma.createSlideRow() is not available in this Figma runtime.',
      'UNSUPPORTED_API',
    );

    const row = parseOptionalNonNegativeInt(params.row, 'row');
    const name = params.name !== undefined && params.name !== null ? String(params.name) : undefined;

    let created: SlideCellNode;
    try {
      created = row !== undefined ? api.createSlideRow(row) : api.createSlideRow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HandlerError(`figma.createSlideRow failed: ${msg}`, 'FIGMA_API_ERROR');
    }

    assertHandler(
      created && typeof created === 'object',
      'figma.createSlideRow() returned no node.',
      'UNEXPECTED_API_RESULT',
    );

    if (name !== undefined) {
      try {
        created.name = name;
      } catch {
        // Some Figma Slides runtimes may restrict renaming SLIDE_ROW nodes
      }
    }

    assertHandler(
      created.type === 'SLIDE_ROW',
      `Created node ${created.id} has unexpected type "${created.type}" (expected "SLIDE_ROW").`,
      'UNEXPECTED_NODE_TYPE',
    );
    assertHandler(
      created.parent?.type === 'SLIDE_GRID',
      `Created SLIDE_ROW ${created.id} has unexpected parent type "${created.parent?.type ?? 'null'}" (expected "SLIDE_GRID").`,
      'UNEXPECTED_PARENT_TYPE',
    );

    // Verify grid readability after creation without mutating or creating a Slide
    const grid = readNormalizedGrid(api);

    return {
      id: created.id,
      name: created.name,
      type: created.type,
      parentId: created.parent?.id ?? null,
      parentType: created.parent?.type ?? null,
      rowCount: grid.rowCount,
      slideCount: grid.slideCount,
    };
  });
}
