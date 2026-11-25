import { useMemo, type MouseEvent } from "react";
import { routesInRange, type JumpLayout, type JumpRoute } from "@/lib/jumpLayout";

export const JUMP_GUTTER_WIDTH = 56;
const tip = JUMP_GUTTER_WIDTH - 2;
const firstStem = tip - 10;

interface JumpOverlayProps {
  layout: JumpLayout;
  first: number;
  last: number;
  rowHeight: number;
  left: number;
  activeSource?: string;
  selectingRows: boolean;
  onHover: (route: JumpRoute | null) => void;
  onNavigate: (target: string, origin: string) => void;
  onRowContextMenu: (e: MouseEvent, index: number) => void;
}

function jumpPaths(route: JumpRoute, first: number, rowHeight: number, stem: number) {
  const sourceTop = (route.sourceRow - first) * rowHeight;
  // Mirror off-list stubs so their arrowheads have equal clearance from the
  // elbow. Loaded routes keep the upper port separate from incoming heads.
  const stubUp = route.targetRow === null && route.direction === "up";
  const source = `M${tip} ${sourceTop + rowHeight / 2 + (stubUp ? 3 : -3)} H${stem}`;
  if (route.targetRow === null) {
    const down = route.direction === "down";
    const y = sourceTop + (down ? rowHeight - 2 : 2);
    const dy = down ? 3 : -3;
    return { line: `${source} V${y}`, head: `M${stem - 2.5} ${y - dy} l2.5 ${dy} 2.5 ${-dy}` };
  }
  // The offset between the source port and the target port also forms a self-loop.
  const y = (route.targetRow - first + 0.5) * rowHeight;
  return { line: `${source} V${y} H${tip}`, head: `M${tip - 4} ${y - 3} l4 3 -4 3` };
}

export function JumpOverlay({ layout, first, last, rowHeight, left, activeSource, selectingRows, onHover, onNavigate, onRowContextMenu }: JumpOverlayProps) {
  const step = Math.min(8, (firstStem - 3) / Math.max(1, layout.lanes.length - 1));
  // Paint loaded destinations over crossing stubs, nearest source last at
  // shared heads. A route already picked by its stem still takes precedence.
  const paths = useMemo(() => routesInRange(layout, first, last)
    .sort((a, b) => Number(a.targetRow !== null) - Number(b.targetRow !== null)
      || (b.last - b.first) - (a.last - a.first) || b.sourceRow - a.sourceRow)
    .map(route => ({ route, ...jumpPaths(route, first, rowHeight, firstStem - route.lane * step) })),
  [layout, first, last, rowHeight, step]);
  // Hit slop is behind the actual strokes, never in front of a neighboring lane.
  const hits = useMemo(() => paths.map(({ route, line, head }, i) => (
    <path key={route.sourceVA} data-route-index={i} d={`${line} ${head}`} />
  )), [paths]);
  if (!paths.length) return null;

  function hitRoute(e: MouseEvent<SVGSVGElement>) {
    const index = (e.target as Element).closest("[data-route-index]")?.getAttribute("data-route-index");
    return index == null ? undefined : paths[Number(index)].route;
  }

  function rowAt(e: MouseEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return first + Math.floor((e.clientY - rect.top) / rect.height * (last - first + 1));
  }

  const groups = [];
  let active;
  for (const [i, { route, line, head }] of paths.entries()) {
    const emphasized = route.sourceVA === activeSource;
    const group = (
      <g key={route.sourceVA} data-jump-source={route.sourceVA} data-route-index={i}
        style={{ color: `var(--chart-${1 + route.lane % 3})` }} stroke="currentColor"
        opacity={emphasized ? 1 : activeSource === undefined ? 0.8 : 0.28} strokeWidth={emphasized ? 2.25 : 1.25}>
        <path d={line} />
        <path d={head} />
      </g>
    );
    if (emphasized) active = group;
    else groups.push(group);
  }
  if (active) groups.push(active);

  return (
    <svg aria-hidden="true" className="absolute z-[1] pointer-events-none overflow-hidden" fill="none"
      width={JUMP_GUTTER_WIDTH} height={(last - first + 1) * rowHeight} style={{ left, top: first * rowHeight }}
      onMouseOver={e => { const route = hitRoute(e); if (route) onHover(route); }}
      onMouseLeave={() => onHover(null)}
      onContextMenu={e => onRowContextMenu(e, rowAt(e))}
      onClick={e => {
        const route = hitRoute(e);
        if (!route) return;
        e.stopPropagation();
        if (rowAt(e) === route.targetRow) onNavigate(route.sourceVA, route.targetVA);
        else onNavigate(route.targetVA, route.sourceVA);
      }}>
      <g pointerEvents={selectingRows ? "none" : "stroke"} className="cursor-pointer">
        <g stroke="transparent" strokeWidth={8}>{hits}</g>
        {groups}
      </g>
    </svg>
  );
}
