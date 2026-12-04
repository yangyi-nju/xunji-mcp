import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/tools.ts';
import { setup } from './fake.ts';

async function connect(opts: Parameters<typeof setup>[0] = {}) {
  const env = setup(opts);
  const server = createServer({ api: env.api, catalog: env.catalog, timeZone: 'Asia/Shanghai', now: env.clock.date });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const content = r.content as { text: string }[];
    return { isError: !!r.isError, text: content[0]!.text, data: content[1] ? JSON.parse(content[1].text) : undefined };
  };
  return { ...env, client, call };
}

const upserts = (s: ReturnType<typeof setup>['server']) => s.callsTo('/api_upsert_trains_for_llm_v2');

test('工具列表与状态', async () => {
  const { client, call } = await connect({ keys: { train: 'xjllm_x' } });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.equal(names.length, 17);
  assert.ok(names.includes('xunji_confirm'));
  const s = await call('xunji_status');
  assert.match(s.text, /今天是 2026-12-04/);
  assert.match(s.text, /已配置的 Key：XUNJI_TRAIN_KEY/);
  assert.match(s.text, /未配置：XUNJI_FOOD_KEY/);
});

test('记录训练：预览只做 dry_run，确认后才真正写入', async () => {
  const { call, server, clock } = await connect();
  const p = await call('xunji_log_workout', {
    movements: [
      { name: '卧推', sets: [{ weight: 40, reps: 10, warmup: true }, { weight: 80, reps: 8, rpe: 8.4 }, { weight: 80, reps: 8, rpe: 8.4 }] },
      { name: '引体向上', bodyweight: true, reps: 10, set_count: 3 },
    ],
    duration_min: 70,
  });
  assert.equal(p.isError, false, p.text);
  assert.match(p.text, /将新建 2026-12-04 的训练/);
  assert.match(p.text, /杠铃卧推：热身 40kg×10，80kg×8 @RPE8.5 ×2组/);
  assert.match(p.text, /引体向上：自重×10 ×3组/);
  assert.match(p.text, /「卧推」按训记标准名记为「杠铃卧推」/);
  assert.match(p.text, /还没有写入训记/);

  const [dry] = upserts(server);
  assert.equal(dry!.body.dry_run, true);
  const train = dry!.body.res[0];
  assert.equal(train.datestr, '2026-12-04');
  assert.equal(train.end - train.start, 70 * 60_000);
  assert.deepEqual(train.movements[0].sets[0], { done: true, weight: '40', unit: 'kg', reps: '10', setType: '热' });
  assert.equal(train.movements[0].sets[1].rpe, '8.5');
  assert.deepEqual(train.movements[1].sets[0], { done: true, reps: '10', selfWeight: true });
  assert.ok(!('2026-12-04' in server.trains), '预览阶段没有写入');

  clock.advance(60_000);
  const c = await call('xunji_confirm', { preview_id: p.data.preview_id });
  assert.equal(c.isError, false, c.text);
  assert.match(c.text, /已写入训记/);
  const real = upserts(server)[1]!;
  assert.equal(real.body.dry_run, false);
  assert.ok(!real.body.client_request_id.endsWith('-dry'));
  assert.notEqual(real.body.client_request_id, dry!.body.client_request_id);
  assert.equal(server.trains['2026-12-04']!.length, 1);

  const again = await call('xunji_confirm', { preview_id: p.data.preview_id });
  assert.equal(again.isError, true, '同一个预览不能确认两次');
});

test('当天已有训练：追加并原样保留原有内容', async () => {
  const { call, server, clock } = await connect();
  const original = { localid: 77, datestr: '2026-12-04', title: '推', start: 1, end: 2, note: '状态好', heartRate: { avg: 120 }, movements: [{ name: '杠铃卧推', restTime: 90, sets: [{ done: true, weight: '80', unit: 'kg', reps: '8' }] }] };
  server.trains['2026-12-04'] = [original];
  const p = await call('xunji_log_workout', { movements: [{ name: '侧平举', weight: 10, reps: 15, set_count: 4 }] });
  assert.match(p.text, /追加到 2026-12-04 的训练「推」（localid 77，原有 1 个动作）/);
  assert.equal(server.callsTo('/api_trains_for_llm_v2')[0]!.body.include_full_data, true, '追加前读取完整数据');
  const sent = upserts(server)[0]!.body.res[0];
  assert.equal(sent.localid, 77);
  assert.equal(sent.start, 1);
  assert.equal(sent.note, '状态好');
  assert.deepEqual(sent.heartRate, { avg: 120 });
  assert.deepEqual(sent.movements[0], original.movements[0]);
  assert.equal(sent.movements[1].name, '侧平举');
  clock.advance(60_000);
  await call('xunji_confirm', { preview_id: p.data.preview_id });
  assert.equal(server.trains['2026-12-04']!.length, 1);
  assert.equal(server.trains['2026-12-04']![0].movements.length, 2);
});

