/**
 * 训记标准动作中文名表（https://github.com/Foveluy/Xunji-movements）。
 * 写回训练只能用表里的中文名。这里负责：下载并缓存名表、把口语说法映射到标准名、给出候选。
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const MOVEMENTS_URL = 'https://raw.githubusercontent.com/Foveluy/Xunji-movements/main/README.md';
const CACHE_MAX_AGE_MS = 7 * 24 * 3_600_000;

/** 常见口语 → 标准名。只放没有歧义的；目标名不在名表里的会被忽略。 */
const ALIASES: Record<string, string> = {
  卧推: '杠铃卧推',
  平板卧推: '杠铃卧推',
  杠铃平板卧推: '杠铃卧推',
  bench: '杠铃卧推',
  benchpress: '杠铃卧推',
  哑铃平板卧推: '哑铃卧推',
  上斜哑铃: '上斜哑铃卧推',
  深蹲: '杠铃深蹲',
  后蹲: '杠铃深蹲',
  颈后深蹲: '杠铃深蹲',
  squat: '杠铃深蹲',
  deadlift: '硬拉',
  引体: '引体向上',
  pullup: '引体向上',
  推举: '站姿杠铃推举',
  站姿推举: '站姿杠铃推举',
  杠铃推举: '站姿杠铃推举',
  实力推: '站姿杠铃推举',
  ohp: '站姿杠铃推举',
  飞鸟: '哑铃飞鸟',
  夹胸: '绳索夹胸',
  划船: '杠铃划船',
  俯身划船: '杠铃划船',
  哑铃侧平举: '侧平举',
  双杠: '双杠臂屈伸',
  腿屈伸: '坐姿腿屈伸',
  rdl: '罗马尼亚硬拉',
};

export function normalize(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[\s\-_·・.,，、]/g, '');
}

export function parseMovementTable(markdown: string): string[] {
  const names: string[] = [];
  for (const line of markdown.split('\n')) {
    const m = line.match(/^\|\s*\d+\s*\|\s*(.+?)\s*\|\s*$/);
    if (m) names.push(m[1]!);
  }
  return names;
}

export type Resolution =
  | { status: 'exact'; name: string }
  | { status: 'alias'; name: string; from: string }
  | { status: 'unknown'; input: string; candidates: string[] };

export class MovementCatalog {
  readonly names: string[];
  readonly source: string;
  private readonly byNorm = new Map<string, string>();
  private readonly aliases = new Map<string, string>();

  constructor(names: string[], source: string) {
    this.names = names;
    this.source = source;
    for (const n of names) if (!this.byNorm.has(normalize(n))) this.byNorm.set(normalize(n), n);
    for (const [from, to] of Object.entries(ALIASES)) if (this.byNorm.has(normalize(to))) this.aliases.set(normalize(from), this.byNorm.get(normalize(to))!);
  }

  get available(): boolean {
    return this.names.length > 0;
  }

  resolve(input: string): Resolution {
    const n = normalize(input);
    const exact = this.byNorm.get(n);
    if (exact) return { status: 'exact', name: exact };
    const alias = this.aliases.get(n);
    if (alias) return { status: 'alias', name: alias, from: input };
    return { status: 'unknown', input, candidates: this.search(input, 8) };
  }

  /** 候选：先找包含关系（越短越靠前），找不到再按共同字数排序。 */
  search(query: string, limit = 10): string[] {
    const q = normalize(query);
    if (!q) return [];
    const scored: { name: string; score: number }[] = [];
    for (const name of this.names) {
      const n = normalize(name);
      if (n.includes(q) || q.includes(n)) {
        scored.push({ name, score: 1000 - Math.abs(n.length - q.length) + (n.endsWith(q) || n.startsWith(q) ? 50 : 0) });
      }
    }
    if (scored.length === 0) {
      const qs = new Set(q);
      for (const name of this.names) {
        const n = normalize(name);
        let common = 0;
        for (const ch of new Set(n)) if (qs.has(ch)) common++;
        if (common >= Math.min(2, qs.size)) scored.push({ name, score: common * 10 - n.length });
      }
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.name);
  }
}

/**
 * 加载名表：7 天内的本地缓存直接用；否则从 GitHub 下载并写缓存；下载失败退回旧缓存；
 * 都没有时返回空表（这时不做本地校验，交给训记服务端校验）。
 */
export async function loadCatalog(opts: { cacheFile: string; fetch?: typeof globalThis.fetch; now?: () => number }): Promise<MovementCatalog> {
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  let cached: string | undefined;
  let fresh = false;
  try {
    const st = await stat(opts.cacheFile);
    cached = await readFile(opts.cacheFile, 'utf8');
    fresh = now() - st.mtimeMs < CACHE_MAX_AGE_MS;
  } catch {
    // 没有缓存
  }
  if (cached && fresh) return new MovementCatalog(parseMovementTable(cached), 'cache');
  try {
    const resp = await fetchImpl(MOVEMENTS_URL, { signal: AbortSignal.timeout(10_000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const md = await resp.text();
    const names = parseMovementTable(md);
    if (names.length < 100) throw new Error('名表内容异常');
    await mkdir(dirname(opts.cacheFile), { recursive: true });
    await writeFile(opts.cacheFile, md);
    return new MovementCatalog(names, 'github');
  } catch (e) {
    if (cached) return new MovementCatalog(parseMovementTable(cached), 'stale-cache');
    console.error(`[xunji-mcp] 无法加载动作名表：${(e as Error).message}`);
    return new MovementCatalog([], 'unavailable');
  }
}
