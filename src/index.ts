/**
 * xunji-mcp：训记 Open API 的非官方 MCP Server（stdio）。
 * Key 只从环境变量读取，不会写入日志或文件。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { KEY_ENV, XunjiApi, type Area } from './api.ts';
import { loadCatalog } from './movements.ts';
import { createServer } from './tools.ts';

const keys = Object.fromEntries(
  (Object.keys(KEY_ENV) as Area[]).map((a) => [a, process.env[KEY_ENV[a]]?.trim() || undefined]),
) as Partial<Record<Area, string>>;

const timeZone = process.env.XUNJI_TZ || 'Asia/Shanghai';
const cacheFile = process.env.XUNJI_MOVEMENTS_CACHE || join(homedir(), '.cache', 'xunji-mcp', 'movements.md');
const maxWaitSec = Number(process.env.XUNJI_MAX_WAIT_SEC || 50);

const api = new XunjiApi({ keys, maxWaitMs: maxWaitSec * 1000 });
const catalog = await loadCatalog({ cacheFile });
const server = createServer({ api, catalog, timeZone });
await server.connect(new StdioServerTransport());

const configured = (Object.keys(KEY_ENV) as Area[]).filter((a) => keys[a]).map((a) => KEY_ENV[a]);
console.error(`[xunji-mcp] ready. tz=${timeZone}, movements=${catalog.names.length} (${catalog.source}), keys=${configured.join(',') || 'none'}`);
