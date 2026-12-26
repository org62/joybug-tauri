import { useSessionContext } from '@/contexts/SessionContext';
import { BreakpointsView } from '@/components/BreakpointsView';
import { canEditManagedBreakpointBindings } from '@/lib/sessionHelpers';
import { useLiveExpressionContext } from '@/hooks/useLiveExpressionContext';

export function ContextBreakpointsView() {
  const sessionData = useSessionContext();
  const expressionContext = useLiveExpressionContext();

  const {
    breakpoints,
    toggleBreakpoint,
    addBreakpoints,
    addModuleBreakpoint,
    removeBreakpoint,
    removeBreakpoints,
    enableBreakpoint,
    enableBreakpointGroup,
    updateBreakpoint,
  } = sessionData.breakpointState;

  return (
    <BreakpointsView
      breakpoints={breakpoints}
      onToggleBreakpoint={sessionData.session?.linux_guest ? undefined : toggleBreakpoint}
      onAddBreakpoints={sessionData.session?.linux_guest ? undefined : addBreakpoints}
      onAddModuleBreakpoint={sessionData.session ? addModuleBreakpoint : undefined}
      canEditBindings={!sessionData.session?.linux_guest || canEditManagedBreakpointBindings(sessionData.session.status)}
      onRetryModuleBreakpoint={sessionData.canUseMemoryOps && !sessionData.session?.non_invasive
        ? (id) => enableBreakpoint(id, true) : undefined}
      onRemoveBreakpoint={removeBreakpoint}
      onRemoveBreakpoints={removeBreakpoints}
      onEnableBreakpoint={enableBreakpoint}
      onEnableBreakpointGroup={enableBreakpointGroup}
      onUpdateBreakpoint={updateBreakpoint}
      onNavigateToDisassembly={sessionData.onNavigateToDisassembly}
      expressionContext={expressionContext}
      canUseMemoryOps={sessionData.canUseMemoryOps}
    />
  );
}
