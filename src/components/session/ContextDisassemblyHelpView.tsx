import { useSessionContext } from '@/contexts/SessionContext';
import { DisassemblyHelpView } from '@/components/DisassemblyHelpView';

export function ContextDisassemblyHelpView() {
  const { helpTarget, graphScope, session } = useSessionContext();
  return <DisassemblyHelpView key={graphScope} target={helpTarget} defaultArch={session?.arch} />;
}
