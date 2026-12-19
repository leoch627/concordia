import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { demoSpec, Scheduler } from '@concordia/core/workflow';
import { unionMs } from '@concordia/core/insights';
import { openStore } from '../src/index.ts';
import { WorkflowStore } from '../src/workflow.ts';

let root: string;
let close: () => void;
let scheduler: Scheduler;
let now: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'concordia-insights-'));
  const db = openStore(join(root, 'board.sqlite'));
  close = () => db.close();
  now = 0;
  let ids = 0;
  scheduler = new Scheduler({ storage: new WorkflowStore(db), now: () => now, nextId: () => String(++ids) });
  scheduler.apply(demoSpec());
});
afterEach(() => {
  close();
  rmSync(root, { recursive: true, force: true });
});

const publish = (exec: string, slotId: string, incompatible = false) =>
  scheduler.act(exec, { type: 'publish_artifact', slotId, content: slotId + '@' + now, incompatible });
const finish = (exec: string, task: string) => {
  scheduler.act(exec, { type: 'submit_result', summary: 'ok' });
  scheduler.control(task, 'accept');
};

it('合并重叠区间', () => {
  expect(unionMs([])).toBe(0);
  expect(unionMs([[0, 10], [5, 15], [20, 25], [25, 30]])).toBe(25);
  expect(unionMs([[3, 3], [10, 2]])).toBe(0);
});

it('按依赖分层，未开工时关键路径沿最深的依赖链', () => {
  const view = scheduler.insights();
  const layer = Object.fromEntries(view.nodes.map((n) => [n.id, n.layer]));
  expect(layer).toMatchObject({ api: 0, ui: 1, tests: 1, integrate: 2, guide: 2, accept: 3 });
  expect(view.criticalPath[0]).toBe('api');
  expect(view.criticalPath.at(-1)).toBe('accept');
  expect(view.edges.filter((e) => e.from === 'api' && e.to === 'integrate')).toHaveLength(1);
  expect(view.edges.every((e) => !e.satisfied)).toBe(true);
  expect(view.speed).toMatchObject({ executions: 0, parallelism: null, savedMs: 0 });
});

it('交出样例后并行开工：计算串行耗时、实际跨度、并行度与阻塞排行', () => {
  const api = scheduler.claim('api');
  now = 1000;
  publish(api.id, 'contract');
  const ui = scheduler.claim('ui');
  const qa = scheduler.claim('tests');
  now = 3000;
  publish(qa.id, 'cases');
  finish(qa.id, 'tests');
  now = 5000;
  publish(ui.id, 'frontend-code');
  finish(ui.id, 'ui');
  now = 6000;
  publish(api.id, 'backend-code');
  finish(api.id, 'api');
  now = 8000;

  const view = scheduler.insights();
  // api 0–6000, ui 1000–5000, tests 1000–3000
  expect(view.speed).toMatchObject({ executions: 3, serialMs: 12000, spanMs: 6000, activeMs: 6000, savedMs: 6000 });
  expect(view.speed.parallelism).toBe(2);
  // 关键路径：api(6s) → integrate → accept
  expect(view.criticalPath).toEqual(['api', 'integrate', 'accept']);
  expect(view.nodes.find((n) => n.id === 'api')).toMatchObject({ workMs: 6000, critical: true });
  // backend 先阻塞 ui/tests（0–1000），再阻塞 integrate 到 6000
  const backend = view.blockers.find((b) => b.owner === 'backend')!;
  expect(backend.blockingMs).toBe(6000);
  expect(backend.tasks).toEqual(expect.arrayContaining(['ui', 'tests', 'integrate']));
  expect(backend.current).toEqual([]);
  // integrate 仍在等？已全部就绪，所以没人被当前阻塞；accept 在等 qa 的联调记录
  const qaStat = view.blockers.find((b) => b.owner === 'qa')!;
  expect(qaStat.current).toEqual(['accept']);
  expect(view.health.score).toBe(100);
});

it('不兼容变更预演与真实发布结果一致', () => {
  const api = scheduler.claim('api');
  now = 1000;
  publish(api.id, 'contract');
  const ui = scheduler.claim('ui');
  now = 2000;
  publish(ui.id, 'frontend-code');
  scheduler.act(ui.id, { type: 'submit_result', summary: 'ok' });
  const before = scheduler.insights().impacts.find((i) => i.slotId === 'contract')!;
  expect(before.downstream).toEqual(expect.arrayContaining(['ui', 'tests', 'integrate', 'guide', 'accept']));
  expect(before.reopened).toEqual(['ui']);
  expect(before.staleVersions).toHaveLength(2);

  now = 3000;
  publish(api.id, 'contract', true);
  const board = scheduler.board();
  const stale = board.versions.filter((v) => v.stale).map((v) => v.id);
  expect(stale.sort()).toEqual([...before.staleVersions].sort());
  expect(board.tasks.find((t) => t.id === 'ui')!.rework).toBe(1);
  const after = scheduler.insights();
  expect(after.health.rework).toBe(1);
  expect(after.health.staleVersions).toBe(2);
  expect(after.health.score).toBeLessThan(100);
});
