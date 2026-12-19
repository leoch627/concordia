import { inputsFor, type State, type Task, type TaskStatus } from './state.ts';

/**
 * 交付洞察：只读分析，基于“依赖挂在交付物版本上”的数据模型计算。
 * 不写状态、不调用模型；同一份 State 和 now 总是得到同一结果。
 */

type Span = [number, number];

/** 合并重叠区间后的总时长。并行卡的等待会重叠，去重后才是需求层真正多等的时间。 */
export function unionMs(spans: Span[]): number {
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0,
    start = -Infinity,
    end = -Infinity;
  for (const [a, b] of sorted) {
    if (a > end) {
      if (end > start) total += end - start;
      start = a;
      end = b;
    } else end = Math.max(end, b);
  }
  if (end > start) total += end - start;
  return total;
}

export interface FlowEdge {
  from: string;
  to: string;
  slotId: string;
  /** 下游当前能否取得满足策略的版本 */
  satisfied: boolean;
  pinned: boolean;
  critical: boolean;
}
export interface FlowNode {
  id: string;
  title: string;
  owner: string;
  status: TaskStatus;
  layer: number;
  row: number;
  /** 已观测执行耗时（毫秒，含进行中执行到 now） */
  workMs: number;
  critical: boolean;
  rework: number;
}
export interface SlotImpact {
  slotId: string;
  /** 不兼容变更后被标为“基于旧版本”的交付物版本 */
  staleVersions: string[];
  /** 会被重新打开并计入返工的任务 */
  reopened: string[];
  /** 仍可继续，但卡上会提示基于旧版本的任务（钉住策略或尚未开工） */
  flagged: string[];
  /** 依赖链上所有下游任务 */
  downstream: string[];
  acceptanceLost: boolean;
}
export interface BlockerStat {
  owner: string | null;
  /** 去重后，此负责人让别人等待的总时长 */
  blockingMs: number;
  /** 曾被其阻塞的任务 */
  tasks: string[];
  slots: string[];
  /** 当前仍在等它的任务（至少缺一份它负责的交付物） */
  current: string[];
  /** 此刻仍缺、由它负责的交付物 */
  missing: string[];
  /** 它交出 missing 后就能就绪的任务（所缺输入全部由它负责） */
  unblocks: string[];
}
export interface Insights {
  observedAt: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  criticalPath: string[];
  speed: {
    executions: number;
    /** 所有执行耗时相加：若一张卡接一张卡串行做，大约需要这么久 */
    serialMs: number;
    /** 第一次执行开始到最后一次执行结束（或现在） */
    spanMs: number;
    /** 至少一位成员在干活的时间（区间并集） */
    activeMs: number;
    /** 平均同时工作的成员数 */
    parallelism: number | null;
    savedMs: number;
    /** 关键路径上任务的依赖等待（去重） */
    criticalWaitMs: number;
    /** 全部任务的依赖等待（去重） */
    totalWaitMs: number;
    /** 等待记录是否完整（旧数据可能缺开始时间） */
    complete: boolean;
  };
  blockers: BlockerStat[];
  impacts: SlotImpact[];
  health: {
    rework: number;
    retries: number;
    staleVersions: number;
    openQuestions: number;
    /** 所有已产出交付物的版本总数 / 槽位数 */
    churn: number | null;
    /** 0–100：越高越顺畅。仅作趋势参考 */
    score: number;
    notes: string[];
  };
}

function producerMap(state: State) {
  const map = new Map<string, Task>();
  for (const task of state.tasks) for (const slot of task.produces) if (!map.has(slot)) map.set(slot, task);
  return map;
}

function workMs(state: State, taskId: string, now: number) {
  return state.executions
    .filter((e) => e.taskId === taskId)
    .reduce((sum, e) => sum + Math.max(0, (e.ended ?? now) - e.started), 0);
}

