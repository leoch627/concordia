/**
 * 提速对照实验：同一份计划在三种派发策略下的推演。
 *
 * - serial  逐卡串行：上一张卡完成才派下一张
 * - card    整卡依赖：上游整张卡完成后下游才开工，互不依赖的卡可并行
 * - version 版本依赖（Concordia）：上游发布所需交付物的版本，下游即可开工
 *
 * 纯计算、确定性，不调用模型。耗时来自已记录的执行或用户填写的估计。
 */

import { unionMs } from './insights.ts';

export type Strategy = 'serial' | 'card' | 'version';
export const strategies: Strategy[] = ['serial', 'card', 'version'];

export interface ExperimentTask {
  id: string;
  title: string;
  owner: string;
  produces: string[];
  consumes: { slotId: string }[];
  priority?: number;
}
export interface ExperimentInput {
  tasks: ExperimentTask[];
  /** 每张卡的执行耗时（毫秒） */
  durations: Record<string, number>;
  /** 槽位在生产者执行进度的哪个比例处发布，0–1；缺省为 1（执行结束时） */
  publishAt: Record<string, number>;
  /** 同一成员一次只做一张卡 */
  ownerExclusive: boolean;
  /** 同时运行的卡数上限 */
  maxConcurrent?: number;
}
export interface Scheduled {
  taskId: string;
  owner: string;
  start: number;
  end: number;
}
export interface StrategyResult {
  strategy: Strategy;
  makespanMs: number;
  schedule: Scheduled[];
  peakConcurrency: number;
  /** 各成员忙碌时长（该成员至少有一张卡在做的时间，重叠部分只算一次） */
  busy: Record<string, number>;
  /** 输入永远等不到、没能排进计划的卡（计划有环或缺生产者）；为空表示推演完整 */
  stalled: string[];
}
export interface Comparison {
  results: Record<Strategy, StrategyResult>;
  /** 逐卡串行耗时 / 版本依赖耗时 */
  speedupVsSerial: number | null;
  /** 整卡依赖耗时 / 版本依赖耗时 */
  speedupVsCard: number | null;
  savedVsSerialMs: number;
  savedVsCardMs: number;
}

const clamp = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));

export function simulate(input: ExperimentInput, strategy: Strategy): StrategyResult {
  const { tasks } = input;
  const index = new Map(tasks.map((t, i) => [t.id, i]));
  const producer = new Map<string, ExperimentTask>();
  for (const t of tasks) for (const s of t.produces) if (!producer.has(s)) producer.set(s, t);
  const dur = (id: string) => Math.max(0, input.durations[id] ?? 0);
  const limit = strategy === 'serial' ? 1 : Math.max(1, input.maxConcurrent ?? Infinity);

  const started = new Map<string, Scheduled>();
  /** 某输入何时可用；未知返回 undefined */
  const available = (slotId: string): number | undefined => {
    const p = producer.get(slotId);
    if (!p) return 0; // 计划外输入视为已具备
    const run = started.get(p.id);
    if (!run) return undefined;
    return strategy === 'version' ? run.start + clamp(input.publishAt[slotId] ?? 1) * dur(p.id) : run.end;
  };
  const readyAt = (t: ExperimentTask): number | undefined => {
    let at = 0;
    for (const c of t.consumes) {
      const a = available(c.slotId);
      if (a === undefined) return undefined;
      at = Math.max(at, a);
    }
    return at;
  };
  const queue = [...tasks].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || index.get(a.id)! - index.get(b.id)!,
  );

  let now = 0,
    peak = 0;
  const running = () => [...started.values()].filter((r) => r.end > now);
  // 在当前时刻派发到不动点：每派出一张卡都从最高优先级重新扫一遍，
  // 因为它可能在此刻（0% 发布或零耗时）就让更高优先级的卡具备输入。
  const dispatch = () => {
    for (;;) {
      let picked = false;
      for (const task of queue) {
        if (started.has(task.id)) continue;
        const at = readyAt(task);
        if (at === undefined || at > now) continue;
        const active = running();
        if (active.length >= limit) return;
        if (input.ownerExclusive && active.some((r) => r.owner === task.owner)) continue;
        started.set(task.id, { taskId: task.id, owner: task.owner, start: now, end: now + dur(task.id) });
        peak = Math.max(peak, running().length);
        picked = true;
        break;
      }
      if (!picked) return;
    }
  };
  for (let guard = 0; started.size < tasks.length && guard < tasks.length * 8 + 64; guard++) {
    dispatch();
    if (started.size === tasks.length) break;
    const upcoming = [
      ...running().map((r) => r.end),
      ...tasks
        .filter((t) => !started.has(t.id))
        .map(readyAt)
        .filter((a): a is number => a !== undefined && a > now),
    ];
    // 没有后续事件说明剩余卡的输入永远不会到达（计划有环），停止推演
    if (!upcoming.length) break;
    now = Math.min(...upcoming);
  }

  const schedule = tasks.flatMap((t) => started.get(t.id) ?? []);
  const spans = new Map<string, [number, number][]>();
  for (const s of schedule) spans.set(s.owner, [...(spans.get(s.owner) ?? []), [s.start, s.end]]);
  const busy: Record<string, number> = {};
  for (const [owner, list] of spans) busy[owner] = unionMs(list);
  return {
    strategy,
    makespanMs: schedule.length ? Math.max(...schedule.map((s) => s.end)) : 0,
    schedule,
    peakConcurrency: Math.max(peak, schedule.length ? 1 : 0),
    busy,
    stalled: tasks.filter((t) => !started.has(t.id)).map((t) => t.id),
  };
}

