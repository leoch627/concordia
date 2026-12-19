import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { Insights } from '../../../packages/core/src/insights.ts';
import { inputAvailableAt, statusAt, type Timeline } from '../../../packages/core/src/timeline.ts';
import { useResource } from './api.ts';
import type { Board } from './board.tsx';
import { FlowGraph, statusText, useNames, type GraphView } from './insights.tsx';
import { Notice } from './ui.tsx';

/** 相对回放起点的时刻 */
export function relative(ms: number) {
  if (ms < 10_000) return '+' + (ms / 1000).toFixed(1) + ' 秒';
  const s = Math.round(ms / 1000);
  if (s < 60) return '+' + s + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return '+' + m + ' 分 ' + String(s % 60).padStart(2, '0') + ' 秒';
  return '+' + Math.floor(m / 60) + ' 时 ' + String(m % 60).padStart(2, '0') + ' 分';
}

const LABEL = 176,
  PLOT = 780,
  ROW = 30,
  TOP = 26,
  WIDTH = LABEL + PLOT + 24;
const PLAY_MS = 12_000;
const order = ['waiting', 'ready', 'running', 'review', 'done'] as const;

function Swimlanes({
  tl,
  lanes,
  cursor,
  setCursor,
  names,
  slotTitle,
}: {
  tl: Timeline;
  lanes: Timeline['lanes'];
  cursor: number;
  setCursor: (t: number) => void;
  names: (id: string) => string;
  slotTitle: (id: string) => string;
}) {
  const range = Math.max(1, tl.end - tl.start);
  const x = (t: number) => LABEL + ((t - tl.start) / range) * PLOT;
  const row = new Map(lanes.map((l, i) => [l.taskId, i]));
  const height = TOP + lanes.length * ROW + 8;
  const svg = useRef<SVGSVGElement>(null);
  const dragging = useRef(false);
  const seek = (e: PointerEvent<SVGSVGElement>) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box) return;
    const px = ((e.clientX - box.left) / box.width) * WIDTH;
    setCursor(tl.start + Math.min(1, Math.max(0, (px - LABEL) / PLOT)) * range);
  };
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => tl.start + f * range);
  return (
    <div className="flow-scroll">
      <svg
        ref={svg}
        className="lanes"
        viewBox={`0 0 ${WIDTH} ${height}`}
        role="img"
        aria-label="任务时间线泳道，可拖动选择回放时刻"
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          seek(e);
        }}
        onPointerMove={(e) => dragging.current && seek(e)}
        onPointerUp={() => (dragging.current = false)}
      >
        <defs>
          <marker id="unlock-arrow" viewBox="0 0 8 8" refX="4" refY="7" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L8,0 L4,8 z" fill="#c2522d" />
          </marker>
        </defs>
        {ticks.map((t) => (
          <g key={t} className="tick">
            <line x1={x(t)} x2={x(t)} y1={TOP - 6} y2={height} />
            <text x={x(t)} y={TOP - 10} textAnchor="middle">
              {relative(t - tl.start)}
            </text>
          </g>
        ))}
        {lanes.map((lane, i) => {
          const y = TOP + i * ROW;
          return (
            <g key={lane.taskId}>
              <text x={8} y={y + 19} className="lane-label">
                {lane.title.length > 9 ? lane.title.slice(0, 9) + '…' : lane.title}
                <tspan className="lane-owner"> {names(lane.owner)}</tspan>
              </text>
              <line className="lane-rule" x1={LABEL} x2={LABEL + PLOT} y1={y + ROW} y2={y + ROW} />
              {lane.segments.map((s, k) => (
                <rect
                  key={k}
                  className={'seg status-' + s.status}
                  x={x(s.start)}
                  y={y + 8}
                  width={Math.max(s.end > s.start ? 1.5 : 0, x(s.end) - x(s.start))}
                  height={14}
                  rx={3}
                >
                  <title>
                    {statusText[s.status]} · {relative(s.start - tl.start)} 至 {relative(s.end - tl.start)}
                  </title>
                </rect>
              ))}
            </g>
          );
        })}
        {tl.unlocks.map((u) => {
          const marker = tl.markers.find((m) => m.versionId === u.versionId);
          const from = marker?.taskId ? row.get(marker.taskId) : undefined;
          const to = row.get(u.taskId);
          if (from === undefined || to === undefined) return null;
          const y1 = TOP + from * ROW + 15,
            y2 = TOP + to * ROW + (to > from ? 6 : 24);
          return (
            <line
              key={u.versionId + u.taskId}
              className={'unlock' + (u.time <= cursor ? ' past' : '')}
              x1={x(u.time)}
              x2={x(u.time)}
              y1={y1}
              y2={y2}
              markerEnd="url(#unlock-arrow)"
            />
          );
        })}
        {tl.markers.map((m) => {
          const r = m.taskId === null ? undefined : row.get(m.taskId);
          if (r === undefined) return null;
          const cx = x(m.time),
            cy = TOP + r * ROW + 15;
          return (
            <path
              key={m.versionId}
              className={'version' + (m.incompatible ? ' incompatible' : '') + (m.time <= cursor ? ' past' : '')}
              d={`M${cx},${cy - 7} L${cx + 7},${cy} L${cx},${cy + 7} L${cx - 7},${cy} z`}
            >
              <title>
                {slotTitle(m.slotId)} v{m.number}
                {m.incompatible ? '（不兼容变更）' : ''} · {relative(m.time - tl.start)}
              </title>
            </path>
          );
        })}
        <line className="cursor" x1={x(cursor)} x2={x(cursor)} y1={TOP - 6} y2={height} />
      </svg>
    </div>
  );
}

