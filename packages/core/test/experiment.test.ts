import { expect, it } from 'vitest';
import { compare, estimate, simulate, type ExperimentInput } from '../src/experiment.ts';
import { demoSpec } from '../src/templates.ts';

const tasks = demoSpec().tasks;
const minutes = (m: number) => m * 60_000;
const base: ExperimentInput = {
  tasks,
  durations: { api: minutes(30), ui: minutes(20), tests: minutes(10), integrate: minutes(10), guide: minutes(5), accept: minutes(5) },
  // 接口约定在后端开工 20% 处就能交出，其余交付物随执行结束发布
  publishAt: { contract: 0.2 },
  ownerExclusive: true,
};
const plan = (r: ReturnType<typeof simulate>) => Object.fromEntries(r.schedule.map((s) => [s.taskId, [s.start / 60_000, s.end / 60_000]]));

it('逐卡串行的耗时是全部卡相加', () => {
  const r = simulate(base, 'serial');
  expect(r.makespanMs).toBe(minutes(80));
  expect(r.peakConcurrency).toBe(1);
});

it('整卡依赖：等上游整卡完成，同一成员的卡排队', () => {
  const r = simulate(base, 'card');
  // api 0–30；ui 30–50 与 tests 30–40 并行；integrate(qa) 50–60；guide 50–55；accept 60–65
  expect(plan(r)).toEqual({ api: [0, 30], ui: [30, 50], tests: [30, 40], integrate: [50, 60], guide: [50, 55], accept: [60, 65] });
  expect(r.makespanMs).toBe(minutes(65));
});

it('版本依赖：拿到接口约定就开工', () => {
  const r = simulate(base, 'version');
  // contract 在第 6 分钟发布
  expect(plan(r)).toMatchObject({ api: [0, 30], ui: [6, 26], tests: [6, 16], integrate: [30, 40], guide: [26, 31], accept: [40, 45] });
  expect(r.makespanMs).toBe(minutes(45));
  expect(r.busy.qa).toBe(minutes(20));
});

it('汇总提速倍数和节省时长', () => {
  const c = compare(base);
  expect(c.speedupVsSerial).toBeCloseTo(80 / 45);
  expect(c.speedupVsCard).toBeCloseTo(65 / 45);
  expect(c.savedVsCardMs).toBe(minutes(20));
});

it('成员独占与并发上限会拉长版本依赖的排期', () => {
  const shared = { ...base, tasks: tasks.map((t) => ({ ...t, owner: 'solo' })) };
  expect(simulate(shared, 'version').makespanMs).toBe(minutes(80));
  const capped = simulate({ ...base, maxConcurrent: 1 }, 'version');
  expect(capped.peakConcurrency).toBe(1);
  expect(capped.makespanMs).toBe(minutes(80));
  const free = simulate({ ...base, ownerExclusive: false }, 'version');
  expect(free.makespanMs).toBe(minutes(45));
});

it('从执行记录估计耗时与发布时点，缺失时用中位数并标注', () => {
  const run = {
    executions: [
      { id: 'e1', taskId: 'api', started: 0, ended: 1000, status: 'success' },
      { id: 'e2', taskId: 'ui', started: 500, ended: 3500, status: 'success' },
      { id: 'e3', taskId: 'tests', started: 0, ended: 0, status: 'success' },
      { id: 'e4', taskId: 'guide', started: 0, status: 'running' },
    ],
    versions: [
      { slotId: 'contract', executionId: 'e1', time: 250 },
      { slotId: 'backend-code', executionId: 'e1', time: 1000 },
    ],
  };
  const e = estimate(tasks, run, 42);
  expect(e.durations).toMatchObject({ api: 1000, ui: 3000, tests: 1000, guide: 1000 });
  expect(e.observed.durations).toEqual(['api', 'ui']);
  expect(e.publishAt).toMatchObject({ contract: 0.25, 'backend-code': 1, cases: 1 });
  expect(e.observed.publishAt).toEqual(['contract', 'backend-code']);
  expect(estimate(tasks, { executions: [], versions: [] }, 42).durations.api).toBe(42);
});

const pair = (producerMs: number): ExperimentInput => ({
  tasks: [
    { id: 'make', title: '产出', owner: 'a', produces: ['s'], consumes: [], priority: 1 },
    { id: 'use', title: '使用', owner: 'b', produces: [], consumes: [{ slotId: 's' }], priority: 2 },
  ],
  durations: { make: producerMs, use: minutes(5) },
  publishAt: { s: 0 },
  ownerExclusive: true,
});

it('开工即发布：优先级更高的下游在同一时刻开工，不等到下一个事件', () => {
  const r = simulate(pair(minutes(10)), 'version');
  expect(plan(r)).toEqual({ make: [0, 10], use: [0, 5] });
  expect(r.makespanMs).toBe(minutes(10));
  expect(r.stalled).toEqual([]);
});

it('零耗时的生产者之后没有别的事件，下游也会被排进计划', () => {
  const r = simulate(pair(0), 'version');
  expect(plan(r)).toEqual({ make: [0, 0], use: [0, 5] });
  expect(r.stalled).toEqual([]);
  expect(simulate(pair(0), 'card').stalled).toEqual([]);
});

it('输入永远等不到的卡列为未排进计划', () => {
  const loop: ExperimentInput = {
    tasks: [
      { id: 'x', title: 'x', owner: 'a', produces: ['p'], consumes: [{ slotId: 'q' }] },
      { id: 'y', title: 'y', owner: 'b', produces: ['q'], consumes: [{ slotId: 'p' }] },
      { id: 'z', title: 'z', owner: 'c', produces: [], consumes: [] },
    ],
    durations: { x: 1, y: 1, z: 1 },
    publishAt: {},
    ownerExclusive: true,
  };
  const r = simulate(loop, 'version');
  expect(r.stalled).toEqual(['x', 'y']);
  expect(r.schedule.map((s) => s.taskId)).toEqual(['z']);
});

it('同一成员的卡并行时，忙碌时长按区间并集计算，不超过完工时间', () => {
  const input: ExperimentInput = {
    tasks: [
      { id: 'a1', title: 'a1', owner: 'a', produces: [], consumes: [] },
      { id: 'a2', title: 'a2', owner: 'a', produces: [], consumes: [] },
    ],
    durations: { a1: minutes(10), a2: minutes(10) },
    publishAt: {},
    ownerExclusive: false,
  };
  const r = simulate(input, 'version');
  expect(r.makespanMs).toBe(minutes(10));
  expect(r.busy.a).toBe(minutes(10));
  expect(simulate({ ...input, ownerExclusive: true }, 'version').busy.a).toBe(minutes(20));
});
