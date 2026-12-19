import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { demoSpec, Scheduler } from '@concordia/core/workflow';
import { statusAt } from '@concordia/core/timeline';
import { openStore } from '../src/index.ts';
import { WorkflowStore } from '../src/workflow.ts';

let root: string;
let close: () => void;
let storage: WorkflowStore;
let scheduler: Scheduler;
let now: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'concordia-timeline-'));
  const db = openStore(join(root, 'board.sqlite'));
  close = () => db.close();
  storage = new WorkflowStore(db);
  now = 1000;
  let ids = 0;
  scheduler = new Scheduler({ storage, now: () => now, nextId: () => String(++ids) });
  scheduler.apply(demoSpec());
});
afterEach(() => {
  close();
  rmSync(root, { recursive: true, force: true });
});
const lane = (id: string) => scheduler.timeline().lanes.find((l) => l.taskId === id)!;

it('按事务记录状态段，可查询任一时刻的状态', () => {
  now = 2000;
  const api = scheduler.claim('api');
  now = 3000;
  scheduler.act(api.id, { type: 'publish_artifact', slotId: 'contract', content: 'v1' });
  scheduler.act(api.id, { type: 'publish_artifact', slotId: 'backend-code', content: 'impl' });
  now = 4000;
  scheduler.act(api.id, { type: 'submit_result', summary: 'ok' });
  now = 5000;
  scheduler.control('api', 'accept');
  now = 6000;
  expect(lane('api').segments).toEqual([
    { status: 'ready', start: 1000, end: 2000 },
    { status: 'running', start: 2000, end: 4000 },
    { status: 'review', start: 4000, end: 5000 },
    { status: 'done', start: 5000, end: 6000 },
  ]);
  expect(statusAt(lane('api'), 999)).toBeNull();
  expect(statusAt(lane('api'), 3500)).toBe('running');
  expect(statusAt(lane('ui'), 2500)).toBe('waiting');
  expect(statusAt(lane('ui'), 3000)).toBe('ready');
  const view = scheduler.timeline();
  expect(view).toMatchObject({ start: 1000, end: 6000, complete: true });
  expect(view.markers).toMatchObject([
    { slotId: 'contract', taskId: 'api', number: 1, time: 3000 },
    { slotId: 'backend-code', taskId: 'api', number: 1, time: 3000 },
  ]);
});

it('交付物发布时记录解锁了哪些下游，部分解锁也算', () => {
  const api = scheduler.claim('api');
  now = 2000;
  scheduler.act(api.id, { type: 'publish_artifact', slotId: 'contract', content: 'v1' });
  now = 3000;
  scheduler.act(api.id, { type: 'publish_artifact', slotId: 'backend-code', content: 'impl' });
  const unlocks = scheduler.timeline().unlocks.map((u) => [u.slotId, u.taskId, u.time, u.ready]);
  expect(unlocks).toEqual(
    expect.arrayContaining([
      ['contract', 'ui', 2000, true],
      ['contract', 'tests', 2000, true],
      ['backend-code', 'integrate', 3000, false],
    ]),
  );
  expect(unlocks).toHaveLength(3);
});

it('旧任务没有状态日志时用等待区间和执行还原，并标记不完整', () => {
  const api = scheduler.claim('api');
  now = 2000;
  for (const slotId of ['contract', 'backend-code'])
    scheduler.act(api.id, { type: 'publish_artifact', slotId, content: slotId });
  scheduler.act(api.id, { type: 'submit_result', summary: 'ok' });
  storage.transaction((s) => {
    delete s.tasks.find((t) => t.id === 'api')!.statusLog;
  });
  now = 3000;
  const view = scheduler.timeline();
  expect(view.complete).toBe(false);
  expect(lane('api')).toMatchObject({
    complete: false,
    segments: [
      { status: 'ready', start: 1000, end: 1000 },
      { status: 'running', start: 1000, end: 2000 },
      { status: 'review', start: 2000, end: 3000 },
    ],
  });
  // 之后的转移也不会给旧任务补造日志
  scheduler.control('api', 'accept');
  expect(lane('api').complete).toBe(false);
});

it('真实时钟下版本时间比事务时间晚几毫秒，仍能对上解锁', () => {
  close();
  const db = openStore(join(root, 'ticking.sqlite'));
  close = () => db.close();
  let clock = 10_000;
  let ids = 0;
  const ticking = new Scheduler({ storage: new WorkflowStore(db), now: () => (clock += 3), nextId: () => String(++ids) });
  ticking.apply(demoSpec());
  const api = ticking.claim('api');
  ticking.act(api.id, { type: 'publish_artifact', slotId: 'contract', content: 'v1' });
  const view = ticking.timeline();
  const version = view.markers.find((m) => m.slotId === 'contract')!;
  const unlocks = view.unlocks.filter((u) => u.slotId === 'contract');
  expect(unlocks.map((u) => u.taskId).sort()).toEqual(['tests', 'ui']);
  expect(unlocks.every((u) => u.versionId === version.versionId && u.time !== version.time)).toBe(true);
});
