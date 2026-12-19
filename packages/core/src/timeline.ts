import type { State, Task, TaskStatus } from './state.ts';

/**
 * 时间线回放：把任务状态日志、等待区间、执行和交付物版本对齐到同一时间轴。
 * 只读；缺少状态日志的旧任务用等待区间和执行粗略还原，并标记为不完整。
 */

/** 同一事务内两次读取时钟的最大合理间隔 */
const SAME_TRANSACTION_MS = 1000;

export interface TimelineSegment {
  status: TaskStatus;
  start: number;
  end: number;
}
export interface TimelineLane {
  taskId: string;
  title: string;
  owner: string;
  segments: TimelineSegment[];
  executions: { id: string; start: number; end: number; status: string }[];
  complete: boolean;
}
export interface TimelineMarker {
  versionId: string;
  slotId: string;
  taskId: string | null;
  number: number;
  time: number;
  incompatible: boolean;
  /** 何时因不兼容变更被标为基于旧版本；从未变旧为 null */
  staleAt: number | null;
}
/** 任务的一项输入及其取版本的策略，回放据此判断某一时刻能否取得 */
export interface TimelineInput {
  taskId: string;
  slotId: string;
  policy: 'latest' | 'pinned';
  /** 钉住的版本 */
  version: string | null;
}
/** 某份交付物版本发布的那一刻，解除了下游任务对该槽位的等待 */
export interface TimelineUnlock {
  versionId: string;
  slotId: string;
  taskId: string;
  time: number;
  /** 解除后该任务是否已就绪（否则仍在等其他输入） */
  ready: boolean;
}
export interface Timeline {
  start: number;
  end: number;
  lanes: TimelineLane[];
  markers: TimelineMarker[];
  unlocks: TimelineUnlock[];
  inputs: TimelineInput[];
  complete: boolean;
  /** 仍有任务未结束：终点是请求时刻；全部结束时终点是最后一次记录的活动 */
  live: boolean;
}

const TERMINAL: TaskStatus[] = ['done', 'cancelled', 'failed'];

/**
 * 还原每个版本变旧的时刻，规则与 publish_artifact 相同：
 * 发布不兼容版本时，同槽位的旧版本、以及基于已变旧版本产出的版本都变旧；
 * 新版本若基于已变旧的输入，发布时即为旧版本。
 */
function staleTimes(state: State): Map<string, number> {
  const at = new Map<string, number>();
  const seen: State['versions'] = [];
  for (const v of state.versions) {
    if (Object.values(v.basedOn).some((id) => at.has(id))) at.set(v.id, v.time);
    if (v.incompatible)
      for (const old of seen)
        if (!at.has(old.id) && (old.slotId === v.slotId || Object.values(old.basedOn).some((id) => at.has(id))))
          at.set(old.id, v.time);
    seen.push(v);
  }
  // 只认最终状态里确实变旧的版本；状态里是旧版本但还原不出时刻的，按其发布时刻处理
  for (const v of state.versions) {
    if (!v.stale) at.delete(v.id);
    else if (!at.has(v.id)) at.set(v.id, v.time);
  }
  return at;
}

/** 最后一次记录到的活动时刻（状态变化、等待区间、执行、版本） */
function lastActivity(state: State): number | undefined {
  const times: number[] = [];
  for (const t of state.tasks) {
    for (const p of t.statusLog ?? []) times.push(p.time);
    for (const i of t.waitHistory?.intervals ?? []) {
      if (i.start !== null) times.push(i.start);
      if (i.end !== null) times.push(i.end);
    }
  }
  for (const e of state.executions) times.push(e.started, ...(e.ended === undefined ? [] : [e.ended]));
  for (const v of state.versions) times.push(v.time);
  return times.length ? Math.max(...times) : undefined;
}

function close(points: { time: number; status: TaskStatus }[], now: number): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  points.forEach((p, i) => {
    const end = Math.max(p.time, points[i + 1]?.time ?? now);
    segments.push({ status: p.status, start: p.time, end });
  });
  return segments;
}

function legacySegments(task: Task, state: State, now: number): TimelineSegment[] {
  const points: { time: number; status: TaskStatus }[] = [];
  for (const i of task.waitHistory?.intervals ?? [])
    if (i.start !== null) points.push({ time: i.start, status: i.kind });
  for (const e of state.executions.filter((e) => e.taskId === task.id)) {
    points.push({ time: e.started, status: 'running' });
    if (e.ended !== undefined && e.status === 'success') points.push({ time: e.ended, status: 'review' });
  }
  points.sort((a, b) => a.time - b.time);
  return close(points, now);
}

