import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { demoSpec, Scheduler } from '@concordia/core/workflow';
import { inputAvailableAt, type Timeline } from '@concordia/core/timeline';
import { openStore } from '../src/index.ts';
import { WorkflowStore } from '../src/workflow.ts';

// 评审意见的回归用例：验收预演、关键连线、阻塞建议、完工后的回放范围、回放时的输入可用性

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup(spec: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'concordia-review-'));
  const db = openStore(join(root, 'board.sqlite'));
  cleanups.push(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const clock = { now: 0 };
  let ids = 0;
  const storage = new WorkflowStore(db);
  const scheduler = new Scheduler({ storage, now: () => clock.now, nextId: () => String(++ids) });
  scheduler.apply(spec);
  const publish = (exec: string, slotId: string, incompatible = false) =>
    scheduler.act(exec, { type: 'publish_artifact', slotId, content: slotId + '@' + clock.now, incompatible });
  const finish = (exec: string, task: string) => {
    scheduler.act(exec, { type: 'submit_result', summary: 'ok' });
    scheduler.control(task, 'accept');
  };
  return { scheduler, storage, clock, publish, finish };
}

interface TaskInput {
  id: string;
  title: string;
  owner: string;
  produces?: string[];
  consumes?: { slotId: string }[];
}
const spec = (tasks: TaskInput[], extra: Record<string, unknown> = {}) =>
  ({
    id: 'review',
    title: '评审回归',
    goal: '验证',
    acceptance: ['完成'],
    requiredSlots: [],
    agents: ['a', 'b'].map((id) => ({ id, name: id, connection: 'mock-' + id, role: id === 'a' ? 'lead' : 'member' })),
    slots: [...new Set(tasks.flatMap((t) => t.produces ?? []))].map((id) => ({ id, title: id })),
    tasks,
    ...extra,
  });

it('只依赖必需任务的验收：预演会提示不兼容变更将撤销验收，与真实发布一致', () => {
  const w = setup(
    spec(
      [
        { id: 'prod', title: '产出样例', owner: 'a', produces: ['sample'] },
        { id: 'review', title: '审查', owner: 'b', consumes: [{ slotId: 'sample' }] },
      ],
      { requiredTasks: ['review'] },
    ),
  );
  const prod = w.scheduler.claim('prod');
  w.clock.now = 1000;
  w.publish(prod.id, 'sample');
  const review = w.scheduler.claim('review');
  w.clock.now = 2000;
  w.finish(review.id, 'review');
  w.scheduler.accept();
  expect(w.storage.read().acceptance).toEqual({});

  const impact = w.scheduler.insights().impacts.find((i) => i.slotId === 'sample')!;
  expect(impact.reopened).toEqual(['review']);
  expect(impact.acceptanceLost).toBe(true);

  w.clock.now = 3000;
  w.publish(prod.id, 'sample', true);
  expect(w.storage.read().acceptance).toBeNull();
});

it('同一对任务共享多份交付物时，只把最后到达的那份标为关键连线', () => {
  const w = setup(
    spec([
      { id: 'p', title: '上游', owner: 'a', produces: ['schema', 'impl'] },
      { id: 'c', title: '下游', owner: 'b', consumes: [{ slotId: 'schema' }, { slotId: 'impl' }] },
    ]),
  );
  const p = w.scheduler.claim('p');
  w.clock.now = 1000;
  w.publish(p.id, 'schema');
  w.clock.now = 2000;
  w.publish(p.id, 'impl');
  w.scheduler.claim('c');
  w.clock.now = 3000;
  const edges = w.scheduler.insights().edges.filter((e) => e.from === 'p' && e.to === 'c');
  expect(Object.fromEntries(edges.map((e) => [e.slotId, e.critical]))).toEqual({ schema: false, impl: true });
});

