# T-003 Implementation Plan — FigCraft Slides Integration Remediation

## 1. Current Architecture

FigCraft is a TypeScript monorepo (`figcraft-workspace@0.1.0`) consisting of:
- **Figma Plugin (`packages/adapter-figma`)**: Runs inside the Figma / Figma Slides plugin sandbox (`src/code.ts`). Handlers register via `registerHandler(method, fn)` in `src/registry.ts` and are bundled by `packages/adapter-figma/build.plugin.mjs` into `dist/plugin/code.js` + `manifest.json`.
- **WebSocket Relay (`packages/relay`)**: Relays JSON-RPC-like requests between the MCP server and the Figma plugin UI iframe.
- **Core MCP Server (`packages/core-mcp`)**: Exposes tools over stdio via `@modelcontextprotocol/sdk`. All `bridge.request(method, params)` calls flow through the Harness Pipeline (`packages/core-mcp/src/harness/pipeline.ts`), which enforces `response-size-guard` (`MAX_RESPONSE_CHARS = 50_000` in `src/harness/rules/response-size.ts`).
- **Schema Pipeline (`schema/tools.yaml`, `schema/tools/*.yaml`, `scripts/compile-schema.ts`)**: Single source of truth generating `_generated.ts`, `_registry.ts`, `_contracts.ts`, `_help.ts`, and IDE auto-approve configs via `npm run schema`.

## 2. Confirmed Root Causes

1. **Missing Native Slides Tools & Handlers**: `packages/adapter-figma/manifest.base.json` and `manifest.json` already include `editorType: ["figma", "slides"]`, and the Figma Slides runtime exposes `figma.createSlide`, `figma.createSlideRow`, and `figma.getCanvasGrid`, but FigCraft has no plugin handlers or MCP tools for native Slide management.
2. **PDF Export Blocked by Response-Size Guard**: `export_image(format="PDF")` encodes the entire PDF via `figma.base64Encode(bytes)` and returns it in a single JSON bridge response. For the current 1-slide presentation (`119 KB`), the JSON payload exceeds `MAX_RESPONSE_CHARS` (`50_000`), triggering `response_too_large`. Moreover, `export_image` does not write a local file.

## 3. Proposed Plugin Handler Design

### 3.1 `packages/adapter-figma/src/handlers/slides.ts`
Narrow local compatibility interface `FigmaSlidesApi` (no broad `any` cast on `figma`; explicit runtime guards on `figma.editorType === 'slides'` and `typeof fn === 'function'`):
- **`get_canvas_grid`**:
  - Validates `figma.editorType === 'slides'` and `typeof slidesApi.getCanvasGrid === 'function'`.
  - Calls `figma.getCanvasGrid()` (2D array `Array<Array<SlideNode | null>>` or row objects).
  - Iterates rows and columns defensively (handling `null`/empty cells) and returns `{ editorType, rowCount, slideCount, rows: [...] }` with `rowIndex`, `colIndex`, `id`, `name`, `type`, `width`, `height`, `parentId`.
- **`create_slide`**:
  - Validates `figma.editorType === 'slides'` and `typeof slidesApi.createSlide === 'function'`.
  - Validates optional `row` and `col` as non-negative integers (`Number.isInteger(v) && v >= 0`). Also validates that `col` is not supplied without `row` (or handles `(row, col)` cleanly).
  - Calls `slidesApi.createSlide(row, col)` (or `slidesApi.createSlide()` when omitted).
  - Applies optional `name`.
  - Verifies returned `node.type === 'SLIDE'` and `node.parent?.type === 'SLIDE_ROW'`.
  - Verifies the created `node.id` appears in `slidesApi.getCanvasGrid()`.
  - Returns `{ id, name, type, width, height, parentId, parentType, rowIndex, colIndex }`.
- **`create_slide_row`**:
  - Validates `figma.editorType === 'slides'` and `typeof slidesApi.createSlideRow === 'function'`.
  - Validates optional `row` as a non-negative integer.
  - Calls `slidesApi.createSlideRow(row)` (or `slidesApi.createSlideRow()`).
  - Applies optional `name`.
  - Verifies `node.type === 'SLIDE_ROW'` and `node.parent?.type === 'SLIDE_GRID'`.
  - Verifies the row is present in `figma.currentPage` / `getCanvasGrid()` context without creating a Slide as a side effect.
  - Returns `{ id, name, type, parentId, parentType }`.

