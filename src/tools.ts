import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { KEY_ENV, XunjiError, type Area, type XunjiApi } from './api.ts';
import { addDays, daysBetween, fmtMovement, fmtPlanDay, fmtTrain, mealsOf, resolveDate, todayIn, trainsOf, zonedTimestamp } from './format.ts';
import type { MovementCatalog } from './movements.ts';

export interface Context {
  api: XunjiApi;
  catalog: MovementCatalog;
  timeZone: string;
  now?: () => Date;
  /** HTTP 模式下每个请求新建一个 McpServer，预览要跨请求共享，所以由外部传入 */
  previews?: PreviewStore;
}

class InputError extends Error {}

// ───────────────────────── 预览 / 确认 ─────────────────────────

interface Preview {
  id: string;
  summary: string;
  execute: () => Promise<string>;
  createdAt: number;
}

const PREVIEW_TTL_MS = 30 * 60_000;

export class PreviewStore {
  private readonly items = new Map<string, Preview>();
  private readonly now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }
  add(summary: string, execute: () => Promise<string>): string {
    for (const [k, p] of this.items) if (this.now() - p.createdAt > PREVIEW_TTL_MS) this.items.delete(k);
    const id = `p_${randomUUID().slice(0, 8)}`;
    this.items.set(id, { id, summary, execute, createdAt: this.now() });
    return id;
  }
  get(id: string): Preview | undefined {
    const p = this.items.get(id);
    if (p && this.now() - p.createdAt > PREVIEW_TTL_MS) {
      this.items.delete(id);
      return undefined;
    }
    return p;
  }
  delete(id: string): void {
    this.items.delete(id);
  }
}

const CONFIRM_HINT = (id: string) =>
  `\n\n⚠ 以上还没有写入训记。请把变更摘要展示给用户，用户明确同意后调用 xunji_confirm(preview_id="${id}")；用户要修改就重新预览，不要直接确认。`;

// ───────────────────────── 工具结果 ─────────────────────────

function ok(text: string, data?: unknown): CallToolResult {
  const content: CallToolResult['content'] = [{ type: 'text', text }];
  if (data !== undefined) content.push({ type: 'text', text: JSON.stringify(data) });
  return { content };
}

function wrap<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      const msg = e instanceof XunjiError || e instanceof InputError || e instanceof Error ? e.message : String(e);
      return { content: [{ type: 'text', text: `出错了：${msg}` }], isError: true };
    }
  };
}

// ───────────────────────── 动作名与限制校验 ─────────────────────────

const MAX_MOVEMENTS = 15;
const MAX_SETS = 20;

/**
 * 把训练里的动作名换成训记标准名。精确匹配和无歧义别名自动替换（并在摘要里说明），
 * 其它情况报错并给出候选，让 AI 和用户确认——官方要求“不确定动作名时不要编造”。
 */
function normalizeMovementNames(movements: any[], catalog: MovementCatalog, existingNames: Set<string> = new Set()): string[] {
  const notes: string[] = [];
  const problems: string[] = [];
  const fix = (obj: any, field: 'name') => {
    const raw = obj?.[field];
    if (typeof raw !== 'string' || !catalog.available) return;
    if (existingNames.has(raw)) return; // 训练里原有的动作（可能是用户的自定义动作），不改名
    const r = catalog.resolve(raw);
    if (r.status === 'exact') {
      obj[field] = r.name;
    } else if (r.status === 'alias') {
      obj[field] = r.name;
      notes.push(`「${raw}」按训记标准名记为「${r.name}」`);
    } else if (obj.custom === true || obj.type) {
      notes.push(`「${raw}」不在训记动作名表中，将作为自定义动作写入${obj.type ? `（部位：${obj.type}）` : ''}`);
    } else {
      problems.push(`「${raw}」不在训记动作名表中。候选：${r.candidates.length ? r.candidates.join('、') : '无'}`);
    }
  };
  for (const m of movements) {
    if (m?.cardio) continue;
    fix(m, 'name');
    for (const s of Array.isArray(m?.sets) ? m.sets : []) for (const it of Array.isArray(s?.items) ? s.items : []) fix(it, 'name');
  }
  if (problems.length) {
    throw new InputError(
      `${problems.join('\n')}\n请从候选里选一个（不确定时问用户），或用 xunji_find_movement 搜索；确实是训记没有的自定义动作，在该动作上加 custom: true 和 type（部位，如“胸”）。`,
    );
  }
  return notes;
}

function checkTrainLimits(movements: any[]): void {
  const count = movements.reduce((acc, m) => {
    const rounds = Array.isArray(m?.sets) ? m.sets : [];
    const width = Math.max(1, ...rounds.map((s: any) => (Array.isArray(s?.items) ? s.items.length : 1)));
    return acc + width;
  }, 0);
  if (count > MAX_MOVEMENTS) throw new InputError(`训记限制每条训练最多 ${MAX_MOVEMENTS} 个动作（超级组按最大子动作数计），当前 ${count} 个。请和用户商量拆分或删减。`);
  for (const m of movements) {
    if (Array.isArray(m?.sets) && m.sets.length > MAX_SETS) throw new InputError(`「${m.name}」有 ${m.sets.length} 组，训记限制每个动作最多 ${MAX_SETS} 组。`);
  }
}

// ───────────────────────── 输入 → 训记格式 ─────────────────────────

const RPE_VALUES = ['6', '6.5', '7', '7.5', '8', '8.5', '9', '9.5', '10'];