/** 按 Kahn 拓扑序分层；输入已在 spec 校验时排除环，这里对残留环也只作降级处理。 */
function layers(state: State, parents: Map<string, string[]>) {
  const layer = new Map<string, number>();
  const visit = (id: string, trail: Set<string>): number => {
    const known = layer.get(id);
    if (known !== undefined) return known;
    if (trail.has(id)) return 0;
    trail.add(id);
    const ps = parents.get(id) ?? [];
    const value = ps.length ? Math.max(...ps.map((p) => visit(p, trail))) + 1 : 0;
    trail.delete(id);
    layer.set(id, value);
    return value;
  };
  for (const task of state.tasks) visit(task.id, new Set());
  return layer;
}

/** 模拟某个槽位发布不兼容新版本后的连锁影响，与 publish_artifact 的处理保持一致。 */
export function impactOf(state: State, slotId: string): SlotImpact {
  const stale = new Set(state.versions.filter((v) => v.stale).map((v) => v.id));
  const before = new Set(stale);
  for (const v of state.versions)
    if (v.slotId === slotId || Object.values(v.basedOn).some((id) => stale.has(id))) stale.add(v.id);
  const staleVersions = state.versions.filter((v) => stale.has(v.id) && !before.has(v.id)).map((v) => v.id);

  const consumers = new Map<string, Task[]>();
  for (const task of state.tasks)
    for (const c of task.consumes) consumers.set(c.slotId, [...(consumers.get(c.slotId) ?? []), task]);
  const downstream = new Set<string>();
  const queue = [slotId];
  while (queue.length) {
    const slot = queue.shift()!;
    for (const task of consumers.get(slot) ?? []) {
      if (downstream.has(task.id)) continue;
      downstream.add(task.id);
      queue.push(...task.produces);
    }
  }

  const reopened: string[] = [],
    flagged: string[] = [];
  const skip = ['paused', 'cancelled', 'failed', 'waiting', 'ready', 'decision'];
  for (const task of state.tasks) {
    if (!downstream.has(task.id)) continue;
    const last = state.executions.findLast((e) => e.taskId === task.id);
    const hit = (policy: 'latest' | 'pinned') =>
      task.consumes.some(
        (c) => c.policy === policy && last?.inputs[c.slotId] && stale.has(last.inputs[c.slotId]),
      );
    if (last && !skip.includes(task.status) && hit('latest')) reopened.push(task.id);
    else flagged.push(task.id);
  }
  // 与运行时一致：快照里的版本变旧会撤销验收；被重开的任务若是必需任务（或计划没有必需交付物）也会撤销
  const plan = state.spec;
  const acceptanceLost = Boolean(
    state.acceptance &&
      (Object.values(state.acceptance).some((id) => stale.has(id)) ||
        (plan && reopened.some((id) => plan.requiredTasks?.includes(id) || !plan.requiredSlots.length))),
  );
  return { slotId, staleVersions, reopened, flagged, downstream: [...downstream], acceptanceLost };
}

