/**
 * 远程模式（Streamable HTTP），给 ChatGPT、豆包、Claude 网页版等云端 AI 使用。
 *
 * 单用户设计：服务器上配置的是你自己的训记 Key，访问需要部署时设置的访问密码（XUNJI_MCP_TOKEN）。
 * - 豆包、Claude Code 等支持自定义 Header 的客户端：直接用 `Authorization: Bearer <访问密码>`。
 * - ChatGPT、Claude 网页版等只支持 OAuth 的客户端：走标准 OAuth 2.1（动态注册 + PKCE），
 *   授权页上输入访问密码后签发令牌。令牌只保存哈希值。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// OAuth 错误信息会进 HTTP 头（WWW-Authenticate），必须是 ASCII，所以用英文
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 7 * 24 * 3_600_000;
const REFRESH_TTL_MS = 180 * 24 * 3_600_000;
const MAX_CLIENTS = 100;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;
export const MIN_TOKEN_LENGTH = 16;

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const hashHex = (s: string) => sha256(s).toString('hex');
const newSecret = () => randomBytes(32).toString('base64url');

interface TokenRecord {
  kind: 'access' | 'refresh';
  clientId: string;
  expiresAt: number;
  scopes: string[];
  resource?: string;
}

interface CodeRecord {
  clientId: string;
  challenge: string;
  redirectUri: string;
  expiresAt: number;
  scopes: string[];
  resource?: string;
}

interface PersistedState {
  clients: Record<string, OAuthClientInformationFull>;
  /** key 是令牌的 sha256 */
  tokens: Record<string, TokenRecord>;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export class XunjiOAuthProvider implements OAuthServerProvider {
  private readonly passwordHash: Buffer;
  private readonly stateFile: string | undefined;
  private readonly now: () => number;
  private readonly state: PersistedState;
  private readonly codes = new Map<string, CodeRecord>();
  private failures: number[] = [];

  constructor(opts: { password: string; stateFile?: string; now?: () => number }) {
    if (opts.password.length < MIN_TOKEN_LENGTH) throw new Error(`访问密码至少 ${MIN_TOKEN_LENGTH} 个字符`);
    this.passwordHash = sha256(opts.password);
    this.stateFile = opts.stateFile;
    this.now = opts.now ?? Date.now;
    this.state = this.load();
  }

  private load(): PersistedState {
    if (!this.stateFile) return { clients: {}, tokens: {} };
    try {
      const s = JSON.parse(readFileSync(this.stateFile, 'utf8')) as PersistedState;
      return { clients: s.clients ?? {}, tokens: s.tokens ?? {} };
    } catch {
      return { clients: {}, tokens: {} };
    }
  }

  private save(): void {
    const t = this.now();
    for (const [k, r] of Object.entries(this.state.tokens)) if (r.expiresAt < t) delete this.state.tokens[k];
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(tmp, this.stateFile);
  }

  checkPassword(input: string): boolean {
    return timingSafeEqual(sha256(input), this.passwordHash);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.state.clients[id],
      registerClient: (client) => {
        const full = client as OAuthClientInformationFull;
        const ids = Object.values(this.state.clients).sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0));
        while (ids.length >= MAX_CLIENTS) delete this.state.clients[ids.shift()!.client_id];
        this.state.clients[full.client_id] = full;
        this.save();
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    res.status(200).type('html').send(loginPage(client, {
      redirect_uri: params.redirectUri,
      state: params.state ?? '',
      code_challenge: params.codeChallenge,
      scope: (params.scopes ?? []).join(' '),
      resource: params.resource?.href ?? '',
    }));
  }

  /** 授权页提交：校验访问密码，签发授权码并跳回客户端 */
  approve(req: Request, res: Response): void {
    const f = (k: string) => (typeof req.body?.[k] === 'string' ? (req.body[k] as string) : '');
    const client = this.state.clients[f('client_id')];
    const redirectUri = f('redirect_uri');
    if (!client || !client.redirect_uris.includes(redirectUri) || !f('code_challenge')) {
      res.status(400).type('text').send('授权请求无效，请回到 AI 客户端重新连接。');
      return;
    }
    const fields = { redirect_uri: redirectUri, state: f('state'), code_challenge: f('code_challenge'), scope: f('scope'), resource: f('resource') };
    const t = this.now();
    this.failures = this.failures.filter((x) => t - x < FAILURE_WINDOW_MS);
    if (this.failures.length >= MAX_FAILURES) {
      res.status(429).type('html').send(loginPage(client, fields, '密码错误次数太多，请 15 分钟后再试。'));
      return;
    }
    if (!this.checkPassword(f('password'))) {
      this.failures.push(t);
      res.status(401).type('html').send(loginPage(client, fields, '访问密码不对。'));
      return;
    }
    const code = newSecret();
    this.codes.set(code, {
      clientId: client.client_id,
      challenge: fields.code_challenge,
      redirectUri,
      expiresAt: t + CODE_TTL_MS,
      scopes: fields.scope ? fields.scope.split(' ') : [],
      resource: fields.resource || undefined,
    });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (fields.state) target.searchParams.set('state', fields.state);
    res.redirect(302, target.href);
  }

  private code(client: OAuthClientInformationFull, code: string): CodeRecord {
    const rec = this.codes.get(code);
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < this.now()) throw new InvalidGrantError('Invalid or expired authorization code');
    return rec;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.code(client, code).challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string): Promise<OAuthTokens> {
    const rec = this.code(client, code);
    if (redirectUri && redirectUri !== rec.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    this.codes.delete(code);
    return this.issue(client.client_id, rec.scopes, rec.resource);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[]): Promise<OAuthTokens> {
    const key = hashHex(refreshToken);
    const rec = this.state.tokens[key];
    if (!rec || rec.kind !== 'refresh' || rec.clientId !== client.client_id || rec.expiresAt < this.now()) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    delete this.state.tokens[key];
    return this.issue(client.client_id, scopes?.length ? scopes : rec.scopes, rec.resource);
  }

  private issue(clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const t = this.now();
    const access = newSecret();
    const refresh = newSecret();
    this.state.tokens[hashHex(access)] = { kind: 'access', clientId, expiresAt: t + ACCESS_TTL_MS, scopes, resource };
    this.state.tokens[hashHex(refresh)] = { kind: 'refresh', clientId, expiresAt: t + REFRESH_TTL_MS, scopes, resource };
    this.save();
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = this.now();
    // 访问密码本身也可以直接当 Bearer 用（豆包等可以填 Header 的客户端）
    if (this.checkPassword(token)) return { token, clientId: 'static-token', scopes: [], expiresAt: Math.floor(t / 1000) + 3600 };
    const rec = this.state.tokens[hashHex(token)];
    if (!rec || rec.kind !== 'access' || rec.expiresAt < t) throw new InvalidTokenError('Invalid or expired token');
    return { token, clientId: rec.clientId, scopes: rec.scopes, expiresAt: Math.floor(rec.expiresAt / 1000), ...(rec.resource ? { resource: new URL(rec.resource) } : {}) };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hashHex(request.token);
    if (this.state.tokens[key]?.clientId === client.client_id) {
      delete this.state.tokens[key];
      this.save();
    }
  }
}

