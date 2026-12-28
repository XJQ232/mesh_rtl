#!/usr/bin/env python3
"""Independent integer reference and clock-by-clock checks for the WS demo."""

import argparse
import json
from collections import defaultdict
from pathlib import Path
import random
import subprocess
import sys


SCHEMA = "mpu-skew-v1"
ENGINE = Path(__file__).resolve().with_name("cube_core_engine.js")
CONFIG_KEYS = ("meshRow", "meshColumn", "tileRow", "tileColumn", "L")
MAX_SAFE_INTEGER = (1 << 53) - 1


class VerificationError(Exception):
    """A reference calculation or trace invariant did not match."""


def expect(condition, message):
    if not condition:
        raise VerificationError(message)


def same(actual, expected, label):
    """Raise at the first different field, with a coordinate or field name."""
    if type(actual) is not type(expected):
        raise VerificationError(f"{label}：得到 {actual!r}，应为 {expected!r}")
    if isinstance(expected, list):
        expect(len(actual) == len(expected), f"{label} 长度：{len(actual)} ≠ {len(expected)}")
        for i, (a, e) in enumerate(zip(actual, expected)):
            same(a, e, f"{label}[{i}]")
    elif isinstance(expected, dict):
        for key, value in expected.items():
            expect(key in actual, f"{label} 缺少 {key}")
            same(actual[key], value, f"{label}.{key}")
    else:
        expect(actual == expected, f"{label}：得到 {actual!r}，应为 {expected!r}")


def dimensions(matrix, label, gemmini=False):
    expect(isinstance(matrix, list) and matrix, f"{label} 必须是非空矩阵")
    expect(isinstance(matrix[0], list) and matrix[0], f"{label} 必须至少有一列")
    width = len(matrix[0])
    for i, row in enumerate(matrix):
        expect(isinstance(row, list) and len(row) == width, f"{label} 第 {i + 1} 行列数不一致")
        for j, value in enumerate(row):
            if gemmini:
                expect(type(value) in (int,float) and abs(value)<=16 and (4*value)%1==0,
                       f"{label}[{i},{j}] 应为 −16～16 范围内的 0.25 倍数")
                continue
            expect(
                type(value) is int and abs(value) <= MAX_SAFE_INTEGER,
                f"{label}[{i}][{j}] 必须是 JavaScript 安全整数",
            )
    return len(matrix), width


def golden(config):
    """Plain triple-loop matrix multiplication, with unbounded Python integers."""
    expect(isinstance(config, dict), "config 必须是对象")
    for key in CONFIG_KEYS:
        value = config.get(key)
        minimum = 0 if key == "L" else 1
        expect(type(value) is int and value >= minimum, f"config.{key} 必须是 ≥{minimum} 的整数")
    tasks = config.get("tasks")
    expect(isinstance(tasks, list) and 1 <= len(tasks) <= 3, "需要 1～3 个任务")
    results = []
    for i, task in enumerate(tasks):
        expect(isinstance(task, dict), f"任务 {i + 1} 必须是对象")
        a, b = task.get("A"), task.get("B")
        m, k = dimensions(a, f"任务 {i + 1} 的 A")
        b_rows, n = dimensions(b, f"任务 {i + 1} 的 B")
        expect(k == b_rows, f"任务 {i + 1} 的 A 列数与 B 行数不同")
        c = [[0] * n for _ in range(m)]
        for row in range(m):
            for col in range(n):
                for inner in range(k):
                    c[row][col] += a[row][inner] * b[inner][col]
        results.append([[str(number) for number in row] for row in c])
    return results


