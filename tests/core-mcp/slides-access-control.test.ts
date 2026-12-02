import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bridge } from '../../packages/core-mcp/src/bridge.js';
import {
  GENERATED_BRIDGE_TOOLS,
  GENERATED_CORE_TOOLS,
  GENERATED_CREATE_TOOLS,
  GENERATED_EDIT_TOOLS,
  GENERATED_TOOLSETS,
  GENERATED_WRITE_TOOLS,
} from '../../packages/core-mcp/src/tools/_registry.js';

interface FakeHandle {
  enabled: boolean;
  enable: () => void;
  disable: () => void;
  handler?: (args: Record<string, unknown>) => Promise<unknown>;
}

class FakeMcpServer {
  _registeredTools: Record<string, FakeHandle> = {};

  tool(name: string, ...rest: unknown[]): FakeHandle {
    const handler = rest[rest.length - 1];
    return this.add(name, typeof handler === 'function' ? (handler as FakeHandle['handler']) : undefined);
  }

  registerTool(name: string, ...rest: unknown[]): FakeHandle {
    const handler = rest[rest.length - 1];
    return this.add(name, typeof handler === 'function' ? (handler as FakeHandle['handler']) : undefined);
  }

  sendToolListChanged(): void {}

  private add(name: string, handler?: FakeHandle['handler']): FakeHandle {
    const h: FakeHandle = {
      enabled: true,
      handler,
      enable: () => {
        h.enabled = true;
      },
      disable: () => {
        h.enabled = false;
      },
    };
    this._registeredTools[name] = h;
    return h;
  }
}

describe('slides toolset registration and access control', () => {
  afterEach(() => {
    delete process.env.FIGCRAFT_ACCESS;
    delete process.env.FIGCRAFT_READ_ONLY;
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('registers slides toolset metadata, excludes internal chunk methods, and marks write/create access', () => {
    expect(GENERATED_TOOLSETS.slides).toBeDefined();
    expect(GENERATED_TOOLSETS.slides!.tools).toContain('get_canvas_grid');
    expect(GENERATED_TOOLSETS.slides!.tools).toContain('create_slide');
    expect(GENERATED_TOOLSETS.slides!.tools).toContain('create_slide_row');
    expect(GENERATED_TOOLSETS.slides!.tools).toContain('export_to_file');

    // Not in core by default
    expect(GENERATED_CORE_TOOLS.has('get_canvas_grid')).toBe(false);
    expect(GENERATED_CORE_TOOLS.has('create_slide')).toBe(false);
    expect(GENERATED_CORE_TOOLS.has('export_to_file')).toBe(false);

    // Internal chunk-transfer methods must NOT be exposed as MCP tools
    for (const internalName of [
      'export_resolve_targets',
      'export_file_start',
      'export_file_chunk',
      'export_file_release',
    ]) {
      expect(GENERATED_BRIDGE_TOOLS.has(internalName)).toBe(false);
      expect(GENERATED_CORE_TOOLS.has(internalName)).toBe(false);
    }

    // Access control classification
    expect(GENERATED_WRITE_TOOLS.has('get_canvas_grid')).toBe(false);
    expect(GENERATED_WRITE_TOOLS.has('create_slide')).toBe(true);
    expect(GENERATED_WRITE_TOOLS.has('create_slide_row')).toBe(true);
    expect(GENERATED_WRITE_TOOLS.has('export_to_file')).toBe(true);

    expect(GENERATED_CREATE_TOOLS.has('create_slide')).toBe(true);
    expect(GENERATED_CREATE_TOOLS.has('create_slide_row')).toBe(true);
    expect(GENERATED_CREATE_TOOLS.has('export_to_file')).toBe(true);

    expect(GENERATED_EDIT_TOOLS.has('create_slide')).toBe(false);
    expect(GENERATED_EDIT_TOOLS.has('create_slide_row')).toBe(false);
    expect(GENERATED_EDIT_TOOLS.has('export_to_file')).toBe(false);
  });

  it('FIGCRAFT_ACCESS=read blocks create_slide, create_slide_row, and export_to_file while allowing get_canvas_grid', async () => {
    process.env.FIGCRAFT_ACCESS = 'read';
    vi.resetModules();
    const { isToolBlocked, registerAllTools, registerToolsetMetaTools, disableNonCoreTools } = await import(
      '../../packages/core-mcp/src/tools/toolset-manager.js'
    );

    const server = new FakeMcpServer();
    const bridge = { request: vi.fn(), setPipeline: vi.fn(), session: {} } as unknown as Bridge;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    registerAllTools(server as unknown as McpServer, bridge);
    registerToolsetMetaTools(server as unknown as McpServer);
    disableNonCoreTools(server as unknown as McpServer);

    expect(isToolBlocked('get_canvas_grid')).toBeNull();
    expect(isToolBlocked('create_slide')).toMatch(/FIGCRAFT_ACCESS=read/);
    expect(isToolBlocked('create_slide_row')).toMatch(/FIGCRAFT_ACCESS=read/);
    expect(isToolBlocked('export_to_file')).toMatch(/FIGCRAFT_ACCESS=read/);

    await server._registeredTools.load_toolset!.handler!({ names: 'slides' });
    expect(server._registeredTools.get_canvas_grid!.enabled).toBe(true);
    expect(server._registeredTools.create_slide!.enabled).toBe(false);
    expect(server._registeredTools.create_slide_row!.enabled).toBe(false);
    expect(server._registeredTools.export_to_file!.enabled).toBe(false);
  }, 15_000);

  it('FIGCRAFT_ACCESS=create permits slides load/unload and enables all 4 slides tools', async () => {
    process.env.FIGCRAFT_ACCESS = 'create';
    vi.resetModules();
    const { isToolBlocked, registerAllTools, registerToolsetMetaTools, disableNonCoreTools } = await import(
      '../../packages/core-mcp/src/tools/toolset-manager.js'
    );

    const server = new FakeMcpServer();
    const bridge = { request: vi.fn(), setPipeline: vi.fn(), session: {} } as unknown as Bridge;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    registerAllTools(server as unknown as McpServer, bridge);
    registerToolsetMetaTools(server as unknown as McpServer);
    disableNonCoreTools(server as unknown as McpServer);

    expect(isToolBlocked('create_slide')).toBeNull();
    expect(isToolBlocked('create_slide_row')).toBeNull();
    expect(isToolBlocked('export_to_file')).toBeNull();

    await server._registeredTools.load_toolset!.handler!({ names: 'slides' });
    expect(server._registeredTools.get_canvas_grid!.enabled).toBe(true);
    expect(server._registeredTools.create_slide!.enabled).toBe(true);
    expect(server._registeredTools.create_slide_row!.enabled).toBe(true);
    expect(server._registeredTools.export_to_file!.enabled).toBe(true);

    await server._registeredTools.unload_toolset!.handler!({ names: 'slides' });
    expect(server._registeredTools.get_canvas_grid!.enabled).toBe(false);
    expect(server._registeredTools.create_slide!.enabled).toBe(false);
    expect(server._registeredTools.create_slide_row!.enabled).toBe(false);
    expect(server._registeredTools.export_to_file!.enabled).toBe(false);
  }, 15_000);
});
