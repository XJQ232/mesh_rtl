(function () {
  "use strict";

  const TIME_WINDOW = 10;
  const TILE_WINDOW = 4;
  const MATRIX_WINDOW = 8;
  const modes = [["live", "累计至本拍"], ["final", "最终结果"], ["golden", "Golden"]];

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(className, text, action) {
    const node = element("button", className, text);
    node.type = "button";
    if (action) node.addEventListener("click", action);
    return node;
  }

  function heading(root, title, description) {
    root.classList.add("panel", "ins-panel");
    const head = element("div", "section-head ins-head");
    const copy = element("div");
    const titleNode = element("h2", "", title);
    titleNode.id = `${root.id}-heading`;
    copy.append(titleNode, element("p", "ins-lede", description));
    head.append(copy);
    root.setAttribute("aria-labelledby", titleNode.id);
    return head;
  }

  function pager(label, move) {
    const group = element("div", "ins-pager");
    const name = element("span", "ins-control-label", label);
    const prev = button("ins-button ins-step", "‹", () => move(-1));
    const next = button("ins-button ins-step", "›", () => move(1));
    const labelNode = element("span", "ins-range");
    prev.setAttribute("aria-label", `上一窗${label}`);
    next.setAttribute("aria-label", `下一窗${label}`);
    group.append(name, prev, labelNode, next);
    return { group, show(page, count, text) {
      prev.disabled = page === 0;
      next.disabled = page + 1 >= count;
      if (labelNode.textContent !== text) labelNode.textContent = text;
    } };
  }

  function makeTimeline(root, sim, onSeek, view) {
    const tileCount = sim.meshRow * sim.meshColumn;
    const columns = Number(sim.meshColumn);
    const timePages = Math.max(1, Math.ceil(sim.frames.length / TIME_WINDOW));
    const tilePages = Math.max(1, Math.ceil(tileCount / TILE_WINDOW));
    const gem = sim.model === "gemmini";
    const lanes = [
      ["activation", "收 A"], ["weight", "收 B"],
      ...(gem ? [["transit", "转 B"], ["pin", "收到上层部分和"]] : []),
      ["issue", "发射"], ["returned", "结果返回"]
    ];
    const head = heading(root, "Tile 逐拍事件",
      "每列是一拍，同一列亮起的事件同时发生。收 B 表示写入本地权重页。" +
      (gem ? "转 B 表示权重包继续向下传递。顶行从零开始累加。其余行在同列上层返回 Pout 的那一拍收到部分和 Pin，并发射计算。" : "结果返回是本 tile 的分段点积。") +
      "点击格子可联动上方探针。");
    let current = { tick: 0, y: 0, x: 0 };
    let timeOverride = Number.isInteger(view?.timePage) ? Math.max(0, Math.min(timePages - 1, view.timePage)) : null;
    let tileOverride = null;
    if (Number.isInteger(view?.windowPErow) && Number.isInteger(view?.windowPEcol)) {
      const row = Math.floor(view.windowPErow / sim.tileRow);
      const col = Math.floor(view.windowPEcol / sim.tileColumn);
      if (row >= 0 && row < sim.meshRow && col >= 0 && col < columns) {
        tileOverride = Math.floor((row * columns + col) / TILE_WINDOW);
      }
    }
    let timePage = 0;
    let tilePage = 0;
    let tileRows = [];
    let tickHeads = [];
    let renderedWindow = "";
    let roving = null;
    const initialScroll = Number.isFinite(view?.timelineScroll) ? view.timelineScroll : 0;

    const controls = element("div", "ins-controls");
    const tickPager = pager("时钟", step => { timeOverride = timePage + step; update(); });
    const tilePager = pager("tile", step => { tileOverride = tilePage + step; update(); });
    const follow = button("ins-button ins-follow", "回到当前拍和 tile", () => {
      timeOverride = tileOverride = null;
      update();
    });
    const selection = element("span", "ins-matrix-context");
    controls.append(tickPager.group, tilePager.group, follow, selection);

    const scroll = element("div", "ins-scroll");
    const table = element("table", "ins-table ins-timeline");
    table.setAttribute("aria-label", "按 tile、事件和时钟查看数据流");
    scroll.append(table);
    root.replaceChildren(head, controls, scroll);

    function seek(tick, y, x) {
      timeOverride = tileOverride = null;
      onSeek(tick, y, x);
    }

    function rove(target) {
      if (roving === target) return;
      if (roving) roving.tabIndex = -1;
      roving = target;
      if (roving) roving.tabIndex = 0;
    }

    function fillGrid() {
      const hScroll = renderedWindow ? scroll.scrollLeft : initialScroll;
      const hadCellFocus = table.contains(document.activeElement);
      const firstTick = timePage * TIME_WINDOW;
      const endTick = Math.min(firstTick + TIME_WINDOW, sim.frames.length);
      const firstTile = tilePage * TILE_WINDOW;
      const endTile = Math.min(firstTile + TILE_WINDOW, tileCount);
      const thead = element("thead");
      const header = element("tr");
      const lead = element("th", "ins-sticky", "Tile");
      lead.scope = "col";
      const eventHeading = element("th", "ins-event-axis", "事件 / 拍");
      eventHeading.scope = "col";
      header.append(lead, eventHeading);
      tickHeads = [];
      tileRows = [];
      roving = null;
      for (let tick = firstTick; tick < endTick; tick++) {
        const th = element("th");
        th.scope = "col";
        th.append(button("ins-axis", `t=${tick}`, () => seek(tick, current.y, current.x)));
        header.append(th);
        tickHeads.push({ tick, th });
      }
      thead.append(header);

      const groups = [];
      for (let index = firstTile; index < endTile; index++) {
        const y = Math.floor(index / columns);
        const x = index % columns;
        const tileName = `tile(${y},${x})`;
        const group = element("tbody");
        const selectTile = button("ins-axis", tileName, () => seek(current.tick, y, x));
        const ticks = [];
        for (let tick = firstTick; tick < endTick; tick++) {
          ticks.push(gem ? sim.localAt(tick, y, x) : sim.frames[tick].tiles[index]);
        }
        const tileLanes = gem && y === sim.meshRow - 1
          ? [...lanes, ["submission", "提交阵列外"], ["completion", "最终 C 完成"]] : lanes;
        for (const [kind, label] of tileLanes) {
          const row = element("tr");
          const rowIndex = tileRows.length;
          if (kind === "activation") {
            const axis = element("th", "ins-sticky");
            axis.scope = "rowgroup";
            axis.rowSpan = tileLanes.length;
            axis.append(selectTile);
            row.append(axis);
          }
          const lane = element("th", "ins-event-axis", label);
          lane.scope = "row";
          lane.dataset.event = kind;
          row.append(lane);
          const cells = [];
          ticks.forEach((local, offset) => {
            const tick = firstTick + offset;
            const td = element("td");
            const cell = button("ins-slot", undefined, () => seek(tick, y, x));
            cell.tabIndex = -1;
            let event = local?.[kind];
            if (kind === "returned" && !gem) event = local?.outputs[0];
            if (kind === "transit") event = event?.panel;
            const outputLane = kind === "submission" || kind === "completion";
            if (outputLane) {
              const r = local.submission;
              event = r && (kind === "submission" || r.complete) ? {...r.panel, m:r.m} : null;
            }
            const prefix = `${tileName} · t=${tick} · ${label}`;
            if (event) {
              const identity = `G${event.task + 1} W${event.page}`;
              const address = `b${event.b} q${event.q}` + (event.m == null ? "" : ` m${event.m}`);
              const dest = outputLane ? ` · ${local.submission.sums.length} 项` :
                kind === "transit" ? ` → 行${local.transit.dest}` : "";
              cell.dataset.event = kind;
              cell.append(element("strong", "", identity + dest), element("small", "", address));
              const source = kind === "pin" ? ` · 来自 tile(${y - 1},${x}) 的 Pout` : "";
              cell.title = `${prefix} · ${identity} · ${address}${dest}${source}`;
            } else {
              cell.textContent = "—";
              cell.title = prefix + " · 空闲";
            }
            cell.setAttribute("aria-label", cell.title);
            cell.addEventListener("focus", () => rove(cell));
            cell.addEventListener("keydown", event => {
              const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key];
              if (!step) return;
              event.preventDefault();
              event.stopPropagation();
              tileRows[rowIndex + step[0]]?.cells[offset + step[1]]?.cell.focus();
            });
            td.append(cell);
            row.append(td);
            cells.push({ tick, td, cell });
          });
          group.append(row);
          tileRows.push({ y, x, row, selectTile, cells });
        }
        groups.push(group);
      }
      table.replaceChildren(thead, ...groups);
      scroll.scrollLeft = hScroll;
      if (hadCellFocus) {
        const active = tileRows.find(row => row.y === current.y && row.x === current.x)?.cells.find(slot => slot.tick === current.tick)?.cell;
        (active || tileRows[0]?.cells[0]?.cell)?.focus({ preventScroll: true });
      }
    }

    function update() {
      const selectedIndex = current.y * columns + current.x;
      timePage = timeOverride ?? Math.floor(current.tick / TIME_WINDOW);
      tilePage = tileOverride ?? Math.floor(selectedIndex / TILE_WINDOW);
      const firstTick = timePage * TIME_WINDOW;
      const lastTick = Math.min(firstTick + TIME_WINDOW, sim.frames.length) - 1;
      const firstTile = tilePage * TILE_WINDOW;
      const lastTile = Math.min(firstTile + TILE_WINDOW, tileCount) - 1;
      tickPager.show(timePage, timePages, `t=${firstTick}–${lastTick} / ${sim.frames.length} 拍`);
      tilePager.show(tilePage, tilePages, `${firstTile + 1}–${lastTile + 1} / ${tileCount}`);
      const selectedText = `当前 t=${current.tick} · tile(${current.y},${current.x})`;
      if (selection.textContent !== selectedText) selection.textContent = selectedText;
      follow.disabled = timeOverride === null && tileOverride === null;
      const windowId = `${timePage},${tilePage}`;
      if (renderedWindow !== windowId) {
        fillGrid();
        renderedWindow = windowId;
      }
      tickHeads.forEach(({ tick, th }) => {
        th.classList.toggle("ins-current-tick", tick === current.tick);
        th.firstElementChild.setAttribute("aria-pressed", String(tick === current.tick));
      });
      let active;
      for (const { y, x, row, selectTile, cells } of tileRows) {
        const isTile = y === current.y && x === current.x;
        row.classList.toggle("ins-current-tile", isTile);
        selectTile.setAttribute("aria-pressed", String(isTile));
        for (const { tick, td, cell } of cells) {
          const isTick = tick === current.tick;
          td.classList.toggle("ins-current-tick", isTick);
          cell.setAttribute("aria-pressed", String(isTick && isTile));
          if (isTick && isTile && !active) active = cell;
        }
      }
      if (!table.contains(document.activeElement) || !roving) rove(active || tileRows[0]?.cells[0]?.cell);
    }

    return {
      render(tick, y, x) { current = { tick, y, x }; update(); },
      state() {
        const state = {timePage: timeOverride, timelineScroll: scroll.scrollLeft};
        if (tileOverride !== null) {
          const firstTile = tileOverride * TILE_WINDOW;
          state.windowPErow = Math.floor(firstTile / columns) * sim.tileRow;
          state.windowPEcol = (firstTile % columns) * sim.tileColumn;
        }
        return state;
      }
    };
  }

  function atTick(history, tick) {
    let lo = 0;
    let hi = history?.length || 0;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (history[mid].tick <= tick) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? null : history[lo - 1];
  }

  function indexOutputs(sim, goldens) {
    const data = sim.tasks.map((task, index) => ({ width: Number(task.N), height: Number(task.M), golden: goldens[index], byCell: new Map() }));
    if (sim.historyFor) {
      data.forEach((entry,index) => { entry.historyFor=(m,n)=>sim.historyFor(index,m,n); });
      return data;
    }
    for (const frame of sim.frames) {
      for (const event of frame.outputs || []) {
        const entry = data[event.task];
        const key = Number(event.m) * entry.width + Number(event.n);
        if (!entry.byCell.has(key)) entry.byCell.set(key, []);
        entry.byCell.get(key).push(event);
      }
    }
    return data;
  }

  function cellResult(data, m, n) {
    const history = data.historyFor ? data.historyFor(m,n) : data.byCell.get(m * data.width + n);
    const final = history?.[history.length - 1] ?? null;
    const expected = data.golden?.[m]?.[n];
    const check = !final?.complete || expected === undefined ? "missing" : final.total === expected ? "match" : "diff";
    return { history, final, expected, check };
  }

  const statusText = {
    pending: "未到达", partial: "部分和", complete: "完成",
    match: "一致", diff: "值不同", missing: "未能核对"
  };

  function outputStatus(event) {
    return event ? event.complete ? "complete" : "partial" : "pending";
  }

  function makeMatrix(root, sim, goldens, view) {
    const datasets = indexOutputs(sim, goldens);
    const positions = datasets.map(() => ({ rowPage: 0, colPage: 0, selected: [0, 0] }));
    const bounded = (n, size) => Number.isInteger(n) && n >= 0 && n < size ? n : 0;
    let task = bounded(view?.task, datasets.length);
    let mode = modes.some(([id]) => id === view?.mode) ? view.mode : "live";
    const data = datasets[task];
    positions[task] = {
      selected: [bounded(view?.m, data.height), bounded(view?.n, data.width)],
      rowPage: bounded(view?.rowPage, Math.ceil(data.height / MATRIX_WINDOW)),
      colPage: bounded(view?.colPage, Math.ceil(data.width / MATRIX_WINDOW))
    };
    let tick = 0;
    let gridId = "";
    let detailId = "";
    let matrixCells = [];
    let roving = null;
    let summarized = -1;
    let firstProblem = null;

    const head = heading(root, "阵列外输出矩阵 C", "阵列外收到一段结果即更新对应元素。点击元素可同时查看当拍累计、最终结果和独立 Golden。");
    const controls = element("div", "ins-controls");
    const taskLabel = element("label", "ins-sel-label", "任务");
    const taskSelect = element("select", "ins-select");
    datasets.forEach(({ height, width }, index) => {
      const opt = element("option", "", `G${index + 1} · M×N×K = ${height}×${width}×${sim.tasks[index].K}`);
      opt.value = String(index);
      taskSelect.append(opt);
    });
    taskSelect.value = String(task);
    taskLabel.append(taskSelect);
    taskSelect.addEventListener("change", () => { task = Number(taskSelect.value); update(); });
    const tabs = element("div", "ins-views");
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", "矩阵显示方式");
    const viewButtons = modes.map(([value, title]) => {
      const tab = button("ins-button ins-view", title, () => { mode = value; update(); });
      tabs.append(tab);
      return [value, tab];
    });
    controls.append(taskLabel, tabs);

    const check = element("div", "ins-check");
    const checkCopy = element("div", "ins-check-text");
    const checkHeading = element("strong", "", "最终核对");
    const checkStatus = element("span", "ins-check-status");
    checkCopy.append(checkHeading, checkStatus);
    const jump = button("ins-button", "定位首个异常", () => {
      if (!firstProblem) return;
      const where = positions[task];
      where.selected = firstProblem;
      where.rowPage = Math.floor(firstProblem[0] / MATRIX_WINDOW);
      where.colPage = Math.floor(firstProblem[1] / MATRIX_WINDOW);
      mode = "final";
      update();
    });
    check.append(checkCopy, jump);

    const navigation = element("div", "ins-controls ins-matrix-nav");
    const rowPager = pager("行 m", step => { positions[task].rowPage += step; update(); });
    const colPager = pager("列 n", step => { positions[task].colPage += step; update(); });
    const context = element("span", "ins-matrix-context");
    navigation.append(rowPager.group, colPager.group, context);

    const scroll = element("div", "ins-scroll");
    const table = element("table", "ins-table ins-matrix");
    table.setAttribute("aria-label", "按输出行和列查询阵列外结果");
    scroll.append(table);
    const detail = element("div", "ins-detail");
    root.replaceChildren(head, controls, check, navigation, scroll, detail);

    function cellContent(node, value, status, problem) {
      node.dataset.status = status;
      node.dataset.problem = problem ? "yes" : "no";
      const number = node.firstElementChild;
      const badge = node.lastElementChild;
      number.textContent = value ?? "—";
      badge.textContent = `${statusText[status]}${problem ? ` · ${statusText[problem]}` : ""}`;
      return badge.textContent;
    }

    function rove(target) {
      if (roving === target) return;
      if (roving) roving.tabIndex = -1;
      roving = target;
      if (roving) roving.tabIndex = 0;
    }

    function fillTable(rowFirst, rowLast, colFirst, colLast, data) {
      const hScroll = scroll.scrollLeft;
      matrixCells = [];
      roving = null;
      const thead = element("thead");
      const header = element("tr");
      const lead = element("th", "ins-sticky", "m \\ n");
      lead.scope = "col";
      header.append(lead);
      for (let n = colFirst; n <= colLast; n++) {
        const th = element("th", "", String(n));
        th.scope = "col";
        header.append(th);
      }
      thead.append(header);
      const tbody = element("tbody");
      for (let m = rowFirst; m <= rowLast; m++) {
        const row = element("tr");
        const axis = element("th", "ins-sticky", String(m));
        axis.scope = "row";
        row.append(axis);
        for (let n = colFirst; n <= colLast; n++) {
          const td = element("td");
          const cell = button("ins-matrix-cell", undefined, () => { positions[task].selected = [m, n]; update(); });
          cell.tabIndex = -1;
          cell.append(element("span", "ins-value"), element("span", "ins-status"));
          cell.addEventListener("focus", () => rove(cell));
          cell.addEventListener("keydown", event => {
            const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key];
            if (!step) return;
            event.preventDefault();
            event.stopPropagation();
            const next = matrixCells.find(entry => entry.m === m + step[0] && entry.n === n + step[1]);
            next?.node.focus();
          });
          matrixCells.push({ m, n, node: cell, result: cellResult(data, m, n), last: null });
          td.append(cell);
          row.append(td);
        }
        tbody.append(row);
      }
      table.replaceChildren(thead, tbody);
      scroll.scrollLeft = hScroll;
    }

    function updateSummary(data) {
      if (!data.summary) {
        const count = { match: 0, diff: 0, missing: 0 };
        let first = null;
        for (let m = 0; m < data.height; m++) {
          for (let n = 0; n < data.width; n++) {
            const status = cellResult(data, m, n).check;
            count[status]++;
            if (status !== "match" && first === null) first = [m, n];
          }
        }
        data.summary = { count, first };
      }
      const { count, first } = data.summary;
      firstProblem = first;
      check.dataset.result = first ? "diff" : "match";
      jump.hidden = !first;
      checkStatus.textContent = `${count.match}/${data.height * data.width} 元素一致${first ? ` · ${count.diff} 值不同 · ${count.missing} 未能核对 · 首处 C[${first.join(",")}]` : ""}`;
      summarized = task;
    }

    function updateDetail(data, m, n) {
      const result = cellResult(data, m, n);
      const now = atTick(result.history, tick);
      const key = `${task}:${m}:${n}:${now?.tick ?? "none"}`;
      if (key === detailId) return;
      detailId = key;
      const title = element("strong", "ins-detail-title", `C[${m},${n}]`);
      const stats = element("dl", "ins-element-stats");
      function stat(label, value, status, note) {
        const block = element("div", "ins-element-stat");
        const val = element("dd", "ins-element-reading");
        const caption = element("span", "ins-status", note ? `${statusText[status]} · ${note}` : statusText[status]);
        caption.dataset.status = status;
        val.append(element("span", "ins-element-value", value ?? "—"), caption);
        block.append(element("dt", "", label), val);
        stats.append(block);
      }
      stat("本拍累计", now?.total, outputStatus(now), now ? `最近写入 t=${now.tick}` : "");
      stat("最终结果", result.final?.total, outputStatus(result.final), result.final ? `t=${result.final.tick}` : "");
      stat("独立 Golden", result.expected, result.check, result.check === "missing" ? "尚无完整结果或参考值" : "");
      detail.replaceChildren(title, stats);
    }

    function update() {
      const data = datasets[task];
      if (!data) return;
      const { rowPage, colPage, selected } = positions[task];
      const rowFirst = rowPage * MATRIX_WINDOW;
      const rowLast = Math.min(rowFirst + MATRIX_WINDOW, data.height) - 1;
      const colFirst = colPage * MATRIX_WINDOW;
      const colLast = Math.min(colFirst + MATRIX_WINDOW, data.width) - 1;
      const contextText = mode === "live" ? `截至 t=${tick}（含本拍）` : mode === "final" ? "整段模拟结束后" : "独立参考矩阵";
      if (contextText !== context.textContent) context.textContent = contextText;
      rowPager.show(rowPage, Math.ceil(data.height / MATRIX_WINDOW), `${rowFirst}–${rowLast}`);
      colPager.show(colPage, Math.ceil(data.width / MATRIX_WINDOW), `${colFirst}–${colLast}`);
      viewButtons.forEach(([value, tab]) => tab.setAttribute("aria-pressed", String(value === mode)));
      if (summarized !== task) updateSummary(data);
      const windowId = `${task}:${rowPage}:${colPage}`;
      if (windowId !== gridId) {
        fillTable(rowFirst, rowLast, colFirst, colLast, data);
        gridId = windowId;
      }
      let active;
      for (const cell of matrixCells) {
        const { m, n, node, result } = cell;
        const output = mode === "live" ? atTick(result.history, tick) : result.final;
        const value = mode === "golden" ? result.expected : output?.total;
        const status = mode === "golden" ? result.check : outputStatus(output);
        const problem = mode === "final" && result.check !== "match" ? result.check : "";
        const isSelected = m === selected[0] && n === selected[1];
        if (isSelected) active = node;
        const state = `${value}:${status}:${problem}:${isSelected}`;
        if (cell.last === state) continue;
        cell.last = state;
        const label = cellContent(node, value, status, problem);
        node.title = `C[${m},${n}] · ${value ?? "—"} · ${label}`;
        node.setAttribute("aria-label", node.title);
        node.setAttribute("aria-pressed", String(isSelected));
      }
      if (!table.contains(document.activeElement) || !roving) rove(active || matrixCells[0]?.node);
      updateDetail(data, selected[0], selected[1]);
    }

    return {
      render(nextTick) { tick = nextTick; update(); },
      state() {
        const {selected: [m, n], rowPage, colPage} = positions[task];
        return {task, mode, m, n, rowPage, colPage};
      }
    };
  }

  function create(sim, goldens, onSeek, view) {
    const timeline = makeTimeline(document.getElementById("timeline"), sim, onSeek, view);
    const matrix = makeMatrix(document.getElementById("matrix-output"), sim, goldens, view);
    function render(tick, y, x) {
      timeline.render(Number(tick), Number(y), Number(x));
      matrix.render(Number(tick));
    }
    render(0, 0, 0);
    return { render, state: () => ({...timeline.state(), ...matrix.state()}) };
  }

  window.FlowInspection = { create };
})();
