import { createContext, useContext, useMemo } from "react";
import { usePlatform, type PlatformFeatures } from "@/contexts/PlatformContext";

export interface SessionTarget {
  os: string;
  features: PlatformFeatures;
  managed: boolean;
}

export const SessionTargetContext = createContext<SessionTarget | null>(null);

/** Saved guest identity, not connection state, determines the session's platform. */
export function useSessionTarget(managed: boolean): SessionTarget {
  const host = usePlatform();
  return useMemo(() => managed ? {
    os: "linux", managed,
    features: { ...host.features, sandbox: false, etw: false, jit: false, peb_normalize: false, handles: true, minidump: true },
  } : { os: host.os, managed, features: host.features }, [managed, host]);
}

export function useTargetPlatform(): SessionTarget {
  const target = useContext(SessionTargetContext);
  if (!target) throw new Error("Session target missing");
  return target;
}