export function timeline(state: State, requestedAt: number): Timeline {
  const live =
    !state.tasks.length ||
    state.tasks.some((t) => !TERMINAL.includes(t.status)) ||
    state.executions.some((e) => e.ended === undefined);
  // 全部结束后回放终点停在最后一次活动，不把结束后的空闲时间算进播放范围
  const now = live ? requestedAt : Math.min(requestedAt, lastActivity(state) ?? requestedAt);
  const lanes: TimelineLane[] = state.tasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    owner: task.owner,
    segments: task.statusLog ? close(task.statusLog, now) : legacySegments(task, state, now),
    executions: state.executions
      .filter((e) => e.taskId === task.id)
      .map((e) => ({ id: e.id, start: e.started, end: Math.max(e.started, e.ended ?? now), status: e.status })),
    complete: Boolean(task.statusLog),
  }));
  const producerOf = (slotId: string) => state.tasks.find((t) => t.produces.includes(slotId))?.id ?? null;
  const staleAt = staleTimes(state);
  const markers: TimelineMarker[] = state.versions.map((v) => ({
    versionId: v.id,
    slotId: v.slotId,
    taskId: state.executions.find((e) => e.id === v.executionId)?.taskId ?? producerOf(v.slotId),
    number: v.number,
    time: v.time,
    incompatible: v.incompatible,
    staleAt: staleAt.get(v.id) ?? null,
  }));
  const inputs: TimelineInput[] = state.tasks.flatMap((task) =>
    task.consumes.map((c) => ({
      taskId: task.id,
      slotId: c.slotId,
      policy: c.policy,
      version: c.policy === 'pinned' ? (c.version ?? null) : null,
    })),
  );

  const unlocks: TimelineUnlock[] = [];
  for (const task of state.tasks) {
    const intervals = task.waitHistory?.intervals ?? [];
    intervals.forEach((current, i) => {
      const next = intervals[i + 1];
      if (current.kind !== 'waiting' || current.end === null || !next || next.start !== current.end) return;
      const still = new Set(next.kind === 'waiting' ? next.blockedBy.map((b) => b.slotId) : []);
      for (const { slotId } of current.blockedBy) {
        if (still.has(slotId)) continue;
        // 只认在同一事务里发布的版本：计划修订等其他原因移除的等待不算“被交付解锁”。
        // 事务时间在开始时取定，版本时间在事务内再取，真实时钟下会晚几毫秒，所以按最近匹配。
        const end = current.end;
        const version = state.versions
          .filter((v) => v.slotId === slotId && Math.abs(v.time - end) <= SAME_TRANSACTION_MS)
          .sort((a, b) => Math.abs(a.time - end) - Math.abs(b.time - end))[0];
        if (version)
          unlocks.push({ versionId: version.id, slotId, taskId: task.id, time: current.end, ready: next.kind === 'ready' });
      }
    });
  }
  unlocks.sort((a, b) => a.time - b.time);

  const times = [
    ...lanes.flatMap((l) => [...l.segments.map((s) => s.start), ...l.executions.map((e) => e.start)]),
    ...markers.map((m) => m.time),
  ];
  const start = times.length ? Math.min(...times) : now;
  return {
    start,
    end: Math.max(start, now),
    lanes,
    markers,
    unlocks,
    inputs,
    complete: lanes.every((l) => l.complete),
    live,
  };
}

/**
 * 某一时刻任务能否取得某项输入，规则与 inputsFor 相同：
 * 钉住策略要那一个版本已发布；最新策略要该时刻的最新版本存在且尚未变旧。
 */
export function inputAvailableAt(tl: Timeline, taskId: string, slotId: string, time: number): boolean {
  const input = tl.inputs.find((i) => i.taskId === taskId && i.slotId === slotId);
  if (!input) return tl.markers.some((m) => m.slotId === slotId && m.time <= time);
  if (input.policy === 'pinned') return tl.markers.some((m) => m.versionId === input.version && m.time <= time);
  const current = tl.markers.filter((m) => m.slotId === slotId && m.time <= time).at(-1);
  return Boolean(current && (current.staleAt === null || current.staleAt > time));
}

/** 某一时刻任务所处的状态；尚未出现时返回 null */
export function statusAt(lane: TimelineLane, time: number): TaskStatus | null {
  let found: TaskStatus | null = null;
  for (const s of lane.segments) {
    if (s.start > time) break;
    found = s.status;
  }
  return found;
}
