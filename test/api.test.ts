import { test } from 'node:test';
import assert from 'node:assert/strict';
import { XunjiError } from '../src/api.ts';
import { setup, TEST_KEYS } from './fake.ts';

test('鉴权头、schema_version、按天缓存', async () => {
  const { server, api } = setup();
  server.trains['2026-12-04'] = [{ localid: 1, title: '推', movements: [] }];
  const res = await api.getTrains('2026-12-04', false);
  assert.equal(res.trains[0].title, '推');
  const [call] = server.calls;
  assert.equal(call!.auth, `Bearer ${TEST_KEYS.train}`);
  assert.deepEqual(call!.body, { schema_version: 'train_open_api_v2', datestr: '2026-12-04', include_full_data: false });
  await api.getTrains('2026-12-04', false);
  assert.equal(server.calls.length, 1, '同一天不重复请求');
});

test('完整读取的缓存可以满足普通读取，反之不行', async () => {
  const { server, api } = setup();
  await api.getTrains('2026-12-04', true);
  await api.getTrains('2026-12-04', false);
  assert.equal(server.calls.length, 1);
  await api.getTrains('2026-12-03', false);
  await api.getTrains('2026-12-03', true);
  assert.equal(server.calls.length, 3);
});

test('缺少 Key 时不发请求，并提示环境变量名', async () => {
  const { server, api } = setup({ keys: {} });
  await assert.rejects(api.getTrains('2026-12-04', false), (e: XunjiError) => e.code === 'missing_key' && /XUNJI_TRAIN_KEY/.test(e.message));
  assert.equal(server.calls.length, 0);
});

test('响应体是 gzip 但没有被自动解压时，手动解压', async () => {
  const { server, api } = setup();
  server.useGzip();
  const res = await api.searchFood('鸡蛋', 5);
  assert.equal(res.foods[0].uniquekey, 'uk_egg');
});

test('服务端提示 too frequent：按 retry_after_ms 等待后重试一次', async () => {
  const { server, api, clock } = setup();
  server.respondOnce('/open/body/query_gzip', { success: false, msg: 'too frequent', retry_after_ms: 2000 });
  const res = await api.queryBody({ start_date: '2026-12-01', end_date: '2026-12-04' });
  assert.equal(res.records.length, 1);
  assert.deepEqual(clock.sleeps, [2000]);
});

test('需要等待太久时直接报错，不阻塞', async () => {
  const { server, api } = setup({ maxWaitMs: 10_000 });
  server.respondOnce('/open/body/query_gzip', { success: false, msg: 'too frequent', retry_after_ms: 30000 });
  await assert.rejects(api.queryBody({}), (e: XunjiError) => e.code === 'too_frequent');
});

test('本地限频：同一天两次写入之间等待 45 秒', async () => {
  const { api, clock } = setup();
  const payload = (id: string) => ({ client_request_id: id, dry_run: true, include_full_data: false, res: [{ datestr: '2026-12-04', movements: [] }] });
  await api.upsertTrains('2026-12-04', payload('a'));
  clock.advance(10_000);
  await api.upsertTrains('2026-12-04', payload('b'));
  assert.deepEqual(clock.sleeps, [35_000]);
  await api.upsertTrains('2026-12-05', { ...payload('c'), res: [{ datestr: '2026-12-05', movements: [] }] });
  assert.deepEqual(clock.sleeps, [35_000], '不同日期互不影响');
});

test('本地限频超过最大等待时间：报错并告诉剩余秒数', async () => {
  const { api } = setup({ maxWaitMs: 5_000 });
  const p = { client_request_id: 'x', dry_run: true, include_full_data: false, res: [{ datestr: '2026-12-04' }] };
  await api.upsertTrains('2026-12-04', p);
  await assert.rejects(api.upsertTrains('2026-12-04', p), (e: XunjiError) => e.code === 'rate_limited_locally' && /45 秒/.test(e.message));
});

test('错误信息里不会出现 Key', async () => {
  const { server, api } = setup();
  server.respondOnce('/api_trains_for_llm_v2', { __status: 401, msg: `apikey invalid: ${TEST_KEYS.train}` });
  await assert.rejects(api.getTrains('2026-12-04', false), (e: XunjiError) => {
    assert.equal(e.code, 'auth');
    assert.ok(!e.message.includes(TEST_KEYS.train));
    return true;
  });
});

test('VIP 限制', async () => {
  const { server, api } = setup();
  server.respondOnce('/open/food/query_gzip', { success: false, msg: '仅VIP可用' });
  await assert.rejects(api.queryFood({ start_date: '2026-12-01', end_date: '2026-12-04', include_detail: true }), (e: XunjiError) => e.code === 'vip');
});

test('写入后清掉当天的读取缓存', async () => {
  const { server, api } = setup();
  await api.getTrains('2026-12-04', true);
  await api.upsertTrains('2026-12-04', { client_request_id: 'x', dry_run: false, include_full_data: true, res: [{ datestr: '2026-12-04', movements: [] }] });
  await api.getTrains('2026-12-04', true);
  assert.equal(server.callsTo('/api_trains_for_llm_v2').length, 2);
});

test('模版接口的返回没有 res 包装', async () => {
  const { api } = setup();
  const res = await api.syncTemplates();
  assert.equal(res.folder.name, 'Agent 模版');
});