### 3.2 `packages/adapter-figma/src/handlers/export-transfer.ts`
Plugin-internal handlers (registered in `code.ts`, NOT exposed as MCP tools):
- **`export_file_start`**:
  - Validates `figma.editorType === 'slides'` and `format === 'PDF'` (default `'PDF'`).
  - Prunes expired transfers first.
  - Enforces `MAX_CONCURRENT_TRANSFERS = 1` (rejects with actionable error if an active non-expired transfer exists).
  - Resolves `nodeId` via `findNodeByIdAsync`, verifies `node.type` is in `['SLIDE_GRID', 'SLIDE_ROW', 'SLIDE']` and `'exportAsync' in node`.
  - Calls `await node.exportAsync({ format: 'PDF' })` with timeout protection.
  - Verifies `bytes instanceof Uint8Array` and `bytes.byteLength > 0` and `bytes.byteLength <= MAX_PDF_BYTES` (50 MiB).
  - Generates a unique `transferId`, stores `{ bytes, byteLength, nextOffset: 0, createdAt, lastAccessedAt, nodeId, nodeType, format }` in an in-memory `Map`, and returns metadata only (`transferId`, `nodeId`, `nodeType`, `format`, `byteLength`, `mimeType: 'application/pdf'`, `chunkSize: 16384`, `createdAt`).
- **`export_file_chunk`**:
  - Prunes expired transfers.
  - Validates `transferId` exists and is not expired (idle TTL 5 min, total TTL 15 min).
  - Validates `offset` is a non-negative integer matching `transfer.nextOffset` (strict sequential, non-overlapping reads).
  - Clamps `chunkSize` to `Math.min(requested ?? 16384, 16384)` (must be > 0).
  - Slices `bytes.subarray(offset, end)`, encodes via `figma.base64Encode(slice)`, updates `transfer.nextOffset = end` and `lastAccessedAt = Date.now()`.
  - Returns `{ transferId, offset, nextOffset: end, byteCount: end - offset, base64, done: end >= bytes.byteLength }`.
- **`export_file_release`**:
  - Deletes `transferId` from the in-memory `Map` (idempotent if already removed).
  - Returns `{ ok: true, released: boolean, transferId }`.

## 4. Proposed MCP Tool Design

- New optional toolset `slides` declared in `schema/tools/slides.yaml`:
  - `get_canvas_grid`: `toolset: slides`, `write: false`, `handler: bridge`
  - `create_slide`: `toolset: slides`, `write: true`, `access: create`, `handler: bridge`
  - `create_slide_row`: `toolset: slides`, `write: true`, `access: create`, `handler: bridge`
  - `export_to_file`: `toolset: slides`, `write: true`, `access: create`, `handler: custom`
- Toolset description and quickstart added to `schema/tools.yaml` (`_toolset_descriptions.slides` and `_toolset_quickstart.slides`).
- `packages/core-mcp/src/tools/export-file.ts`:
  - Registers `export_to_file` on `McpServer` and exports `exportToFileLogic(bridge, params)` for unit testing.
  - Registered in `packages/core-mcp/src/tools/toolset-manager.ts` inside `registerAllTools`.

## 5. Data Transfer Protocol

1. `export_to_file` calls `bridge.request('export_file_start', { nodeId, format: 'PDF' })`.
2. Creates destination directory `path.join(os.homedir(), 'Downloads', 'FigCraft Exports')` (configurable via helper parameter for tests) and opens an exclusive temp file (`wx` flag, e.g. `.tmp-<uuid>.pdf`).
3. Loops while `offset < byteLength`:
   - Calls `bridge.request('export_file_chunk', { transferId, offset, chunkSize: 16384 })`.
   - Validates response `offset === expectedOffset`, `byteCount > 0`, `nextOffset === offset + byteCount`, decoded `Buffer.from(base64, 'base64')` length `=== byteCount`.
   - Updates SHA-256 hash and writes decoded bytes to the temp file.