export function analyze(state: State, now: number): Insights {
  const producers = producerMap(state);
  const parents = new Map<string, string[]>();
  const edges: FlowEdge[] = [];
  for (const task of state.tasks) {
    const inputs = inputsFor(task, state);
    const ps: string[] = [];
    for (const c of task.consumes) {
      const from = producers.get(c.slotId);
      if (!from) continue;
      ps.push(from.id);
      edges.push({
        from: from.id,
        to: task.id,
        slotId: c.slotId,
        satisfied: Boolean(inputs[c.slotId]),
        pinned: c.policy === 'pinned',
        critical: false,
      });
    }
    parents.set(task.id, [...new Set(ps)]);
  }
  const layer = layers(state, parents);

  // 关键路径：沿“真正让下游等到最后”的那份输入往回追。
  // 依赖挂在版本上，下游拿到样例即可开工，所以不能把上游整张卡的耗时直接相加：
  // 已执行的任务用其实际消费版本的发布时间，未执行的任务用上游的预计完成时间。
  const work = new Map(state.tasks.map((t) => [t.id, workMs(state, t.id, now)]));
  const versionTime = new Map(state.versions.map((v) => [v.id, v.time]));
  const finish = new Map<string, number>();
  const via = new Map<string, string | undefined>();
  /** 决定下游开工时间的那份输入（同一对任务可能共享多个槽位） */
  const viaSlot = new Map<string, string | undefined>();
  const order = [...state.tasks].sort((a, b) => layer.get(a.id)! - layer.get(b.id)!);
  const deeper = (a: string, b: string) => layer.get(a)! > layer.get(b)!;
  for (const task of order) {
    const runs = state.executions.filter((e) => e.taskId === task.id);
    const last = runs.at(-1);
    const current = inputsFor(task, state);
    let best: string | undefined,
      bestSlot: string | undefined,
      arrival = 0;
    for (const c of task.consumes) {
      const p = producers.get(c.slotId);
      if (!p) continue;
      const consumed = last?.inputs[c.slotId] ?? current[c.slotId];
      const t = (consumed ? versionTime.get(consumed) : undefined) ?? finish.get(p.id) ?? 0;
      if (best === undefined || t > arrival || (t === arrival && deeper(p.id, best))) {
        best = p.id;
        bestSlot = c.slotId;
        arrival = t;
      }
    }
    const ended = runs.length ? Math.max(...runs.map((e) => e.ended ?? now)) : undefined;
    // 尚未结束的任务至少要到现在之后才完成，这样关键链会延伸到仍在等待的下游
    const open = !['done', 'cancelled', 'failed'].includes(task.status);
    finish.set(task.id, open ? Math.max(ended ?? arrival, arrival, now) : (ended ?? arrival));
    via.set(task.id, best);
    viaSlot.set(task.id, bestSlot);
  }
  let tail: string | undefined;
  for (const task of order) {
    const f = finish.get(task.id)!;
    if (tail === undefined || f > finish.get(tail)! || (f === finish.get(tail)! && deeper(task.id, tail)))
      tail = task.id;
  }
  const criticalPath: string[] = [];
  for (let cur = tail; cur; cur = via.get(cur)) criticalPath.unshift(cur);
  const onPath = new Set(criticalPath);
  for (const e of edges)
    e.critical =
      onPath.has(e.from) && onPath.has(e.to) && via.get(e.to) === e.from && viaSlot.get(e.to) === e.slotId;

  const rows = new Map<number, number>();
  const nodes: FlowNode[] = order.map((t) => {
    const l = layer.get(t.id)!;
    const row = rows.get(l) ?? 0;
    rows.set(l, row + 1);
    return {
      id: t.id,
      title: t.title,
      owner: t.owner,
      status: t.status,
      layer: l,
      row,
      workMs: work.get(t.id)!,
      critical: onPath.has(t.id),
      rework: t.rework,
    };
  });

  // 速度：串行假设 vs 实际
  const spans: Span[] = state.executions.map((e) => [e.started, Math.max(e.started, e.ended ?? now)]);
  const serialMs = spans.reduce((s, [a, b]) => s + (b - a), 0);
  const activeMs = unionMs(spans);
  const spanMs = spans.length ? Math.max(...spans.map((s) => s[1])) - Math.min(...spans.map((s) => s[0])) : 0;
  const waits = (tasks: Task[]) =>
    unionMs(
      tasks.flatMap((t) =>
        (t.waitHistory?.intervals ?? [])
          .filter((i) => i.kind === 'waiting' && i.start !== null)
          .map((i): Span => [i.start!, i.end ?? now]),
      ),
    );
  const complete = state.tasks.every((t) => t.waitHistory?.complete !== false);

  // 谁在让别人等：把每段等待归给缺失槽位的负责人，按负责人去重
  const byOwner = new Map<string | null, { spans: Span[]; tasks: Set<string>; slots: Set<string> }>();
  for (const task of state.tasks)
    for (const i of task.waitHistory?.intervals ?? []) {
      if (i.kind !== 'waiting') continue;
      for (const b of i.blockedBy) {
        const entry = byOwner.get(b.owner) ?? { spans: [], tasks: new Set(), slots: new Set() };
        if (i.start !== null) entry.spans.push([i.start, i.end ?? now]);
        entry.tasks.add(task.id);
        entry.slots.add(b.slotId);
        byOwner.set(b.owner, entry);
      }
    }
  // 此刻每张等待中的卡还缺哪些输入、各由谁负责
  const ownerOf = (slotId: string) => producers.get(slotId)?.owner ?? null;
  const waitingOn = state.tasks
    .filter((t) => t.status === 'waiting')
    .map((t) => {
      const inputs = inputsFor(t, state);
      return { id: t.id, missing: t.consumes.filter((c) => !inputs[c.slotId]).map((c) => c.slotId) };
    });
  const blockers: BlockerStat[] = [...byOwner.entries()]
    .map(([owner, e]) => {
      const current = waitingOn.filter((w) => w.missing.some((s) => ownerOf(s) === owner));
      return {
        owner,
        blockingMs: unionMs(e.spans),
        tasks: [...e.tasks],
        slots: [...e.slots],
        current: current.map((w) => w.id),
        missing: [...new Set(current.flatMap((w) => w.missing.filter((s) => ownerOf(s) === owner)))],
        unblocks: current.filter((w) => w.missing.every((s) => ownerOf(s) === owner)).map((w) => w.id),
      };
    })
    .sort((a, b) => b.blockingMs - a.blockingMs || b.current.length - a.current.length);

  const slotIds = state.spec?.slots.map((s) => s.id) ?? [...producers.keys()];
  const impacts = slotIds.map((id) => impactOf(state, id));

  // 健康度：返工、重试、旧版本、悬而未决的问题都会扣分
  const rework = state.tasks.reduce((s, t) => s + t.rework, 0);
  const retries = state.tasks.reduce((s, t) => s + t.retries, 0);
  const staleVersions = state.versions.filter((v) => v.stale).length;
  const openQuestions = state.questions.filter((q) => q.status === 'open').length;
  const produced = new Set(state.versions.map((v) => v.slotId)).size;
  const churn = produced ? state.versions.length / produced : null;
  const notes: string[] = [];
  let score = 100;
  if (rework) {
    score -= Math.min(30, rework * 8);
    notes.push('共返工 ' + rework + ' 次');
  }
  if (retries) {
    score -= Math.min(15, retries * 5);
    notes.push('自动重试 ' + retries + ' 次');
  }
  if (staleVersions) {
    score -= Math.min(20, staleVersions * 5);
    notes.push(staleVersions + ' 份交付物基于旧版本');
  }
  if (openQuestions) {
    score -= Math.min(15, openQuestions * 5);
    notes.push(openQuestions + ' 个问题待答复');
  }
  if (churn !== null && churn > 1.5) {
    score -= Math.min(20, Math.round((churn - 1.5) * 10));
    notes.push('平均每个交付物发布 ' + churn.toFixed(1) + ' 版');
  }
  const failed = state.tasks.filter((t) => t.status === 'failed').length;
  if (failed) {
    score -= Math.min(20, failed * 10);
    notes.push(failed + ' 项任务失败');
  }

  return {
    observedAt: now,
    nodes,
    edges,
    criticalPath,
    speed: {
      executions: spans.length,
      serialMs,
      spanMs,
      activeMs,
      parallelism: activeMs > 0 ? serialMs / activeMs : null,
      savedMs: Math.max(0, serialMs - spanMs),
      criticalWaitMs: waits(state.tasks.filter((t) => onPath.has(t.id))),
      totalWaitMs: waits(state.tasks),
      complete,
    },
    blockers,
    impacts,
    health: { rework, retries, staleVersions, openQuestions, churn, score: Math.max(0, score), notes },
  };
}
