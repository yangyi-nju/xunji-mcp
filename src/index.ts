/**
 * xunji-mcp：训记 Open API 的非官方 MCP Server。
 * - 默认 stdio：给 Codex、Claude Code 等本地 Agent 用。
 * - `--http` 或 XUNJI_TRANSPORT=http：远程模式，给 ChatGPT、豆包等云端 AI 用（见 src/http.ts）。
 * Key 只从环境变量读取，不会写入日志或文件。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { KEY_ENV, XunjiApi, type Area } from './api.ts';
import { createHttpApp, MIN_TOKEN_LENGTH } from './http.ts';
import { loadCatalog } from './movements.ts';
import { createServer, PreviewStore } from './tools.ts';

const env = (k: string) => process.env[k]?.trim() || undefined;
const fail = (msg: string): never => {
  console.error(`[xunji-mcp] ${msg}`);
  process.exit(1);
};

const keys = Object.fromEntries((Object.keys(KEY_ENV) as Area[]).map((a) => [a, env(KEY_ENV[a])])) as Partial<Record<Area, string>>;
const timeZone = env('XUNJI_TZ') ?? 'Asia/Shanghai';
const cacheFile = env('XUNJI_MOVEMENTS_CACHE') ?? join(homedir(), '.cache', 'xunji-mcp', 'movements.md');
const maxWaitSec = Number(env('XUNJI_MAX_WAIT_SEC') ?? 50);
const http = process.argv.includes('--http') || env('XUNJI_TRANSPORT') === 'http';

const api = new XunjiApi({ keys, maxWaitMs: maxWaitSec * 1000 });
const catalog = await loadCatalog({ cacheFile });
const configured = (Object.keys(KEY_ENV) as Area[]).filter((a) => keys[a]).map((a) => KEY_ENV[a]);
const summary = `tz=${timeZone}, movements=${catalog.names.length} (${catalog.source}), keys=${configured.join(',') || 'none'}`;

if (!http) {
  await createServer({ api, catalog, timeZone }).connect(new StdioServerTransport());
  console.error(`[xunji-mcp] ready (stdio). ${summary}`);
} else {
  const password = env('XUNJI_MCP_TOKEN') ?? fail('远程模式需要设置访问密码 XUNJI_MCP_TOKEN（建议用 `openssl rand -hex 32` 生成）');
  if (password.length < MIN_TOKEN_LENGTH) fail(`XUNJI_MCP_TOKEN 至少 ${MIN_TOKEN_LENGTH} 个字符`);
  const publicUrl = env('XUNJI_PUBLIC_URL') ?? fail('远程模式需要设置 XUNJI_PUBLIC_URL，例如 https://xunji.example.com');
  const port = Number(env('PORT') ?? 8787);
  const host = env('XUNJI_HTTP_HOST') ?? '127.0.0.1';
  const stateFile = env('XUNJI_STATE_FILE') ?? join(homedir(), '.local', 'state', 'xunji-mcp', 'oauth.json');

  // 所有请求共享同一个 api（限频、缓存）和预览
  const previews = new PreviewStore(() => Date.now());
  const { app, mcpUrl } = createHttpApp({ publicUrl, password, stateFile, makeServer: () => createServer({ api, catalog, timeZone, previews }) });
  app.listen(port, host, (err?: Error) => {
    if (err) fail(`无法监听 ${host}:${port}：${err.message}`);
    console.error(`[xunji-mcp] ready (http) on ${host}:${port}, MCP 地址 ${mcpUrl.href}. ${summary}`);
  });
}
