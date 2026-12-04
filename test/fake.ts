/** 模拟训记服务端，用于测试。行为按官方 Skill 文档描述实现，真实接口可能有差异。 */
import { gzipSync } from 'node:zlib';
import { XunjiApi, type Area, type FetchLike } from '../src/api.ts';
import { MovementCatalog } from '../src/movements.ts';

export const TEST_KEYS: Record<Area, string> = {
  train: 'xjllm_' + 'a'.repeat(40),
  food: 'xjfood_' + 'b'.repeat(40),
  foodSearch: 'searchkey123',
  body: 'xjbody_' + 'c'.repeat(40),
  template: 'xjtpl_' + 'd'.repeat(40),
};

export interface Call { path: string; auth: string; body: any }

export function fakeXunji() {
  const calls: Call[] = [];
  const trains: Record<string, any[]> = {};
  const overrides: Record<string, any[]> = {};
  let nextLocalid = 1000;
  let gzipResponses = false;

  const handlers: Record<string, (b: any) => any> = {
    // 结构参照真实返回：res 顶层带 schema/mode/limits/truncated 等字段
    '/api_trains_for_llm_v2': (b) => ({ res: { schema: 'train_open_api', schema_version: 'train_open_api_v2', mode: b.include_full_data ? 'full' : 'light', datestr: b.datestr, truncated: false, trains: structuredClone(trains[b.datestr] ?? []) } }),
    '/api_upsert_trains_for_llm_v2': (b) => {
      const date = b.res[0].datestr;
      if (b.dry_run) return { res: { trains: structuredClone(b.res) } };
      const list = (trains[date] ??= []);
      for (const t of b.res) {
        if (t.localid != null) {
          const i = list.findIndex((x) => x.localid === t.localid);
          if (i >= 0) list[i] = structuredClone(t);
        } else list.push({ ...structuredClone(t), localid: nextLocalid++ });
      }
      return { res: { trains: structuredClone(list) } };
    },
    '/open/body/upsert_gzip': (b) =>
      b.dry_run ? { success: true, res: { summary: `${b.records.length} 条记录将被写入` } }
        : b.confirmed ? { success: true, res: { saved: b.records.length } }
          : { success: false, msg: 'user confirmation required' },
    '/open/body/query_gzip': () => ({ success: true, res: { records: [{ datestr: '2026-12-03', type: 'weight', value: 78.4, unit: 'kg', label: '体重' }], latest: { weight: { datestr: '2026-12-03', type: 'weight', value: 78.4, unit: 'kg', label: '体重' } } } }),
    '/open_agent/food/search_gzip': (b) => ({ success: true, res: { foods: [{ name: b.keyword, ntr: { cal: 144, protein: 13, fat: 9, carb: 1 }, units: [{ unit: '个', count: '1', gram: 50 }], uniquekey: 'uk_egg' }] } }),
    '/open/food/upsert_gzip': (b) => ({ success: true, res: { dry_run: b.dry_run, count: b.foods.length } }),
    '/open/food/custom/upsert_gzip': (b) => ({ success: true, res: { food: { ...b.food, uniquekey: 'uk_custom' } } }),
    '/open/food/query_gzip': () => ({ success: true, res: { foods: [{ date: '2026-12-03', meal_type: 'lunch', name: '米饭', amount: 200, unit: 'g' }] } }),
    // 结构参照真实返回
    '/open/plan/query_gzip': (b) => (b.action === 'list'
      ? { res: { plans: [{ plan_ref: 'universal:1', plan_type: 'universal', title: '三分化·健身房', status: 'ended', start_date: '2026-05-25', end_date: '2026-05-31', day_count: 7, training_day_count: 6, next_scheduled_training_date: '' }], plan_count: 1 } }
      : { res: { plan: { plan_ref: b.plan_ref, title: '三分化·健身房' }, date_range: { start_date: '2026-05-25', end_date: '2026-05-26' }, days: [
        { datestr: '2026-05-25', day_type: 'training', completion_status: 'done', workout: { name: '腿·肩', movements: [{ name: '哑铃酒杯深蹲', target_sets: [{ set_type: '', weight: '10', unit: 'kg', reps: '10', duration_seconds: 2 }, { set_type: '', weight: '12.5', unit: 'kg', reps: '12' }] }, { name: '平板支撑', target_sets: [{ duration_seconds: 60 }] }] } },
        { datestr: '2026-05-26', day_type: 'rest', completion_status: '' },
      ] } }),
    '/api_agent_templates_sync_for_llm_v2': () => ({ schema_version: 'agent_personal_templates_v2', folder: { name: 'Agent 模版', version: 1 }, folder_deleted: false, limits: { templates_per_folder: 14 }, templates: [] }),
    '/api_agent_templates_mutate_for_llm_v1': (b) => ({ applied: b.upserts.map((u: any) => ({ data: u })) }),
  };

  const fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    calls.push({ path, auth: init.headers.authorization!, body });
    const json = overrides[path]?.length ? overrides[path]!.shift() : handlers[path]?.(body) ?? { msg: 'not found' };
    const status = json?.__status ?? 200;
    let buf = Buffer.from(JSON.stringify(json));
    if (gzipResponses) buf = gzipSync(buf);
    return { ok: status < 400, status, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer };
  };

  return {
    calls,
    trains,
    fetch,
    /** 让某个接口下一次返回指定内容 */
    respondOnce(path: string, json: any) {
      (overrides[path] ??= []).push(json);
    },
    useGzip() {
      gzipResponses = true;
    },
    callsTo(path: string) {
      return calls.filter((c) => c.path === path);
    },
  };
}

/** 假时钟：sleep 直接拨动时间 */
export function fakeClock(start = Date.parse('2026-12-04T19:00:00+08:00')) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    date: () => new Date(t),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

export const TEST_MOVEMENTS = ['杠铃卧推', '哑铃卧推', '上斜哑铃卧推', '引体向上', '宽距高位下拉', '对握高位下拉', '绳索高位下拉', '双杠臂屈伸（负重）', '侧平举', '杠铃深蹲', '硬拉', '罗马尼亚硬拉', '平板支撑'];

export function setup(opts: { keys?: Partial<Record<Area, string>>; maxWaitMs?: number } = {}) {
  const server = fakeXunji();
  const clock = fakeClock();
  const api = new XunjiApi({ keys: opts.keys ?? TEST_KEYS, fetch: server.fetch, now: clock.now, sleep: clock.sleep, maxWaitMs: opts.maxWaitMs ?? 50_000 });
  const catalog = new MovementCatalog(TEST_MOVEMENTS, 'test');
  return { server, clock, api, catalog };
}
