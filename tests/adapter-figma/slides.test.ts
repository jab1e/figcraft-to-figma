import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSlideHandlers } from '../../packages/adapter-figma/src/handlers/slides.js';
import { handlers } from '../../packages/adapter-figma/src/registry.js';

interface FakeSlide {
  id: string;
  name: string;
  type: string;
  width: number;
  height: number;
  parent: { id: string; type: string } | null;
}

describe('adapter-figma slides handlers', () => {
  const originalFigma = (globalThis as Record<string, unknown>).figma;

  beforeEach(() => {
    handlers.clear();
    registerSlideHandlers();
  });

  afterEach(() => {
    if (originalFigma === undefined) {
      delete (globalThis as Record<string, unknown>).figma;
    } else {
      (globalThis as Record<string, unknown>).figma = originalFigma;
    }
    vi.restoreAllMocks();
  });

  function installSlidesFigma(overrides: Record<string, unknown> = {}) {
    const gridRows: Array<Array<FakeSlide | null>> = [
      [
        {
          id: '2:42',
          name: '1',
          type: 'SLIDE',
          width: 1920,
          height: 1080,
          parent: { id: '2:46', type: 'SLIDE_ROW' },
        },
      ],
    ];

    let nextId = 100;
    const mockFigma = {
      editorType: 'slides',
      getCanvasGrid: vi.fn(() => gridRows),
      createSlide: vi.fn((row?: number, col?: number) => {
        const targetRow = row ?? gridRows.length - 1;
        while (gridRows.length <= targetRow) gridRows.push([]);
        const rowArr = gridRows[targetRow]!;
        const targetCol = col ?? rowArr.length;
        const slide: FakeSlide = {
          id: `10:${nextId++}`,
          name: String(targetCol + 1),
          type: 'SLIDE',
          width: 1920,
          height: 1080,
          parent: { id: `2:${46 + targetRow}`, type: 'SLIDE_ROW' },
        };
        rowArr.splice(targetCol, 0, slide);
        return slide;
      }),
      createSlideRow: vi.fn((row?: number) => {
        const targetRow = row ?? gridRows.length;
        gridRows.splice(targetRow, 0, []);
        return {
          id: `10:${nextId++}`,
          name: 'Row',
          type: 'SLIDE_ROW',
          parent: { id: '0:3', type: 'SLIDE_GRID' },
        };
      }),
      ...overrides,
    };

    (globalThis as Record<string, unknown>).figma = mockFigma;
    return { mockFigma, gridRows };
  }

  it('rejects non-slides editorType for get_canvas_grid, create_slide, and create_slide_row', async () => {
    installSlidesFigma({ editorType: 'figma' });
    await expect(handlers.get('get_canvas_grid')!({})).rejects.toThrow(/Figma Slides editor/);
    await expect(handlers.get('create_slide')!({})).rejects.toThrow(/Figma Slides editor/);
    await expect(handlers.get('create_slide_row')!({})).rejects.toThrow(/Figma Slides editor/);
  });

  it('rejects when native Figma Slides APIs are missing', async () => {
    installSlidesFigma({ getCanvasGrid: undefined, createSlide: undefined, createSlideRow: undefined });
    await expect(handlers.get('get_canvas_grid')!({})).rejects.toThrow(/getCanvasGrid/);
    await expect(handlers.get('create_slide')!({})).rejects.toThrow(/createSlide/);
    await expect(handlers.get('create_slide_row')!({})).rejects.toThrow(/createSlideRow/);
  });

  it('get_canvas_grid returns structured row/column metadata and handles empty cells', async () => {
    installSlidesFigma({
      getCanvasGrid: () => [
        [
          {
            id: '2:42',
            name: '1',
            type: 'SLIDE',
            width: 1920,
            height: 1080,
            parent: { id: '2:46', type: 'SLIDE_ROW' },
          },
          null,
        ],
        [],
      ],
    });

    const res = (await handlers.get('get_canvas_grid')!({})) as Record<string, unknown>;
    expect(res.editorType).toBe('slides');
    expect(res.rowCount).toBe(2);
    expect(res.slideCount).toBe(1);
    const rows = res.rows as Array<{ rowIndex: number; slides: Array<Record<string, unknown>> }>;
    expect(rows[0]!.slides).toHaveLength(1);
    expect(rows[0]!.slides[0]).toMatchObject({
      rowIndex: 0,
      colIndex: 0,
      id: '2:42',
      name: '1',
      type: 'SLIDE',
      width: 1920,
      height: 1080,
      parentId: '2:46',
      parentType: 'SLIDE_ROW',
    });
    expect(rows[1]!.slides).toHaveLength(0);
  });

  it('create_slide appends by default, applies name, and verifies SLIDE + SLIDE_ROW + grid membership', async () => {
    const { mockFigma } = installSlidesFigma();
    const res = (await handlers.get('create_slide')!({ name: 'Intro Slide' })) as Record<string, unknown>;

    expect(mockFigma.createSlide).toHaveBeenCalledWith();
    expect(res).toMatchObject({
      name: 'Intro Slide',
      type: 'SLIDE',
      width: 1920,
      height: 1080,
      parentType: 'SLIDE_ROW',
      rowIndex: 0,
      colIndex: 1,
      rowCount: 1,
      slideCount: 2,
    });
  });

  it('create_slide supports explicit row and col placement', async () => {
    const { mockFigma } = installSlidesFigma();
    const res = (await handlers.get('create_slide')!({ row: 0, col: 0, name: 'First' })) as Record<string, unknown>;

    expect(mockFigma.createSlide).toHaveBeenCalledWith(0, 0);
    expect(res.rowIndex).toBe(0);
    expect(res.colIndex).toBe(0);
    expect(res.name).toBe('First');
  });

  it('create_slide validates invalid/negative indices and col-without-row', async () => {
    installSlidesFigma();
    await expect(handlers.get('create_slide')!({ row: -1 })).rejects.toThrow(/non-negative integer/);
    await expect(handlers.get('create_slide')!({ row: 1.5 })).rejects.toThrow(/non-negative integer/);
    await expect(handlers.get('create_slide')!({ col: 0 })).rejects.toThrow(/col cannot be specified without row/);
  });

  it('create_slide rejects unexpected node type, unexpected parent type, and API exceptions', async () => {
    installSlidesFigma({
      createSlide: () => ({
        id: '9:1',
        name: 'Bad',
        type: 'FRAME',
        width: 100,
        height: 100,
        parent: { id: '2:46', type: 'SLIDE_ROW' },
      }),
    });
    await expect(handlers.get('create_slide')!({})).rejects.toThrow(/unexpected type/);

    installSlidesFigma({
      createSlide: () => ({
        id: '9:2',
        name: 'Orphan',
        type: 'SLIDE',
        width: 1920,
        height: 1080,
        parent: { id: '0:1', type: 'PAGE' },
      }),
    });
    await expect(handlers.get('create_slide')!({})).rejects.toThrow(/unexpected parent type/);

    installSlidesFigma({
      createSlide: () => {
        throw new Error('Slide limit reached');
      },
    });
    await expect(handlers.get('create_slide')!({})).rejects.toThrow(/Slide limit reached/);
  });

  it('create_slide_row creates SLIDE_ROW under SLIDE_GRID without creating a Slide', async () => {
    const { mockFigma } = installSlidesFigma();
    const res = (await handlers.get('create_slide_row')!({ row: 1, name: 'Section 2' })) as Record<string, unknown>;

    expect(mockFigma.createSlideRow).toHaveBeenCalledWith(1);
    expect(mockFigma.createSlide).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      name: 'Section 2',
      type: 'SLIDE_ROW',
      parentId: '0:3',
      parentType: 'SLIDE_GRID',
      rowCount: 2,
      slideCount: 1,
    });
  });

  it('create_slide_row rejects invalid row index and unexpected parent type', async () => {
    installSlidesFigma();
    await expect(handlers.get('create_slide_row')!({ row: -2 })).rejects.toThrow(/non-negative integer/);

    installSlidesFigma({
      createSlideRow: () => ({ id: '9:3', name: 'Row', type: 'SLIDE_ROW', parent: { id: '0:1', type: 'PAGE' } }),
    });
    await expect(handlers.get('create_slide_row')!({})).rejects.toThrow(/unexpected parent type/);
  });
});