4. Flushes (`fileHandle.sync()`) and closes the temp file.
5. Validates assembled file: `totalWritten === byteLength > 0`, first 5 bytes `=== '%PDF-'`, tail contains `'%%EOF'`.
6. Atomically renames temp file to collision-safe final path (`figcraft-presentation-YYYYMMDD-HHmmss.pdf` or sanitized custom filename with `-1`, `-2` suffix if exists).
7. In `finally`: closes/deletes temp file on error, and calls `bridge.request('export_file_release', { transferId })` (swallowing release errors if disconnected so original error surfaces).
8. Returns metadata JSON only (`ok`, `filePath`, `filename`, `format`, `nodeId`, `nodeType`, `bytesWritten`, `sha256`, `pdfHeaderValid`, `pdfEofValid`, `pageCount: null`, `pageCountVerified: false`).

## 6. Security and Resource Limits

- **Chunk & Response Guard**: 16 KiB raw → ~21.8 KB base64 JSON, well under `50_000` chars. Global `response-size-guard` remains untouched and active on every `bridge.request`.
- **Memory & TTL**: `MAX_PDF_BYTES = 50 * 1024 * 1024` (50 MiB), `MAX_CONCURRENT_TRANSFERS = 1`, `IDLE_TTL_MS = 5 * 60_000`, `TOTAL_TTL_MS = 15 * 60_000`.
- **Path Safety**: Custom `filename` strips/rejects path separators (`/`, `\`), rejects `..`, forces `.pdf` extension, rejects absolute paths, never overwrites existing files.
- **Access Control**: `create_slide`, `create_slide_row`, and `export_to_file` have `write: true, access: create` → blocked by `FIGCRAFT_ACCESS=read`, allowed by `FIGCRAFT_ACCESS=create` and `edit`.

## 7. Schema and Access-Control Changes

- Create `schema/tools/slides.yaml`.
- Update `_toolset_descriptions` and `_toolset_quickstart` in `schema/tools.yaml`.
- Run `npm run schema` to regenerate `_generated.ts`, `_registry.ts`, `_contracts.ts`, `_help.ts`, and IDE configs.

## 8. Test Plan

- `tests/adapter-figma/slides.test.ts`: Unit tests for `get_canvas_grid`, `create_slide`, `create_slide_row` (editorType guards, missing APIs, invalid indices, parentage verification, grid membership, empty grid, API exceptions).
- `tests/adapter-figma/export-transfer.test.ts`: Unit tests for `export_file_start`, `export_file_chunk`, `export_file_release` (16 KiB chunking, <50k char JSON, sequential offset enforcement, TTL expiration, concurrency limit, 50 MiB cap, idempotent release).
- `tests/core-mcp/export-file.test.ts`: Unit tests for `exportToFileLogic` (chunk assembly, `%PDF-` & `%%EOF` validation, SHA-256, collision-safe naming, path traversal rejection, temp cleanup on failure, `finally` release, no base64 in response).
- `tests/core-mcp/slides-access-control.test.ts`: Toolset load/unload, `FIGCRAFT_ACCESS=read` vs `create`, internal chunk methods not registered as MCP tools, response-size-guard intact.

## 9. Runtime Reload Requirements

- After `npm run build`, the Figma Slides desktop app must reload the development plugin from `D:\App\FigCraft-Source\manifest.json`, and Antigravity must restart the `figcraft` MCP server (`dist/mcp-server/index.js`).

## 10. Exact Files Expected to Change

- `T-003_IMPLEMENTATION_PLAN.md` (new)
- `packages/adapter-figma/src/handlers/slides.ts` (new)
- `packages/adapter-figma/src/handlers/export-transfer.ts` (new)
- `packages/adapter-figma/src/code.ts` (register new handlers)
- `packages/core-mcp/src/tools/export-file.ts` (new)
- `packages/core-mcp/src/tools/toolset-manager.ts` (register `export_to_file`)
- `schema/tools/slides.yaml` (new)
- `schema/tools.yaml` (add `slides` toolset description & quickstart)
- Generated files via `npm run schema` (`_generated.ts`, `_registry.ts`, `_contracts.ts`, `_help.ts`, `.claude/settings.json`, etc.)
- `tests/adapter-figma/slides.test.ts` (new)
- `tests/adapter-figma/export-transfer.test.ts` (new)
- `tests/core-mcp/export-file.test.ts` (new)
- `tests/core-mcp/slides-access-control.test.ts` (new)
- `T-003_INDEPENDENT_REVIEW.md` (new)
- `T-003_TEST_REPORT.md` (new)
