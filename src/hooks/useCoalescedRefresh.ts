import { useCallback, useLayoutEffect, useRef } from 'react';

/** A new loader invalidates the previous result. Interval ticks during a slow
 * load request one more pass without starving publication of the current one. */
export function useCoalescedRefresh<T>(load: (() => Promise<T>) | null, publish: (value: T) => void) {
  const current = useRef<{ load: () => Promise<T> } | null>(null);
  const publishRef = useRef(publish);
  const running = useRef(false);
  const pending = useRef(false);
  useLayoutEffect(() => { publishRef.current = publish; });

  const refresh = useCallback(async () => {
    pending.current = true;
    if (running.current) return;
    running.current = true;
    try {
      while (pending.current && current.current) {
        pending.current = false;
        const pass = current.current;
        const result = await pass.load();
        if (current.current === pass) publishRef.current(result);
      }
    } finally {
      running.current = false;
    }
  }, []);

  useLayoutEffect(() => {
    current.current = load && { load };
    if (load) void refresh();
    return () => { current.current = null; };
  }, [load, refresh]);
  return refresh;
}
