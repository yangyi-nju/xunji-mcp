/** 把训记返回的数据整理成简短中文摘要。接口字段可能缺失，这里一律防御式处理。 */

export function todayIn(timeZone: string, now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const RELATIVE: Record<string, number> = { today: 0, 今天: 0, yesterday: -1, 昨天: -1, 前天: -2, tomorrow: 1, 明天: 1, 后天: 2 };

export function resolveDate(input: string | undefined, today: string): string {
  if (!input?.trim()) return today;
  const s = input.trim().toLowerCase();
  if (s in RELATIVE) return addDays(today, RELATIVE[s]!);
  const m = s.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/) ?? s.match(/^()(\d{1,2})[-/.月](\d{1,2})日?$/);
  if (m) {
    const y = m[1] ? Number(m[1]) : Number(today.slice(0, 4));
    const out = `${y}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
    const t = new Date(`${out}T00:00:00Z`);
    if (!Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === out) return out;
  }
  throw new Error(`无法识别日期“${input}”，请用 YYYY-MM-DD，或“今天”“昨天”`);
}

/** 用户时区下某天某时刻的毫秒时间戳 */
export function zonedTimestamp(date: string, hhmm: string, timeZone: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  const guess = Date.parse(`${date}T${String(h).padStart(2, '0')}:${String(m ?? 0).padStart(2, '0')}:00Z`);
  // 用该时刻在目标时区的偏移量做修正
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return guess - (asUtc - guess);
}

export function fmtTime(ms: unknown, timeZone: string): string | undefined {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(n));
}

const str = (x: unknown): string | undefined => (x == null || x === '' ? undefined : String(x));

export function fmtSet(set: any, singleSide = false): string {
  if (!set || typeof set !== 'object') return '?';
  if (Array.isArray(set.items)) {
    return `[${set.items.map((it: any) => `${it?.name ?? '?'} ${fmtSet(it?.set ?? {})}`).join(' + ')}]${set.done === false ? '(未完成)' : ''}`;
  }
  const w = str(set.weight ?? set.weight_kg);
  const unit = str(set.unit) ?? 'kg';
  let out = '';
  if (set.selfWeight && (!w || w === '0')) out = '自重';
  else if (set.selfWeight && w) out = `自重+${w}${unit}`;
  else if (w) out = `${w}${unit}`;
  // 完整数据里每组都带 leftWeight，只有单边动作才有意义
  const left = str(set.left_weight ?? set.leftWeight);
  if (singleSide && left && left !== w) out += `(左${left}${unit})`;
  const reps = str(set.reps);
  if (reps) out += `×${reps}`;
  // 负重组也带 time 字段（记录的时长），只有计时类的组（没有重量和次数）才显示时长
  const secs = Number(set.duration_s ?? (!w && !reps ? set.time : 0) ?? 0);
  if (secs > 0) out += `${out ? ' ' : ''}${secs}秒`;
  if (!out) out = '空组';
  if (str(set.rpe)) out += ` @RPE${set.rpe}`;
  if (set.setType === '热') out = `热身 ${out}`;
  if (Array.isArray(set.dropSets) && set.dropSets.length) out += ` +递减${set.dropSets.length}组`;
  if (set.done === false) out += '(未完成)';
  return out;
}

/** 相同的连续组合并：80kg×8 ×3组 */
export function fmtSets(sets: unknown, singleSide = false): string {
  if (!Array.isArray(sets) || sets.length === 0) return '无组数据';
  const parts: string[] = [];
  let prev = '';
  let count = 0;
  const flush = () => {
    if (count) parts.push(count > 1 ? `${prev} ×${count}组` : prev);
  };
  for (const s of sets) {
    const f = fmtSet(s, singleSide);
    if (f === prev) count++;
    else {
      flush();
      prev = f;
      count = 1;
    }
  }
  flush();
  return parts.join('，');
}

const METRIC_LABELS: Record<string, string> = {
  distance: '距离(km)',
  pace: '配速',
  kcal: '热量(kcal)',
  calories: '热量',
  workoutTime: '时长',
  duration_s: '时长(秒)',
  bpm: '心率',
  avgHeartRate: '平均心率',
  maxHeartRate: '最高心率',
  cadence: '步频',
};

function fmtMetrics(metrics: any): string {
  if (!metrics || typeof metrics !== 'object') return '';
  return Object.entries(metrics)
    .filter(([, v]) => v != null && v !== '' && typeof v !== 'object')
    .map(([k, v]) => `${METRIC_LABELS[k] ?? k} ${v}`)
    .join('，');
}

const DIFFICULTY: Record<string, string> = { easy: '简单', normal: '正常', hard: '困难' };

export function fmtMovement(m: any): string {
  const name = m?.name ?? m?.label ?? '?';
  if (m?.cardio) return `${name}（有氧）${fmtMetrics(m.metrics) ? `：${fmtMetrics(m.metrics)}` : ''}`;
  let out = `${name}：${fmtSets(m?.sets, !!(m?.singleSide ?? m?.single_side))}`;
  const metrics = Array.isArray(m?.sets) ? m.sets.map((s: any) => fmtMetrics(s?.metrics)).filter(Boolean) : [];
  if (metrics.length) out += `（${metrics.join('；')}）`;
  if (m?.difficulty) out += `，感受${DIFFICULTY[m.difficulty] ?? m.difficulty}`;
  return out;
}

export function fmtTrain(t: any, timeZone: string): string {
  const start = fmtTime(t?.start, timeZone);
  const end = fmtTime(t?.end, timeZone);
  const head = `${t?.title || '训练'}${start ? ` ${start}${end ? `–${end}` : ''}` : ''}${t?.localid != null ? `（localid ${t.localid}）` : ''}`;
  const movements = Array.isArray(t?.movements) ? t.movements : [];
  const lines = movements.map((m: any) => `  - ${fmtMovement(m)}`);
  const note = typeof t?.note === 'string' && t.note.trim() ? [`  备注：${t.note.trim()}`] : [];
  const hr = t?.heartRate?.avg ? [`  心率：平均 ${t.heartRate.avg}，最高 ${t.heartRate.max ?? '?'}`] : [];
  return [head, ...(lines.length ? lines : ['  （没有动作）']), ...note, ...hr].join('\n');
}

/** 训练读取结果里取出训练数组：res.trains 或 res 本身是数组 */
export function trainsOf(res: any): any[] {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.trains)) return res.trains;
  return [];
}

/** 官方计划某天的摘要 */
export function fmtPlanDay(day: any): string {
  const date = day?.datestr ?? day?.date ?? '?';
  const status = day?.completion_status ? `[${day.completion_status}]` : '';
  const w = day?.workout;
  if (!w) return `- ${date} ${day?.day_type ?? ''}${status}`.trimEnd();
  const mv = Array.isArray(w.movements)
    ? w.movements.map((m: any) => {
      const sets = Array.isArray(m?.target_sets) ? m.target_sets : [];
      const first = sets[0] ?? {};
      const timed = !first.reps && Number(first.duration_seconds) > 0;
      const target = sets.length ? ` ${sets.length}组${first.reps ? `×${first.reps}` : ''}${first.weight && first.weight !== '0' ? ` ${first.weight}${first.unit ?? 'kg'}` : ''}${timed ? ` ${first.duration_seconds}秒` : ''}` : '';
      return `${m?.name ?? '?'}${target}`;
    }).join('、')
    : '';
  return `- ${date} ${w.name ?? day?.day_type ?? ''}${status}${mv ? `：${mv}` : ''}`;
}

/** 饮食查询结果里取出记录：兼容 days[].xxx、foods、records 等结构 */
export function mealsOf(res: any): any[] {
  const out: any[] = [];
  const pushItems = (items: unknown, date?: string, mealType?: string) => {
    if (!Array.isArray(items)) return;
    for (const it of items) if (it && typeof it === 'object') out.push({ date, meal_type: mealType, ...(it as object) });
  };
  if (Array.isArray(res)) pushItems(res);
  for (const k of ['foods', 'records', 'list']) pushItems(res?.[k]);
  for (const d of Array.isArray(res?.days) ? res.days : []) {
    const date = d?.datestr ?? d?.date;
    for (const k of ['foods', 'records', 'items']) pushItems(d?.[k], date);
    const meals = d?.meals;
    if (Array.isArray(meals)) {
      for (const m of meals) {
        const mt = m?.meal_type ?? m?.type;
        if (Array.isArray(m?.foods) || Array.isArray(m?.items)) pushItems(m.foods ?? m.items, date, mt);
        else pushItems([m], date);
      }
    } else if (meals && typeof meals === 'object') {
      for (const [mt, items] of Object.entries(meals)) pushItems(items, date, mt);
    }
  }
  return out;
}