function rpeString(rpe: number): string {
  const s = String(Math.round(rpe * 2) / 2);
  if (!RPE_VALUES.includes(s)) throw new InputError(`RPE 只能是 6–10 之间的整数或 .5，收到 ${rpe}`);
  return s;
}

const num = (n: number) => String(Math.round(n * 100) / 100);

interface SetIn {
  weight?: number;
  reps?: number;
  unit?: 'kg' | 'lb';
  warmup?: boolean;
  rpe?: number;
  done?: boolean;
  duration_sec?: number;
  bodyweight?: boolean;
}

interface MovementIn extends Omit<SetIn, 'done' | 'warmup'> {
  name: string;
  sets?: SetIn[];
  set_count?: number;
  rest_sec?: number;
  difficulty?: 'easy' | 'normal' | 'hard';
  custom?: boolean;
  type?: string;
}

function toApiSet(s: SetIn, fallbackUnit: 'kg' | 'lb', name: string): Record<string, unknown> {
  if (s.weight == null && s.reps == null && s.duration_sec == null && !s.bodyweight) {
    throw new InputError(`「${name}」的组缺少数据：至少需要重量、次数、时长中的一项，或标记为自重`);
  }
  const out: Record<string, unknown> = { done: s.done ?? true };
  if (s.weight != null) {
    out.weight = num(s.weight);
    out.unit = s.unit ?? fallbackUnit;
  }
  if (s.reps != null) out.reps = String(s.reps);
  if (s.bodyweight) out.selfWeight = true;
  if (s.duration_sec != null) out.duration_s = s.duration_sec;
  if (s.warmup) out.setType = '热';
  if (s.rpe != null) out.rpe = rpeString(s.rpe);
  return out;
}

function toApiMovement(m: MovementIn): Record<string, unknown> {
  const unit = m.unit ?? 'kg';
  const sets: SetIn[] = m.sets?.length
    ? m.sets.map((s) => ({ ...s, rpe: s.rpe ?? m.rpe, bodyweight: s.bodyweight ?? m.bodyweight }))
    : Array.from({ length: Math.max(1, m.set_count ?? 1) }, () => ({ weight: m.weight, reps: m.reps, rpe: m.rpe, duration_sec: m.duration_sec, bodyweight: m.bodyweight }));
  const out: Record<string, unknown> = { name: m.name, sets: sets.map((s) => toApiSet(s, unit, m.name)) };
  if (m.rest_sec != null) out.restTime = m.rest_sec;
  if (m.difficulty) out.difficulty = m.difficulty;
  if (m.custom) out.custom = true;
  if (m.type) out.type = m.type;
  return out;
}

// ───────────────────────── Schema ─────────────────────────

const dateArg = z.string().describe('日期：YYYY-MM-DD，或“今天”“昨天”“前天”。不填为今天（用户时区）');

const setSchema = z.object({
  weight: z.number().min(0).optional().describe('重量；自重动作的附加重量'),
  reps: z.number().int().min(0).optional(),
  unit: z.enum(['kg', 'lb']).optional(),
  warmup: z.boolean().optional().describe('热身组'),
  rpe: z.number().min(6).max(10).optional().describe('RPE 6–10，可以是 .5'),
  done: z.boolean().optional().describe('是否完成，默认 true'),
  duration_sec: z.number().int().min(0).optional().describe('计时动作的时长（秒）'),
  bodyweight: z.boolean().optional().describe('自重动作'),
});

const movementSchema = z.object({
  name: z.string().min(1).describe('动作名。尽量用训记标准中文名（如“杠铃卧推”）；口语说法会自动匹配，匹配不上会返回候选'),
  sets: z.array(setSchema).max(MAX_SETS).optional().describe('逐组数据；每组都一样时用下面的简写'),
  set_count: z.number().int().min(1).max(MAX_SETS).optional().describe('简写：组数'),
  weight: z.number().min(0).optional().describe('简写：每组重量'),
  reps: z.number().int().min(0).optional().describe('简写：每组次数'),
  unit: z.enum(['kg', 'lb']).optional().describe('默认 kg'),
  rpe: z.number().min(6).max(10).optional(),
  duration_sec: z.number().int().min(0).optional(),
  bodyweight: z.boolean().optional(),
  rest_sec: z.number().int().min(0).max(86400).optional().describe('组间休息（秒）'),
  difficulty: z.enum(['easy', 'normal', 'hard']).optional().describe('完成感受：简单/正常/困难'),
  custom: z.boolean().optional().describe('训记动作库里没有、需要作为自定义动作写入时设为 true，并填 type'),
  type: z.string().optional().describe('自定义动作的部位，如“胸”“背”“腿”'),
});

const looseObject = z.object({}).passthrough();

const BODY_TYPES = ['weight', 'bodyfat', 'neck', 'chest', 'weist', 'shoulder', 'bot', 'arm_left', 'arm_right', 'forearm_left', 'forearm_right', 'leg_left', 'leg_right', 'cav_left', 'cav_right'] as const;

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const PREVIEW = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

export const INSTRUCTIONS = `这是训记（健身记录 App）的非官方 MCP，通过训记官方 Open API 读写用户自己的训练、饮食、身体数据、官方计划和 Agent 模版。

规则（来自训记官方 Skill，必须遵守）：
1. 只在用户要求读取、整理或记录数据时调用接口。
2. 所有写入都分两步：写入类工具只生成预览（会尽量让训记服务端预检），返回 preview_id。把变更摘要展示给用户，用户明确同意后再调用 xunji_confirm。不要替用户确认。
3. 动作名必须是训记标准中文名。工具会自动处理无歧义的口语说法；返回候选时，不确定就问用户，不要编造。
4. 食物营养：优先用 xunji_search_food 的官方食物和 uniquekey；自定义食物的营养数据要告诉用户来源并经过确认，不确定时不要估算。
5. 训记接口有限频（同一天的训练写入约 45 秒一次），工具会自动等待；提示“请 N 秒后再试”时，告诉用户稍等，不要循环调用。
6. 日期参数可以写“今天”“昨天”；今天的日期可以通过 xunji_status 获取。
7. 身体数据属于健康信息，分析时谨慎，不做医疗诊断。`;

