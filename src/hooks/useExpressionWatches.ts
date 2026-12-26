import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ResolvedBookmark } from '@/contexts/SessionContext';
import { createExpressionPass, evaluateExpression, resolveLayout, type ExpressionContext, type ExpressionValue } from '@/lib/addressExpression';
import { loadTypedTree, type TypedTree } from '@/lib/typedTree';
import { isExpandable, layoutRef } from '@/lib/typeSystem';
import { formatTauriError } from '@/lib/sessionHelpers';
import { useCoalescedRefresh } from './useCoalescedRefresh';
import { useLiveRefresh } from './useLiveRefresh';
import { useCustomTypesVersion } from './useTypes';

interface Watch {
  source: string;
  value?: ExpressionValue;
  error?: string;
  tree?: TypedTree;
  changed?: boolean;
}

type Branches = Map<string, ReadonlySet<string>>;
const collapsed: Branches = new Map();

async function inspect(source: string, pass: ExpressionContext, expanded?: ReadonlySet<string>): Promise<Watch> {
  const result: Watch = { source };
  try {
    const value = await evaluateExpression(source, pass);
    result.value = value;
    if (!expanded || !pass.types || value.kind === 'integer') return result;
    if (value.kind === 'pointer') {
      const { layout } = value;
      result.tree = await loadTypedTree(pass.types, layoutRef(layout), layout.module_base, value.address, expanded, layout, pass.pointerSize);
    } else if (value.ref.class.kind === 'enum') {
      const layout = await resolveLayout(pass.types, value.ref, value.moduleBase);
      result.tree = { address: value.address, rows: [], bytes: null,
        enumeration: { values: layout.enum_values, current: value.numeric, width: value.bitLength ?? value.ref.size * 8 } };
    } else if (isExpandable(value.ref)) {
      const cls = value.ref.class;
      const ref = cls.kind === 'pointer' ? cls.pointee : value.ref;
      const address = cls.kind === 'pointer' ? value.numeric : value.address;
      if (address) result.tree = await loadTypedTree(pass.types, ref, value.moduleBase, address, expanded, undefined, pass.pointerSize);
    }
  } catch (error) {
    result.error = formatTauriError(error);
  }
  return result;
}

export function useExpressionWatches(
  bookmarks: ResolvedBookmark[], context: ExpressionContext, sessionId: string | undefined,
  isLive: boolean, pauseId: number | undefined, symbolsKey: string, visible: boolean,
): ExpressionWatches {
  const { scope } = context;
  const typesVersion = useCustomTypesVersion();
  const [snapshot, setSnapshot] = useState<{ scope: string; rows: Map<string, Watch> }>();
  const [branches, setBranches] = useState<Branches>(collapsed);
  // A legacy polling event replaces every row, even when none of the sources
  // changed. Don't let it keep superseding an in-flight watch pass.
  const previous = useRef<ResolvedBookmark[]>([]);
  const definitions = useMemo(() => {
    const rows = bookmarks.filter(b => b.kind === 'expression');
    const old = previous.current;
    return isLive && rows.length === old.length && rows.every((b, i) => b.id === old[i].id && b.expression === old[i].expression)
      ? old : rows;
  }, [bookmarks, isLive]);
  useLayoutEffect(() => {
    previous.current = definitions;
    // Retire removed and edited rows immediately, even if the next pass
    // hasn't finished when the old ID and text reappear.
    setSnapshot(old => {
      if (!old) return old;
      const retained = new Map<string, Watch>();
      for (const b of definitions) {
        const row = old.rows.get(b.id);
        if (row && row.source === b.expression) retained.set(b.id, row);
      }
      return retained.size === old.rows.size ? old : { ...old, rows: retained };
    });
    setBranches(open => {
      if (!open.size) return open;
      const keep: Branches = new Map();
      for (const b of definitions) {
        const key = `${b.id}:${b.expression}`;
        const paths = open.get(key);
        if (paths) keep.set(key, paths);
      }
      return keep.size === open.size ? open : keep;
    });
  }, [definitions]);
  useLayoutEffect(() => { setBranches(collapsed); setSnapshot(undefined); }, [scope]);

  const load = useMemo(() => {
    if (!visible || !scope || !definitions.length) return null;
    return async () => {
      const pass = createExpressionPass(context);
      const rows = await Promise.all(definitions.map(async b => {
        const source = b.expression ?? '';
        const watch = await inspect(source, pass, branches.get(`${b.id}:${source}`));
        return [b.id, watch] as const;
      }));
      return { scope, rows: new Map(rows) };
    };
    // A pause or newly available layout can change the answer without changing the request.
  }, [visible, scope, context, definitions, branches, pauseId, symbolsKey, typesVersion]);
  const refresh = useCoalescedRefresh(load, next => {
    for (const [id, row] of next.rows) {
      const old = snapshot?.scope === next.scope && snapshot.rows.get(id);
      row.changed = !!old && old.source === row.source && !!old.value && !!row.value && old.value.text !== row.value.text;
    }
    setSnapshot(next);
  });
  useLiveRefresh(load ? sessionId : undefined, isLive, refresh);

  const toggle = useCallback((key: string, path?: string) => {
    setBranches(open => {
      const next = new Map(open);
      if (path === undefined && open.has(key)) next.delete(key);
      else {
        const paths = new Set(open.get(key));
        if (path && !paths.delete(path)) paths.add(path);
        next.set(key, paths);
      }
      return next;
    });
  }, []);
  return { rows: scope && snapshot?.scope === scope ? snapshot.rows : undefined, branches, toggle };
}

export interface ExpressionWatches {
  rows?: ReadonlyMap<string, Watch>;
  branches: Branches;
  toggle: (key: string, path?: string) => void;
}
