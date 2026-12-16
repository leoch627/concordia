import { useEffect, useMemo, useState } from 'react';
import type { Insights } from '../../../packages/core/src/insights.ts';
import { useResource } from './api.ts';
import type { Board } from './board.tsx';
import { Empty, Notice } from './ui.tsx';

const statusText: Record<string, string> = {
  waiting: '等待依赖',
  ready: '已就绪',
  running: '运行中',
  decision: '待决定',
  review: '审查中',
  paused: '已暂停',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
};

export function duration(ms: number) {
  if (ms <= 0) return '0 秒';
  const s = Math.round(ms / 1000);
  if (s < 1) return '不足 1 秒';
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
  return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
}

const W = 188,
  H = 58,
  GX = 86,
  GY = 26,
  PAD = 18;

function FlowGraph({
  view,
  names,
  slotTitle,
  focus,
  onSlot,
}: {
  view: Insights;
  names: (id: string) => string;
  slotTitle: (id: string) => string;
  focus?: Insights['impacts'][number];
  onSlot: (slot: string) => void;
}) {
  const layers = Math.max(0, ...view.nodes.map((n) => n.layer)) + 1;
  const rows = Math.max(1, ...view.nodes.map((n) => n.row + 1));
  const width = PAD * 2 + layers * W + (layers - 1) * GX;
  const height = PAD * 2 + rows * H + (rows - 1) * GY;
  const pos = new Map(view.nodes.map((n) => [n.id, { x: PAD + n.layer * (W + GX), y: PAD + n.row * (H + GY) }]));
  const hit = new Set(focus ? [...focus.reopened, ...focus.flagged] : []);
  const reopened = new Set(focus?.reopened ?? []);
  // 同一对任务之间可能传多个槽位，错开标签避免重叠
  const pairIndex = new Map<string, number>();
  return (
    <div className="flow-scroll">
      <svg
        className="flow"
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        role="img"
        aria-label="任务依赖流图"
      >
        <defs>
          <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" fill="#8a978f" />
          </marker>
          <marker id="arrow-hot" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" fill="#c2522d" />
          </marker>
        </defs>
        {view.edges.map((e) => {
          const a = pos.get(e.from)!,
            b = pos.get(e.to)!;
          const key = e.from + '>' + e.to;
          const k = pairIndex.get(key) ?? 0;
          pairIndex.set(key, k + 1);
          const x1 = a.x + W,
            y1 = a.y + H / 2 + (k - 0.5) * 6,
            x2 = b.x,
            y2 = b.y + H / 2 + (k - 0.5) * 6;
          const mid = (x1 + x2) / 2;
          const focused = focus?.slotId === e.slotId;
          return (
            <g
              key={key + e.slotId}
              className={
                'edge' +
                (e.critical ? ' critical' : '') +
                (e.satisfied ? ' satisfied' : ' missing') +
                (focused ? ' focused' : '')
              }
              onClick={() => onSlot(e.slotId)}
            >
              <title>
                {slotTitle(e.slotId)}
                {e.pinned ? '（钉住版本）' : ''} · {e.satisfied ? '已可用' : '尚未交付'}
              </title>
              <path
                d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2 - 2},${y2}`}
                markerEnd={focused ? 'url(#arrow-hot)' : 'url(#arrow)'}
              />
              <text x={mid} y={(y1 + y2) / 2 - 5 + k * 12} textAnchor="middle">
                {slotTitle(e.slotId)}
                {e.pinned ? ' 📌' : ''}
              </text>
            </g>
          );
        })}
        {view.nodes.map((n) => {
          const p = pos.get(n.id)!;
          return (
            <g
              key={n.id}
              className={
                'node status-' +
                n.status +
                (n.critical ? ' critical' : '') +
                (hit.has(n.id) ? (reopened.has(n.id) ? ' impact-reopen' : ' impact-flag') : '')
              }
              transform={`translate(${p.x},${p.y})`}
            >
              <title>
                {n.title} · {statusText[n.status]} · 执行 {duration(n.workMs)}
                {n.rework ? ' · 返工 ' + n.rework : ''}
              </title>
              <rect width={W} height={H} rx="9" />
              <text x="12" y="23" className="node-title">
                {n.title.length > 12 ? n.title.slice(0, 12) + '…' : n.title}
              </text>
              <text x="12" y="43" className="node-meta">
                {names(n.owner)} · {statusText[n.status]}
                {n.workMs > 0 ? ' · ' + duration(n.workMs) : ''}
              </text>
              {n.rework > 0 && (
                <text x={W - 10} y="22" textAnchor="end" className="node-rework">
                  ↺{n.rework}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function InsightsPage({ events }: { events: number }) {
  const { data: view, error, reload } = useResource<Insights>('insights');
  const board = useResource<Board>('board');
  const [slot, setSlot] = useState('');
  useEffect(() => {
    if (events) void Promise.all([reload(), board.reload()]);
  }, [events, reload, board.reload]);
  const names = useMemo(() => {
    const agents = new Map(board.data?.agents.map((a) => [a.id, a.name]));
    return (id: string | null) => (id ? (agents.get(id) ?? id) : '未知负责人');
  }, [board.data]);
  const slotTitle = (id: string) => board.data?.slots.find((s) => s.id === id)?.title ?? id;
  const taskTitle = (id: string) => board.data?.tasks.find((t) => t.id === id)?.title ?? id;
  const focus = view?.impacts.find((i) => i.slotId === slot);
  const speed = view?.speed;
  const topBlocker = view?.blockers[0];
  const maxBlocking = Math.max(1, ...(view?.blockers.map((b) => b.blockingMs) ?? []));
  return (
    <>
      <header className="page-title">
        <div>
          <h1>交付洞察</h1>
          <p>依赖挂在交付物版本上：看清谁在等谁、哪条链决定完工时间、改一份交付物会牵动多少下游。</p>
        </div>
        <div className="actions">
          <button onClick={() => void Promise.all([reload(), board.reload()])}>刷新</button>
        </div>
      </header>
      <Notice error={error || board.error} />
      {view && !view.nodes.length && (
        <section className="surface">
          <Empty>
            <strong>尚无可分析的工作流</strong>
            <p>批准一份计划后，这里会画出依赖流图；执行越多，提速和阻塞分析越准确。</p>
          </Empty>
        </section>
      )}
      {view && speed && view.nodes.length > 0 && (
        <>
          <section className="kpis">
            <div className="kpi">
              <span>平均并行度</span>
              <strong>{speed.parallelism === null ? '—' : '×' + speed.parallelism.toFixed(2)}</strong>
              <p>{speed.executions} 次执行，有成员在干活的时间共 {duration(speed.activeMs)}</p>
            </div>
            <div className="kpi">
              <span>比逐卡串行节省</span>
              <strong>{duration(speed.savedMs)}</strong>
              <p>
                串行约 {duration(speed.serialMs)}，实际跨度 {duration(speed.spanMs)}
              </p>
            </div>
            <div className="kpi">
              <span>关键链上的依赖等待</span>
              <strong>{duration(speed.criticalWaitMs)}</strong>
              <p>
                全部任务去重后共等 {duration(speed.totalWaitMs)}
                {!speed.complete && '（含旧数据，至少）'}
              </p>
            </div>
            <div className={'kpi health ' + (view.health.score >= 80 ? 'good' : view.health.score >= 50 ? 'fair' : 'poor')}>
              <span>协作顺畅度</span>
              <strong>{view.health.score}</strong>
              <p>{view.health.notes.length ? view.health.notes.join(' · ') : '没有返工、旧版本或悬而未决的问题'}</p>
            </div>
          </section>

          <section className="surface">
            <div className="section-head">
              <h2>依赖流图</h2>
              <span>
                <i className="legend critical" /> 决定完工时间的关键链
                <i className="legend missing" /> 尚未交付 · 点击连线预演该交付物的不兼容变更
              </span>
            </div>
            <FlowGraph view={view} names={names} slotTitle={slotTitle} focus={focus} onSlot={setSlot} />
            <p className="help flow-path">
              关键链：{view.criticalPath.map(taskTitle).join(' → ') || '—'}
            </p>
          </section>

          <div className="insight-grid">
            <section className="surface">
              <div className="section-head">
                <h2>谁在让别人等</h2>
                <span>按负责人归集，重叠区间已去重</span>
              </div>
              {view.blockers.length === 0 && <Empty>还没有记录到依赖等待。</Empty>}
              {view.blockers.map((b) => (
                <div className="blocker" key={b.owner ?? '(unknown)'}>
                  <div className="blocker-head">
                    <strong>{names(b.owner)}</strong>
                    <span>{duration(b.blockingMs)}</span>
                  </div>
                  <div className="bar">
                    <i style={{ width: (100 * b.blockingMs) / maxBlocking + '%' }} />
                  </div>
                  <p className="help">
                    缺：{b.slots.map(slotTitle).join('、')} · 影响 {b.tasks.length} 张卡
                    {b.current.length > 0 && (
                      <>
                        {' '}
                        · <b>此刻仍在等：{b.current.map(taskTitle).join('、')}</b>
                      </>
                    )}
                  </p>
                </div>
              ))}
              {topBlocker && topBlocker.current.length > 0 && (
                <p className="notice">
                  建议优先推动 {names(topBlocker.owner)} 交出
                  {topBlocker.slots.map(slotTitle).join('、')}，可解除 {topBlocker.current.length} 张卡的等待。
                </p>
              )}
            </section>

            <section className="surface">
              <div className="section-head">
                <h2>变更影响预演</h2>
                <span>假设该交付物发布不兼容新版本</span>
              </div>
              <div className="compact">
                <label className="sr-only" htmlFor="impactSlot">
                  交付物
                </label>
                <select id="impactSlot" value={slot} onChange={(e) => setSlot(e.target.value)}>
                  <option value="">选择交付物…</option>
                  {view.impacts.map((i) => (
                    <option key={i.slotId} value={i.slotId}>
                      {slotTitle(i.slotId)}（波及 {i.downstream.length}）
                    </option>
                  ))}
                </select>
                {focus ? (
                  <dl className="meta impact">
                    <dt>依赖链下游</dt>
                    <dd>{focus.downstream.map(taskTitle).join('、') || '无'}</dd>
                    <dt>会重新打开并计返工</dt>
                    <dd className={focus.reopened.length ? 'hot' : ''}>
                      {focus.reopened.map(taskTitle).join('、') || '无'}
                    </dd>
                    <dt>只在卡上提示</dt>
                    <dd>{focus.flagged.map(taskTitle).join('、') || '无'}</dd>
                    <dt>变为“基于旧版本”</dt>
                    <dd>{focus.staleVersions.length} 份交付物版本</dd>
                    <dt>主卡验收</dt>
                    <dd className={focus.acceptanceLost ? 'hot' : ''}>
                      {focus.acceptanceLost ? '已绑定的验收快照将失效' : '不受影响'}
                    </dd>
                  </dl>
                ) : (
                  <p className="help">
                    选择交付物或点击流图中的连线。预演与真实发布使用相同规则，只读，不会改动任务板。
                  </p>
                )}
              </div>
            </section>
          </div>
        </>
      )}
    </>
  );
}
