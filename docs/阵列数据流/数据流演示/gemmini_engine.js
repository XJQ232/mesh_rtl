/* Full-port 4×4 WS tiles. Time is counted from the first north-port injection. */
(() => {
  "use strict";
  function size(matrix, name) {
    if (
      !Array.isArray(matrix) ||
      !matrix.length ||
      matrix.length > 128 ||
      !Array.isArray(matrix[0]) ||
      !matrix[0].length ||
      matrix[0].length > 128 ||
      !matrix.every(
        (row) =>
          Array.isArray(row) &&
          row.length === matrix[0].length &&
          row.every((v) => Number.isFinite(v) && Math.abs(v) <= 16 && Number.isInteger(v * 4)),
      )
    ) {
      throw new RangeError(name + " 须为 1～128 行、列的矩阵，元素为 −16～16 的 0.25 倍数。");
    }
    return [matrix.length, matrix[0].length];
  }

  function simulate({ rows, cols, L, A, B, tasks: inputs = [{ A, B }] }) {
    for (const side of [rows, cols]) {
      if (!Number.isInteger(side) || side < 4 || side > 256 || side % 4) {
        throw new RangeError("物理 PE 行列须是 4 至 256 的 4 的倍数。");
      }
    }
    if (!Number.isInteger(L) || L < 2 || L > 8) throw new RangeError("L 须在 2～8 拍内。");
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 3)
      throw new RangeError("请选择 1～3 个 GEMM 任务。");
    const tasks = inputs.map(({ A, B }, id) => {
      const [M, K] = size(A, "A"),
        [kb, N] = size(B, "B");
      if (K !== kb) throw new RangeError("A 的列数须等于 B 的行数。");
      return {
        id,
        A,
        B,
        M,
        N,
        K,
        blocks: Math.ceil(N / cols),
        segments: Math.ceil(K / rows),
        C: Array.from({ length: M }, () => Array(N).fill(0)),
      };
    });
    const R = rows / 4,
      X = cols / 4,
      panels = [];
    const bottomLatency = (x) => R * L + x;
    let cycles = 0;
    // Keep independent row/column axes. Dispatch a new page as soon as its
    // inputs and its previous owner's last bottom-tile read allow it.
    for (const task of tasks) {
      const { M, N, K, C } = task;
      task.firstPanel = panels.length;
      for (let k = 0; k < K; k += rows) {
        for (let n = 0; n < N; n += cols) {
          const id = panels.length;
          const previous = panels[id - 1],
            old = panels[id - 2];
          const inputsReady = previous ? previous.start + tasks[previous.task].M : R - 1;
          const northReady = previous ? previous.start + R : R - 1;
          const pageReady = old ? old.start + tasks[old.task].M + (R - 1) * L : R - 1;
          const start = Math.max(inputsReady, northReady, pageReady);
          const wait = start - inputsReady,
            blockedBy = [];
          if (wait && start === northReady) blockedBy.push("north");
          if (wait && start === pageReady) blockedBy.push("page");
          const panel = {
            id,
            task: task.id,
            k,
            n,
            start,
            F: start,
            wait,
            blockedBy,
            b: n / cols,
            q: k / rows,
            page: id % 2,
            width: Math.min(cols, N - n),
            rows: [],
          };
          panels.push(panel);
          cycles = Math.max(cycles, start + M + bottomLatency(Math.ceil(panel.width / 4) - 1));
          for (let m = 0; m < M; m++) {
            const sums = [],
              totals = [];
            for (let j = n; j < Math.min(N, n + cols); j++) {
              const value = prefix(panel, m, j, R);
              C[m][j] += value;
              sums.push(value);
              totals.push(C[m][j]);
            }
            panel.rows.push({ m, n, sums, totals });
          }
        }
      }
    }
    function prefix(p, m, n, stages) {
      const { A, B, K } = tasks[p.task];
      let sum = 0;
      for (let y = 0; y < stages; y++) {
        let dot = 0;
        for (let i = p.k + 4 * y; i < Math.min(K, p.k + 4 * y + 4); i++) dot += A[m][i] * B[i][n];
        sum += dot;
      }
      return sum;
    }
    for (const { M, N, A, B, C } of tasks)
      for (let m = 0; m < M; m++)
        for (let n = 0; n < N; n++) {
          const reference = A[m].reduce((sum, a, k) => sum + a * B[k][n], 0);
          if (reference !== C[m][n]) throw new Error("tile 归约与独立 GEMM 不一致。");
        }
    function lastAt(t) {
      let lo = 0,
        hi = panels.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (panels[mid].start <= t) lo = mid + 1;
        else hi = mid;
      }
      return lo - 1;
    }
    function rowAt(t) {
      const panel = panels[lastAt(t)];
      if (!panel || t - panel.start >= tasks[panel.task].M) return null;
      return { panel, m: t - panel.start };
    }
    function packetAt(t, y, x) {
      const panel = panels[lastAt(t - x - 1) + 1];
      if (!panel) return null;
      const dest = y + panel.start + x - t;
      if (dest >= R) return null;
      return { panel, dest, local: dest === y };
    }
    function tileAt(t, y, x) {
      const local = t - x - y * L;
      return { packet: packetAt(t, y, x), issue: rowAt(local), result: rowAt(local - L) };
    }
    function block(p, y, x) {
      const B = tasks[p.task].B;
      return Array.from({ length: 4 }, (_, i) =>
        Array.from({ length: 4 }, (_, j) => B[p.k + 4 * y + i]?.[p.n + 4 * x + j] ?? 0),
      );
    }
    function operands(token, y, x) {
      if (!token) return null;
      const { panel, m } = token;
      const { A, N } = tasks[panel.task];
      const a = Array.from({ length: 4 }, (_, i) => A[m][panel.k + 4 * y + i] ?? 0);
      const w = block(panel, y, x);
      const pin = w[0].map((_, j) =>
        panel.n + 4 * x + j < N ? prefix(panel, m, panel.n + 4 * x + j, y) : 0,
      );
      const out = pin.map((v, j) => v + a.reduce((s, val, i) => s + val * w[i][j], 0));
      return { a, w, pin, out };
    }
    function probe(t, y, x) {
      const { packet, issue, result } = tileAt(t, y, x);
      const latest = lastAt(t - x);
      const pages = [0, 1].map((bank) => {
        const id = latest % 2 === bank ? latest : latest - 1;
        return id >= 0 ? panels[id] : null;
      });
      if (issue && pages[issue.panel.id % 2]?.id !== issue.panel.id) throw new Error("读页已被覆盖");
      return {
        packet,
        issue,
        result,
        pages,
        inputs: operands(issue, y, x),
        returning: operands(result, y, x),
        incoming: packet ? block(packet.panel, packet.dest, x) : null,
        bypass: !!(issue && packet?.local && packet.panel.id === issue.panel.id),
      };
    }
    function response(t, x) {
      const token = rowAt(t - bottomLatency(x));
      if (!token || 4 * x >= token.panel.width) return null;
      const {panel, m} = token;
      const row = panel.rows[m];
      return {panel, m, n: panel.n + 4 * x, complete: panel.q + 1 === tasks[panel.task].segments,
        sums: row.sums.slice(4*x, 4*x+4), totals: row.totals.slice(4*x, 4*x+4)};
    }
    function columnSchedule() {
      return panels.flatMap(p => Array.from({length: Math.ceil(p.width / 4)}, (_, x) => ({
        task: p.task, q: p.q, b: p.b, x, n0: p.n + 4*x, width: Math.min(4, p.width - 4*x),
        firstTick: p.start + bottomLatency(x), rows: tasks[p.task].M, complete: p.q + 1 === tasks[p.task].segments
      })));
    }
    return {
      R,
      X,
      M: tasks[0].M,
      N: tasks[0].N,
      K: tasks[0].K,
      tasks,
      L,
      rows,
      cols,
      bottomLatency,
      panels,
      C: tasks[0].C,
      block,
      rowAt,
      packetAt,
      tileAt,
      probe,
      response,
      columnSchedule,
      cycles,
    };
  }
  globalThis.GemminiWS = Object.freeze({ simulate });
})();