def simulate_many(configs, trace=True):
    # stdin/JSON carries user data; the fixed adapter only loads the local module.
    adapter = r"""
const fs = require('node:fs');
const { simulate } = require(process.argv[1]);
const trace = process.argv[2] === 'trace';
const configs = JSON.parse(fs.readFileSync(0, 'utf8'));
const results = configs.map(([name, config]) => {
  try {
    const result = simulate(config);
    return trace ? result : result.results;
  }
  catch (error) { throw new Error(`${name}: ${error.message}`, {cause: error}); }
});
process.stdout.write(JSON.stringify(results, (_key, val) => typeof val === 'bigint' ? val.toString() : val));
"""
    try:
        process = subprocess.run(
            ["node", "--v8-pool-size=1", "-e", adapter, str(ENGINE), "trace" if trace else "matrices"],
            input=json.dumps(configs, ensure_ascii=False),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=60,
            check=False,
        )
    except FileNotFoundError as error:
        raise VerificationError("找不到 Node.js，请确认 node 位于 PATH 中") from error
    except subprocess.TimeoutExpired as error:
        raise VerificationError("本地模拟器运行超过 60 秒") from error
    if process.returncode:
        raise VerificationError(f"本地模拟器运行失败\n{process.stderr.strip()}")
    try:
        return json.loads(process.stdout)
    except json.JSONDecodeError as error:
        raise VerificationError("本地模拟器未返回有效 JSON") from error