export function ReplayPanel({
  view,
  board,
  events,
  refresh = 0,
}: {
  view: Insights;
  board: Board;
  events: number;
  /** 页面“刷新”按钮的计数：没有新事件时也要重取时间线，进行中的段才会延伸到现在 */
  refresh?: number;
}) {
  const { data: tl, error, reload } = useResource<Timeline>('timeline');
  const { names, slotTitle, taskTitle } = useNames(board);
  const [cursor, setCursor] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  useEffect(() => {
    if (events || refresh) void reload();
  }, [events, refresh, reload]);

  const range = tl ? Math.max(1, tl.end - tl.start) : 1;
  const time = tl ? Math.min(tl.end, Math.max(tl.start, cursor ?? tl.end)) : 0;
  const live = cursor === null;
  const position = useRef(time);
  position.current = time;

  // 播放：整段时间线在 12 秒（按倍速缩短）内走完
  useEffect(() => {
    if (!playing || !tl) return;
    let frame = 0,
      last = performance.now();
    const step = (at: number) => {
      const dt = at - last;
      last = at;
      const next = Math.min(tl.end, position.current + (range * dt * speed) / PLAY_MS);
      position.current = next;
      setCursor(next);
      if (next >= tl.end) setPlaying(false);
      else frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, tl, range, speed]);

  const lanes = useMemo(() => {
    if (!tl) return [];
    const rank = new Map(view.nodes.map((n, i) => [n.id, i]));
    return [...tl.lanes].sort((a, b) => (rank.get(a.taskId) ?? 1e9) - (rank.get(b.taskId) ?? 1e9));
  }, [tl, view.nodes]);

  const graph = useMemo<GraphView | undefined>(() => {
    if (!tl) return;
    const byTask = new Map(tl.lanes.map((l) => [l.taskId, l]));
    return {
      nodes: view.nodes.map((n) => {
        const lane = byTask.get(n.id);
        const worked =
          lane?.executions.reduce((sum, e) => sum + Math.max(0, Math.min(e.end, time) - e.start), 0) ?? 0;
        return { ...n, status: (lane && statusAt(lane, time)) ?? 'idle', critical: false, workMs: worked, rework: 0 };
      }),
      edges: view.edges.map((e) => ({
        ...e,
        critical: false,
        satisfied: inputAvailableAt(tl, e.to, e.slotId, time),
      })),
    };
  }, [tl, view, time]);

  if (!tl || !graph) return <Notice error={error} />;
  const window = range * 0.05;
  const recent = new Set(tl.unlocks.filter((u) => u.time <= time && u.time > time - window).map((u) => u.taskId));
  const counts = order.map((s) => [s, graph.nodes.filter((n) => n.status === s).length] as const);
  const deliveries = [...tl.markers].sort((a, b) => a.time - b.time);
  const empty = !tl.markers.length && tl.lanes.every((l) => !l.executions.length);

  return (
    <>
      <Notice error={error} />
      {!tl.complete && (
        <p className="notice">部分任务缺少状态日志（升级前的数据），这些泳道按等待区间和执行记录粗略还原。</p>
      )}
      <section className="surface replay">
        <div className="section-head">
          <h2>时间线回放</h2>
          <span>
            {live && tl.live ? '实时 · ' : ''}
            {relative(time - tl.start)} · {new Date(time).toLocaleString()}
          </span>
        </div>
        <div className="replay-controls">
          <button
            className="primary"
            disabled={empty}
            onClick={() => {
              if (!playing && (cursor === null || cursor >= tl.end)) setCursor(tl.start);
              setPlaying(!playing);
            }}
          >
            {playing ? '暂停' : '▶ 播放'}
          </button>
          <label className="sr-only" htmlFor="replaySpeed">
            倍速
          </label>
          <select id="replaySpeed" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            {[0.5, 1, 2, 4].map((v) => (
              <option key={v} value={v}>
                {v}×
              </option>
            ))}
          </select>
          <label className="sr-only" htmlFor="replayTime">
            回放时刻
          </label>
          <input
            id="replayTime"
            type="range"
            min={tl.start}
            max={tl.end}
            step={Math.max(1, range / 1000)}
            value={time}
            onChange={(e) => {
              setPlaying(false);
              setCursor(Number(e.target.value));
            }}
          />
          <button
            disabled={live}
            onClick={() => {
              setPlaying(false);
              setCursor(null);
            }}
          >
            回到现在
          </button>
        </div>
        <div className="replay-counts">
          {counts.map(([s, n]) => (
            <span key={s} className={'count status-' + s}>
              {statusText[s]} <b>{n}</b>
            </span>
          ))}
        </div>
        {empty ? (
          <p className="help replay-empty">尚无执行或交付记录。派发或模拟执行几张卡后再来回放。</p>
        ) : (
          <>
            <FlowGraph view={graph} names={names} slotTitle={slotTitle} recent={recent} />
            <Swimlanes
              tl={tl}
              lanes={lanes}
              cursor={time}
              setCursor={(t) => {
                setPlaying(false);
                setCursor(t);
              }}
              names={names}
              slotTitle={slotTitle}
            />
            <p className="help lane-legend">
              ◆ 交付物版本发布 · ↓ 该版本解除了下游的等待 · 拖动泳道或滑块选择时刻
            </p>
          </>
        )}
      </section>
      {deliveries.length > 0 && (
        <section className="surface">
          <div className="section-head">
            <h2>交付与解锁</h2>
            <span>点击跳到该时刻</span>
          </div>
          <ol className="deliveries">
            {deliveries.map((m) => {
              const unlocked = tl.unlocks.filter((u) => u.versionId === m.versionId);
              return (
                <li key={m.versionId} className={m.time <= time ? 'past' : ''}>
                  <button
                    className="text-button"
                    onClick={() => {
                      setPlaying(false);
                      setCursor(m.time);
                    }}
                  >
                    {relative(m.time - tl.start)}
                  </button>
                  <span>
                    <b>
                      {slotTitle(m.slotId)} v{m.number}
                    </b>
                    {m.incompatible && <span className="tag status-failed">不兼容</span>}
                    {m.taskId && ' · ' + taskTitle(m.taskId)}
                    {unlocked.length > 0 && (
                      <>
                        {' → 解锁 '}
                        {unlocked.map((u, i) => (
                          <span key={u.taskId}>
                            {i > 0 && '、'}
                            {taskTitle(u.taskId)}
                            {!u.ready && '（仍等其他输入）'}
                          </span>
                        ))}
                      </>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </>
  );
}
