import type { AsmRow, Instruction } from "@/hooks/useAssemblyView";

export interface JumpRoute {
  sourceVA: string;
  targetVA: string;
  sourceRow: number;
  targetRow: number | null;
  direction: "up" | "down" | "self";
  lane: number;
  first: number;
  last: number;
}

export interface JumpLayout {
  lanes: JumpRoute[][];
  /** Default route for a row-body hover: outgoing, otherwise nearest incoming. */
  byEndpointRow: Map<number, JumpRoute>;
}

function parseVA(text: string | null): bigint | null {
  if (!text?.trim()) return null; // BigInt treats an empty string as zero.
  try {
    const va = BigInt(text);
    return va >= 0n ? va : null;
  } catch {
    return null;
  }
}

export function buildJumpLayout(rows: readonly AsmRow[]): JumpLayout {
  // Labels consume vertical space but can never be branch endpoints.
  const instructions = new Map<bigint, { index: number; insn: Instruction }>();
  rows.forEach((row, index) => {
    if (row.kind !== "insn") return;
    const va = parseVA(row.insn.address);
    if (va !== null) instructions.set(va, { index, insn: row.insn });
  });

  const routes: JumpRoute[] = [];
  for (const [source, { index: sourceRow, insn }] of instructions) {
    if (!insn.is_jump || insn.is_call || insn.mem_ref) continue;
    const target = parseVA(insn.jump_target);
    if (target === null) continue;
    const destination = instructions.get(target);
    const targetRow = destination?.index ?? null;
    routes.push({
      sourceVA: insn.address,
      targetVA: (destination?.insn.address ?? `0x${target.toString(16)}`).toUpperCase(),
      sourceRow,
      targetRow,
      direction: target < source ? "up" : target > source ? "down" : "self",
      lane: -1,
      first: Math.min(sourceRow, targetRow ?? sourceRow),
      last: Math.max(sourceRow, targetRow ?? sourceRow),
    });
  }

  routes.sort((a, b) => a.first - b.first || a.last - b.last || a.sourceRow - b.sourceRow);
  const byEnd = [...routes].sort((a, b) => a.last - b.last);
  const lanes: JumpRoute[][] = [];
  const byEndpointRow = new Map<number, JumpRoute>();
  const free: number[] = [];
  let nextEnd = 0;
  for (const route of routes) {
    // Endpoints are inclusive: routes touching on one row need separate lanes.
    while (nextEnd < byEnd.length && byEnd[nextEnd].last < route.first) {
      free.push(byEnd[nextEnd++].lane);
    }
    route.lane = free.pop() ?? lanes.length;
    if (route.lane === lanes.length) lanes.push([]);
    lanes[route.lane].push(route);
    byEndpointRow.set(route.sourceRow, route);
    if (route.targetRow !== null) {
      const incoming = byEndpointRow.get(route.targetRow);
      // An outgoing route has distance zero, so an incoming route never displaces it.
      if (!incoming || route.last - route.first < Math.abs(incoming.sourceRow - route.targetRow)) {
        byEndpointRow.set(route.targetRow, route);
      }
    }
  }
  return { lanes, byEndpointRow };
}

/** Each lane is disjoint and ordered by both endpoints. Seek to its first
 * visible end, then walk only routes that intersect the mounted row range. */
export function routesInRange(layout: JumpLayout, first: number, last: number): JumpRoute[] {
  const visible: JumpRoute[] = [];
  for (const lane of layout.lanes) {
    let lo = 0, hi = lane.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (lane[mid].last < first) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < lane.length && lane[i].first <= last; i++) visible.push(lane[i]);
  }
  return visible;
}
