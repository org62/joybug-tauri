import { useSessionContext } from "@/contexts/SessionContext";
import { isTargetLive } from "@/lib/sessionHelpers";
import { useLiveExpressionContext } from "@/hooks/useLiveExpressionContext";
import { TypesView } from "@/components/TypesView";

export const ContextTypesView = () => {
  const sessionData = useSessionContext();
  const sessionId = sessionData?.session?.id;

  const expressionContext = useLiveExpressionContext();

  return (
    <TypesView
      sessionId={sessionId}
      isActive={sessionData.canUseMemoryOps}
      isLive={isTargetLive(sessionData.displayStatus)}
      expressionContext={expressionContext}
      runId={sessionData.canUseMemoryOps ? sessionData.session?.run_id : undefined}
      onNavigateToMemory={sessionData.onNavigateToMemory}
      focusTabId="types"
    />
  );
};
