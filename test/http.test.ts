import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createNodeServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpApp } from '../src/http.ts';
import { createServer, PreviewStore } from '../src/tools.ts';
import { setup } from './fake.ts';

const PASSWORD = 'test-password-0123456789';

async function start(opts: { stateFile?: string } = {}) {
  const env = setup();
  const previews = new PreviewStore(() => env.clock.now());
  let handler: ((req: any, res: any) => void) | undefined;
  const srv: Server = createNodeServer((req, res) => handler!(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(srv.address() as AddressInfo).port}`;
  const made = createHttpApp({
    publicUrl: base,
    password: PASSWORD,
    stateFile: opts.stateFile,
    makeServer: () => createServer({ api: env.api, catalog: env.catalog, timeZone: 'Asia/Shanghai', now: env.clock.date, previews }),
  });
  handler = made.app;
  return { ...env, base, srv, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

async function mcpClient(base: string, token: string) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, text: (r.content as { text: string }[])[0]!.text };
  };
  return { client, call };
}

/** 模拟 ChatGPT：动态注册 → 授权页输入密码 → 换令牌 */
async function oauthLogin(base: string, password = PASSWORD) {
  const redirect = 'https://chat.example/callback';
  const reg = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none', client_name: 'ChatGPT', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st8' });
  const page = await fetch(`${base}/authorize?${q}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<b>ChatGPT<\/b> 请求读写你的训记数据/);
  assert.match(html, /chat\.example/);
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) form.set(m[1]!, m[2]!.replace(/&amp;/g, '&'));
  form.set('password', password);
  const approve = await fetch(`${base}/oauth/approve`, { method: 'POST', body: form, redirect: 'manual' });
  if (approve.status !== 302) return { status: approve.status, body: await approve.text() };
  const loc = new URL(approve.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, redirect);
  assert.equal(loc.searchParams.get('state'), 'st8');
  const code = loc.searchParams.get('code')!;
  const tokenReq = () =>
    fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id, redirect_uri: redirect }) });
  const tok = await tokenReq();
  assert.equal(tok.status, 200);
  const tokens = (await tok.json()) as { access_token: string; refresh_token: string };
  return { status: 302, client_id, tokens, reuse: tokenReq };
}

test('没有令牌返回 401，并指向 OAuth 元数据', async () => {
  const s = await start();
  try {
    const r = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate') ?? '', /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    const prm = (await (await fetch(`${s.base}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    assert.equal(prm.resource, `${s.base}/mcp`);
    const asm = (await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json()) as any;
    assert.equal(asm.registration_endpoint, `${s.base}/register`);
    assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
    const bad = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 401);
  } finally {
    await s.close();
  }
});

test('访问密码直接当 Bearer（豆包 Header 方式）', async () => {
  const s = await start();
  try {
    const { client, call } = await mcpClient(s.base, PASSWORD);
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.equal(names.length, 17);
    assert.match((await call('xunji_status')).text, /今天是 2026-12-04/);
    await client.close();
  } finally {
    await s.close();
  }
});

test('OAuth 完整流程：注册、密码授权、换令牌、刷新、授权码不能重用', async () => {
  const s = await start();
  try {
    const wrong = await oauthLogin(s.base, 'not-the-password-xxxx');
    assert.equal(wrong.status, 401);
    assert.match((wrong as any).body, /访问密码不对/);

    const ok = (await oauthLogin(s.base)) as Exclude<Awaited<ReturnType<typeof oauthLogin>>, { body: string }>;
    const { client, call } = await mcpClient(s.base, ok.tokens.access_token);
    assert.match((await call('xunji_status')).text, /今天是/);
    await client.close();

    assert.equal((await ok.reuse()).status, 400);

    const refresh = () => fetch(`${s.base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: ok.tokens.refresh_token, client_id: ok.client_id }) });
    const r1 = await refresh();
    assert.equal(r1.status, 200);
    const t2 = (await r1.json()) as { access_token: string };
    assert.notEqual(t2.access_token, ok.tokens.access_token);
    assert.equal((await refresh()).status, 400, '旧 refresh_token 轮换后失效');
  } finally {
    await s.close();
  }
});

test('密码连续错误后锁定', async () => {
  const s = await start();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await oauthLogin(s.base, 'wrong-password-xxxxxx')).status, 401);
    assert.equal((await oauthLogin(s.base)).status, 429);
  } finally {
    await s.close();
  }
});

test('令牌持久化：重启后仍可用，文件只存哈希且权限 600', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xunji-http-'));
  const stateFile = join(dir, 'state', 'oauth.json');
  try {
    const s1 = await start({ stateFile });
    const ok = (await oauthLogin(s1.base)) as { tokens: { access_token: string } };
    await s1.close();
    const raw = readFileSync(stateFile, 'utf8');
    assert.ok(!raw.includes(ok.tokens.access_token));
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);

    const s2 = await start({ stateFile });
    try {
      const { client, call } = await mcpClient(s2.base, ok.tokens.access_token);
      assert.match((await call('xunji_status')).text, /今天是/);
      await client.close();
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('预览跨请求共享：预览和确认在不同请求里也能完成', async () => {
  const s = await start();
  try {
    const { client, call } = await mcpClient(s.base, PASSWORD);
    const p = await call('xunji_log_body', { records: [{ type: 'weight', value: 78.4 }] });
    assert.equal(p.isError, false, p.text);
    const id = p.text.match(/preview_id="(p_[0-9a-f]+)"/)![1]!;
    s.clock.advance(60_000);
    const c = await call('xunji_confirm', { preview_id: id });
    assert.equal(c.isError, false, c.text);
    assert.equal(s.server.callsTo('/open/body/upsert_gzip').filter((x) => x.body.dry_run === false).length, 1);
    await client.close();
  } finally {
    await s.close();
  }
});
