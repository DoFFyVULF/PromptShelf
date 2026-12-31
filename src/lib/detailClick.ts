import type { MouseEvent as ReactMouseEvent } from "react";

/**
 * True for a plain middle-click on a card tile: select mode stays click-only
 * and buttons layered inside the tile (pin chip, etc.) keep their own action.
 */
export function isDetailMiddleClick(
  e: ReactMouseEvent,
  selectMode: boolean,
): boolean {
  if (e.button !== 1 || selectMode) return false;
  const target = e.target;
  return !(target instanceof Element && target.closest("button"));
}