export function compare(input: ExperimentInput): Comparison {
  const results = Object.fromEntries(strategies.map((s) => [s, simulate(input, s)])) as Record<
    Strategy,
    StrategyResult
  >;
  const v = results.version.makespanMs;
  return {
    results,
    speedupVsSerial: v > 0 ? results.serial.makespanMs / v : null,
    speedupVsCard: v > 0 ? results.card.makespanMs / v : null,
    savedVsSerialMs: Math.max(0, results.serial.makespanMs - v),
    savedVsCardMs: Math.max(0, results.card.makespanMs - v),
  };
}

export interface ObservedRun {
  executions: { id: string; taskId: string; started: number; ended?: number; status: string }[];
  versions: { slotId: string; executionId: string; time: number }[];
}
export interface Estimate {
  durations: Record<string, number>;
  publishAt: Record<string, number>;
  /** 哪些数字来自真实记录（其余为默认值） */
  observed: { durations: string[]; publishAt: string[] };
  defaultMs: number;
}

/** 从已记录的执行估计耗时与发布时点。没有记录的卡用已观测耗时的中位数，再没有就用 defaultMs。 */
export function estimate(tasks: ExperimentTask[], run: ObservedRun, defaultMs = 10 * 60_000): Estimate {
  const finished = run.executions.filter(
    (e) => e.status === 'success' && e.ended !== undefined && e.ended > e.started,
  );
  const lengths = finished.map((e) => e.ended! - e.started).sort((a, b) => a - b);
  const median = lengths.length ? lengths[Math.floor((lengths.length - 1) / 2)] : defaultMs;
  const durations: Record<string, number> = {};
  const publishAt: Record<string, number> = {};
  const observed = { durations: [] as string[], publishAt: [] as string[] };
  for (const task of tasks) {
    const last = finished.findLast((e) => e.taskId === task.id);
    if (last) {
      durations[task.id] = last.ended! - last.started;
      observed.durations.push(task.id);
    } else durations[task.id] = median;
    for (const slot of task.produces) {
      const first = run.versions.find((v) => v.slotId === slot);
      const exec = first && run.executions.find((e) => e.id === first.executionId);
      const length = exec?.ended !== undefined ? exec.ended - exec.started : 0;
      if (first && exec && length > 0) {
        publishAt[slot] = clamp((first.time - exec.started) / length);
        observed.publishAt.push(slot);
      } else publishAt[slot] = 1;
    }
  }
  return { durations, publishAt, observed, defaultMs };
}
