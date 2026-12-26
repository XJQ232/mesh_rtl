"use strict";

globalThis.WorkloadPanel = (() => {
  const integer = new Intl.NumberFormat("zh-CN");
  const decimal = new Intl.NumberFormat("zh-CN", {maximumSignificantDigits: 5});
  const phases = {
    prefill: "Prefill", decode: "Decode", chunked_prefill: "分块 Prefill",
    mixed: "混合批次", unspecified: "未指定"
  };

  function cell(row, text, secondary, tag = "td") {
    const node = document.createElement(tag);
    if (tag === "th") node.scope = "row";
    node.textContent = text;
    if (secondary) {
      const note = document.createElement("small");
      note.textContent = secondary;
      node.append(note);
    }
    row.append(node);
    return node;
  }

  function create(flow) {
    const byId = id => document.getElementById(id);
    const frequency = byId("workload-frequency");
    const phase = byId("workload-phase");
    const scroll = byId("workload-scroll");
    let peak = 0;
    let estimates = [];
    let visible = [];

    function updateFrequency() {
      const ghz = frequency.valueAsNumber;
      const valid = Number.isFinite(ghz) && ghz > 0;
      frequency.setAttribute("aria-invalid", String(!valid));
      byId("frequency-error").hidden = valid;
      byId("peak-tflops").textContent = valid ? decimal.format(WorkloadModel.tflops(peak, ghz)) : "—";
      for (const {ticks, macsPerTick, latency, effective} of visible) {
        latency.textContent = valid ? decimal.format(WorkloadModel.microseconds(ticks, ghz)) : "—";
        effective.textContent = valid ? decimal.format(WorkloadModel.tflops(macsPerTick, ghz)) : "—";
      }
    }

    function renderRows() {
      const body = document.createDocumentFragment();
      visible = [];
      for (const {workload: w, ticks, macsPerTick, utilization} of estimates) {
        if (phase.value !== "all" && w.phase !== phase.value) continue;
        const row = document.createElement("tr");
        row.dataset.id = w.id;
        const name = cell(row, w.model, w.id, "th");
        name.title = w.source + " · " + w.evidence;
        let phaseNote = phases[w.phase] || w.phase;
        if (w.attention) {
          phaseNote += w.phase === "decode" ? " · 因果（可见 KV）" : " · 因果掩码";
        }
        const op = cell(row, w.op, phaseNote);
        if (w.attention) op.title = w.attention;
        cell(row, [w.M, w.N, w.K].join("×"));
        cell(row, integer.format(ticks));
        const latency = cell(row, "");
        cell(row, decimal.format(macsPerTick));
        const percent = 100 * utilization;
        const rounded = decimal.format(percent);
        const util = cell(row, (percent < 100 && rounded === "100" ? ">99.999" : rounded) + "%");
        util.title = percent.toPrecision(12) + "%";
        util.className = "utilization";
        const bar = document.createElement("meter");
        bar.value = utilization;
        bar.setAttribute("aria-hidden", "true");
        util.append(bar);
        const effective = cell(row, "");
        cell(row, integer.format(w.instances), w.scope);
        visible.push({ticks, macsPerTick, latency, effective});
        body.append(row);
      }
      byId("workload-rows").replaceChildren(body);
      const endpoint = flow === "gemmini" ? "最后有效 C 完成" : "最后有效 C 完成且在途输入传完";
      byId("workload-context").textContent = visible.length + " / " + estimates.length +
        " 项 · 当前阵列从首次送 B 到" + endpoint + "。仅用矩阵尺寸估算。";
      updateFrequency();
    }

    frequency.addEventListener("input", updateFrequency);
    phase.addEventListener("change", () => {
      renderRows();
      scroll.scrollTop = 0;
    });

    function setConfiguration(hw, view) {
      peak = WorkloadModel.peakMACs(hw);
      byId("peak-pes").textContent = integer.format(peak);
      byId("peak-geometry").textContent = hw.meshRow + "×" + hw.meshColumn + " mesh · " +
        hw.tileRow + "×" + hw.tileColumn + " PE/tile";
      byId("peak-macs").textContent = integer.format(peak);
      estimates = LLMWorkloads.map(workload => ({workload, ...WorkloadModel.estimate(flow, hw, workload)}));
      if (Number.isFinite(view?.ghz) && view.ghz > 0) frequency.value = String(view.ghz);
      if (view?.phase === "all" || Object.hasOwn(phases, view?.phase)) phase.value = view.phase;
      renderRows();
      if (Number.isFinite(view?.scrollTop)) scroll.scrollTop = view.scrollTop;
      if (Number.isFinite(view?.scrollLeft)) scroll.scrollLeft = view.scrollLeft;
    }

    function state() {
      return {ghz: frequency.valueAsNumber, phase: phase.value, scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft};
    }
    return {setConfiguration, state};
  }
  return {create};
})();
