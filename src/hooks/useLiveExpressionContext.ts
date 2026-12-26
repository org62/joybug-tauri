import { useMemo } from "react";
import { useSessionContext } from "@/contexts/SessionContext";
import type { ExpressionContext } from "@/lib/addressExpression";
import { contextToRegisters, pointerSizeOf } from "@/lib/sessionHelpers";
import { useSymbolResolver } from "./useSymbolResolver";
import { useTypes } from "./useTypes";

/** No cached bytes here: a submit or inspector refresh owns its own pass. */
export function useLiveExpressionContext(): ExpressionContext {
  const { session, graphScope } = useSessionContext();
  const context = session?.current_event?.context;
  const registers = useMemo(() => contextToRegisters(context), [context]);
  const resolveSymbol = useSymbolResolver();
  const pointerSize = pointerSizeOf(session);
  const types = useTypes(session?.id, session?.run_id);
  const scope = graphScope && session ? `${graphScope}:${session.run_id}` : undefined;
  return useMemo(
    () => ({ registers, resolveSymbol, types, pointerSize, scope }),
    [registers, resolveSymbol, types, pointerSize, scope],
  );
}
