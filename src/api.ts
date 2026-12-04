/**
 * 训记 Open API 客户端：鉴权、限频、gzip、错误归一化、读取缓存。
 * 接口说明来自训记 App 内分发的官方 Skill 文档。
 */
import { gunzipSync } from 'node:zlib';

export type Area = 'train' | 'food' | 'foodSearch' | 'body' | 'template';

export const KEY_ENV: Record<Area, string> = {
  train: 'XUNJI_TRAIN_KEY',
  food: 'XUNJI_FOOD_KEY',
  foodSearch: 'XUNJI_FOOD_SEARCH_KEY',
  body: 'XUNJI_BODY_KEY',
  template: 'XUNJI_TEMPLATE_KEY',
};

export const KEY_HINT: Record<Area, string> = {
  train: '训练数据 Skill 中 xjllm_ 开头的 Key（训练记录和官方计划共用）',
  food: '饮食数据 Skill 中 xjfood_ 开头的 Key',
  foodSearch: '饮食数据 Skill 中“食物搜索接口”的 Key',
  body: '身体数据 Skill 中 xjbody_ 开头的 Key',
  template: 'Agent 个人模版 Skill 中 xjtpl_ 开头的 Key',
};

export const BASE = {
  trains: 'https://trains.xunjiapp.cn',
  api: 'https://api.xunjiapp.cn',
  eatings: 'https://eatings.xunjiapp.cn',
};

export type ErrorCode = 'missing_key' | 'auth' | 'vip' | 'too_frequent' | 'confirmation_required' | 'version_conflict' | 'rate_limited_locally' | 'server';

export class XunjiError extends Error {
  override name = 'XunjiError';
  readonly code: ErrorCode;
  readonly retryAfterMs?: number;
  readonly detail?: unknown;
  constructor(code: ErrorCode, message: string, opts: { retryAfterMs?: number; detail?: unknown } = {}) {
    super(message);
    this.code = code;
    this.retryAfterMs = opts.retryAfterMs;
    this.detail = opts.detail;
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface ApiOptions {
  keys: Partial<Record<Area, string>>;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 遇到限频时最多自动等待多久；超过则直接把错误交给 AI。 */
  maxWaitMs?: number;
  /** 读取缓存有效期 */
  cacheTtlMs?: number;
}

/** 本地限频：按“桶”记录上次请求时间，避免触发服务端的 too frequent。 */
class Limiter {
  private last = new Map<string, number>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(now: () => number, sleep: (ms: number) => Promise<void>) {
    this.now = now;
    this.sleep = sleep;
  }
  async acquire(bucket: string, intervalMs: number, maxWaitMs: number): Promise<void> {
    const prev = this.last.get(bucket);
    if (prev !== undefined) {
      const wait = prev + intervalMs - this.now();
      if (wait > maxWaitMs) {
        throw new XunjiError('rate_limited_locally', `训记接口限频：请 ${Math.ceil(wait / 1000)} 秒后再试`, { retryAfterMs: wait });
      }
      if (wait > 0) await this.sleep(wait);
    }
    this.last.set(bucket, this.now());
  }
  touch(bucket: string): void {
    this.last.set(bucket, this.now());
  }
}

interface CallSpec {
  area: Area;
  url: string;
  body: unknown;
  bucket: string;
  intervalMs: number;
  /** 训练接口不保证返回 success: true，其它接口成功时 success === true */
  requireSuccess: boolean;
  /** 'res'：成功时数据在 res 里；'any'：模版接口的示例返回没有 res 包装 */
  envelope?: 'res' | 'any';
}

export class XunjiApi {
  private readonly keys: Partial<Record<Area, string>>;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxWaitMs: number;
  private readonly cacheTtlMs: number;
  private readonly limiter: Limiter;
  private readonly cache = new Map<string, { at: number; value: any }>();

  constructor(opts: ApiOptions) {
    this.keys = opts.keys;
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxWaitMs = opts.maxWaitMs ?? 50_000;
    this.cacheTtlMs = opts.cacheTtlMs ?? 10 * 60_000;
    this.limiter = new Limiter(this.now, this.sleep);
  }

  hasKey(area: Area): boolean {
    return !!this.keys[area];
  }

  /** 错误信息里绝不出现 Key。 */
  private redact(s: string): string {
    let out = s;
    for (const k of Object.values(this.keys)) if (k) out = out.split(k).join('***');
    return out.replace(/xj[a-z]+_[0-9a-f]{16,}/gi, '***');
  }

  private async call(spec: CallSpec): Promise<any> {
    const key = this.keys[spec.area];
    if (!key) {
      throw new XunjiError('missing_key', `未配置 ${KEY_ENV[spec.area]}。请在训记 App 申请 ${KEY_HINT[spec.area]}，然后在 MCP 配置的环境变量里填写。`);
    }
    await this.limiter.acquire(spec.bucket, spec.intervalMs, this.maxWaitMs);
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let json: any;
      let raw = '';
      try {
        const resp = await this.fetchImpl(spec.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(spec.body),
        });
        status = resp.status;
        let buf = Buffer.from(await resp.arrayBuffer());
        // 文档：客户端不会自动解压时，先解 gzip 再解析 JSON
        if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
        raw = buf.toString('utf8');
        json = raw ? JSON.parse(raw) : undefined;
        if (resp.ok && json !== undefined && !(spec.requireSuccess && json.success !== true)) {
          if (spec.envelope === 'any' ? json.success !== false && !json.error : json.res !== undefined) return json;
        }
      } catch (e) {
        if (e instanceof XunjiError) throw e;
        if (json === undefined && status === 0) throw new XunjiError('server', `无法连接训记服务器：${this.redact(String((e as Error).message ?? e))}`);
      }
      const err = this.toError(status, json, raw);
      if (err.code === 'too_frequent' && attempt === 0) {
        const wait = err.retryAfterMs ?? spec.intervalMs;
        if (wait <= this.maxWaitMs) {
          await this.sleep(wait);
          this.limiter.touch(spec.bucket);
          continue;
        }
      }
      throw err;
    }
  }

