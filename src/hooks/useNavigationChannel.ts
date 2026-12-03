import { useEffect, useRef, useSyncExternalStore } from 'react';
import { NavigationChannel } from '@/lib/navigationStore';

/**
 * Subscribe to a NavigationChannel and call onNavigate when a navigation is requested.
 *
 * Handles both:
 * - Already-mounted components: useSyncExternalStore triggers a re-render,
 *   then the effect consumes the pending address.
 * - Freshly mounted components (tab activation may remount): the mount effect
 *   checks for a pending address before any other initialization effects run.
 *
 * IMPORTANT: Call this hook BEFORE any initialization effect (e.g., "go to PC")
 * that could conflict with the pending navigation. React runs effects in
 * declaration order, so this hook's effect will consume the pending address
 * first, allowing the initialization effect to detect (via refs/state) that
 * navigation already happened.
 */
export function useNavigationChannel<T = string>(
  channel: NavigationChannel<T>,
  onNavigate: (payload: T) => void,
  /** On shared channels, claim only matching payloads (consumeIf) — without it
   *  the first subscriber to run would eat every payload. */
  match?: (payload: T) => boolean,
  /** Leave the payload pending until this consumer can act on it. */
  enabled = true,
) {
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;
  const matchRef = useRef(match);
  matchRef.current = match;

  // Re-render when a navigation is requested (batched with layout changes)
  const version = useSyncExternalStore(channel.subscribe, channel.getSnapshot);

  // Consume pending address on mount or when a new request arrives
  useEffect(() => {
    if (!enabled) return;
    const m = matchRef.current;
    const pending = m ? channel.consumeIf(m) : channel.consume();
    if (pending !== null) {
      onNavigateRef.current(pending);
    }
  }, [channel, version, enabled]);
}
