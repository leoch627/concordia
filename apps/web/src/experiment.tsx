import { useMemo, useState } from 'react';
import {
  compare,
  estimate,
  strategies,
  type Comparison,
  type ExperimentInput,
  type Strategy,
} from '../../../packages/core/src/experiment.ts';
import type { Board } from './board.tsx';
import { duration, useNames } from './insights.tsx';

const strategyText: Record<Strategy, [string, string]> = {
  serial: ['逐卡串行', '上一张卡完成才派下一张'],
  card: ['整卡依赖', '上游整卡完成后下游开工，可并行'],
  version: ['版本依赖', 'Concordia：拿到所需交付物版本即开工'],
};
const palette = ['#5b8c5a', '#4f7cac', '#c2803a', '#8d6cab', '#b85c5c', '#3f9a9a', '#a39b3c', '#6b7a8f'];

function Gantt({
  comparison,
  colors,
  taskTitle,
  names,
}: {
  comparison: Comparison;
  colors: Map<string, string>;
  taskTitle: (id: string) => string;
  names: (id: string) => string;
}) {
  const scale = Math.max(1, ...strategies.map((s) => comparison.results[s].makespanMs));
  return (
    <div className="gantts">
      {strategies.map((s) => {
        const r = comparison.results[s];
        return (
          <div key={s} className={'gantt gantt-' + s}>
            <div className="gantt-head">
              <strong>{strategyText[s][0]}</strong>
              <span>{duration(r.makespanMs)}</span>
            </div>
            <div className="gantt-rows">
              {r.schedule.map((row) => (
                <div key={row.taskId} className="gantt-row">
                  <span className="gantt-label">{taskTitle(row.taskId)}</span>
                  <span className="gantt-track">
                    <i
                      style={{
                        left: (100 * row.start) / scale + '%',
                        width: Math.max(0.4, (100 * (row.end - row.start)) / scale) + '%',
                        background: colors.get(row.owner),
                      }}
                      title={
                        taskTitle(row.taskId) +
                        ' · ' +
                        names(row.owner) +
                        ' · ' +
                        duration(row.start) +
                        ' 起，用时 ' +
                        duration(row.end - row.start)
                      }
                    />
                  </span>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function report(
  board: Board,
  input: ExperimentInput,
  c: Comparison,
  observed: { durations: string[]; publishAt: string[] },
  t: (id: string) => string,
  slot: (id: string) => string,
) {
  const lines = [
    '# 提速对照实验 · ' + (board.spec?.title ?? ''),
    '',
    '生成时间：' + new Date().toLocaleString(),
    '',
    '> 推演结果，不是真实运行。耗时标注“实测”的来自已记录的执行，其余为估计。',
    '',
    '| 策略 | 说明 | 预计完工 | 峰值并行 |',
    '|---|---|---:|---:|',
    ...strategies.map(
      (s) =>
        `| ${strategyText[s][0]} | ${strategyText[s][1]} | ${duration(c.results[s].makespanMs)} | ${c.results[s].peakConcurrency} |`,
    ),
    '',
    `版本依赖相对逐卡串行：×${c.speedupVsSerial?.toFixed(2) ?? '—'}，节省 ${duration(c.savedVsSerialMs)}。`,
    `版本依赖相对整卡依赖：×${c.speedupVsCard?.toFixed(2) ?? '—'}，节省 ${duration(c.savedVsCardMs)}。`,
    '',
    '## 假设',
    '',
    `- 同一成员一次只做一张卡：${input.ownerExclusive ? '是' : '否'}`,
    `- 同时运行上限：${input.maxConcurrent ?? '不限'}`,
    '',
    '| 任务 | 耗时 | 来源 |',
    '|---|---:|---|',
    ...input.tasks.map(
      (task) =>
        `| ${t(task.id)} | ${duration(input.durations[task.id])} | ${observed.durations.includes(task.id) ? '实测' : '估计'} |`,
    ),
    '',
    '| 交付物 | 在生产者执行的何时发布 | 来源 |',
    '|---|---:|---|',
    ...Object.entries(input.publishAt).map(
      ([id, f]) => `| ${slot(id)} | ${Math.round(f * 100)}% | ${observed.publishAt.includes(id) ? '实测' : '估计'} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

export function ExperimentPanel({ board, actualMs }: { board: Board; actualMs?: number }) {
  const { names, slotTitle, taskTitle } = useNames(board);
  const tasks = useMemo(() => board.spec?.tasks ?? [], [board.spec]);
  // 模拟成员几毫秒就完成，耗时没有参考意义，不计入实测
  const baseline = useMemo(() => {
    const executions = board.executions.filter((e) => !e.connection.startsWith('mock-'));
    const real = new Set(executions.map((e) => e.id));
    return estimate(tasks, { executions, versions: board.versions.filter((v) => real.has(v.executionId)) });
  }, [tasks, board]);
  const [durations, setDurations] = useState<Record<string, number>>();
  const [publishAt, setPublishAt] = useState<Record<string, number>>();
  const [ownerExclusive, setExclusive] = useState(true);
  const [limit, setLimit] = useState<number | ''>(board.spec?.maxConcurrent ?? '');
  const input: ExperimentInput = {
    tasks,
    durations: durations ?? baseline.durations,
    publishAt: publishAt ?? baseline.publishAt,
    ownerExclusive,
    ...(limit !== '' && limit > 0 && { maxConcurrent: limit }),
  };
  const result = compare(input);
  const colors = new Map(board.agents.map((a, i) => [a.id, palette[i % palette.length]]));
  // 只有被下游消费的交付物才影响版本依赖的排期
  const consumed = new Set(tasks.flatMap((t) => t.consumes.map((c) => c.slotId)));
  const slots = Object.keys(input.publishAt).filter((s) => consumed.has(s));
  const edited = Boolean(durations || publishAt);

  const download = () => {
    const text = report(board, input, result, baseline.observed, taskTitle, slotTitle);
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'concordia-speedup.md';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <section className="experiment-hero">
        <div>
          <span>版本依赖 vs 逐卡串行</span>
          <strong>{result.speedupVsSerial === null ? '—' : '×' + result.speedupVsSerial.toFixed(2)}</strong>
          <p>节省 {duration(result.savedVsSerialMs)}</p>
        </div>
        <div>
          <span>版本依赖 vs 整卡依赖</span>
          <strong>{result.speedupVsCard === null ? '—' : '×' + result.speedupVsCard.toFixed(2)}</strong>
          <p>节省 {duration(result.savedVsCardMs)}：这部分来自“交出样例即可开工”</p>
        </div>
        <div>
          <span>预计完工</span>
          <strong>{duration(result.results.version.makespanMs)}</strong>
          <p>
            {actualMs ? '本工作区已记录的实际跨度 ' + duration(actualMs) : '尚无完整的实际执行可对照'}
          </p>
        </div>
      </section>
      <p className="help">
        推演结果，不是真实运行：同一份计划、同样的耗时假设，只改变派发策略。{' '}
        {baseline.observed.durations.length}/{tasks.length} 张卡的耗时来自已记录的执行，其余按
        {baseline.observed.durations.length ? '实测中位数' : '默认 ' + duration(baseline.defaultMs)}估计（模拟成员的执行不计入实测），可在下方修改。
      </p>

      {strategies.some((s) => result.results[s].stalled.length > 0) && (
        <p className="notice">
          有卡的输入永远等不到（计划有环或缺少生产者），没能排进计划：
          {[...new Set(strategies.flatMap((s) => result.results[s].stalled))].map(taskTitle).join('、')}
          。上面的完工时间不含这些卡。
        </p>
      )}

      <section className="surface">
        <div className="section-head">
          <h2>三种策略的排期</h2>
          <span>同一时间刻度 · 颜色区分成员</span>
        </div>
        <Gantt comparison={result} colors={colors} taskTitle={taskTitle} names={names} />
        <div className="gantt-legend">
          {board.agents.map((a) => (
            <span key={a.id}>
              <i style={{ background: colors.get(a.id) }} /> {a.name}
              {result.results.version.busy[a.id] !== undefined &&
                result.results.version.makespanMs > 0 &&
                ' · 忙碌 ' +
                  Math.round((100 * result.results.version.busy[a.id]) / result.results.version.makespanMs) +
                  '%'}
            </span>
          ))}
        </div>
      </section>

      <section className="surface">
        <div className="section-head">
          <h2>假设</h2>
          <div className="toolbar">
            <button
              disabled={!edited}
              onClick={() => {
                setDurations(undefined);
                setPublishAt(undefined);
              }}
            >
              恢复为实测估计
            </button>
            <button className="primary" onClick={download}>
              导出 Markdown 报告
            </button>
          </div>
        </div>
        <div className="compact assumptions">
          <label className="check">
            <input type="checkbox" checked={ownerExclusive} onChange={(e) => setExclusive(e.target.checked)} />
            同一成员一次只做一张卡
          </label>
          <label>
            同时运行上限{' '}
            <input
              type="number"
              min={1}
              max={256}
              placeholder="不限"
              value={limit}
              onChange={(e) => setLimit(e.target.value === '' ? '' : Number(e.target.value))}
            />
          </label>
        </div>
        <div className="assumption-grid">
          <table>
            <thead>
              <tr>
                <th>任务</th>
                <th>耗时（分钟）</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((t) => (
                <tr key={t.id}>
                  <td>
                    {t.title}
                    <small> {names(t.owner)}</small>
                  </td>
                  <td>
                    <input
                      aria-label={t.title + ' 耗时（分钟）'}
                      type="number"
                      min={0}
                      step={0.5}
                      value={Math.round((input.durations[t.id] / 60_000) * 100) / 100}
                      onChange={(e) =>
                        setDurations({
                          ...input.durations,
                          [t.id]: Math.max(0, Number(e.target.value) || 0) * 60_000,
                        })
                      }
                    />
                    <span className={'tag' + (baseline.observed.durations.includes(t.id) ? ' on' : '')}>
                      {baseline.observed.durations.includes(t.id) ? '实测' : '估计'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <table>
            <thead>
              <tr>
                <th>交付物</th>
                <th>在生产者执行到何时发布</th>
              </tr>
            </thead>
            <tbody>
              {slots.map((s) => (
                <tr key={s}>
                  <td>{slotTitle(s)}</td>
                  <td>
                    <input
                      aria-label={slotTitle(s) + ' 发布时点'}
                      type="range"
                      min={0}
                      max={100}
                      value={Math.round(input.publishAt[s] * 100)}
                      onChange={(e) => setPublishAt({ ...input.publishAt, [s]: Number(e.target.value) / 100 })}
                    />
                    <output>{Math.round(input.publishAt[s] * 100)}%</output>
                    <span className={'tag' + (baseline.observed.publishAt.includes(s) ? ' on' : '')}>
                      {baseline.observed.publishAt.includes(s) ? '实测' : '估计'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="help assumption-help">
          发布时点越早，下游越早开工。例如把“接口约定”拖到 20%，表示后端开工后很快交出接口样例，再继续实现。
        </p>
      </section>
    </>
  );
}
