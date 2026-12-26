/* Present the tile-clock model through the same inspection and playback controls as Cube_Core. */
(() => {
  "use strict";
  const validColumns = (panel, x) => Math.max(0, Math.min(4, panel.width - 4*x));
  function study(config) {
    if (config.tileRow !== 4 || config.tileColumn !== 4) throw new Error("类Gemmini WS 使用 4×4 组合 tile。");
    const sim = GemminiWS.simulate({
      rows: 4 * config.meshRow,
      cols: 4 * config.meshColumn,
      L: config.L,
      tasks: config.tasks,
    });
    const { R, X, L, cycles, tasks, panels } = sim;
    const keys = [
      "validMACs",
      "treeIssues",
      "results",
      "completes",
      "weightWrites",
      "activationArrivals",
      "submitted",
      "north",
    ];
    const changes = Object.fromEntries(keys.map((key) => [key, new Int32Array(cycles + 1)]));
    function interval(key, start, length, value) {
      if (start >= cycles || !value) return;
      changes[key][start] += value;
      changes[key][Math.min(start + length, cycles)] -= value;
    }
    for (const p of panels) {
      const { M, K, segments } = tasks[p.task];
      for (let x = 0; x < X; x++) {
        const columns = validColumns(p, x);
        if (columns) {
          const arrival = p.start + sim.bottomLatency(x);
          interval("submitted", arrival, M, columns);
          if (p.q + 1 === segments) interval("completes", arrival, M, columns);
        }
        interval("north", p.start + x - (R - 1), R, 1);
        interval("weightWrites", p.start + x, 1, R);
        for (let y = 0; y < R; y++) {
          const lanes = Math.max(0, Math.min(4, K - p.k - 4 * y));
          const issue = p.start + x + y * L;
          interval("activationArrivals", issue, M, 1);
          interval("validMACs", issue, M, lanes * columns);
          if (lanes && columns) {
            interval("treeIssues", issue, M, columns);
            interval("results", issue + L, M, columns);
          }
        }
      }
    }
    const totals = { peakValidMACs: 0 },
      running = {};
    for (const key of keys) totals[key] = running[key] = 0;
    const frames = Array.from({ length: cycles }, (_, tick) => {
      for (const key of keys) {
        running[key] += changes[key][tick];
        totals[key] += running[key];
      }
      totals.peakValidMACs = Math.max(totals.peakValidMACs, running.validMACs);
      return { counts: { ...running } };
    });
    const work = tasks.reduce((sum, t) => sum + t.M * t.N * t.K, 0);
    if (
      totals.validMACs !== work ||
      totals.submitted !== tasks.reduce((sum, t) => sum + t.M * t.N * t.segments, 0) ||
      totals.completes !== tasks.reduce((sum, t) => sum + t.M * t.N, 0) ||
      totals.treeIssues !== totals.results
    )
      throw new Error("逐拍有效 MAC 或结果计数不一致。");
    function issueAt(t, y, x) {
      const token = sim.rowAt(t - x - y * L);
      return token && { ...token.panel, m: token.m };
    }
    function localAt(t, y, x) {
      const { issue, result, packet } = sim.tileAt(t, y, x);
      const resultWidth = result ? validColumns(result.panel, x) : 0;
      const local = issue && {
        ...issue.panel,
        m: issue.m,
        width: validColumns(issue.panel, x),
      };
      return {
        activation: local,
        // The upper tile returns its Pout on this tile's issue edge. Row zero starts at zero.
        pin: y > 0 ? local : null,
        issue: local,
        weight: packet?.local ? packet.panel : null,
        transit: packet && !packet.local ? packet : null,
        returned: resultWidth ? { ...result.panel, m: result.m } : null,
        resultWidth,
        submission: y === R - 1 ? sim.response(t, x) : null,
      };
    }
    function historyFor(taskId, m, n) {
      const task = tasks[taskId],
        block = Math.floor(n / sim.cols);
      return Array.from({ length: task.segments }, (_, q) => {
        const p = panels[task.firstPanel + q * task.blocks + block],
          r = p.rows[m],
          i = n - p.n;
        return {
          tick: p.start + m + sim.bottomLatency(Math.floor(i / 4)),
          partial: r.sums[i],
          total: r.totals[i],
          complete: q + 1 === task.segments,
        };
      });
    }
    return Object.assign(sim, {
      meshRow: R,
      meshColumn: X,
      tileRow: 4,
      tileColumn: 4,
      frames,
      totals,
      issueAt,
      localAt,
      historyFor,
      results: tasks.map((t) => t.C),
      model: "gemmini",
    });
  }

  function renderProbe(sim, t, y, x, openKeys) {
    const v = sim.probe(t, y, x);
    const root = document.getElementById("probe");
    const el = (tag, cls, text) => {
      const node = document.createElement(tag);
      node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const vec = (a) => "[" + a.join(", ") + "]";
    const panel = (p) => "G" + (p.task + 1) + " · b" + p.b + " q" + p.q;
    function details(key, title, values) {
      const d = el("details", "numbers"),
        body = el("div", "");
      d.append(el("summary", "", title), body);
      values.forEach((r, i) => body.append(el("p", "", i + "　" + vec(r))));
      d.open = openKeys.has(key);
      d.ontoggle = () => {
        if (d.isConnected) {
          if (d.open) openKeys.add(key);
          else openKeys.delete(key);
        }
      };
      return d;
    }
    const pages = el("div", "pages");
    for (let i = 0; i < 2; i++) {
      const p = v.pages[i],
        box = el("div", "page-slot page-" + i);
      box.append(el("strong", "", "W" + i), el("span", "", p ? panel(p) : "空页"));
      if (p) box.append(details("page" + i, "页内容", sim.block(p, y, x)));
      pages.append(box);
    }
    root.replaceChildren(pages);
    function row(name, ...content) {
      const box = el("div", "probe-row"),
        body = el("div", "probe-content");
      box.append(el("h3", "", name), body);
      for (const c of content) if (c != null) body.append(typeof c === "string" ? el("p", "", c) : c);
      if (!body.childNodes.length) body.append(el("span", "muted", "—"));
      root.append(box);
    }
    const packet = v.packet,
      issue = v.issue,
      result = v.result;
    const returnedColumns = result ? validColumns(result.panel, x) : 0;
    row(
      "装权 B",
      packet &&
        (packet.local ? "本地写入 W" + packet.panel.page + " · " : "向下转发至行 " + packet.dest + " · ") +
          panel(packet.panel),
      packet && details("incoming", "本拍 4×4 B 块", v.incoming),
    );
    row("接收 A", issue && "m=" + issue.m + " · " + vec(v.inputs.a));
    row(
      "tile 发射",
      issue &&
        panel(issue.panel) +
          " · " +
          (v.bypass ? "本拍新写直通 W" : "驻留页读取 W") +
          issue.panel.page +
          " · t=" +
          (t + sim.L) +
          " 返回",
      issue && "Pin = " + vec(v.inputs.pin),
      issue && details("active", "本拍实际乘数 B", v.inputs.w),
    );
    row(
      "本地返回",
      returnedColumns ? panel(result.panel) + " · m=" + result.m + " · Pout（有效列）= " +
        vec(v.returning.out.slice(0, returnedColumns)) : result ? "N 尾块无有效列。" : null,
    );
    const r = y === sim.R - 1 ? sim.response(t, x) : null;
    row(
      "提交阵列外",
      r &&
        panel(r.panel) + " · m=" + r.m + "，列 " + r.n + "～" + (r.n + r.sums.length - 1) +
        " · 提交 " + r.sums.length + " 个部分和，完成 " + (r.complete ? r.sums.length : 0) + " 个 C",
      r && details("submission", "本段与累计（两行）", [r.sums, r.totals]),
      y < sim.R - 1 && returnedColumns ? "本地 Pout 传给同列下一行 tile。" : null,
    );
  }
  globalThis.GemminiLab = Object.freeze({ study, renderProbe });
})();
