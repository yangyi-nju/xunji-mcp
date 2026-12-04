import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCatalog, MovementCatalog, parseMovementTable } from '../src/movements.ts';
import { TEST_MOVEMENTS } from './fake.ts';

const TABLE = `# 训记标准动作中文名表\n\n| 序号 | 动作中文名 |\n| ---: | --- |\n${Array.from({ length: 120 }, (_, i) => `| ${i + 1} | ${TEST_MOVEMENTS[i] ?? `动作${i}`} |`).join('\n')}\n`;

test('解析名表', () => {
  const names = parseMovementTable(TABLE);
  assert.equal(names.length, 120);
  assert.equal(names[0], '杠铃卧推');
});

test('精确匹配（忽略全角/半角括号和空格）、别名、候选', () => {
  const c = new MovementCatalog(TEST_MOVEMENTS, 'test');
  assert.deepEqual(c.resolve('双杠臂屈伸(负重)'), { status: 'exact', name: '双杠臂屈伸（负重）' });
  assert.deepEqual(c.resolve(' 杠铃 卧推 '), { status: 'exact', name: '杠铃卧推' });
  assert.deepEqual(c.resolve('卧推'), { status: 'alias', name: '杠铃卧推', from: '卧推' });
  assert.deepEqual(c.resolve('RDL'), { status: 'alias', name: '罗马尼亚硬拉', from: 'RDL' });
  const r = c.resolve('高位下拉');
  assert.equal(r.status, 'unknown');
  assert.deepEqual(r.status === 'unknown' && r.candidates.sort(), ['宽距高位下拉', '对握高位下拉', '绳索高位下拉'].sort());
});

test('别名的目标不在名表里时不生效', () => {
  const c = new MovementCatalog(['哑铃卧推'], 'test');
  assert.equal(c.resolve('卧推').status, 'unknown');
});

test('加载：下载并缓存；新鲜缓存直接用；下载失败退回旧缓存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xunji-'));
  const cacheFile = join(dir, 'm.md');
  let fetches = 0;
  const okFetch = (async () => { fetches++; return new Response(TABLE); }) as typeof fetch;
  const failFetch = (async () => { fetches++; throw new Error('offline'); }) as typeof fetch;

  const c1 = await loadCatalog({ cacheFile, fetch: okFetch });
  assert.equal(c1.source, 'github');
  assert.equal(await readFile(cacheFile, 'utf8'), TABLE);

  const c2 = await loadCatalog({ cacheFile, fetch: failFetch });
  assert.equal(c2.source, 'cache');
  assert.equal(fetches, 1);

  const old = new Date(Date.now() - 8 * 24 * 3_600_000);
  await utimes(cacheFile, old, old);
  const c3 = await loadCatalog({ cacheFile, fetch: failFetch });
  assert.equal(c3.source, 'stale-cache');
  assert.equal(c3.names.length, 120);

  const c4 = await loadCatalog({ cacheFile: join(dir, 'none.md'), fetch: failFetch });
  assert.equal(c4.available, false);
  await writeFile(join(dir, 'x'), '');
});