  private toError(status: number, json: any, raw: string): XunjiError {
    const msg = this.redact(String(json?.msg ?? json?.message ?? json?.error ?? json?.err ?? json?.res?.error ?? (raw.slice(0, 300) || `HTTP ${status}`)));
    const retry = Number(json?.retry_after_ms ?? json?.res?.retry_after_ms ?? NaN);
    const retryAfterMs = Number.isFinite(retry) ? retry : (() => {
      const m = msg.match(/(\d+(?:\.\d+)?)\s*(ms|毫秒|s|秒)/i);
      if (!m) return undefined;
      return /ms|毫秒/i.test(m[2]!) ? Number(m[1]) : Number(m[1]) * 1000;
    })();
    if (/too frequent|频繁/i.test(msg)) return new XunjiError('too_frequent', `训记接口限频：${msg}`, { retryAfterMs, detail: json });
    if (/apikey (missing|invalid)|unauthorized/i.test(msg) || status === 401) {
      return new XunjiError('auth', `Key 无效或缺失（${msg}）。请回训记 App 重新申请，并更新 MCP 配置里的环境变量。`, { detail: json });
    }
    if (/仅VIP可用|vip/i.test(msg)) return new XunjiError('vip', '训记提示：仅 VIP 可用，当前账号需要会员权限。', { detail: json });
    if (/user confirmation required/i.test(msg)) return new XunjiError('confirmation_required', '训记要求用户确认后才能写入。', { detail: json });
    if (/version conflict/i.test(msg)) return new XunjiError('version_conflict', '模版版本冲突：请重新读取模版，把冲突展示给用户后再修改。', { detail: json });
    return new XunjiError('server', `训记接口返回错误：${msg}`, { detail: json });
  }

