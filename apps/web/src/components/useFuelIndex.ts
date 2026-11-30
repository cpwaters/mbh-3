import { useEffect, useMemo, useState } from 'react';
import type { FuelIndex } from '@mbh/domain';
import { getReader } from '../lib/reader';

// The median diesel prices behind the minimum load price, read once. null
// while loading, if the drain has not built them yet, or if the read fails:
// the form then shows no minimum, and the server is the one that checks.
export function useFuelIndex(enabled: boolean): FuelIndex | null {
  const reader = useMemo(getReader, []);
  const [index, setIndex] = useState<FuelIndex | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    reader
      .fuelIndex()
      .then((i) => {
        if (!cancelled) setIndex(i);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [reader, enabled]);
  return enabled ? index : null;
}
