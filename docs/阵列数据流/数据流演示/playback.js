"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const gem = document.body.dataset.flow === "gemmini";
  const query = new URLSearchParams(location.search);
  const legacy = !gem && query.get("timing") === "legacy";
  const hardware = [
    ["meshRow", "mesh 行数（tile）"], ["meshColumn", "mesh 列数（tile）"],
    ["tileRow", gem ? "tile PE 行数（固定）" : "树内 K 路数"], ["tileColumn", gem ? "tile PE 列数（固定）" : "每 tile 树数"], ["L", gem ? "tile 计算延迟 / 拍" : "树延迟 / 拍"]
  ];
  const rowWindow = 5;
  const colWindow = 6;
  const openProbeDetails = new Set();
  const performanceChart = FlowPerformance.create((t) => navigate(t));
  const workloadPanel = WorkloadPanel.create(gem ? "gemmini" : legacy ? "legacy" : "cube");
  let config, sim, inspection, tick = 0, tileY = 0, tileX = 0;
  let timer = null, rowStart = 0, colStart = 0;

  function integerMatrix(rows, cols, seed) {
    return Array.from({length: rows}, (_, r) =>
      Array.from({length: cols}, (_, c) => ((r * 5 + c * 7 + r * c + seed) % 11) - 5));
  }
  function task(m, n, k, seed) {
    return {A: integerMatrix(m, k, seed), B: integerMatrix(k, n, seed + 4)};
  }
  function defaultTask(i) {
    return task(32, 32, 32, 1 + 5 * i);
  }
  function initialConfig(example) {
    if (example) {
      const {rows, cols, L, A, B} = example;
      return {meshRow: rows / 4, meshColumn: cols / 4, tileRow: 4, tileColumn: 4, L, tasks: [{A, B}]};
    }
    if (legacy) {
      return {meshRow: 2, meshColumn: 2, tileRow: 4, tileColumn: 2, L: 2, tasks: [task(8, 4, 4, 1), task(8, 4, 4, 6)]};
    }
    return {meshRow: 4, meshColumn: 4, tileRow: 4, tileColumn: 4, L: 4, tasks: [defaultTask(0), defaultTask(1)]};
  }

  function golden(A, B) {
    if(gem) return A.map(row=>B[0].map((_,n)=>row.reduce((v,a,k)=>v+a*B[k][n],0)));
    const C = A.map(() => Array(B[0].length).fill(0n));
    for (let m = 0; m < A.length; m++) {
      for (let n = 0; n < B[0].length; n++) {
        for (let k = 0; k < B.length; k++) {
          C[m][n] += BigInt(A[m][k]) * BigInt(B[k][n]);
        }
      }
    }
    return C.map((row) => row.map(String));
  }

  function el(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }
  function marker(text, style) { return el("span", "token " + style, text); }
  function vector(numbers) {
    const shown = numbers.slice(0, 32).map((v) => v === null ? "·" : v);
    if (numbers.length > shown.length) shown.push("… 共 " + numbers.length + " 路");
    return "[" + shown.join(", ") + "]";
  }
  function group(event) { return "G" + (event.task + 1) + " · b" + event.b + " q" + event.q; }
  function tileName(y, x) { return "tile(" + y + "," + x + ")"; }

  function apply(input, initialTick, view) {
    if(!gem) input.timing = legacy ? "legacy" : "cube";
    const nextSim = gem ? GemminiLab.study(input) : FlowEngine.simulate(input);
    const goldens = input.tasks.map(({A, B}) => golden(A, B));
    stop();
    config = input;
    sim = nextSim;
    tick = Math.max(0, Math.min(initialTick, sim.frames.length - 1));
    const tileAtPE = (coordinate, size, count) => Number.isSafeInteger(coordinate)
      ? Math.max(0, Math.min(count - 1, Math.floor(coordinate / size))) : 0;
    tileY = tileAtPE(view?.peRow, sim.tileRow, sim.meshRow);
    tileX = tileAtPE(view?.peColumn, sim.tileColumn, sim.meshColumn);
    rowStart = Math.floor(tileY / rowWindow) * rowWindow;
    colStart = Math.floor(tileX / colWindow) * colWindow;
    openProbeDetails.clear();
    inspection = FlowInspection.create(sim, goldens, (t, y, x) => navigate(t, y, x), view);
    performanceChart.setSimulation(sim);
    workloadPanel.setConfiguration(sim, view?.workloads);
    $("seek").max = sim.frames.length - 1;
    $("last-tick").textContent = "/ " + (sim.frames.length - 1);
    $("ruler").replaceChildren();
    const endTick = sim.frames.length - 1;
    for (const t of new Set(Array.from({length: 5}, (_, i) => Math.round(i * endTick / 4)))) {
      const label = el("span", "", t);
      label.style.left = (100 * t / Math.max(1,endTick)) + "%";
      $("ruler").append(label);
    }
    const jump = $("panel-jump");
    jump.replaceChildren(new Option("选择面板", ""));
    for (const panel of sim.panels) {
      const title = group(panel) + " · W" + panel.page + " · t=" + panel.F;
      jump.add(new Option(title, panel.id));
    }
    const matches = goldens.every((g, i) => g.every((row, m) =>
      row.every((value, n) => value === sim.tasks[i].C[m][n])));
    const cells = sim.tasks.reduce((count, t) => count + t.M * t.N, 0);
    const metrics = [
      ["物理阵列", sim.meshRow + "×" + sim.meshColumn + " tile · " + (sim.meshRow*sim.tileRow) + "×" + (sim.meshColumn*sim.tileColumn) + " PE"],
      [gem ? "组合 tile" : "每 tile 点积树", gem ? "4×4 PE · II=1" : sim.tileColumn + " 棵 × " + sim.tileRow + " 路"],
      [gem ? "tile 延迟 L" : "树延迟 L", sim.L + " 拍"], ["任务 M×N×K", sim.tasks.map(v=>[v.M,v.N,v.K].join("×")).join(" / ")],
      ["Golden 校验", matches ? cells + " / " + cells + " 一致" : "有差异"]
    ];
    $("metrics").replaceChildren(...metrics.map(([label, value], i) => {
      const box = el("div", "metric");
      box.append(el("span", "", label), el("strong", i === 4 && matches ? "pass" : "", value));
      return box;
    }));
    $("array-desc").textContent = gem ? "B 向南逐 tile 转发，同列同时写页。A 每拍向右一跳，部分和在 L 拍后向下接力。" : "北口每拍可向一列送一整包 B，各行西口可同时送入 A。";
    updateCompareLink();
    setupViewport();
    render();
  }

  function setupViewport() {
    const nav = $("mesh-navigation");
    nav.replaceChildren();
    for (const [label, size, step, isRow] of [
      ["物理行", sim.meshRow, rowWindow, true], ["物理列", sim.meshColumn, colWindow, false]
    ]) {
      if (size <= step) continue;
      const control = el("label", "", label + " ");
      const select = el("select");
      select.id = isRow ? "mesh-row-view" : "mesh-col-view";
      for (let i = 0; i < size; i += step) select.add(new Option(i + "–" + (Math.min(size, i + step) - 1), i));
      select.value = isRow ? rowStart : colStart;
      select.onchange = () => {
        const start = Number(select.value);
        navigate(tick, isRow ? start : tileY, isRow ? tileX : start);
      };
      control.append(select);
      nav.append(control);
    }
    nav.hidden = !nav.childElementCount;
  }

  function renderMesh(frame) {
    const rows = Math.min(rowWindow, sim.meshRow - rowStart);
    const cols = Math.min(colWindow, sim.meshColumn - colStart);
    const grid = $("mesh");
    grid.style.gridTemplateColumns = "minmax(44px, auto) repeat(" + cols + ", minmax(114px, 1fr))";
    const nodes = [el("span")];
    for (let x = colStart; x < colStart + cols; x++) {
      const packet = gem ? sim.packetAt(tick,0,x) : null;
      const north = gem ? packet?.panel : frame.north?.x === x ? frame.north : null;
      const active = !!north;
      const port = el("div", "port-north" + (active ? " live" : ""), "北口 · x" + x);
      port.append(el("small", "", active ? (packet ? "B → 行"+packet.dest+" · W" : "B → W") + north.page : "—"));
      nodes.push(port);
    }
    const westByY = new Map((frame.west || []).map((e) => [e.y, e]));
    for (let y = rowStart; y < rowStart + rows; y++) {
      const west = gem ? sim.rowAt(tick-y*sim.L) : westByY.get(y);
      const port = el("div", "port-west" + (west ? " live" : ""), "西口 y" + y);
      port.append(el("small", "", west ? "A[" + west.m + "]" : "—"));
      nodes.push(port);
      for (let x = colStart; x < colStart + cols; x++) {
        const local = gem ? sim.localAt(tick,y,x) : frame.tiles[y * sim.meshColumn + x];
        const issue = local?.issue;
        const selected = tileY === y && tileX === x;
        const button = el("button", "tile" + (selected ? " selected" : "") +
          (local?.activation ? " a-live" : "") + (local?.weight ? " b-live" : ""));
        button.type = "button";
        button.setAttribute("aria-pressed", selected);
        button.setAttribute("aria-label", "查看 " + tileName(y, x));
        button.onclick = () => navigate(tick, y, x, true);
        const title = el("span", "tile-top");
        title.append(el("strong", "", tileName(y, x)));
        if (issue) title.append(marker("读 W" + issue.page, "page-" + issue.page));
        const status = el("span", "tile-main", issue ? "G" + (issue.task + 1) + " · A[" + issue.m + "] · q" + issue.q : "本拍未发射");
        const events = el("span", "tile-events");
        if (local?.transit) events.append(marker("转 B↓" + local.transit.dest, "t-b"));
        if (local?.weight) events.append(marker("写 W" + local.weight.page, "t-b"));
        if (local?.activation) events.append(marker("收 A" + local.activation.m, "t-a"));
        if (issue) events.append(marker(gem ? "发射" : "发 " + issue.trees.length, "t-i"));
        if (local?.resultWidth) events.append(marker("出 P", "t-o"));
        if (local?.submission) {
          const count = local.submission.sums.length;
          events.append(marker("提交 " + count, "t-b"));
          if (local.submission.complete) events.append(marker("完成 C " + count, "t-o"));
        }
        if (local?.outputs?.length) events.append(marker("返 " + local.outputs.length, "t-o"));
        button.append(title, status, events);
        nodes.push(button);
      }
    }
    grid.replaceChildren(...nodes);
  }

  function renderProbe() {
    $("tile-title").textContent = tileName(tileY, tileX);
    if(gem) return GemminiLab.renderProbe(sim,tick,tileY,tileX,openProbeDetails);
    const at = FlowEngine.tileAt(sim, tick, tileY, tileX);
    const pages = el("div", "pages");
    for (let i = 0; i < 2; i++) {
      const page = at.pages[i];
      const box = el("div", "page-slot");
      box.append(marker("W" + i, "page-" + i), el("span", "", page ? " " + group(page.write) : " 空页"));
      if (page) box.append(numericDetails("页内容", "page-" + i, () => [
        "t=" + page.write.tick + " 写入，尚有 " + page.remainingReads + " 次发射读取",
        ...page.write.vectors.map((v,j) => "n=" + (page.write.n0+j) + "  " + vector(v))
      ]));
      pages.append(box);
    }
    const nodes = [pages];
    function row(title, lines) {
      const box = el("div", "probe-row"), body = el("div", "probe-content");
      if (lines.length) body.append(...lines);
      else body.append(el("span", "muted", "—"));
      box.append(el("h3", "", title), body);
      nodes.push(box);
    }
    function numericDetails(title, key, entries) {
      const details = el("details"), body = el("div", "numbers");
      details.append(el("summary", "", title), body);
      details.open = openProbeDetails.has(key);
      details.ontoggle = () => {
        if (!details.isConnected) return;
        if (details.open) openProbeDetails.add(key);
        else openProbeDetails.delete(key);
        if (details.open && !body.childElementCount) {
          for (const entry of entries()) body.append(el("p", "", entry));
        }
      };
      return details;
    }
    const w = at.weight, a = at.activation, issue = at.issue;
    row("装权 B", w ? [
      el("p", "", (tileY ? "由上邻复制" : "从北口装入") + " W" + w.page + " · " + group(w)),
      numericDetails("查看 B 列向量", "incoming-b", () => w.vectors.map((v,j) => "n=" + (w.n0+j) + "  " + vector(v)))
    ] : []);
    row("接收 A", a ? [
      el("p", "", (tileX ? "由左邻传入" : "从西口注入") + " · " + group(a)),
      el("code", "", "A[" + a.m + ", " + a.k0 + ":" + Math.min(a.k0 + sim.tileRow, sim.tasks[a.task].K) + "] = " + vector(a.values))
    ] : []);
    if (issue) {
      const terms = () => issue.trees.map(({j,n}) => {
        const b = issue.w.vectors[j];
        const products = issue.a.values.flatMap((v,i) => v === null || b[i] === null ? [] : [[v,b[i]]]);
        const partial = products.reduce((s,[v,w]) => s + BigInt(v) * BigInt(w), 0n);
        const equation = products.map(([v,w]) => "(" + v + " × " + w + ")").join(" + ");
        return "n=" + n + "  " + equation + " = " + partial;
      });
      row("树发射", [el("p", "", group(issue) + " · m=" + issue.m + " · 读 W" + issue.page +
        " · t=" + issue.resultTick + " 返回"), numericDetails("查看 " + issue.trees.length + " 棵树的点积", "trees", terms)]);
    } else row("树发射", []);
    const outputs = at.outputs || [];
    row("阵列外", outputs.length ? [
      el("p", "", outputs.length + " 个分段点积返回"),
      ...outputs.slice(0, 2).map((v) => el("p", "", "G" + (v.task+1) + " C[" + v.m + "," + v.n + "]  " +
        v.before + " + (" + v.partial + ") = " + v.total + (v.complete ? " · 完成" : " · 部分和"))),
      ...(outputs.length > 2 ? [numericDetails("查看其余结果", "outputs", () => outputs.slice(2).map((v) =>
        "G" + (v.task+1) + " C[" + v.m + "," + v.n + "]  " + v.before + " + (" + v.partial + ") = " + v.total))] : [])
    ] : []);
    $("probe").replaceChildren(...nodes);
  }

  function render() {
    const frame = sim.frames[tick], c = frame.counts;
    $("clock").textContent = tick;
    $("array-tick").textContent = "t = " + tick;
    $("seek").value = tick;
    $("prev").disabled = tick === 0;
    $("next").disabled = tick + 1 === sim.frames.length;
    const active = sim.panels.find((p) => p.F === tick);
    $("panel-jump").value = active ? String(active.id) : "";
    const portState = gem ? "北口发 "+c.north+" 包 · 本拍写页 " + c.weightWrites + " 个 tile · 阵列外收到 " + c.submitted + " 项 · 完成 " + c.completes + " 个 C" : frame.north ? "北口装入 " + group(frame.north) + " · W" + frame.north.page +
      " · 目的列 x=" + frame.north.x : "北口本拍空闲";
    const gap = active?.wait ? "；本面板首发推迟 " + active.wait + " 拍（" +
      active.blockedBy.map((b) => b === "north" ? "北口占用" : "旧页仍在读").join("、") + "）" : "";
    $("panel-info").textContent = portState + gap;
    $("frame-counts").replaceChildren(...[
      ["装 B 的 tile", c.weightWrites], ["收到 A 的 tile", c.activationArrivals],
      [gem ? "有效列点积发射" : "发射树", c.treeIssues], ["返回点积", c.results]
    ].map(([title, n]) => {
      const out = el("span", "", title + " ");
      out.append(el("b", "", n));
      return out;
    }));
    renderMesh(frame);
    renderProbe();
    renderPipeline();
    inspection.render(tick, tileY, tileX);
    performanceChart.setTick(tick);
  }

  function renderPipeline() {
    const L = sim.L;
    $("pipeline-context").textContent = tileName(tileY, tileX) + " · t=" + tick + " · II=1 · 从采样到本地结果 " + L + " 拍";
    const stages = [];
    const issueAt = t => gem ? sim.issueAt(t, tileY, tileX) : sim.frames[t]?.tiles[tileY * sim.meshColumn + tileX]?.issue;
    const showIdle = L <= 16;
    const oldest = showIdle ? L : Math.min(tick, L);
    for (let age = 0; age <= oldest; age++) {
      const launch = tick - age;
      const issue = launch >= 0 ? issueAt(launch) : null;
      const label = age === L ? "本拍返回" : "第 " + (age + 1) + " 级";
      if (!issue) {
        if (showIdle) {
          const idle = el("div", "pipe-stage");
          idle.append(el("strong", "", label), el("small", "muted", "空闲"));
          stages.push(idle);
        }
        continue;
      }
      const due = launch + L;
      const box = el("div", "pipe-stage " + (due === tick ? "return" : "live"));
      box.append(el("strong", "", due === tick ? label : label + " · 在途"),
        el("span", "", group(issue) + " · m=" + issue.m + " · W" + issue.page),
        el("small", "", "发射 t=" + launch + " → 返回 t=" + due));
      stages.push(box);
    }
    if (!stages.length) stages.push(el("span", "muted", "本拍无在途计算或返回。"));
    $("pipeline-stages").replaceChildren(...stages);
  }

  let cubeTile;
  const readingSections = ["overview", "metrics", "playback", "array", "inspector", "pipeline", "timeline", "matrix-output", "model", "performance", "peak-compute", "workloads"];
  function readingPosition() {
    if (window.scrollY === 0) return {section: "top"};
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) return {section: "bottom"};
    const line = window.innerHeight * 0.22;
    let bestDistance = Infinity;
    let position;
    for (const id of readingSections) {
      const rect = $(id).getBoundingClientRect();
      const distance = Math.max(0, rect.top - line, line - rect.bottom);
      if (distance < bestDistance) {
        bestDistance = distance;
        position = {section: id, fraction: (line - rect.top) / Math.max(rect.height, 1)};
      }
    }
    return position;
  }

  function restorePosition(view) {
    if (!view) return;
    $("model").open = view.modelOpen === true;
    if (view.section === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
    if (readingSections.includes(view.section) && Number.isFinite(view.fraction)) {
      const rect = $(view.section).getBoundingClientRect();
      window.scrollBy(0, rect.top + rect.height * view.fraction - window.innerHeight * 0.22);
    }
  }

  function updateCompareLink() {
    const link = $("compare-link");
    const tile = gem ? cubeTile || [4, 4] : [sim.tileRow, sim.tileColumn];
    const [tileRow, tileColumn] = gem ? tile : [4, 4];
    const payload = {
      meshRow: sim.meshRow * sim.tileRow / tileRow,
      meshColumn: sim.meshColumn * sim.tileColumn / tileColumn,
      tileRow, tileColumn, L: sim.L, tasks: config.tasks
    };
    const hash = new URLSearchParams({config: JSON.stringify(payload), cubeTile: JSON.stringify(tile)});
    const page = gem ? "cube_core.html" : "gemmini.html";
    const refresh = () => {
      hash.set("tick", String(tick));
      hash.set("view", JSON.stringify({
        ...readingPosition(), ...inspection.state(), modelOpen: $("model").open, workloads: workloadPanel.state(),
        peRow: tileY * sim.tileRow, peColumn: tileX * sim.tileColumn
      }));
      link.href = page + "#" + hash;
    };
    refresh();
    link.onclick = link.onpointerdown = link.oncontextmenu = link.onfocus = refresh;
  }

  function navigate(t, y = tileY, x = tileX, refocusTile = false) {
    stop();
    tick = Math.max(0, Math.min(sim.frames.length - 1, t));
    tileY = y; tileX = x;
    rowStart = Math.floor(y / rowWindow) * rowWindow;
    colStart = Math.floor(x / colWindow) * colWindow;
    if ($("mesh-row-view")) $("mesh-row-view").value = rowStart;
    if ($("mesh-col-view")) $("mesh-col-view").value = colStart;
    render();
    if (refocusTile) $("mesh").querySelector(".selected").focus({preventScroll:true});
  }
  function stop() {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    $("play").textContent = "播放";
    $("play").setAttribute("aria-pressed", "false");
  }
  function play() {
    stop();
    if (tick === sim.frames.length - 1) { tick = 0; render(); }
    $("play").textContent = "暂停";
    $("play").setAttribute("aria-pressed", "true");
    timer = window.setInterval(() => {
      tick++;
      render();
      if (tick >= sim.frames.length - 1) stop();
    }, Number($("speed").value));
  }

  function numericField(name, label, value, min) {
    const wrap = el("label", "", label);
    const input = el("input");
    input.type = "number"; input.name = name; input.required = true;
    input.min = min; input.step = 1; input.value = value;
    wrap.append(input);
    return wrap;
  }
  const matrixText = (matrix) => matrix.map((r) => r.join(" ")).join("\n");
  function makeTaskEditor(t, i) {
    const box = el("fieldset");
    box.dataset.task = i;
    const dims = el("div", "fields");
    for (const [name,value] of [["M", t.A.length], ["N", t.B[0].length], ["K", t.B.length]]) {
      dims.append(numericField(name, name, value, 1));
    }
    const fill = el("button", "", "按尺寸生成 A、B"); fill.type = "button";
    fill.onclick = () => withFormError(() => {
      const [m,n,k] = dimensions(box);
      const next = task(m,n,k,i+1);
      box.querySelector('[name="A"]').value = matrixText(next.A);
      box.querySelector('[name="B"]').value = matrixText(next.B);
    });
    dims.append(fill);
    const matrices = el("div", "matrix-edit");
    for (const name of ["A","B"]) {
      const title = el("label", "", name + (name === "A" ? "  ·  M × K" : "  ·  K × N"));
      const area = el("textarea");
      area.name = name; area.rows = 4; area.spellcheck = false; area.value = matrixText(t[name]);
      title.append(area); matrices.append(title);
    }
    box.append(el("legend", "", "GEMM " + (i+1)), dims, el("p", "task-note",
      gem ? "支持 −16～16 之间的 0.25 倍数。每行输入一行矩阵，用空格、逗号或二维 JSON。" : "每行一行矩阵，整数用空格或逗号分隔。也可粘贴二维 JSON 数组。"), matrices);
    return box;
  }
  function readNumber(input, min) {
    const n = input.valueAsNumber;
    if (!Number.isSafeInteger(n) || n < min) throw Error(input.name + " 需要填写 ≥ " + min + " 的整数。");
    return n;
  }
  function dimensions(box) {
    const dims = ["M","N","K"].map((name) => readNumber(box.querySelector('[name="'+name+'"]'), 1));
    const [m,n,k] = dims;
    if (gem && Math.max(...dims)>128) throw Error("类Gemmini WS 的 M、N、K 上限均为 128。");
    if (!gem && m*k + k*n > FlowEngine.limits.maxTraceUnits) throw Error("矩阵输入超过此演示的轨迹容量。请缩小矩阵。");
    return dims;
  }
  function readMatrix(text, rows, cols, label) {
    const clean = text.trim();
    let data;
    if (clean.startsWith("[")) {
      if (!gem && /[^\[\]\s,0-9-]/u.test(clean)) throw Error(label + " 的 JSON 只接受十进制整数。");
      try { data = JSON.parse(clean); }
      catch { throw Error(label + " 的二维 JSON 格式有误。"); }
    } else {
      data = clean ? clean.split(/\r?\n/).map((line) => line.trim().split(/[\s,，]+/).map((s) => {
        if (!gem && !/^[+-]?\d+$/.test(s)) throw Error(label + " 中的「" + s + "」不是整数。");
        if (gem && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) throw Error(label+" 包含无效数值。");
        return Number(s);
      })) : [];
    }
    if (!Array.isArray(data) || data.length !== rows) throw Error(label + " 需要 " + rows + " 行。");
    data.forEach((row,r) => {
      if (!Array.isArray(row) || row.length !== cols) throw Error(label + " 第 " + (r+1) + " 行需要 " + cols + " 个数。");
      if(gem && !row.every(v=>Number.isFinite(v) && Math.abs(v)<=16 && Number.isInteger(v*4))) throw Error(label+" 只接受 −16～16 的 0.25 倍数。");
      if (!gem && !row.every(Number.isSafeInteger)) throw Error(label + " 第 " + (r+1) + " 行包含超出安全整数范围的输入。");
    });
    return data;
  }
  function fillForm(input) {
    $("form-error").hidden = true;
    $("task-count").value = input.tasks.length;
    $("hardware-fields").replaceChildren(...hardware.map(([key, label]) =>
      numericField(key, key + " · " + label, input[key], key === "L" ? 0 : 1)));
    if(gem) {
      const fields=$("edit-form").elements;
      for(const name of ["tileRow","tileColumn"]) fields.namedItem(name).readOnly=true;
      for(const name of ["meshRow","meshColumn"]) fields.namedItem(name).max=64;
      fields.namedItem("L").min=2;fields.namedItem("L").max=8;
    }
    const tasks = input.tasks.map(makeTaskEditor);
    while (tasks.length < 3) {
      tasks.push(makeTaskEditor(defaultTask(tasks.length), tasks.length));
    }
    $("task-editors").replaceChildren(...tasks);
    updateTaskCount();
  }
  function updateTaskCount() {
    const count = Number($("task-count").value);
    document.querySelectorAll("[data-task]").forEach((box,i) => {
      box.hidden = box.disabled = i >= count;
    });
  }
  function withFormError(work) {
    const box = $("form-error");
    box.hidden = true;
    try { work(); } catch (err) {
      box.textContent = err.message;
      box.hidden = false;
      box.scrollIntoView({block:"nearest"});
    }
  }
  function readForm() {
    const values = {};
    for (const [key] of hardware) values[key] = readNumber($("edit-form").elements.namedItem(key), key === "L" ? 0 : 1);
    values.tasks = [...$("task-editors").children].filter((box) => !box.disabled).map((box,i) => {
      const [m,n,k] = dimensions(box);
      const matrix = (name,r,c) => readMatrix(box.querySelector('[name="'+name+'"]').value, r,c, "G" + (i+1) + " 的 " + name);
      return {A: matrix("A",m,k), B: matrix("B",k,n)};
    });
    return values;
  }

  $("configure").onclick = () => { stop(); fillForm(config); $("settings").showModal(); };
  $("task-count").onchange = updateTaskCount;
  $("close-settings").onclick = $("cancel").onclick = () => $("settings").close();
  $("edit-form").onsubmit = (e) => {
    e.preventDefault();
    withFormError(() => { apply(readForm(), 0); $("settings").close(); });
  };
  $("seek").oninput = (e) => navigate(Number(e.target.value));
  $("play").onclick = () => timer === null ? play() : stop();
  $("speed").onchange = () => { if (timer !== null) play(); };
  $("prev").onclick = () => navigate(tick-1);
  $("next").onclick = () => navigate(tick+1);
  $("panel-jump").onchange = (e) => { if (e.target.value !== "") navigate(sim.panels[Number(e.target.value)].F, 0, 0); };
  document.addEventListener("keydown", (e) => {
    if ($("settings").open || e.altKey || e.metaKey || e.ctrlKey ||
      e.target.closest("input,select,textarea,button,a,summary,#workload-scroll")) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault(); navigate(tick + (e.key === "ArrowRight" ? 1 : -1));
    }
  });
  $("export").onclick = () => {
    const record = {schema:gem ? "mpu-gemmini-v2" : legacy ? "mpu-skew-v1" : "mpu-cube-v2", config, results:sim.results};
    if (gem) Object.assign(record, {cycles:sim.cycles, panelStarts:sim.panels.map(p=>p.F), columnSubmissions:sim.columnSchedule()});
    const file = new Blob([JSON.stringify(record,null,2)], {type:"application/json"});
    const url = URL.createObjectURL(file), link = el("a");
    link.href = url; link.download = gem ? "gemmini_results.json" : "cube_core_results.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  if (legacy) {
    document.querySelector("h1").textContent = "三拍错峰 · 归档回放";
    $("timing-rule").textContent = "B 先到，下一拍收 A，再下一拍发射。";
  }
  const params = new URLSearchParams(location.hash.slice(1));
  const example = query.get("case");
  const reportExample = gem && Object.hasOwn(GemminiExamples, example);
  const initial = initialConfig(reportExample ? GemminiExamples[example] : null);
  if (params.has("config")) {
    let incoming;
    try {
      incoming = JSON.parse(params.get("config"));
      const original = JSON.parse(params.get("cubeTile"));
      if (Array.isArray(original) && original.length === 2 && original.every(n => Number.isSafeInteger(n) && n > 0)) {
        cubeTile = original;
      }
      const t = Number(params.get("tick"));
      const view = JSON.parse(params.get("view"));
      apply(incoming, Number.isSafeInteger(t) ? t : 0, view);
      requestAnimationFrame(() => restorePosition(view));
    } catch (error) {
      apply(initial, 0);
      $("configure").click();
      if (Array.isArray(incoming?.tasks) && [1, 2, 3].includes(incoming.tasks.length) &&
          incoming.tasks.every(t => Array.isArray(t?.A?.[0]) && Array.isArray(t?.B?.[0]) &&
            t.A.every(Array.isArray) && t.B.every(Array.isArray))) fillForm(incoming);
      $("form-error").hidden = false;
      $("form-error").textContent = "对比配置不能直接运行：" + error.message;
    }
  } else apply(initial, legacy ? 4 : reportExample ? initial.meshRow - 1 : 0);
})();