  private cached<T>(key: string): T | undefined {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.cacheTtlMs) return hit.value as T;
    return undefined;
  }
  private store(key: string, value: unknown): void {
    this.cache.set(key, { at: this.now(), value });
  }
  invalidate(prefix: string): void {
    for (const k of this.cache.keys()) if (k.startsWith(prefix)) this.cache.delete(k);
  }

  // ── 训练 ──

  /** 读取某天训练。文档要求按 datestr 缓存，同一天不要重复请求。完整数据可以满足普通读取。 */
  async getTrains(date: string, full: boolean): Promise<any> {
    const hit = this.cached<any>(`train:${date}:full`) ?? (full ? undefined : this.cached<any>(`train:${date}:light`));
    if (hit) return hit;
    const json = await this.call({
      area: 'train',
      url: `${BASE.trains}/api_trains_for_llm_v2`,
      body: { schema_version: 'train_open_api_v2', datestr: date, include_full_data: full },
      bucket: `train-read:${date}:${full ? 'full' : 'light'}`,
      intervalMs: full ? 30_000 : 15_000,
      requireSuccess: false,
    });
    this.store(`train:${date}:${full ? 'full' : 'light'}`, json.res);
    return json.res;
  }

  async upsertTrains(date: string, payload: { client_request_id: string; dry_run: boolean; include_full_data: boolean; res: unknown[] }): Promise<any> {
    const json = await this.call({
      area: 'train',
      url: `${BASE.trains}/api_upsert_trains_for_llm_v2`,
      body: { schema_version: 'train_open_api_v2', ...payload },
      bucket: `train-write:${date}`,
      intervalMs: 45_000,
      requireSuccess: false,
    });
    if (!payload.dry_run) this.invalidate(`train:${date}:`);
    return json.res;
  }

  // ── 官方计划（只读，使用训练 Key） ──

  async queryPlans(body: Record<string, unknown>): Promise<any> {
    const key = `plan:${JSON.stringify(body)}`;
    const hit = this.cached<any>(key);
    if (hit) return hit;
    const json = await this.call({
      area: 'train',
      url: `${BASE.api}/open/plan/query_gzip`,
      body: { schema_version: 'plan_open_api_v1', ...body },
      bucket: `plan:${body.action}:${body.plan_ref ?? ''}`,
      intervalMs: 15_000,
      requireSuccess: false,
    });
    this.store(key, json.res);
    return json.res;
  }

  // ── 饮食 ──

  async queryFood(body: { start_date: string; end_date: string; include_detail: boolean }): Promise<any> {
    const key = `food:${JSON.stringify(body)}`;
    const hit = this.cached<any>(key);
    if (hit) return hit;
    const json = await this.call({ area: 'food', url: `${BASE.eatings}/open/food/query_gzip`, body, bucket: 'food-query', intervalMs: 15_000, requireSuccess: true });
    this.store(key, json.res);
    return json.res;
  }

  async searchFood(keyword: string, limit: number): Promise<any> {
    const key = `food-search:${keyword}:${limit}`;
    const hit = this.cached<any>(key);
    if (hit) return hit;
    const json = await this.call({ area: 'foodSearch', url: `${BASE.api}/open_agent/food/search_gzip`, body: { keyword, limit }, bucket: 'food-search', intervalMs: 15_000, requireSuccess: true });
    this.store(key, json.res);
    return json.res;
  }

  async upsertFood(body: Record<string, unknown>): Promise<any> {
    const json = await this.call({ area: 'food', url: `${BASE.eatings}/open/food/upsert_gzip`, body, bucket: 'food-upsert', intervalMs: 15_000, requireSuccess: true });
    if (!body.dry_run) this.invalidate('food:');
    return json.res;
  }

  async upsertCustomFood(body: Record<string, unknown>): Promise<any> {
    const json = await this.call({ area: 'food', url: `${BASE.eatings}/open/food/custom/upsert_gzip`, body, bucket: 'food-custom', intervalMs: 15_000, requireSuccess: true });
    if (!body.dry_run) this.invalidate('food-search:');
    return json.res;
  }

  // ── 身体数据 ──

  async queryBody(body: Record<string, unknown>): Promise<any> {
    const key = `body:${JSON.stringify(body)}`;
    const hit = this.cached<any>(key);
    if (hit) return hit;
    const json = await this.call({ area: 'body', url: `${BASE.api}/open/body/query_gzip`, body, bucket: 'body-query', intervalMs: 15_000, requireSuccess: true });
    this.store(key, json.res);
    return json.res;
  }

  async upsertBody(body: Record<string, unknown>): Promise<any> {
    const json = await this.call({
      area: 'body',
      url: `${BASE.api}/open/body/upsert_gzip`,
      body: { schema_version: 'body_open_api_v1', ...body },
      bucket: 'body-upsert',
      intervalMs: 15_000,
      requireSuccess: true,
    });
    if (!body.dry_run) this.invalidate('body:');
    return json.res;
  }

  // ── Agent 个人模版 ──

  async syncTemplates(templateVersions: Record<string, number> = {}): Promise<any> {
    const json = await this.call({
      area: 'template',
      url: `${BASE.trains}/api_agent_templates_sync_for_llm_v2`,
      body: { template_versions: templateVersions },
      bucket: 'tpl-sync',
      intervalMs: 5_000,
      requireSuccess: false,
      envelope: 'any',
    });
    return json.res ?? json;
  }

  async mutateTemplates(body: Record<string, unknown>): Promise<any> {
    const json = await this.call({
      area: 'template',
      url: `${BASE.trains}/api_agent_templates_mutate_for_llm_v1`,
      body,
      bucket: 'tpl-mutate',
      intervalMs: 5_000,
      requireSuccess: false,
      envelope: 'any',
    });
    return json.res ?? json;
  }
}