def reference_events(config):
    """Derive required events from port occupancy and travel distances.

    Time is measured at T00 first. Shifting by y+x then gives local events;
    no implementation of the simulator's per-cycle update loop is needed.
    """
    h, w, v, s, latency = (config[key] for key in CONFIG_KEYS)
    legacy = config.get("timing") == "legacy"
    lead = 2 * legacy
    width = w * s
    panels = []
    writes, inputs, issues = {}, {}, {}
    outputs = defaultdict(list)
    for task_idx, task in enumerate(config["tasks"]):
        a, b = task["A"], task["B"]
        m_size, k_size, n_size = len(a), len(b), len(b[0])
        u_size = (m_size + h - 1) // h
        for n0 in range(0, n_size, width):
            for k0 in range(0, k_size, v):
                idx = len(panels)
                page = idx % 2
                # Earliest legal start under three independent resources:
                # north port, T00 issue slots, and same-page reads at T00.
                p = 0
                if panels:
                    prior = panels[-1]
                    north_free = prior["p"] + w
                    first_issue_slot = prior["F"] + prior["U"]
                    p = max(p, north_free, first_issue_slot - lead)
                if idx >= 2:
                    old = panels[-2]
                    p = max(p, old["F"] + old["U"])
                first = p + lead
                info = dict(task=task_idx, b=n0 // width, q=k0 // v, page=page)
                panels.append(dict(info, id=idx, k0=k0, n0=n0, U=u_size, p=p, F=first))
                kend = min(k0 + v, k_size)
                for y in range(h):
                    for x in range(w):
                        common = dict(info, panel=idx, y=y, x=x)
                        delay = y + x
                        local_n0 = n0 + x * s
                        trees = [dict(j=j, n=local_n0 + j) for j in range(s) if local_n0 + j < n_size]
                        write_tick = p + delay
                        write = dict(
                            common, tick=write_tick, k0=k0, n0=local_n0,
                            vectors=[
                                [b[k][n] if k < k_size and n < n_size else None for k in range(k0, k0 + v)]
                                for n in range(local_n0, local_n0 + s)
                            ],
                        )
                        writes[write_tick, y, x] = write
                        for u, m in enumerate(range(y, m_size, h)):
                            issue_tick = first + delay + u
                            arrived = dict(
                                common, tick=issue_tick - legacy, u=u, m=m, k0=k0,
                                values=[a[m][k] if k < k_size else None for k in range(k0, k0 + v)],
                            )
                            inputs[issue_tick - legacy, y, x] = arrived
                            if not trees:
                                continue
                            result_tick = issue_tick + latency
                            issues[issue_tick, y, x] = dict(
                                common, tick=issue_tick, m=m, u=u, a=arrived, w=write,
                                trees=trees, resultTick=result_tick,
                            )
                            for tree in trees:
                                n = tree["n"]
                                partial = sum(a[m][k] * b[k][n] for k in range(k0, kend))
                                before = sum(a[m][k] * b[k][n] for k in range(k0))
                                outputs[result_tick, y, x].append(dict(
                                    common, **tree, tick=result_tick, m=m, u=u,
                                    issueTick=issue_tick, partial=str(partial), before=str(before),
                                    total=str(before + partial), complete=(kend == k_size),
                                ))
    return panels, writes, inputs, issues, outputs


def check_trace(trace, config, results):
    h, w = config["meshRow"], config["meshColumn"]
    panels, writes, inputs, issues, outputs = reference_events(config)
    for key in CONFIG_KEYS:
        same(trace[key], config[key], key)
    same(trace["panels"], panels, "面板排程")
    same(trace["results"], results, "独立 GEMM golden")
    same([task["C"] for task in trace["tasks"]], results, "任务矩阵 C")
    latest = max(max(event)[0] for event in (writes, inputs, issues, outputs) if event)
    same(len(trace["frames"]), latest + 1, "时序覆盖至最后一个事件")
    same(trace["cycles"], len(trace["frames"]), "总拍数")
    totals = dict(treeIssues=0, validMACs=0, results=0, completes=0)
    peak_macs = 0
    for tick, frame in enumerate(trace["frames"]):
        label = f"t={tick}"
        same(frame["tick"], tick, label)
        same(len(frame["tiles"]), h * w, f"{label} tile 数")
        expected_north = next((writes[tick, 0, x] for x in range(w) if (tick, 0, x) in writes), None)
        same(frame["north"], expected_north, f"{label} 北口")
        expected_west = [inputs[tick, y, 0] for y in range(h) if (tick, y, 0) in inputs]
        same(sorted(frame["west"], key=lambda event: event["y"]), expected_west, f"{label} 西口")
        expected_outputs = []
        issued = macs = 0
        for y in range(h):
            for x in range(w):
                address = (tick, y, x)
                local = dict(
                    weight=writes.get(address), activation=inputs.get(address),
                    issue=issues.get(address), outputs=outputs.get(address, []),
                )
                expected_outputs.extend(local["outputs"])
                if local["issue"]:
                    tree_count = len(local["issue"]["trees"])
                    issued += tree_count
                    macs += tree_count * sum(v is not None for v in local["issue"]["a"]["values"])
                same(frame["tiles"][y * w + x], local if any(local.values()) else None, f"{label} T({y},{x})")
        same(frame["outputs"], expected_outputs, f"{label} 外部累加")
        counts = dict(treeIssues=issued, validMACs=macs, results=len(expected_outputs),
                      completes=sum(event["complete"] for event in expected_outputs))
        same(frame["counts"], counts, f"{label} 性能图逐拍计数")
        peak_macs = max(peak_macs, macs)
        for key, value in counts.items():
            totals[key] += value
    same(trace["totals"], dict(totals, peakValidMACs=peak_macs), "性能图全程计数")


def check_document_example(trace):
    """Pin the published 2×2 timeline explicitly, separate from the formula."""
    document = [(0, 4, 3, 4), (1, 5, 4, 5), (1, 5, 4, 5), (2, 6, 5, 6)]
    for tile, expected in enumerate(document):
        first_old, write_new, last_old, first_new = expected
        events = [frame["tiles"][tile] for frame in trace["frames"]]
        weights = [e["weight"] for e in events if e and e["weight"]]
        issues = [e["issue"] for e in events if e and e["issue"]]
        label = f"文档示例 T({tile // 2},{tile % 2})"
        same([(i["tick"], i["page"]) for i in issues],
             [(t, 0) for t in range(first_old, last_old + 1)] + [(t, 1) for t in range(first_new, first_new + 4)],
             f"{label} 无缝发射")
        same(weights[1]["tick"], write_new, f"{label} 新页装权")
        same(issues[3]["resultTick"], last_old + 4, f"{label} 旧末笔结果")
        same(issues[4]["resultTick"], first_new + 4, f"{label} 新首笔结果")
    same([tile["issue"]["m"] for tile in trace["frames"][2]["tiles"]], [4, 2, 3, 1], "t=2 首个全阵满发射")
    same(len(trace["frames"][6]["outputs"]), 8, "t=6 全阵结果数")


def check_no_feedback_wait(trace):
    """The next q for C[0,0] may issue while q=0 is still in the tree."""
    first, second = trace["panels"][:2]
    same(second["F"] - first["F"], first["U"], "外部累加下的 K 组发射间隔")
    expect(second["F"] < first["F"] + trace["L"], "下一 K 组不应等待同一输出的旧部分和")


def patterned(rows, cols, shift=0):
    return [[(r * 11 + c * 7 + r * c + shift) % 17 - 8 for c in range(cols)] for r in range(rows)]


def make_task(m, k, n, shift=0):
    return dict(A=patterned(m, k, shift), B=patterned(k, n, shift + 3))


def make_config(h, w, v, s, latency, *tasks):
    return dict(zip(CONFIG_KEYS, (h, w, v, s, latency)), tasks=list(tasks))


def cases(seed, random_cases):
    huge = MAX_SAFE_INTEGER
    return [
        ("文档 2×2 首波、连续发射和双页切换", make_config(2, 2, 4, 2, 4, make_task(8, 4, 4), make_task(8, 4, 4, 5))),
        ("M/N/K 尾块与无反馈 K 累加", make_config(2, 3, 3, 2, 8, make_task(5, 7, 7))),
        ("1×1 连续多次换页", make_config(1, 1, 1, 1, 5, make_task(1, 5, 2))),
        ("不同形状的两个任务", make_config(3, 2, 2, 3, 4, make_task(4, 5, 8), make_task(1, 2, 1, 2))),
        ("三个任务连续换页", make_config(2, 2, 4, 4, 4, make_task(2, 5, 2),
                                          make_task(3, 6, 3, 1), make_task(4, 7, 4, 2))),
        ("L=0、负数和零", make_config(2, 1, 2, 1, 0, dict(A=[[0, -3], [-2, 7]], B=[[-5, 0], [0, 3]]))),
        ("超出 JS 安全范围的精确结果", make_config(1, 2, 2, 1, 3, dict(
            A=[[huge, huge - 2, -huge], [huge, 0, -huge]],
            B=[[huge, -huge], [4, 0], [huge - 1, 0]],
        ))),
        ("归档三拍回放", dict(make_config(2, 2, 4, 2, 6, make_task(5, 9, 5)), timing="legacy")),
        *randomized(seed, random_cases),
    ]


def randomized(seed, count):
    rng = random.Random(seed)

    def matrix(rows, cols):
        return [[rng.randint(-9, 9) for _ in range(cols)] for _ in range(rows)]

    for i in range(count):
        tasks = []
        for _ in range(rng.randint(1, 3)):
            m, k, n = (rng.randint(1, 8) for _ in range(3))
            tasks.append(dict(A=matrix(m, k), B=matrix(k, n)))
        parameters = [rng.randint(1, 3) for _ in range(4)] + [rng.randint(0, 9)]
        yield f"随机例 {i + 1}（seed={seed}）", make_config(*parameters, *tasks)


def run_regression(seed, count):
    suite = cases(seed, count)
    traces = simulate_many(suite)
    same(len(traces), len(suite), "回归案例数")
    total_tiles = total_outputs = 0
    for index, ((name, config), trace) in enumerate(zip(suite, traces)):
        try:
            check_trace(trace, config, golden(config))
            if index == 0:
                check_document_example(trace)
            elif index == 1:
                check_no_feedback_wait(trace)
        except (VerificationError, KeyError, TypeError, IndexError) as error:
            raise VerificationError(f"{name} · {error}") from error
        total_tiles += sum(1 for frame in trace["frames"] for tile in frame["tiles"] if tile and tile["issue"])
        total_outputs += sum(len(frame["outputs"]) for frame in trace["frames"])
    print(f"通过 {len(suite)} 个回归案例，核对 {total_tiles} 次 tile 发射和 {total_outputs} 笔本地结果。")


def check_gemmini_export(export):
    cfg = export["config"]
    for key in ("meshRow", "meshColumn"):
        expect(type(cfg[key]) is int and 1 <= cfg[key] <= 64, f"{key} 超出范围")
    expect(cfg["tileRow"] == cfg["tileColumn"] == 4 and type(cfg["L"]) is int and 2 <= cfg["L"] <= 8,
           "应使用 4×4 tile 和 2～8 拍延迟")
    R, X, L = cfg["meshRow"], cfg["meshColumn"], cfg["L"]
    starts, heights, results, groups = [], [], [], []
    expect(isinstance(cfg["tasks"], list) and 1 <= len(cfg["tasks"]) <= 3, "需要 1～3 个任务")
    for i, task in enumerate(cfg["tasks"]):
        A, B = task["A"], task["B"]
        m, k = dimensions(A, f"G{i+1} A", True)
        kb, n = dimensions(B, f"G{i+1} B", True)
        expect(k == kb and max(m,n,k) <= 128, "输入尺寸不匹配或超过 128")
        results.append([[sum(x*y for x,y in zip(row,col)) for col in zip(*B)] for row in A])
        for k0 in range(0,k,4*R):
            for base in range(0,n,4*X):
                first = starts[-1] + max(R, heights[-1]) if starts else R-1
                if len(starts)>=2:
                    first = max(first, starts[-2] + heights[-2] + (R-1)*L)
                starts.append(first)
                heights.append(m)
                for x, n0 in enumerate(range(base, min(n, base + 4*X), 4)):
                    groups.append(dict(task=i, q=k0//(4*R), b=base//(4*X), x=x, n0=n0,
                                       width=min(4,n-n0), firstTick=first + R*L + x,
                                       rows=m, complete=k0+4*R >= k))
    expect(export.get("results") == results, "Gemmini 最终 C 与独立矩阵乘法不符")
    same(export.get("panelStarts"), starts, "Gemmini 各面板首发拍")
    if export["schema"] == "mpu-gemmini-v1":
        cycles = starts[-1] + heights[-1] + R*L + X-1
    else:
        same(export.get("columnSubmissions"), groups, "逐列提交的坐标、拍号及最终段")
        cycles = max(group["firstTick"] + group["rows"] for group in groups)
    same(export.get("cycles"), cycles, "Gemmini 排空拍数")
    timing = f"、{len(groups)} 个列组的到达窗口和完成标志" if export["schema"] == "mpu-gemmini-v2" else ""
    print(f"通过 {len(results)} 个 Gemmini 任务的最终矩阵、{len(starts)} 个首发拍{timing}及排空拍数。")


def check_export(path):
    with path.open(encoding="utf-8-sig") as file:
        export = json.load(file)
    expect(isinstance(export, dict), "导出文件必须是 JSON 对象")
    schema = export.get("schema")
    if schema in ("mpu-gemmini-v1", "mpu-gemmini-v2"):
        check_gemmini_export(export)
        return
    expect(schema in (SCHEMA, "mpu-cube-v2"), "无法识别导出格式")
    config = export.get("config")
    results = golden(config)
    same(export.get("results"), results, "导出矩阵 C 与独立 GEMM golden")
    replay_config = dict(config, timing="legacy" if schema == SCHEMA else "cube")
    replay, = simulate_many([(path.name, replay_config)], trace=False)
    same(replay, results, "本地引擎复算 C 与独立 GEMM golden")
    print(f"通过 {path.name}，{len(results)} 个任务的导出 C、本地引擎复算与独立 GEMM 完全一致。")


def main():
    parser = argparse.ArgumentParser(description="独立校验数据流演示。矩阵计算使用 Python 任意精度整数。")
    parser.add_argument("export", type=Path, nargs="?", help="网页导出的 JSON 文件。省略则运行内置回归。")
    parser.add_argument("--seed", type=int, default=20261125, help="随机回归种子。默认 %(default)s。")
    parser.add_argument("--random-cases", type=int, default=24, help="随机回归案例数。默认 %(default)s。")
    args = parser.parse_args()
    if not 0 <= args.random_cases <= 256:
        parser.error("--random-cases 必须在 0 至 256 之间")
    try:
        if args.export is not None:
            check_export(args.export)
        else:
            run_regression(args.seed, args.random_cases)
            check = ENGINE.parent.parent / "Gemmini类型数据流/脚本/check_demo.py"
            subprocess.run([sys.executable, str(check)], check=True)
            subprocess.run(["node", str(ENGINE.with_name("verify_workloads.cjs"))], check=True)
    except (VerificationError, OSError, ValueError, KeyError, IndexError, TypeError, subprocess.CalledProcessError) as error:
        print(f"验证失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
