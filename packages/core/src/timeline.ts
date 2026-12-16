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
  complete: boolean;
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

export function timeline(state: State, now: number): Timeline {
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
  const markers: TimelineMarker[] = state.versions.map((v) => ({
    versionId: v.id,
    slotId: v.slotId,
    taskId: state.executions.find((e) => e.id === v.executionId)?.taskId ?? producerOf(v.slotId),
    number: v.number,
    time: v.time,
    incompatible: v.incompatible,
  }));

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
    complete: lanes.every((l) => l.complete),
  };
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
