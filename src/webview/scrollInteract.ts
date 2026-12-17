/**
 * Pure scroll-event classifier for the mode-switch interaction guard.
 *
 * Programmatic `scrollTop` / `scrollLeft` writes mark an expected position;
 * the matching DOM scroll event is then ignored. Any other position change is
 * a user-initiated scroll (scrollbar drag/track click, wheel, horizontal
 * scroll) and invalidates pending post-scan corrections.
 */
export interface ScrollPosition {
  readonly top: number;
  readonly left: number;
}

export interface ScrollObservation {
  readonly programmatic: boolean;
  readonly user: boolean;
}

export interface ScrollInteractTracker {
  /** Record the position written programmatically (both axes). */
  markProgrammatic(top: number, left: number): void;
  /** Classify an observed scroll event position; consumes the expectation. */
  observe(top: number, left: number): ScrollObservation;
  /** Last finite position observed. */
  readonly observed: ScrollPosition;
}

export function createScrollTracker(
  initialTop = 0,
  initialLeft = 0,
  epsilon = 0.5,
): ScrollInteractTracker {
  let expected: ScrollPosition | null = null;
  let observed: ScrollPosition = {
    top: Number.isFinite(initialTop) ? initialTop : 0,
    left: Number.isFinite(initialLeft) ? initialLeft : 0,
  };
  const finite = (v: number): boolean => typeof v === 'number' && Number.isFinite(v);
  return {
    markProgrammatic(top: number, left: number): void {
      if (!finite(top) || !finite(left)) return;
      expected = { top, left };
      // The DOM position is already (top, left) before the matching scroll
      // event fires. Keeping `observed` in sync means a user scroll arriving
      // in that window still differs from the programmatic write and is
      // classified as user-initiated instead of looking unchanged.
      observed = { top, left };
    },
    observe(top: number, left: number): ScrollObservation {
      const exp = expected;
      expected = null;
      if (!finite(top) || !finite(left)) return { programmatic: false, user: false };
      const programmatic =
        exp !== null &&
        Math.abs(top - exp.top) <= epsilon &&
        Math.abs(left - exp.left) <= epsilon;
      const changed =
        Math.abs(top - observed.top) > epsilon || Math.abs(left - observed.left) > epsilon;
      observed = { top, left };
      return { programmatic, user: !programmatic && changed };
    },
    get observed(): ScrollPosition {
      return observed;
    },
  };
}
