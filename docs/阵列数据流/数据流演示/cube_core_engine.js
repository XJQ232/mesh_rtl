(function (root, factory) {
  "use strict";
  const engine = factory();
  if (typeof module === "object" && module.exports) module.exports = engine;
  else root.FlowEngine = engine;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  // Limits bound the live trace, not individual M/N/K values. The estimates
  // account separately for display cells, materialized data/events, and MACs.
  const limits = Object.freeze({
    maxTiles: 512,
    maxTrees: 4096,
    maxCycles: 12000,
    maxTileCycles: 1500000,
    maxTraceUnits: 900000,
    maxMACs: 4000000,
  });
  const histories = new WeakMap();
  const countKeys = ["north", "west", "weightWrites", "activationArrivals", "tileIssues",
    "treeIssues", "validMACs", "results", "completes"];
  const idle = { weight: null, activation: null, issue: null, outputs: Object.freeze([]) };

  function integer(value, name, minimum) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new RangeError(`${name} 必须是不小于 ${minimum} 的安全整数。`);
    }
    return value;
  }

  function sizeError(scope, max) {
    return new RangeError(`配置超过交互演示的${scope}上限（${max.toLocaleString("zh-CN")}）。请缩小矩阵、阵列或 L。`);
  }

  function checkBudget(usage, max, scope) {
    if (usage > BigInt(max)) throw sizeError(scope, max);
  }

  function check(condition, message) {
    if (!condition) throw new Error(`时序模型需满足的不变量未成立：${message}`);
  }

  function readShapes(input, blockColumns, tileRow) {
    if (!Array.isArray(input) || input.length < 1 || input.length > 3) {
      throw new RangeError("请输入 1～3 个 GEMM 任务。");
    }
    const tasks = [];
    for (let id = 0; id < input.length; id++) {
      const { A, B } = input[id] || {};
      const name = `任务 ${id + 1}`;
      if (!Array.isArray(A) || !A.length || !Array.isArray(A[0]) || !A[0].length ||
          !Array.isArray(B) || !B.length || !Array.isArray(B[0]) || !B[0].length) {
        throw new TypeError(`${name} 的 A 和 B 必须是非空二维矩阵。`);
      }
      const M = A.length;
      const K = A[0].length;
      const N = B[0].length;
      if (B.length !== K) throw new RangeError(`${name} 的 A 列数与 B 行数必须相等。`);
      tasks.push({ id, M, N, K, A, B, blocks: Math.ceil(N / blockColumns), segments: Math.ceil(K / tileRow),
        C: null, startTick: null, firstIssueTick: null, lastIssueTick: null, doneTick: null });
    }
    return tasks;
  }

  function copyMatrix(matrix, width, label) {
    return Array.from(matrix, (row, i) => {
      if (!Array.isArray(row) || row.length !== width) {
        throw new RangeError(`${label} 第 ${i + 1} 行必须恰有 ${width} 列。`);
      }
      return Array.from(row, (value, j) => {
        if (!Number.isSafeInteger(value)) {
          throw new TypeError(`${label}[${i}, ${j}] 必须是安全整数。`);
        }
        return value;
      });
    });
  }

  function guardTrace(tasks, meshRow, meshColumn, tileRow, tileColumn) {
    const mr = BigInt(meshRow), mc = BigInt(meshColumn);
    const tr = BigInt(tileRow), tc = BigInt(tileColumn);
    let units = 0n;
    let macs = 0n;
    for (const task of tasks) {
      const m = BigInt(task.M), k = BigInt(task.K), n = BigInt(task.N);
      const segments = BigInt(task.segments), panels = BigInt(task.blocks) * segments;
      const packets = panels * mc;
      const west = panels * m;
      const eastArrivals = west * mc;
      const dots = m * n * segments;
      // Matrix cells, panel metadata, full packets and all local writes,
      // activation vectors/arrivals, issue records, and scalar returns.
      units += m * k + k * n + m * n + panels + packets * (tr * tc + mr)
        + west * tr + 2n * eastArrivals + 3n * dots;
      macs += m * n * k;
    }
    checkBudget(units, limits.maxTraceUnits, "轨迹规模");
    checkBudget(macs, limits.maxMACs, "有效 MAC 数");
  }

  function plan(tasks, meshRow, meshColumn, tileRow, tileColumn, L, legacy) {
    const panels = [];
    let end = 0;
    for (const task of tasks) {
      const U = Math.ceil(task.M / meshRow);
      // A partly populated last wave can end earlier than a preceding full wave.
      const rowTail = Math.max(U - 1 + ((task.M - 1) % meshRow), U > 1 ? U - 2 + meshRow - 1 : 0);
      for (let b = 0; b < task.blocks; b++) {
        for (let q = 0; q < task.segments; q++) {
          const id = panels.length;
          const previous = panels[id - 1];
          const samePage = panels[id - 2];
          const lead = legacy ? 2 : 0;
          const stream = previous ? previous.F + previous.U : lead;
          const north = previous ? previous.p + meshColumn + lead : lead;
          const page = samePage ? samePage.F + samePage.U + lead : lead;
          const F = Math.max(stream, north, page);
          const p = F - lead;
          const wait = F - stream;
          const blockedBy = [];
          if (wait && north === F) blockedBy.push("north");
          if (wait && page === F) blockedBy.push("page");
          const k0 = q * tileRow;
          const n0 = b * meshColumn * tileColumn;
          const lastActiveColumn = Math.min(meshColumn - 1, Math.floor((task.N - 1 - n0) / tileColumn));
          const endIssueTick = F + rowTail + lastActiveColumn;
          panels.push({ id, task: task.id, b, q, page: id % 2, k0, n0, U, p, F, endIssueTick,
            wait, blockedBy, requirements: { stream, north, page } });
          if (task.startTick === null) task.startTick = p;
          end = Math.max(end, endIssueTick + L,
            F - Number(legacy) + rowTail + meshColumn - 1, // an A still traverses masked tile columns
            p + meshRow - 1 + meshColumn - 1); // B packets still traverse masked tile rows
          if (end >= limits.maxCycles) throw sizeError("拍数", limits.maxCycles);
        }
      }
    }
    checkBudget(BigInt(end + 1) * BigInt(meshRow * meshColumn), limits.maxTileCycles, "tile·拍数");
    return { panels, cycles: end + 1 };
  }

  function emptyCounts() {
    return Object.fromEntries(countKeys.map((key) => [key, 0]));
  }

  function location(panel, tick, y, x) {
    return { tick, panel: panel.id, task: panel.task, b: panel.b, q: panel.q, page: panel.page, y, x };
  }

  function simulate(configuration) {
    const input = configuration || {};
    const meshRow = integer(input.meshRow, "meshRow", 1);
    const meshColumn = integer(input.meshColumn, "meshColumn", 1);
    const tileRow = integer(input.tileRow, "tileRow", 1);
    const tileColumn = integer(input.tileColumn, "tileColumn", 1);
    const L = integer(input.L, "L", 0);
    const legacy = input.timing === "legacy";
    const grid = BigInt(meshRow) * BigInt(meshColumn);
    checkBudget(grid, limits.maxTiles, "tile 数");
    checkBudget(grid * BigInt(tileColumn), limits.maxTrees, "物理树数");
    if (L >= limits.maxCycles) throw sizeError("拍数", limits.maxCycles);
    const tileCount = Number(grid);
    const treeCount = tileCount * tileColumn;
    const tasks = readShapes(input.tasks, meshColumn * tileColumn, tileRow);
    guardTrace(tasks, meshRow, meshColumn, tileRow, tileColumn);
    const { panels, cycles } = plan(tasks, meshRow, meshColumn, tileRow, tileColumn, L, legacy);
    for (const task of tasks) {
      task.A = copyMatrix(task.A, task.K, `任务 ${task.id + 1} 的 A`);
      task.B = copyMatrix(task.B, task.N, `任务 ${task.id + 1} 的 B`);
    }

    // Only port injections are scheduled in advance. All interior transfers and
    // all tree operands come from actual local pages and forwarded inputs.
    const northAt = new Array(cycles);
    const westAt = new Array(cycles);
    for (const panel of panels) {
      for (let x = 0; x < meshColumn; x++) northAt[panel.p + x] = { panel, x };
      for (let m = 0; m < tasks[panel.task].M; m++) {
        const y = m % meshRow;
        const u = Math.floor(m / meshRow);
        const arrival = panel.F - Number(legacy) + y + u;
        (westAt[arrival] ??= []).push({ panel, m, y, u });
      }
    }

    const registers = Array.from({ length: tileCount }, () => ({ a: null, sendB: null, pages: [null, null] }));
    const history = Array.from({ length: tileCount }, () => [[], []]);
    const due = new Array(cycles);
    const accumulator = tasks.map(({ M, N }) => ({ value: new Array(M * N).fill(0n), seen: new Uint32Array(M * N) }));
    const frames = new Array(cycles);
    const aIn = new Array(tileCount);
    const bIn = new Array(tileCount);
    const totals = { ...emptyCounts(), peakTreeIssues: 0, peakValidMACs: 0, fullIssueTicks: 0 };

    for (let tick = 0; tick < cycles; tick++) {
      const frame = { tick, north: null, west: [], tiles: new Array(tileCount), outputs: [], counts: emptyCounts() };
      const { counts } = frame;
      frames[tick] = frame;
      aIn.fill(null);
      bIn.fill(null);

      function eventsFor(index) {
        return frame.tiles[index] ??= { weight: null, activation: null, issue: null, outputs: [] };
      }

      if (northAt[tick]) {
        const { panel, x } = northAt[tick];
        const task = tasks[panel.task];
        const n0 = panel.n0 + x * tileColumn;
        const vectors = Array.from({ length: tileColumn }, (_, j) =>
          Array.from({ length: tileRow }, (_, lane) => {
            const k = panel.k0 + lane;
            const n = n0 + j;
            return k < task.K && n < task.N ? task.B[k][n] : null;
          }));
        const north = { ...location(panel, tick, 0, x), k0: panel.k0, n0, vectors };
        frame.north = north;
        bIn[x] = north;
        counts.north++;
      }

      for (const { panel, y, m, u } of westAt[tick] || []) {
        const row = tasks[panel.task].A[m];
        const values = Array.from({ length: tileRow }, (_, lane) => row[panel.k0 + lane] ?? null);
        const a = { ...location(panel, tick, y, 0), m, u, k0: panel.k0, values };
        check(!aIn[y * meshColumn], "西口每个物理行每拍最多一条 A");
        aIn[y * meshColumn] = a;
        frame.west.push(a);
        counts.west++;
      }

      // Registered one-hop transfers arrive before this tile samples its inputs.
      for (let index = 0; index < tileCount; index++) {
        const { a, sendB } = registers[index];
        if (sendB && sendB.y + 1 < meshRow) {
          bIn[index + meshColumn] = { ...sendB, y: sendB.y + 1, tick };
        }
        if (a && a.x + 1 < meshColumn) aIn[index + 1] = { ...a, x: a.x + 1, tick };
      }
      // The archived schedule consumes the A register. Current Cube_Core
      // samples arrivals and can use the weight being written at this edge.
      const operands = legacy ? registers.map(reg => reg.a) : aIn;
      for (let index = 0; index < tileCount; index++) {
        const reg = registers[index];
        const weight = bIn[index];
        const a = aIn[index];
        if (weight) {
          const previous = reg.pages[weight.page];
          if (previous) {
            check(previous.remaining === 0 && previous.lastReadTick < tick, "重写须晚于本地旧页最后一次读");
          }
          reg.sendB = weight;
          const { M, N } = tasks[weight.task];
          const reads = weight.n0 < N && weight.y < M ? 1 + Math.floor((M - 1 - weight.y) / meshRow) : 0;
          reg.pages[weight.page] = { write: weight, remaining: reads, lastReadTick: -1 };
          history[index][weight.page].push(weight);
          eventsFor(index).weight = weight;
          counts.weightWrites++;
        } else {
          reg.sendB = null;
        }
        if (a) {
          const local = reg.pages[a.page];
          check(local && local.write.panel === a.panel && local.write.tick <= tick - Number(legacy), "收 A 时权重必须可用");
          eventsFor(index).activation = a;
          counts.activationArrivals++;
        }
        reg.a = a;
      }

      for (let index = 0; index < tileCount; index++) {
        const a = operands[index];
        if (!a) continue;
        const local = registers[index].pages[a.page];
        check(local && local.write.panel === a.panel && local.write.tick <= a.tick - Number(legacy), "采样当前面板权重");
        const w = local.write;
        const trees = [];
        // N-tail masking leaves a contiguous suffix of disabled trees.
        for (let j = 0; j < tileColumn && w.vectors[j][0] !== null; j++) trees.push({ j, n: w.n0 + j });
        if (!trees.length) continue;
        check(local.remaining > 0 && local.lastReadTick < tick, "读页次数及 II=1");
        local.remaining--;
        local.lastReadTick = tick;
        const panel = panels[a.panel];
        const issue = { ...location(panel, tick, a.y, a.x), m: a.m, u: a.u, a, w, trees, resultTick: tick + L };
        eventsFor(index).issue = issue;
        (due[issue.resultTick] ??= []).push(issue);
        const task = tasks[a.task];
        if (task.firstIssueTick === null) task.firstIssueTick = tick;
        task.lastIssueTick = tick;
        let validLanes = 0;
        while (validLanes < tileRow && a.values[validLanes] !== null) validLanes++;
        counts.tileIssues++;
        counts.treeIssues += trees.length;
        counts.validMACs += trees.length * validLanes;
      }

      // External accumulator accepts every tree output at its due edge. The
      // returned sum is never read by a tree or consulted by the issue scheduler.
      for (const issue of due[tick] || []) {
        const task = tasks[issue.task];
        const sums = accumulator[issue.task];
        const tileOutput = eventsFor(issue.y * meshColumn + issue.x).outputs;
        for (const { j, n } of issue.trees) {
          const a = issue.a.values;
          const w = issue.w.vectors[j];
          let partial = 0n;
          // The K mask is a suffix. Do not iterate, multiply, or emit any of
          // those absent lanes, even when the physical vector is much wider.
          let lane = 0;
          for (; lane < tileRow && a[lane] !== null; lane++) {
            check(w[lane] !== null, "同一有效输出树的 A/B K 掩码一致");
            partial += BigInt(a[lane]) * BigInt(w[lane]);
          }
          check(lane === tileRow || w[lane] === null, "同一有效输出树的 A/B K 掩码边界一致");
          const address = issue.m * task.N + n;
          check(sums.seen[address] === issue.q, "(任务,m,n) 的 K 段按顺序到达且各写入一次");
          const before = sums.value[address];
          const total = before + partial;
          sums.value[address] = total;
          const complete = ++sums.seen[address] === task.segments;
          const output = { ...location(panels[issue.panel], tick, issue.y, issue.x), m: issue.m, u: issue.u, n, j,
            issueTick: issue.tick, partial: partial.toString(), before: before.toString(), total: total.toString(), complete };
          tileOutput.push(output);
          frame.outputs.push(output);
          counts.results++;
          if (complete) {
            counts.completes++;
            task.doneTick = tick;
          }
        }
      }
      due[tick] = undefined;
      for (const key of countKeys) totals[key] += counts[key];
      totals.peakTreeIssues = Math.max(totals.peakTreeIssues, counts.treeIssues);
      totals.peakValidMACs = Math.max(totals.peakValidMACs, counts.validMACs);
      if (counts.treeIssues === treeCount) totals.fullIssueTicks++;
    }

    // Do not expose bigint in the public trace. Decimal strings stay exact in
    // the browser, are JSON-serializable, and are safe to round-trip to BigInt.
    for (const task of tasks) {
      const { value, seen } = accumulator[task.id];
      task.C = Array.from({ length: task.M }, (_, m) => Array.from({ length: task.N }, (_, n) => {
        const address = m * task.N + n;
        check(seen[address] === task.segments, "最终 C 的每个地址均接收全部 K 段");
        return value[address].toString();
      }));
    }
    check(totals.treeIssues === totals.results, "每次发射都必须完成排空");
    check(totals.validMACs === tasks.reduce((sum, { M, N, K }) => sum + M * N * K, 0), "有效 MAC 数等于各任务 M×N×K 之和");
    const result = { meshRow, meshColumn, tileRow, tileColumn, L, cycles, panels, frames, tasks,
      results: tasks.map(({ C }) => C), totals };
    histories.set(result, history);
    return result;
  }

  function atOrBefore(entries, tick) {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (entries[mid].tick <= tick) lo = mid + 1;
      else hi = mid;
    }
    return entries[lo - 1] ?? null;
  }

  // State after the edge, including pages that had no activity on this frame.
  function tileAt(result, tick, y, x) {
    if (!Number.isInteger(tick) || tick < 0 || tick >= result.cycles ||
        !Number.isInteger(y) || y < 0 || y >= result.meshRow ||
        !Number.isInteger(x) || x < 0 || x >= result.meshColumn) {
      throw new RangeError("拍号或 tile 坐标超出仿真范围。");
    }
    const index = y * result.meshColumn + x;
    const events = result.frames[tick].tiles[index] ?? idle;
    const history = histories.get(result)?.[index];
    const latest = history ? history.map((entries) => atOrBefore(entries, tick)) : [null, null];
    if (!history) {
      // A deserialized trace has the same public API, just no cached index.
      for (let past = tick; past >= 0 && !(latest[0] && latest[1]); past--) {
        const write = result.frames[past].tiles[index]?.weight;
        if (write && !latest[write.page]) latest[write.page] = write;
      }
    }
    const pages = latest.map((write) => {
      if (!write) return null;
      const panel = result.panels[write.panel];
      const { M, N } = result.tasks[write.task];
      const reads = write.n0 < N && y < M ? 1 + Math.floor((M - 1 - y) / result.meshRow) : 0;
      const firstReadTick = reads ? panel.F + y + x : null;
      const lastReadTick = reads ? firstReadTick + reads - 1 : null;
      const remainingReads = reads ? Math.max(0, lastReadTick - Math.max(firstReadTick - 1, tick)) : 0;
      const nextReadTick = remainingReads ? Math.max(firstReadTick, tick + 1) : null;
      return { page: write.page, write, firstReadTick, lastReadTick, nextReadTick, remainingReads };
    });
    return { ...events, pages };
  }

  return Object.freeze({ simulate, tileAt, limits });
});
