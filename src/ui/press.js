// Keeps mouse clicks honest on a page that redraws itself: a click acts on what was under the pointer when it was pressed.

const QUIET = 700; // ms in which a button that slid under a resting pointer does not react
const STILL = 6;   // px of movement that still count as resting

/** `spot(x, y)` names what is at a point; `now` is a clock. Both are passed in, so this can be tested without a browser. */
export function createPress({ spot, now, later = (f) => setTimeout(f, 0) }) {
  let point = null;
  let down = false;
  let waiting = [];
  let shift = null; // { at, x, y } of the last time something else appeared under the pointer

  return {
    get point() { return point; },
    get down() { return down; },
    move(x, y) {
      point = { x, y };
      if (shift && Math.hypot(x - shift.x, y - shift.y) > STILL) shift = null;
    },
    leave() { point = null; shift = null; },
    /** Returns false when the user cannot have meant the thing that is now under the pointer. */
    press(x, y) {
      this.move(x, y);
      down = true;
      return !shift || now() - shift.at >= QUIET;
    },
    release() {
      down = false;
      // The browser sends "click" right after the release; whoever waits must come after it.
      later(() => { if (down) return; const list = waiting; waiting = []; for (const go of list) go(); });
    },
    /** Resolves at once, or when the mouse button is up and its click was delivered. */
    released() { return down ? new Promise((resolve) => { waiting.push(resolve); }) : Promise.resolve(); },
    /** Runs a redraw and remembers whether it put something else under the pointer. */
    watch(redraw) {
      const before = point && spot(point.x, point.y);
      redraw();
      if (point && spot(point.x, point.y) !== before) shift = { at: now(), ...point };
    },
  };
}
