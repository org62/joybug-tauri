import { ChevronRight, OctagonPause } from "lucide-react";

/** The event site and register PC can differ after a software breakpoint. */
export function InstructionLocationMarker({ pc, stop }: { pc: boolean; stop: boolean }) {
  if (!pc && !stop) return null;
  const Icon = pc ? ChevronRight : OctagonPause;
  const label = pc ? (stop ? "Stop site and resume PC" : "Resume PC") : "Stop site";
  return <span title={label} className="inline-flex align-middle text-syn-state">
    <Icon role="img" aria-label={label} className="size-3.5" />
  </span>;
}
