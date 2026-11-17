'use strict';

class Thresholds {
  constructor() {
    this.states = new Map();
  }

  observe(args, value, now) {
    const key = JSON.stringify([args.metric, args.direction, args.threshold]);
    const threshold = Number(args.threshold);
    const above = args.direction === 'above';
    const crosses = above ? value > threshold : value < threshold;
    const rearm = above ? value <= threshold - 1 : value >= threshold + 1;
    let state = this.states.get(key);
    if (!state) {
      state = {
        armed: !crosses, value, count: 0, last: -Infinity,
      };
      this.states.set(key, state);
      return null;
    }
    const previous = state.value;
    state.value = value;
    if (state.armed && crosses) {
      state.armed = false;
      state.count = 0;
      if (now - state.last < 600000) return null;
      state.last = now;
      return { previous, value };
    }
    state.count = rearm ? state.count + 1 : 0;
    if (state.count >= 2) state.armed = true;
    return null;
  }
}

module.exports = Thresholds;