// ───────────────────────── 注册工具 ─────────────────────────

export function createServer(ctx: Context): McpServer {
  const { api, catalog, timeZone } = ctx;
  const now = ctx.now ?? (() => new Date());
  const today = () => todayIn(timeZone, now());
  const date = (s?: string) => {
    try {
      return resolveDate(s, today());
    } catch (e) {
      throw new InputError((e as Error).message);
    }
  };
  const previews = ctx.previews ?? new PreviewStore(() => now().getTime());
  const server = new McpServer({ name: 'xunji-mcp', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  // ── 状态 / 动作名 ──

  server.registerTool('xunji_status', {
    title: '训记连接状态',
    description: '查看今天日期、时区、哪些训记 Key 已配置、动作名表是否可用。首次使用或出错时调用。',
    annotations: { ...READ, openWorldHint: false },
  }, wrap(async () => {
    const areas: Area[] = ['train', 'food', 'foodSearch', 'body', 'template'];
    const keys = Object.fromEntries(areas.map((a) => [KEY_ENV[a], api.hasKey(a)]));
    const lines = [
      `今天是 ${today()}，时区 ${timeZone}。`,
      `已配置的 Key：${areas.filter((a) => api.hasKey(a)).map((a) => KEY_ENV[a]).join('、') || '无'}`,
      `未配置：${areas.filter((a) => !api.hasKey(a)).map((a) => KEY_ENV[a]).join('、') || '无'}（对应功能不可用）`,
      catalog.available ? `动作名表：${catalog.names.length} 个动作（来源：${catalog.source}）` : '动作名表不可用，动作名将直接交给训记服务端校验',
    ];
    return ok(lines.join('\n'), { today: today(), timezone: timeZone, keys, movements: catalog.names.length, movements_source: catalog.source });
  }));

  server.registerTool('xunji_find_movement', {
    title: '查找训记动作名',
    description: '在训记标准动作名表中搜索，返回可用于写入的中文名。',
    inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(30).optional() },
    annotations: { ...READ, openWorldHint: false },
  }, wrap(async (a) => {
    if (!catalog.available) return ok('动作名表不可用（无法从 GitHub 下载）。');
    const r = catalog.resolve(a.query);
    const list = catalog.search(a.query, a.limit ?? 10);
    const head = r.status === 'exact' ? `「${r.name}」是标准动作名。` : r.status === 'alias' ? `「${a.query}」会自动记为「${r.name}」。` : `「${a.query}」不是标准动作名。`;
    return ok(`${head}\n相关动作：${list.join('、') || '无'}`, { resolution: r, matches: list });
  }));

  // ── 训练 ──

  server.registerTool('xunji_get_trains', {
    title: '读取训练记录',
    description: '读取某天或一段日期（最多 14 天）的训练记录。需要 RPE、备注、未完成组、心率、休息时间，或准备修改旧训练时，设 full=true。',
    inputSchema: {
      date: dateArg.optional(),
      from: dateArg.optional().describe('开始日期（与 to 一起用）'),
      to: dateArg.optional(),
      full: z.boolean().optional().describe('完整数据，默认 false'),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const from = a.from ? date(a.from) : date(a.date);
    const to = a.from ? date(a.to) : from;
    const span = daysBetween(from, to) + 1;
    if (span < 1) throw new InputError('开始日期不能晚于结束日期');
    if (span > 14) throw new InputError('一次最多读取 14 天（训记按天读取且有限频），请缩小范围');
    const dates = Array.from({ length: span }, (_, i) => addDays(from, i));
    const results: { date: string; trains: any[] }[] = [];
    const queue = [...dates];
    const workers = Array.from({ length: Math.min(3, dates.length) }, async () => {
      for (let d = queue.shift(); d; d = queue.shift()) results.push({ date: d, trains: trainsOf(await api.getTrains(d, !!a.full)) });
    });
    await Promise.all(workers);
    results.sort((x, y) => x.date.localeCompare(y.date));
    const text = results
      .filter((r) => r.trains.length)
      .map((r) => `${r.date}\n${r.trains.map((t) => fmtTrain(t, timeZone)).join('\n')}`)
      .join('\n\n');
    const hint = text && !a.full ? '\n\n（普通模式不包含未打勾的组和动作；需要时用 full=true）' : '';
    return ok((text || `${from}${to !== from ? ` 至 ${to}` : ''} 没有训练记录。`) + hint, { days: results });
  }));

  server.registerTool('xunji_log_workout', {
    title: '记录力量训练（预览）',
    description:
      '把用户说的训练整理成训记格式并预览，返回 preview_id，用户确认后用 xunji_confirm 写入。' +
      'mode=auto（默认）：当天已有力量训练就追加到最近那条，没有就新建；append：必须追加；new：总是新建。追加时会先读取当天完整训练，保留原有内容。' +
      '例：“卧推80公斤8个3组，引体自重10个3组” → movements: [{name:"卧推", weight:80, reps:8, set_count:3}, {name:"引体向上", bodyweight:true, reps:10, set_count:3}]',
    inputSchema: {
      date: dateArg.optional(),
      movements: z.array(movementSchema).min(1).max(MAX_MOVEMENTS),
      mode: z.enum(['auto', 'append', 'new']).optional(),
      localid: z.number().optional().describe('追加到指定的训练（来自 xunji_get_trains）'),
      title: z.string().optional().describe('新建训练的标题；留空由训记自动显示部位'),
      start_time: z.string().regex(/^\d{1,2}:\d{2}$/).optional().describe('新建训练的开始时间 HH:MM'),
      duration_min: z.number().min(1).max(600).optional().describe('新建训练的时长（分钟），默认 60'),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const d = date(a.date);
    const newMovements = a.movements.map((m) => toApiMovement(m as MovementIn));
    const notes = normalizeMovementNames(newMovements, catalog);

    let target: any;
    if (a.mode !== 'new') {
      const existing = trainsOf(await api.getTrains(d, true));
      if (a.localid != null) {
        target = existing.find((t) => t.localid === a.localid);
        if (!target) throw new InputError(`${d} 没有 localid 为 ${a.localid} 的训练`);
      } else {
        const strength = existing.filter((t) => !(Array.isArray(t.movements) && t.movements.length > 0 && t.movements.every((m: any) => m.cardio)));
        target = strength.sort((x, y) => Number(x.start ?? 0) - Number(y.start ?? 0)).at(-1);
      }
      if (!target && a.mode === 'append') throw new InputError(`${d} 没有可以追加的训练，可以改用 mode=new`);
    }

    let train: any;
    let action: string;
    if (target && (target.truncated || (Array.isArray(target.movements) && target.movements.some((m: any) => m?.truncated)))) {
      throw new InputError('这条训练的数据被训记接口截断了，写回会丢失内容，不能自动追加。请在训记 App 里补记，或用 mode=new 新建一条训练。');
    }
    if (target) {
      const merged = [...(Array.isArray(target.movements) ? target.movements : []), ...newMovements];
      checkTrainLimits(merged);
      train = { ...target, datestr: d, movements: merged };
      action = `追加到 ${d} 的训练「${target.title || '训练'}」（localid ${target.localid}，原有 ${target.movements?.length ?? 0} 个动作）`;
    } else {
      checkTrainLimits(newMovements);
      train = { datestr: d, title: a.title ?? '', movements: newMovements };
      const durMs = (a.duration_min ?? 60) * 60_000;
      if (a.start_time) {
        train.start = zonedTimestamp(d, a.start_time, timeZone);
        train.end = train.start + durMs;
      } else if (d === today()) {
        train.end = now().getTime();
        train.start = train.end - durMs;
      }
      action = `新建 ${d} 的训练${a.title ? `「${a.title}」` : ''}`;
    }

    const rid = randomUUID();
    const check = await api.upsertTrains(d, { client_request_id: `${rid}-dry`, dry_run: true, include_full_data: true, res: [train] });
    const summary = [
      `将${action}，新增：`,
      ...newMovements.map((m) => `- ${fmtMovement(m)}`),
      ...notes.map((n) => `注：${n}`),
      '训记服务端预检通过。',
    ].join('\n');
    const id = previews.add(summary, async () => {
      const res = await api.upsertTrains(d, { client_request_id: rid, dry_run: false, include_full_data: true, res: [train] });
      const saved = trainsOf(res);
      return `已写入训记。\n${saved.length ? saved.map((t) => fmtTrain(t, timeZone)).join('\n') : summary}`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id, dry_run_result: check });
  }));

  const CARDIO_NAMES: Record<string, string> = { running: '跑步', walking: '步行', cycling: '骑行', swimming: '游泳', jumpRope: '跳绳', hiit: 'HIIT', general: '有氧' };

  server.registerTool('xunji_log_cardio', {
    title: '记录有氧（预览）',
    description: '新建一条训记原生有氧训练（跑步、走路、骑行、游泳、跳绳、HIIT 等）并预览，用户确认后用 xunji_confirm 写入。力量训练里夹带的有氧不要用这个。',
    inputSchema: {
      date: dateArg.optional(),
      preset: z.enum(['running', 'walking', 'cycling', 'swimming', 'jumpRope', 'hiit', 'general']),
      title: z.string().optional(),
      duration_min: z.number().min(1).max(1440).optional(),
      start_time: z.string().regex(/^\d{1,2}:\d{2}$/).optional().describe('开始时间 HH:MM；今天的训练不填则按刚结束计算'),
      distance_km: z.number().min(0).optional(),
      pace: z.string().optional().describe('配速，如 "6:00"'),
      kcal: z.number().min(0).optional(),
      avg_hr: z.number().int().min(30).max(250).optional().describe('平均心率'),
      cadence: z.number().int().min(0).optional(),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const d = date(a.date);
    const name = a.title ?? CARDIO_NAMES[a.preset]!;
    const metrics: Record<string, string> = {};
    if (a.distance_km != null) metrics.distance = num(a.distance_km);
    if (a.pace) metrics.pace = a.pace;
    if (a.kcal != null) metrics.kcal = num(a.kcal);
    if (a.avg_hr != null) metrics.bpm = String(a.avg_hr);
    if (a.cadence != null) metrics.cadence = String(a.cadence);
    const movement: Record<string, unknown> = { name, cardio: true, recordPreset: a.preset, metrics };
    const train: any = { datestr: d, title: name, movements: [movement] };
    if (a.duration_min != null) movement.duration_s = Math.round(a.duration_min * 60);
    const durMs = (a.duration_min ?? 30) * 60_000;
    if (a.start_time) {
      train.start = zonedTimestamp(d, a.start_time, timeZone);
      train.end = train.start + durMs;
    } else if (d === today()) {
      train.end = now().getTime();
      train.start = train.end - durMs;
    }
    const rid = randomUUID();
    const check = await api.upsertTrains(d, { client_request_id: `${rid}-dry`, dry_run: true, include_full_data: true, res: [train] });
    const summary = `将新建 ${d} 的有氧训练：${fmtMovement(movement)}${a.duration_min ? `，时长 ${a.duration_min} 分钟` : ''}\n训记服务端预检通过。`;
    const id = previews.add(summary, async () => {
      const res = await api.upsertTrains(d, { client_request_id: rid, dry_run: false, include_full_data: true, res: [train] });
      const saved = trainsOf(res);
      return `已写入训记。\n${saved.length ? saved.map((t) => fmtTrain(t, timeZone)).join('\n') : summary}`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id, dry_run_result: check });
  }));

  server.registerTool('xunji_upsert_trains', {
    title: '修改训练（高级，预览）',
    description:
      '按训记原生格式写入或修改同一天的训练（最多 4 条）：改重量次数、RPE（movements[].sets[].rpe）、完成感受（movements[].difficulty）、历史颜色（trainColor）、备注、超级组等。' +
      '修改旧训练前必须先用 xunji_get_trains(full=true) 读取，原样保留 localid、start、end、其它动作和组，只改用户要求的部分；没有 localid 会新建。不要因为列表里缺少旧训练就删除。',
    inputSchema: {
      date: dateArg,
      trains: z.array(looseObject).min(1).max(4).describe('训记原生训练对象数组'),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const d = date(a.date);
    const trains = a.trains.map((t) => ({ ...t, datestr: d })) as any[];
    const notes: string[] = [];
    const existingNames = new Set<string>();
    if (trains.some((t) => t.localid != null)) {
      for (const t of trainsOf(await api.getTrains(d, true))) {
        for (const m of Array.isArray(t.movements) ? t.movements : []) {
          if (typeof m?.name === 'string') existingNames.add(m.name);
          for (const s of Array.isArray(m?.sets) ? m.sets : []) for (const it of Array.isArray(s?.items) ? s.items : []) if (typeof it?.name === 'string') existingNames.add(it.name);
        }
      }
    }
    for (const t of trains) {
      if (!Array.isArray(t.movements)) continue;
      notes.push(...normalizeMovementNames(t.movements, catalog, existingNames));
      checkTrainLimits(t.movements);
    }
    const rid = randomUUID();
    const check = await api.upsertTrains(d, { client_request_id: `${rid}-dry`, dry_run: true, include_full_data: true, res: trains });
    const preview = trainsOf(check);
    const summary = [
      `将写入 ${d} 的 ${trains.length} 条训练（${trains.map((t) => (t.localid != null ? `更新 localid ${t.localid}` : '新建')).join('，')}）：`,
      ...(preview.length ? preview : trains).map((t) => fmtTrain(t, timeZone)),
      ...notes.map((n) => `注：${n}`),
      '训记服务端预检通过。',
    ].join('\n');
    const id = previews.add(summary, async () => {
      const res = await api.upsertTrains(d, { client_request_id: rid, dry_run: false, include_full_data: true, res: trains });
      const saved = trainsOf(res);
      return `已写入训记。\n${saved.map((t) => fmtTrain(t, timeZone)).join('\n')}`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id, dry_run_result: check });
  }));

  // ── 官方计划 ──

  server.registerTool('xunji_list_plans', {
    title: '列出训记官方计划',
    description: '列出用户正在使用的训记官方计划（PlatformPlan / UniversalPlan），返回 plan_ref。只读。',
    annotations: READ,
  }, wrap(async () => {
    const res = await api.queryPlans({ action: 'list' });
    const plans: any[] = Array.isArray(res?.plans) ? res.plans : [];
    const STATUS: Record<string, string> = { active: '进行中', ended: '已结束', paused: '已暂停' };
    const text = plans.length
      ? plans.map((p) => `- ${p.title ?? p.name ?? '计划'}（plan_ref: ${p.plan_ref ?? '?'}）：${STATUS[p.status] ?? p.status ?? ''}${p.start_date ? `，${p.start_date} 至 ${p.end_date}` : ''}${p.training_day_count != null ? `，${p.training_day_count}/${p.day_count} 天训练` : ''}${p.next_scheduled_training_date ? `，下次训练 ${p.next_scheduled_training_date}` : ''}`).join('\n')
      : '没有正在使用的官方计划。';
    return ok(text, res);
  }));

  server.registerTool('xunji_get_plan', {
    title: '读取官方计划日历',
    description: '按 plan_ref 读取官方计划某段日期（最多 92 天，默认前 7 天到后 30 天）的安排。只读。',
    inputSchema: {
      plan_ref: z.string().min(1).describe('来自 xunji_list_plans，如 platform:155'),
      start_date: dateArg.optional(),
      end_date: dateArg.optional(),
      include_movements: z.boolean().optional().describe('是否返回动作，默认 true'),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const body: Record<string, unknown> = { action: 'get', plan_ref: a.plan_ref, include_movements: a.include_movements ?? true };
    if (a.start_date) body.start_date = date(a.start_date);
    if (a.end_date) body.end_date = date(a.end_date);
    if (body.start_date && body.end_date && daysBetween(body.start_date as string, body.end_date as string) > 91) throw new InputError('日期范围最多 92 天');
    const res = await api.queryPlans(body);
    const days: any[] = Array.isArray(res?.days) ? res.days : [];
    const range = res?.date_range ? `（${res.date_range.start_date} 至 ${res.date_range.end_date}）` : '';
    return ok(`${res?.plan?.title ?? res?.plan?.name ?? a.plan_ref}${range}\n${days.map(fmtPlanDay).join('\n') || '这段时间没有安排。'}`, res);
  }));

  // ── 身体数据 ──

  server.registerTool('xunji_get_body', {
    title: '读取身体数据',
    description: '读取体重、体脂、围度等身体数据。不传 types 读取全部。',
    inputSchema: {
      days: z.number().int().min(1).max(730).optional().describe('最近多少天，默认 90'),
      from: dateArg.optional(),
      to: dateArg.optional(),
      types: z.array(z.enum(BODY_TYPES)).optional(),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const to = date(a.to);
    const from = a.from ? date(a.from) : addDays(to, -((a.days ?? 90) - 1));
    const body: Record<string, unknown> = { start_date: from, end_date: to, include_latest: true, include_records: true, limit: 500, offset: 0 };
    if (a.types?.length) body.types = a.types;
    const res = await api.queryBody(body);
    const latest = res?.latest && typeof res.latest === 'object' ? Object.values(res.latest) as any[] : [];
    const records: any[] = Array.isArray(res?.records) ? res.records : [];
    const weights = records.filter((r) => r.type === 'weight').slice(0, 10);
    const lines = [
      `${from} 至 ${to} 共 ${records.length} 条身体数据。`,
      latest.length ? `最新：${latest.map((r) => `${r.label ?? r.type} ${r.value}${r.unit ?? ''}（${r.datestr}）`).join('，')}` : '',
      weights.length ? `最近体重：${weights.map((r) => `${r.datestr?.slice(5)} ${r.value}`).join('，')}` : '',
    ].filter(Boolean);
    return ok(lines.join('\n'), res);
  }));

  server.registerTool('xunji_log_body', {
    title: '记录身体数据（预览）',
    description: '记录体重、体脂、围度等（按日期+类型覆盖写入）。先由训记服务端预检，返回 preview_id，用户确认后用 xunji_confirm 写入。腰围的类型是 weist（训记历史拼写）。',
    inputSchema: {
      records: z.array(z.object({
        date: dateArg.optional(),
        type: z.enum(BODY_TYPES).describe('weight 体重kg / bodyfat 体脂% / neck 脖围 / chest 胸围 / weist 腰围 / shoulder 肩宽 / bot 臀围 / arm_left、arm_right 臂围 / forearm_* 小臂围 / leg_* 腿围 / cav_* 小腿围（cm）'),
        value: z.number().positive(),
      })).min(1).max(30),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const records = a.records.map((r) => ({ datestr: date(r.date), type: r.type, value: r.value }));
    const rid = randomUUID();
    const check = await api.upsertBody({ client_request_id: `${rid}-dry`, dry_run: true, records });
    const serverSummary = check?.summary ? (typeof check.summary === 'string' ? check.summary : JSON.stringify(check.summary)) : '';
    const summary = [`将写入身体数据：`, ...records.map((r) => `- ${r.datestr} ${r.type} = ${r.value}`), serverSummary ? `训记预检：${serverSummary}` : '训记服务端预检通过。'].join('\n');
    const id = previews.add(summary, async () => {
      await api.upsertBody({ client_request_id: rid, dry_run: false, confirmed: true, records });
      return `已写入训记身体数据：${records.map((r) => `${r.datestr} ${r.type} ${r.value}`).join('，')}`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id, dry_run_result: check });
  }));

  // ── 饮食 ──

  server.registerTool('xunji_search_food', {
    title: '搜索训记食物库',
    description: '在训记官方食物库搜索，返回每 100g 营养、可选单位和写入时需要的 uniquekey。记录饮食前先搜索。',
    inputSchema: { keyword: z.string().min(1), limit: z.number().int().min(1).max(20).optional() },
    annotations: READ,
  }, wrap(async (a) => {
    const res = await api.searchFood(a.keyword, a.limit ?? 8);
    const foods: any[] = Array.isArray(res?.foods) ? res.foods : [];
    const text = foods.length
      ? foods.map((f) => {
        const n = f.ntr ?? {};
        const units = Array.isArray(f.units) && f.units.length ? `，单位：${f.units.map((u: any) => `${u.count ?? 1}${u.unit}=${u.gram}g`).join('/')}` : '';
        return `- ${f.name}：每100g ${n.cal ?? '?'}kcal，蛋白质${n.protein ?? '?'}g，碳水${n.carb ?? '?'}g，脂肪${n.fat ?? '?'}g${units}（uniquekey: ${f.uniquekey}）`;
      }).join('\n')
      : `训记食物库里没有找到“${a.keyword}”。可以换个说法，或者在用户确认营养数据后用 xunji_upsert_custom_food 创建自定义食物。`;
    return ok(text, res);
  }));

  server.registerTool('xunji_get_meals', {
    title: '读取饮食记录',
    description: '读取一段日期的饮食记录（范围限制在过去一年到未来 3 个月）。只读取需要的日期。',
    inputSchema: {
      days: z.number().int().min(1).max(366).optional().describe('最近多少天，默认 1（今天）'),
      from: dateArg.optional(),
      to: dateArg.optional(),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const to = date(a.to);
    const from = a.from ? date(a.from) : addDays(to, -((a.days ?? 1) - 1));
    const t = today();
    if (daysBetween(from, t) > 366 || daysBetween(t, to) > 92) throw new InputError('训记饮食查询只支持过去一年到未来 3 个月，请缩小范围');
    const res = await api.queryFood({ start_date: from, end_date: to, include_detail: true });
    const items = mealsOf(res);
    const byDay = new Map<string, any[]>();
    for (const it of items) {
      const d = String(it.date ?? it.datestr ?? '?');
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d)!.push(it);
    }
    const MEALS: Record<string, string> = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐', snack: '加餐' };
    const text = [...byDay.entries()].sort().map(([d, list]) => {
      const cal = list.reduce((s, x) => s + Number(x.ntr?.cal_total ?? x.cal ?? x.kcal ?? 0), 0);
      return `${d}${cal ? `（约 ${Math.round(cal)}kcal）` : ''}\n${list.map((x) => `  - ${MEALS[x.meal_type] ?? x.meal_type ?? ''} ${x.name} ${x.amount ?? ''}${x.unit ?? ''}`).join('\n')}`;
    }).join('\n');
    return ok(text || `${from} 至 ${to} 没有饮食记录（或返回结构需要看下面的 JSON）。`, res);
  }));

  server.registerTool('xunji_log_food', {
    title: '记录饮食（预览）',
    description: '写入饮食记录并预览，用户确认后用 xunji_confirm 写入。官方食物先用 xunji_search_food 拿到 uniquekey 和 ntr；餐次、份量、单位不确定时先问用户。',
    inputSchema: {
      foods: z.array(z.object({
        date: dateArg.optional(),
        meal_type: z.enum(['breakfast', 'lunch', 'dinner', 'snack']),
        name: z.string().min(1),
        amount: z.number().positive(),
        unit: z.string().min(1).describe('如 g、份、个，需与食物的可选单位一致'),
        uniquekey: z.string().optional().describe('搜索结果或自定义食物返回的 uniquekey'),
        ntr: z.object({ cal: z.number().min(0), protein: z.number().min(0), fat: z.number().min(0), carb: z.number().min(0) }).describe('每 100g 营养，来自搜索结果或用户确认过的数据'),
        id: z.union([z.string(), z.number()]).optional().describe('更新已有记录时的服务端记录 id'),
      })).min(1).max(30),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const foods = a.foods.map((f) => ({ ...f, date: date(f.date) }));
    const rid = randomUUID();
    const check = await api.upsertFood({ client_request_id: `${rid}-dry`, dry_run: true, foods });
    const MEALS: Record<string, string> = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐', snack: '加餐' };
    const summary = [
      '将写入饮食记录：',
      ...foods.map((f) => `- ${f.date} ${MEALS[f.meal_type]} ${f.name} ${f.amount}${f.unit}（每100g ${f.ntr.cal}kcal，蛋白质${f.ntr.protein}g）${f.id != null ? `，更新记录 ${f.id}` : ''}${f.uniquekey ? '' : '，无 uniquekey'}`),
      '训记服务端预检通过。',
    ].join('\n');
    const id = previews.add(summary, async () => {
      await api.upsertFood({ client_request_id: rid, dry_run: false, foods });
      return `已写入训记饮食记录：${foods.map((f) => `${f.name} ${f.amount}${f.unit}`).join('，')}`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id, dry_run_result: check });
  }));

  server.registerTool('xunji_upsert_custom_food', {
    title: '创建自定义食物（预览）',
    description: '训记食物库搜索不到时，创建私有食物。营养数据必须来自包装营养成分表、公开资料或用户提供，并在预览里写明来源，由用户确认；不确定时不要估算。',
    inputSchema: {
      name: z.string().min(1),
      per_100g: z.object({ cal: z.number().min(0), protein: z.number().min(0), fat: z.number().min(0), carb: z.number().min(0) }),
      units: z.array(z.object({ unit: z.string(), count: z.string().default('1'), gram: z.number().positive() })).optional().describe('可选份量单位，如 [{unit:"份", count:"1", gram:250}]；没有就不填，按克记录'),
      foodpic: z.string().optional(),
      source: z.string().min(1).describe('营养数据来源，如“包装营养成分表”“用户提供”'),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const units = a.units ?? [];
    const food = { name: a.name, ntr: { ...a.per_100g, foodpic: a.foodpic ?? '', foodUnit: units }, units };
    const rid = randomUUID();
    const check = await api.upsertCustomFood({ client_request_id: `${rid}-dry`, dry_run: true, food });
    const p = a.per_100g;
    const summary = `将创建自定义食物「${a.name}」：每100g ${p.cal}kcal，蛋白质${p.protein}g，脂肪${p.fat}g，碳水${p.carb}g${units.length ? `；单位 ${units.map((u) => `${u.count}${u.unit}=${u.gram}g`).join('、')}` : ''}。数据来源：${a.source}\n训记服务端预检通过。`;
    const id = previews.add(summary, async () => {
      const res = await api.upsertCustomFood({ client_request_id: rid, dry_run: false, food });
      const f = res?.food ?? {};
      return `已创建自定义食物「${f.name ?? a.name}」（uniquekey: ${f.uniquekey ?? '见返回数据'}）。记录饮食时用这个 uniquekey 和它的 ntr、units。\n${JSON.stringify(f)}`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id, dry_run_result: check });
  }));

  // ── Agent 个人模版 ──

  server.registerTool('xunji_get_templates', {
    title: '读取 Agent 模版',
    description: '读取训记里“Agent 模版”专属文件夹的全部模版（最多 14 个），返回 template_id 和 base_version。编辑模版前必须先调用。',
    annotations: READ,
  }, wrap(async () => {
    const res = await api.syncTemplates({});
    if (res?.folder_deleted) return ok('Agent 模版文件夹不存在（可能被用户在 App 里删除了）。除非用户明确要求新建，不要自动重建。', res);
    const templates: any[] = Array.isArray(res?.templates) ? res.templates : [];
    const lines = templates.map((t) => {
      const mv: any[] = Array.isArray(t.movement) ? t.movement : Array.isArray(t.movements) ? t.movements : [];
      return `- ${t.name}（template_id ${t.template_id}，版本 ${t.version}）：${mv.map((m) => `${m.label ?? m.name}${Array.isArray(m.sets) ? ` ${m.sets.length}组` : ''}`).join('、')}`;
    });
    return ok(`文件夹「${res?.folder?.name ?? 'Agent 模版'}」共 ${templates.length}/${res?.limits?.templates_per_folder ?? 14} 个模版：\n${lines.join('\n') || '（空）'}`, res);
  }));

  const NAME_RE = /^[\p{Script=Han}A-Za-z0-9 ]+$/u;

  server.registerTool('xunji_mutate_templates', {
    title: '新建/修改/删除 Agent 模版（预览）',
    description:
      '修改“Agent 模版”文件夹（写入后在训记里可以直接开始训练或排期）。简单的负重模版用 upserts[].movements（官方中文 name、sets[].reps、weight、unit、可选 progression 双重递增）；' +
      '自重、计时、每侧、超级组或编辑已有模版用原生 upserts[].movement（保留读到的 key、label、rules）。新建要稳定的 client_id；更新/删除要 template_id 和 base_version。' +
      '限制：最多 14 个模版、每个 15 个动作、每个动作 20 组；名称只能包含中文、字母、数字和空格。先预览，用户确认后 xunji_confirm。',
    inputSchema: {
      upserts: z.array(looseObject).max(14).optional(),
      deletes: z.array(looseObject).max(14).optional().describe('[{template_id, base_version}]'),
      folder_update: z.object({ name: z.string().min(1).max(32), base_version: z.number() }).optional(),
    },
    annotations: PREVIEW,
  }, wrap(async (a) => {
    const upserts = (a.upserts ?? []) as any[];
    const deletes = (a.deletes ?? []) as any[];
    if (!upserts.length && !deletes.length && !a.folder_update) throw new InputError('没有要修改的内容');
    const notes: string[] = [];
    for (const u of upserts) {
      if (typeof u.name !== 'string' || !NAME_RE.test(u.name)) throw new InputError(`模版名「${u.name}」不合法：只能包含中文、英文字母、数字和空格`);
      if (u.movements && u.movement) throw new InputError(`模版「${u.name}」不能同时传 movements 和 movement`);
      if (Array.isArray(u.movements)) {
        notes.push(...normalizeMovementNames(u.movements, catalog));
        for (const m of u.movements) {
          if (!Array.isArray(m.sets) || m.sets.some((s: any) => s?.reps == null)) throw new InputError(`模版「${u.name}」的「${m.name}」每组都需要 reps`);
        }
      }
      const mv: any[] = u.movements ?? u.movement ?? [];
      checkTrainLimits(mv);
    }
    if (a.folder_update && !NAME_RE.test(a.folder_update.name)) throw new InputError('文件夹名只能包含中文、英文字母、数字和空格');

    const fmtTpl = (u: any) => {
      const mv: any[] = u.movements ?? u.movement ?? [];
      return `${u.template_id ? `更新「${u.name}」` : `新建「${u.name}」`}：${mv.map((m) => {
        const sets = Array.isArray(m.sets) ? m.sets : [];
        const first = sets[0] ?? {};
        const p = m.progression ? `，双重递增 ${m.progression.start_reps}→${m.progression.target_reps}次后 +${m.progression.weight_increment}kg` : '';
        return `${m.name ?? m.label} ${sets.length}组${first.reps ? `×${first.reps}` : ''}${first.weight ? ` ${first.weight}${first.unit ?? 'kg'}` : ''}${p}`;
      }).join('、')}`;
    };
    const summary = [
      '将修改训记 Agent 模版：',
      ...upserts.map((u) => `- ${fmtTpl(u)}`),
      ...deletes.map((d) => `- 删除模版 ${d.template_id}`),
      ...(a.folder_update ? [`- 文件夹改名为「${a.folder_update.name}」`] : []),
      ...notes.map((n) => `注：${n}`),
      '（模版接口没有服务端预检，确认后直接提交。）',
    ].join('\n');
    const mutationId = `xunji-mcp-${randomUUID()}`;
    const id = previews.add(summary, async () => {
      const body: Record<string, unknown> = { confirmed: true, mutation_id: mutationId, upserts, deletes };
      if (a.folder_update) body.folder_update = a.folder_update;
      const res = await api.mutateTemplates(body);
      const applied: any[] = Array.isArray(res?.applied) ? res.applied : [];
      return `已提交模版修改${applied.length ? `（${applied.length} 项生效）` : ''}。在训记 App 的模版页面会自动刷新。`;
    });
    return ok(summary + CONFIRM_HINT(id), { preview_id: id });
  }));

  // ── 确认 ──

  server.registerTool('xunji_confirm', {
    title: '确认写入训记',
    description: '用户明确同意预览内容后调用，真正写入训记。只能在用户确认后调用；失败可以用同一个 preview_id 重试（不会重复写入）。',
    inputSchema: { preview_id: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  }, wrap(async (a) => {
    const p = previews.get(a.preview_id);
    if (!p) throw new InputError(`预览 ${a.preview_id} 不存在或已过期（30 分钟），请重新生成预览`);
    const text = await p.execute();
    previews.delete(p.id);
    return ok(text);
  }));

  return server;
}