test('动作名不确定：报错并给候选，不写入；自定义动作需要标明', async () => {
  const { call, server } = await connect();
  const bad = await call('xunji_log_workout', { mode: 'new', movements: [{ name: '高位下拉', weight: 50, reps: 12, set_count: 3 }] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /「高位下拉」不在训记动作名表中。候选：.*宽距高位下拉/);
  assert.equal(upserts(server).length, 0);

  const custom = await call('xunji_log_workout', { mode: 'new', movements: [{ name: '我的独门动作', weight: 20, reps: 10, custom: true, type: '肩' }] });
  assert.equal(custom.isError, false, custom.text);
  assert.match(custom.text, /将作为自定义动作写入（部位：肩）/);
});

test('超过训记的动作数限制时拒绝', async () => {
  const { call, server } = await connect();
  server.trains['2026-12-04'] = [{ localid: 1, movements: Array.from({ length: 14 }, () => ({ name: '杠铃卧推', sets: [{ reps: '1' }] })) }];
  const r = await call('xunji_log_workout', { movements: [{ name: '侧平举', reps: 10 }, { name: '硬拉', reps: 5 }] });
  assert.equal(r.isError, true);
  assert.match(r.text, /最多 15 个动作/);
});

test('RPE 不合法、组没有数据时报错', async () => {
  const { call } = await connect();
  const lowRpe = await call('xunji_log_workout', { mode: 'new', movements: [{ name: '硬拉', weight: 100, reps: 5, rpe: 5.5 }] });
  assert.equal(lowRpe.isError, true, '训记只接受 RPE 6–10');
  const empty = await call('xunji_log_workout', { mode: 'new', movements: [{ name: '硬拉' }] });
  assert.equal(empty.isError, true);
  assert.match(empty.text, /缺少数据/);
});

test('有氧：原生有氧日格式', async () => {
  const { call, server } = await connect();
  const r = await call('xunji_log_cardio', { date: '昨天', preset: 'running', distance_km: 5, pace: '6:00', duration_min: 30, start_time: '07:00', avg_hr: 150 });
  assert.equal(r.isError, false, r.text);
  const t = upserts(server)[0]!.body.res[0];
  assert.equal(t.datestr, '2026-12-03');
  assert.equal(t.start, Date.parse('2026-12-03T07:00:00+08:00'));
  assert.equal(t.end - t.start, 30 * 60_000);
  assert.deepEqual(t.movements[0], { name: '跑步', cardio: true, recordPreset: 'running', metrics: { distance: '5', pace: '6:00', bpm: '150' }, duration_s: 1800 });
  assert.ok(!('sets' in t.movements[0]), '原生有氧不传 sets');
});

test('读取多天训练：每天一个请求，最多 14 天', async () => {
  const { call, server } = await connect();
  server.trains['2026-12-02'] = [{ localid: 5, title: '腿', movements: [{ name: '杠铃深蹲', sets: [{ weight: '100', unit: 'kg', reps: '5', done: true }, { weight: '100', unit: 'kg', reps: '5', done: true }] }] }];
  const r = await call('xunji_get_trains', { from: '2026-12-01', to: '2026-12-03' });
  assert.equal(server.callsTo('/api_trains_for_llm_v2').length, 3);
  assert.match(r.text, /2026-12-02\n腿（localid 5）\n  - 杠铃深蹲：100kg×5 ×2组/);
  const tooLong = await call('xunji_get_trains', { from: '2026-11-01', to: '2026-12-03' });
  assert.equal(tooLong.isError, true);
});

test('身体数据：预检后确认，确认请求带 confirmed: true', async () => {
  const { call, server } = await connect();
  const p = await call('xunji_log_body', { records: [{ type: 'weight', value: 78.4 }, { type: 'weist', value: 82 }] });
  assert.match(p.text, /2026-12-04 weight = 78.4/);
  assert.match(p.text, /训记预检：2 条记录将被写入/);
  const c = await call('xunji_confirm', { preview_id: p.data.preview_id });
  assert.equal(c.isError, false, c.text);
  const [dry, real] = server.callsTo('/open/body/upsert_gzip');
  assert.equal(dry!.body.dry_run, true);
  assert.equal(dry!.body.confirmed, undefined);
  assert.equal(real!.body.dry_run, false);
  assert.equal(real!.body.confirmed, true);
  assert.equal(real!.body.schema_version, 'body_open_api_v1');
});

test('饮食：搜索 → 预览 → 确认', async () => {
  const { call, server } = await connect();
  const s = await call('xunji_search_food', { keyword: '鸡蛋' });
  assert.match(s.text, /鸡蛋：每100g 144kcal.*1个=50g.*uniquekey: uk_egg/);
  const p = await call('xunji_log_food', { foods: [{ meal_type: 'breakfast', name: '鸡蛋', amount: 2, unit: '个', uniquekey: 'uk_egg', ntr: { cal: 144, protein: 13, fat: 9, carb: 1 } }] });
  assert.match(p.text, /2026-12-04 早餐 鸡蛋 2个/);
  await call('xunji_confirm', { preview_id: p.data.preview_id });
  const calls = server.callsTo('/open/food/upsert_gzip');
  assert.deepEqual(calls.map((c) => c.body.dry_run), [true, false]);
  assert.equal(calls[1]!.auth, 'Bearer xjfood_' + 'b'.repeat(40));
  assert.equal(server.callsTo('/open_agent/food/search_gzip')[0]!.auth, 'Bearer searchkey123');
});

test('自定义食物：units 同步到 ntr.foodUnit，确认后返回 uniquekey', async () => {
  const { call, server } = await connect();
  const p = await call('xunji_upsert_custom_food', { name: '公司食堂鸡腿饭', per_100g: { cal: 180, protein: 12, fat: 7, carb: 18 }, units: [{ unit: '份', count: '1', gram: 450 }], source: '用户提供' });
  assert.match(p.text, /数据来源：用户提供/);
  const c = await call('xunji_confirm', { preview_id: p.data.preview_id });
  assert.match(c.text, /uniquekey: uk_custom/);
  const food = server.callsTo('/open/food/custom/upsert_gzip')[1]!.body.food;
  assert.deepEqual(food.ntr.foodUnit, food.units);
});

test('官方计划只读（真实返回结构）', async () => {
  const { call } = await connect();
  assert.match((await call('xunji_list_plans')).text, /三分化·健身房（plan_ref: universal:1）：已结束，2026-05-25 至 2026-05-31，6\/7 天训练/);
  const plan = await call('xunji_get_plan', { plan_ref: 'universal:1' });
  assert.match(plan.text, /三分化·健身房（2026-05-25 至 2026-05-26）/);
  assert.match(plan.text, /- 2026-05-25 腿·肩\[done\]：哑铃酒杯深蹲 2组×10 10kg、平板支撑 1组 60秒/);
  assert.match(plan.text, /- 2026-05-26 rest/);
});

test('真实数据：负重组的 time 字段不显示成时长；未打勾的组标出来', async () => {
  const { call, server } = await connect();
  server.trains['2026-05-25'] = [{
    localid: 1700000000001, datestr: '2026-05-25', title: '腿·肩', note: 'calorie:136', start: Date.parse('2026-05-25T20:19:00+08:00'), end: Date.parse('2026-05-25T20:55:00+08:00'), truncated: false,
    movements: [
      { index: 2, name: '坐姿腿屈伸', type: '', exetype: '', truncated: false, restTime: 50, sets: [{ index: 1, done: false, weight: '40', unit: 'kg', reps: '12', time: 0, selfWeight: false, rpe: '', setType: '', leftWeight: '15' }] },
      { index: 3, name: '单臂哑铃划船', singleSide: true, sets: [{ done: true, weight: '20', left_weight: '17.5', unit: 'kg', reps: '10' }] },
      { index: 4, name: '器械坐姿推举', type: '', exetype: '', truncated: false, sets: [{ index: 1, done: true, weight: '25', unit: 'kg', reps: '10', time: 60, timeLabel: '', selfWeight: false }, { index: 2, done: true, weight: '25', unit: 'kg', reps: '10', time: 60, timeLabel: '', selfWeight: false }] },
      { index: 5, name: '平板支撑', truncated: false, sets: [{ index: 1, done: true, time: 60, selfWeight: true }] },
    ],
  }];
  const r = await call('xunji_get_trains', { date: '2026-05-25', full: true });
  assert.match(r.text, /腿·肩 20:19–20:55（localid 1700000000001）/);
  assert.match(r.text, /坐姿腿屈伸：40kg×12\(未完成\)/);
  assert.match(r.text, /器械坐姿推举：25kg×10 ×2组\n/);
  assert.match(r.text, /平板支撑：自重 60秒/);
  assert.doesNotMatch(r.text, /40kg\(左15kg\)/, '非单边动作不显示 leftWeight');
  assert.match(r.text, /单臂哑铃划船：20kg\(左17.5kg\)×10/);
});

test('数据被截断的训练不允许自动追加', async () => {
  const { call, server } = await connect();
  server.trains['2026-12-04'] = [{ localid: 9, title: '推', movements: [{ name: '杠铃卧推', truncated: true, sets: [] }] }];
  const r = await call('xunji_log_workout', { movements: [{ name: '侧平举', weight: 10, reps: 12 }] });
  assert.equal(r.isError, true);
  assert.match(r.text, /截断/);
  assert.equal(upserts(server).length, 0);
});

test('修改旧训练：训练里原有的自定义动作名不会被拒绝', async () => {
  const { call, server } = await connect();
  const old = { localid: 1700000000002, datestr: '2026-05-26', title: '背·二头', start: 1, end: 2, movements: [{ name: '器械划船1', sets: [{ done: true, weight: '30', unit: 'kg', reps: '12' }] }] };
  server.trains['2026-05-26'] = [old];
  const edited = structuredClone(old);
  (edited.movements[0]!.sets[0] as any).rpe = '9';
  const ok = await call('xunji_upsert_trains', { date: '2026-05-26', trains: [edited] });
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /更新 localid 1700000000002/);
  assert.match(ok.text, /器械划船1：30kg×12 @RPE9/);
  // 新加的未知动作仍然要校验
  const added = structuredClone(old);
  added.movements.push({ name: '高位下拉', sets: [{ done: true, weight: '50', unit: 'kg', reps: '10' }] });
  const bad = await call('xunji_upsert_trains', { date: '2026-05-26', trains: [added] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /「高位下拉」不在训记动作名表中/);
});

test('饮食查询：兼容 days[] 结构', async () => {
  const { call, server } = await connect();
  server.respondOnce('/open/food/query_gzip', { success: true, res: { days: [{ datestr: '2026-12-04', meals: { breakfast: [{ name: '鸡蛋', amount: 2, unit: '个', cal: 144 }], lunch: [{ name: '米饭', amount: 200, unit: 'g', cal: 232 }] } }] } });
  const r = await call('xunji_get_meals', {});
  assert.match(r.text, /2026-12-04（约 376kcal）/);
  assert.match(r.text, /早餐 鸡蛋 2个/);
  assert.match(r.text, /午餐 米饭 200g/);
});

test('Agent 模版：名称校验、动作名标准化、确认时带 confirmed 和 mutation_id', async () => {
  const { call, server } = await connect();
  const bad = await call('xunji_mutate_templates', { upserts: [{ client_id: 'a', name: '推 A！', movements: [] }] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /只能包含中文、英文字母、数字和空格/);

  const p = await call('xunji_mutate_templates', {
    upserts: [{ client_id: 'push-a', name: '推 A', movements: [{ name: '卧推', sets: [{ weight: 60, reps: 8, unit: 'kg' }], progression: { start_reps: 8, reps_increment: 1, target_reps: 12, weight_increment: 2.5, reset_reps: 8 } }] }],
  });
  assert.equal(p.isError, false, p.text);
  assert.match(p.text, /新建「推 A」：杠铃卧推 1组×8 60kg，双重递增 8→12次后 \+2.5kg/);
  assert.equal(server.callsTo('/api_agent_templates_mutate_for_llm_v1').length, 0, '预览不提交');
  const c = await call('xunji_confirm', { preview_id: p.data.preview_id });
  assert.match(c.text, /已提交模版修改（1 项生效）/);
  const body = server.callsTo('/api_agent_templates_mutate_for_llm_v1')[0]!.body;
  assert.equal(body.confirmed, true);
  assert.match(body.mutation_id, /^xunji-mcp-/);
  assert.equal(body.upserts[0].movements[0].name, '杠铃卧推');
});

test('确认不存在的预览', async () => {
  const { call } = await connect();
  const r = await call('xunji_confirm', { preview_id: 'p_nope' });
  assert.equal(r.isError, true);
  assert.match(r.text, /不存在或已过期/);
});
