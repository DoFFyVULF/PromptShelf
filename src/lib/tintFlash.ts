import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";

/**
 * A shelf tile flashes the group's colour when its tint *changes* — never on
 * mount and never when the virtual window remounts a tile during a scroll.
 * The counter is a remount key for the Motion wash, so a second change (a pin
 * moved between groups, then the group's Appearance edited) replays it.
 */
export function useTintFlash(tint: string): number {
  const reduced = useReducedMotion();
  const [flash, setFlash] = useState(0);
  const previous = useRef(tint);

  useEffect(() => {
    if (previous.current === tint) return;
    previous.current = tint;
    if (!reduced) setFlash((n) => n + 1);
  }, [tint, reduced]);

  return flash;
}