function loginPage(client: OAuthClientInformationFull, fields: Record<string, string>, error?: string): string {
  let host = '';
  try {
    host = new URL(fields.redirect_uri!).host;
  } catch {
    // 已在上游校验
  }
  const hidden = Object.entries({ client_id: client.client_id, ...fields })
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('');
  const name = escapeHtml(client.client_name || '一个 AI 客户端');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权访问训记数据</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#222}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;font-size:16px;margin:8px 0 16px;border:1px solid #bbb;border-radius:8px}
button{width:100%;padding:11px;font-size:16px;border:0;border-radius:8px;background:#222;color:#fff;cursor:pointer}
.err{color:#c00}.muted{color:#777;font-size:14px}</style></head><body>
<h2>授权访问训记数据</h2>
<p><b>${name}</b> 请求读写你的训记数据（训练、身体数据、饮食、模版）。</p>
<p class="muted">授权后会跳转到：${escapeHtml(host)}</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/oauth/approve">${hidden}
<label>访问密码（部署时设置的 XUNJI_MCP_TOKEN）<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button type="submit">授权</button></form>
<p class="muted">如果这不是你发起的连接，关闭此页面即可。</p></body></html>`;
}

export interface HttpOptions {
  /** 对外的 https 地址（只取 origin），如 https://xunji.example.com */
  publicUrl: string;
  password: string;
  stateFile?: string;
  /** 每个请求新建一个 McpServer；api、名表、预览由调用方共享 */
  makeServer: () => McpServer;
  now?: () => number;
  /** express 的 trust proxy，默认只信任本机反向代理 */
  trustProxy?: string | boolean | number;
}

export function createHttpApp(opts: HttpOptions): { app: Express; provider: XunjiOAuthProvider; mcpUrl: URL } {
  const publicUrl = new URL(new URL(opts.publicUrl).origin);
  const mcpUrl = new URL('/mcp', publicUrl);
  const provider = new XunjiOAuthProvider({ password: opts.password, stateFile: opts.stateFile, now: opts.now });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', opts.trustProxy ?? 'loopback');

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(mcpAuthRouter({ provider, issuerUrl: publicUrl, resourceServerUrl: mcpUrl, resourceName: '训记（xunji-mcp）' }));
  app.post('/oauth/approve', express.urlencoded({ extended: false, limit: '10kb' }), (req, res) => provider.approve(req, res));

  const auth = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  app.post('/mcp', auth, express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
    // 无状态模式：每个请求一个 server + transport，限频、缓存、预览在外部共享
    const server = opts.makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error(`[xunji-mcp] 请求处理失败：${(e as Error).message}`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', auth, notAllowed);
  app.delete('/mcp', auth, notAllowed);

  return { app, provider, mcpUrl };
}
