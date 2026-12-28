"use strict";

window.FlowPerformance = (() => {
  const height = 456;
  const left = 54;
  const right = 24;
  const utilization = {top: 36, bottom: 112};
  const throughput = {top: 184, bottom: 260};
  const external = {top: 332, bottom: 408};
  const fmt = new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 2});
  const tiny = new Intl.NumberFormat("zh-CN", {maximumSignificantDigits: 2});

  function number(n) {
    return n > 0 && n < 0.01 ? tiny.format(n) : fmt.format(n);
  }
  function percent(part, capacity) {
    return number(100 * part / capacity) + "%";
  }
  function shape(tag, attrs, text) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function stat(label, value, note) {
    const item = document.createElement("div");
    const title = document.createElement("dt");
    const reading = document.createElement("dd");
    const detail = document.createElement("small");
    title.textContent = label;
    reading.textContent = value;
    detail.textContent = note;
    reading.append(detail);
    item.append(title, reading);
    return item;
  }

  function create(onSeek) {
    const plot = document.getElementById("perf-plot");
    const svg = document.getElementById("perf-svg");
    const clock = document.getElementById("perf-tick");
    const current = document.getElementById("perf-current");
    let sim, tick = 0, width = 0, trees = 0, macs = 0, cursor;
    let externalKey, externalPeak;
    const span = () => width - left - right;
    // Each frame occupies one whole interval. The tick label and cursor sit at its center.
    const x = (edge) => left + edge * span() / sim.cycles;

    function redraw() {
      width = plot.clientWidth;
      if (!sim || !width) return;
      svg.setAttribute("viewBox", '0 0 ' + width + ' ' + height);
      const staticLayer = shape("g", {});
      const labelsLayer = shape("g", {});
      const add = (tag, attrs, text) => staticLayer.append(shape(tag, attrs, text));
      const textAt = (x, y, text, cls, anchor = "start") =>
        labelsLayer.append(shape("text", {x, y, class: cls, "text-anchor": anchor}, text));
      const line = (x1, y1, x2, y2, cls) =>
        add("line", {x1, y1, x2, y2, class: cls});

      function scaleY(value, cap, track) {
        return track.bottom - (track.bottom - track.top) * value / cap;
      }
      function grid(track, cap, unit) {
        const middle = Math.floor(cap / 2);
        for (const v of new Set([0, middle, cap])) {
          const y = scaleY(v, cap, track);
          line(left, y, width-right, y, "perf-grid");
          textAt(left-7, y+4, fmt.format(v) + unit, "perf-axis", "end");
        }
      }
      function series(key, cap, track, cls, filled) {
        const y = (v) => scaleY(v, cap, track).toFixed(2);
        let previous = sim.frames[0].counts[key];
        let d = 'M' + left + ',' + y(previous);
        for (let t = 1; t < sim.cycles; t++) {
          const value = sim.frames[t].counts[key];
          if (value === previous) continue;
          d += ' H' + x(t).toFixed(2) + ' V' + y(value);
          previous = value;
        }
        d += ' H' + (width-right);
        if (filled) add("path", {d: d + ' V' + track.bottom + ' H' + left + ' Z', class:"perf-area"});
        add("path", {d, class: "perf-series " + cls});
      }

      function legend(x, y, label, style) {
        line(x, y-4, x+22, y-4, "perf-series " + style);
        textAt(x+28, y, label, "perf-axis-title");
      }
      textAt(0, 18, "1. 有效 MAC 利用率", "perf-axis-title");
      textAt(0, 143, "2. Tile 本地点积（个/拍）", "perf-axis-title");
      legend(0, 167, "发射", "perf-issue");
      legend(96, 167, "本地返回", "perf-result");
      textAt(0, 291, "3. 阵列外结果与最终 C（个/拍）", "perf-axis-title");
      legend(0, 315, "K 段部分和", "perf-external");
      legend(128, 315, "最终 C", "perf-complete");
      grid(utilization, 100, "%");
      grid(throughput, trees, "");
      grid(external, externalPeak, "");
      series("validMACs", macs, utilization, "perf-macs", true);
      series("treeIssues", trees, throughput, "perf-issue", false);
      series("results", trees, throughput, "perf-result", false);
      series(externalKey, externalPeak, external, "perf-external", false);
      series("completes", externalPeak, external, "perf-complete", false);

      const maxLabels = Math.max(2, Math.floor(span() / (sim.cycles < 100 ? 30 : 55)));
      const last = sim.cycles - 1;
      const step = Math.max(1, Math.ceil(last / (maxLabels-1)));
      const labels = [];
      for (let t = 0; t < last; t += step) {
        if (t === 0 || x(last)-x(t) >= 28) labels.push(t);
      }
      labels.push(last);
      for (const t of labels) {
        const center = x(t+0.5);
        line(center, external.bottom+1, center, external.bottom+5, "perf-grid");
        textAt(center, external.bottom+19, String(t), "perf-axis", "middle");
      }
      textAt(left + span()/2, height-3, "时钟拍 t", "perf-axis-title", "middle");
      cursor = shape("g", {class:"perf-cursor"});
      const bin = span() / sim.cycles;
      for (const track of [utilization, throughput, external]) {
        cursor.append(shape("rect", {x:-bin/2, y:track.top, width:bin, height:track.bottom-track.top}));
      }
      cursor.append(shape("line", {x1:0, x2:0, y1:utilization.top-3, y2:external.bottom+3}));
      svg.replaceChildren(staticLayer, cursor, labelsLayer);
      positionCursor();
    }

    function positionCursor() {
      if (cursor) cursor.setAttribute("transform", "translate(" + x(tick+0.5) + ",0)");
    }
    function setTick(t) {
      tick = t;
      const c = sim.frames[tick].counts;
      positionCursor();
      clock.textContent = "t = " + tick;
      const readout = "t=" + tick + "  ·  MAC 利用率 " + percent(c.validMACs, macs) +
        "（" + c.validMACs + "/" + macs + "）  ·  发射 " + c.treeIssues +
        " 个点积  ·  本地返回 " + c.results + " 个点积  ·  阵列外收到 " + c[externalKey] +
        " 个分段结果，最终完成 " + c.completes + " 个 C 元素";
      current.textContent = readout;
      plot.setAttribute("aria-valuenow", tick);
      plot.setAttribute("aria-valuetext", readout);
    }
    function setSimulation(next) {
      sim = next;
      tick = 0;
      trees = sim.meshRow * sim.meshColumn * sim.tileColumn;
      macs = trees * sim.tileRow;
      // Cube writes each returned dot directly to its external accumulator.
      // Each Gemmini bottom tile independently submits its valid output columns.
      externalKey = sim.model === "gemmini" ? "submitted" : "results";
      externalPeak = sim.frames.reduce((peak, frame) => Math.max(peak, frame.counts[externalKey]), 1);
      const t = sim.cycles, a = sim.totals;
      plot.setAttribute("aria-valuemax", t-1);
      document.getElementById("perf-period").textContent = sim.tasks.length + " 个 GEMM，共 " + t +
        " 拍（t=0 至 " + (t-1) + "）。平均值包含装权、流水填充和排空。";
      document.getElementById("perf-summary").replaceChildren(
        stat("平均 MAC 利用率", percent(a.validMACs, macs*t),
          (sim.model === "gemmini" ? "有效列点积发射率 " : "树发射率 ") + percent(a.treeIssues, trees*t) +  " · 已发射点积的 K 通道利用率 " + percent(a.validMACs, a.treeIssues * sim.tileRow)),
        stat("平均计算吞吐率", number(a.validMACs/t) + " MAC/拍",
          "实测峰值 " + fmt.format(a.peakValidMACs) + " · 理论峰值 " + fmt.format(macs) + " MAC/拍"),
        stat(sim.model === "gemmini" ? "本地点积返回率" : "分段点积返回率", number(a.results/t) + " 点积/拍",
          sim.model === "gemmini" ? "阵列外收到 " + fmt.format(a.submitted) + " 项 K 段结果" : "共返回 " + fmt.format(a.results) + " 个 K 段点积"),
        stat("最终输出吞吐率", number(a.completes/t) + " 元素/拍",
          "共完成 " + fmt.format(a.completes) + " 个 C 元素")
      );
      redraw();
    }

    plot.addEventListener("click", (event) => {
      const offset = event.clientX - plot.getBoundingClientRect().left;
      const t = Math.floor((offset-left) / span() * sim.cycles);
      plot.focus({preventScroll:true});
      onSeek(Math.max(0, Math.min(sim.cycles-1, t)));
    });
    plot.addEventListener("keydown", (event) => {
      const next = {ArrowLeft: tick-1, ArrowRight: tick+1, Home: 0, End: sim.cycles-1};
      if (!Object.hasOwn(next, event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      onSeek(Math.max(0, Math.min(sim.cycles-1, next[event.key])));
    });
    new ResizeObserver(() => { if (plot.clientWidth !== width) redraw(); }).observe(plot);
    return {setSimulation, setTick};
  }
  return {create};
})();
