"use strict";

// One independent, dense command. These are the closed forms of the page engines'
// panel recurrences for a constant M. No operands, panels or per-cycle trace.
globalThis.WorkloadModel = (() => {
  function cycles(flow, {meshRow: R, meshColumn: X, tileRow: D, tileColumn: J, L}, {M, N, K}) {
    const blocks = Math.ceil(N / (X * J));
    const lastX = Math.floor(((N - 1) % (X * J)) / J);
    if (flow === "gemmini") {
      const panels = blocks * Math.ceil(K / (R * D));
      const gap = Math.max(M, R);
      const pairGap = Math.max(2 * gap, M + (R - 1) * L);
      const start = p => R - 1 + Math.floor(p / 2) * pairGap + (p % 2) * gap;
      let last = start(panels - 1) + lastX;
      // A full N block can finish later than the following narrow tail.
      if (blocks > 1) last = Math.max(last, start(panels - 2) + X - 1);
      return last + M + R * L;
    }

    const waves = Math.ceil(M / R);
    const lastPanel = blocks * Math.ceil(K / D) - 1;
    const lead = flow === "legacy" ? 2 : 0;
    const gap = Math.max(waves, X);
    const pairGap = Math.max(2 * gap, waves + lead);
    const start = lead + Math.floor(lastPanel / 2) * pairGap + (lastPanel % 2) * gap;
    // The previous full M wave can outlast a partially occupied final wave.
    const rowTail = Math.max(waves - 1 + (M - 1) % R, waves > 1 ? waves - 2 + R - 1 : 0);
    // The previous panel starts at least X ticks earlier. Only the last panel
    // can determine the end, including forwarded A/B in masked tiles.
    return 1 + start + Math.max(rowTail + lastX + L,
      rowTail + X - 1 - lead / 2, R - 1 + X - 1 - lead);
  }

  function peakMACs({meshRow, meshColumn, tileRow, tileColumn}) {
    return meshRow * meshColumn * tileRow * tileColumn;
  }

  function estimate(flow, hardware, shape) {
    const ticks = cycles(flow, hardware, shape);
    const macs = shape.M * shape.N * shape.K;
    return {ticks, macsPerTick: macs / ticks, utilization: macs / (ticks * peakMACs(hardware))};
  }

  const tflops = (macsPerTick, ghz) => 2 * macsPerTick * ghz / 1000;
  const microseconds = (ticks, ghz) => ticks / ghz / 1000;
  return Object.freeze({peakMACs, estimate, tflops, microseconds});
})();
