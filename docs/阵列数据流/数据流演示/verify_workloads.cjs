"use strict";

const assert = require("node:assert/strict");
const cube = require("./cube_core_engine.js");
require("./gemmini_engine.js");
require("./gemmini_view.js");
require("./workload_catalog.js");
require("./workload_model.js");

const hardware = (r, x, d, j, L) => ({meshRow: r, meshColumn: x, tileRow: d, tileColumn: j, L});
const defaults = hardware(4, 4, 4, 4, 4);
const ones = (rows, cols) => Array.from({length: rows}, () => Array(cols).fill(1));
let checked = 0;

function compare(flow, hw, M, N, K) {
  const expected = WorkloadModel.estimate(flow, hw, {M, N, K});
  const task = {A: ones(M, K), B: ones(K, N)};
  const config = {...hw, tasks: [task], timing: flow};
  const sim = flow === "gemmini" ? GemminiLab.study(config) : cube.simulate(config);
  assert.equal(expected.ticks, sim.cycles, JSON.stringify([flow, hw, M, N, K]));
  assert.equal(expected.macsPerTick, sim.totals.validMACs / sim.cycles);
  assert.equal(expected.utilization, sim.totals.validMACs / (sim.cycles * WorkloadModel.peakMACs(hw)));
  checked++;
}

for (const flow of ["cube", "legacy", "gemmini"]) {
  for (const hw of [defaults, hardware(3, 2, 4, 4, 3), hardware(1, 16, 4, 4, 2)]) {
    for (const [M, N, K] of [[1,1,1], [1,65,5], [4,3,1], [5,7,17], [9,19,18], [7,7,128]]) {
      compare(flow, hw, M, N, K);
    }
  }
  if (flow !== "gemmini") {
    compare(flow, hardware(4, 2, 3, 5, 0), 5, 11, 8);
    compare(flow, hardware(1, 1, 2, 2, 7), 1, 7, 8);
  }
}

assert.equal(LLMWorkloads.length, 40);
assert.equal(new Set(LLMWorkloads.map(w => w.id)).size, 40);
for (const w of LLMWorkloads) {
  for (const k of ["M", "N", "K", "instances"]) assert(Number.isSafeInteger(w[k]) && w[k] > 0);
  for (const flow of ["cube", "gemmini"]) {
    const result = WorkloadModel.estimate(flow, defaults, w);
    assert(Number.isSafeInteger(result.ticks) && result.ticks > 0);
    assert(result.utilization > 0 && result.utilization <= 1);
  }
}
assert.equal(WorkloadModel.peakMACs(defaults), 256);
assert.equal(WorkloadModel.tflops(256, 1), 0.512);
assert.equal(WorkloadModel.tflops(256, 0.5), 0.256);
assert.equal(WorkloadModel.microseconds(1000, 1), 1);
assert.equal(WorkloadModel.microseconds(1000, 0.5), 2);
console.log(`40 workload shapes checked; ${checked} shape estimates match the cycle engines.`);