it('阻塞建议只算交出后就能就绪的卡，也只列还缺的交付物', () => {
  const w = setup(demoSpec());
  const backend = w.scheduler.insights().blockers.find((b) => b.owner === 'backend')!;
  // integrate 还缺前端和测试的交付物，后端交付后它仍不会就绪
  expect(backend.current.sort()).toEqual(['integrate', 'tests', 'ui']);
  expect(backend.unblocks.sort()).toEqual(['tests', 'ui']);
  expect(backend.missing.sort()).toEqual(['backend-code', 'contract']);

  const api = w.scheduler.claim('api');
  w.clock.now = 1000;
  w.publish(api.id, 'contract');
  const after = w.scheduler.insights().blockers.find((b) => b.owner === 'backend')!;
  // 接口约定已交出，不再出现在“还缺”里
  expect(after.missing).toEqual(['backend-code']);
  expect(after.unblocks).toEqual([]);
});

it('全部任务结束后，回放终点停在最后一次活动，不含之后的空闲时间', () => {
  const w = setup(spec([{ id: 'solo', title: '单卡', owner: 'a', produces: ['note'] }]));
  const solo = w.scheduler.claim('solo');
  w.clock.now = 1000;
  w.publish(solo.id, 'note');
  w.clock.now = 2000;
  w.finish(solo.id, 'solo');
  w.clock.now = 86_400_000;
  const tl = w.scheduler.timeline();
  expect(tl).toMatchObject({ start: 0, end: 2000, live: false });
  expect(tl.lanes[0].segments.at(-1)).toMatchObject({ status: 'done', start: 2000, end: 2000 });
});

it('仍在进行的工作流，回放终点仍是请求时刻', () => {
  const w = setup(demoSpec());
  w.scheduler.claim('api');
  w.clock.now = 5000;
  expect(w.scheduler.timeline()).toMatchObject({ end: 5000, live: true });
});

it('回放某一时刻的输入可用性与实时规则一致：基于旧接口的实现在不兼容变更后不再可用', () => {
  const w = setup(demoSpec());
  const api = w.scheduler.claim('api');
  w.clock.now = 1000;
  w.publish(api.id, 'contract');
  const ui = w.scheduler.claim('ui');
  w.clock.now = 2000;
  w.publish(ui.id, 'frontend-code');
  w.clock.now = 3000;
  w.publish(api.id, 'contract', true);
  w.clock.now = 4000;
  const tl = w.scheduler.timeline();
  const v1 = tl.markers.find((m) => m.slotId === 'frontend-code')!;
  expect(v1.staleAt).toBe(3000);
  expect(inputAvailableAt(tl, 'guide', 'frontend-code', 1500)).toBe(false);
  expect(inputAvailableAt(tl, 'guide', 'frontend-code', 2500)).toBe(true);
  expect(inputAvailableAt(tl, 'guide', 'frontend-code', 3500)).toBe(false);
  // 接口约定的新版本本身可用
  expect(inputAvailableAt(tl, 'ui', 'contract', 3500)).toBe(true);
  // 与实时视图一致
  const live = w.scheduler.insights().edges.find((e) => e.to === 'guide' && e.slotId === 'frontend-code')!;
  expect(live.satisfied).toBe(false);
});

it('钉住的输入只认那一个版本', () => {
  const marker = (versionId: string, time: number) => ({
    versionId,
    slotId: 's',
    taskId: null,
    number: 1,
    time,
    incompatible: false,
    staleAt: versionId === 'v1' ? 300 : null,
  });
  const tl: Timeline = {
    start: 0,
    end: 1000,
    lanes: [],
    markers: [marker('v1', 100), marker('v2', 200)],
    unlocks: [],
    inputs: [{ taskId: 't', slotId: 's', policy: 'pinned', version: 'v2' }],
    complete: true,
    live: true,
  };
  expect(inputAvailableAt(tl, 't', 's', 150)).toBe(false);
  expect(inputAvailableAt(tl, 't', 's', 250)).toBe(true);
  tl.inputs[0].version = 'v1';
  // 钉住的旧版本即使之后变旧也仍可用，与 inputsFor 一致
  expect(inputAvailableAt(tl, 't', 's', 500)).toBe(true);
});
