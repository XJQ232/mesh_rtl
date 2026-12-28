"""Cycle model of Cube_Core, with same-cycle issue and an external accumulator."""

import argparse
import csv
from collections import Counter, defaultdict, deque
from dataclasses import asdict, dataclass, replace
from itertools import product
from operator import mul
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def ceildiv(n, d):
    return (n + d - 1) // d


@dataclass(frozen=True)
class Config:
    m: int = 8
    n: int = 4
    k: int = 4
    commands: int = 1
    mesh_rows: int = 2
    mesh_cols: int = 2
    trees_per_tile: int = 2
    lanes: int = 4
    latency: int = 4
    a_bytes_per_tick: int = 16
    b_bytes_per_tick: int = 16
    updates_per_tick: int = 8
    write_bytes_per_tick: int = 32

    def __post_init__(self):
        if min(asdict(self).values()) < 1:
            raise ValueError("all dimensions, latencies and rates must be positive")
        if self.a_bytes_per_tick % 2 or self.b_bytes_per_tick % 2 or self.write_bytes_per_tick % 4:
            raise ValueError("input widths must contain whole BF16 words; output width whole FP32 words")


@dataclass(frozen=True)
class PanelTiming:
    waves: int
    blocks: int
    segments: int
    a_beats: int
    b_beats: int
    lead: int
    first: int
    period: int


def panel_timing(c):
    waves = ceildiv(c.m, c.mesh_rows)
    blocks = ceildiv(c.n, c.mesh_cols * c.trees_per_tile)
    segments = ceildiv(c.k, c.lanes)
    a_beats = ceildiv(2 * c.mesh_rows * c.lanes, c.a_bytes_per_tick)
    b_beats = ceildiv(2 * c.trees_per_tile * c.lanes, c.b_bytes_per_tick)
    lead = c.mesh_cols * (b_beats - 1)
    return PanelTiming(
        waves,
        blocks,
        segments,
        a_beats,
        b_beats,
        lead,
        max(a_beats - 1, lead),
        max(waves * a_beats, c.mesh_cols * b_beats),
    )


@dataclass
class Tick:
    t: int
    a_bytes: int
    b_bytes: int
    tree_issues: int = 0
    useful_macs: int = 0
    returned: int = 0
    updated: int = 0
    written: int = 0
    pending_updates: int = 0
    pending_writes: int = 0


def transfer(bus, first, size, width):
    for offset in range(0, size, width):
        bus[first + offset // width] += min(width, size - offset)


def operands(c):
    # Columns of B are stored contiguously for the dot products.
    a = [
        [[((m + 2) * (k + 1) + 3 * cmd) % 17 - 8 for k in range(c.k)] for m in range(c.m)]
        for cmd in range(c.commands)
    ]
    b = [
        [[((n + 1) * (k + 3) + 2 * cmd) % 13 - 6 for k in range(c.k)] for n in range(c.n)]
        for cmd in range(c.commands)
    ]
    return a, b


def initial(cmd, m, n):
    return cmd + m - 2 * n


def simulate(c):
    """Return scalar counters plus a per-cycle trace. Check every output vs direct GEMM."""
    a, b = operands(c)
    r, x_count, j_count, v = c.mesh_rows, c.mesh_cols, c.trees_per_tile, c.lanes
    columns = x_count * j_count
    trees = r * columns
    peak = trees * v
    timing = panel_timing(c)
    waves, blocks, segments = timing.waves, timing.blocks, timing.segments
    a_size, b_size = 2 * r * v, 2 * j_count * v
    a_beats, b_beats = timing.a_beats, timing.b_beats
    lead, first, period = timing.lead, timing.first, timing.period
    panel_count = c.commands * blocks * segments
    a_bus, b_bus = Counter(), Counter()
    west, north, returns = defaultdict(list), defaultdict(list), defaultdict(list)
    panel_ids = product(range(c.commands), range(blocks), range(segments))
    for epoch, (cmd, block, q) in enumerate(panel_ids):
        launch = first + epoch * period
        start_k = q * v
        for x in range(x_count):
            pack_start = launch - lead + x * b_beats
            transfer(b_bus, pack_start, b_size, c.b_bytes_per_tick)
            # Completed fragments wait upstream. A complete column pack enters
            # the top tile only when its first A arrives, even with a narrow port.
            assert pack_start + b_beats - 1 <= launch + x
            n0 = block * columns + x * j_count
            weights = [col[start_k : start_k + v] for col in b[cmd][n0 : n0 + j_count]]
            north[launch + x].append((epoch, 0, x, n0, weights))
        for u in range(waves):
            ready = launch + u * a_beats
            transfer(a_bus, ready - a_beats + 1, a_size, c.a_bytes_per_tick)
            for y in range(min(r, c.m - u * r)):
                m = u * r + y
                west[ready + y].append((epoch, cmd, q, m, 0, a[cmd][m][start_k : start_k + v]))

    # A local page is sampled on issue. Returned tags carry their own destination.
    pages = {}
    sums, visits = {}, Counter()
    update_fifo, write_fifo = deque(), deque()
    completed = {}
    next_write = []
    frames = []
    t = 0
    while north or west or returns or update_fifo or write_fifo or next_write or a_bus or b_bus:
        frame = Tick(t, a_bus.pop(t, 0), b_bus.pop(t, 0))
        assert frame.a_bytes <= c.a_bytes_per_tick and frame.b_bytes <= c.b_bytes_per_tick
        for epoch, y, x, n0, weights in north.pop(t, []):
            pages[y, x, epoch % 2] = (epoch, t, n0, weights)
            if y + 1 < r:
                north[t + 1].append((epoch, y + 1, x, n0, weights))
        for epoch, cmd, q, m, x, av in west.pop(t, []):
            y = m % r
            page, arrived, n0, weights = pages[y, x, epoch % 2]
            assert page == epoch and (m >= r or arrived == t)
            for j, bv in enumerate(weights):
                assert len(av) == len(bv)
                partial = sum(map(mul, av, bv))
                returns[t + c.latency].append((cmd, m, n0 + j, q, partial))
            frame.tree_issues += len(weights)
            frame.useful_macs += len(av) * len(weights)
            if x + 1 < x_count:
                west[t + 1].append((epoch, cmd, q, m, x + 1, av))
        assert frame.tree_issues <= trees
        arrivals = returns.pop(t, [])
        frame.returned = len(arrivals)
        update_fifo.extend(arrivals)
        write_fifo.extend(next_write)
        next_write = []
        # One-cycle accumulator, same-address forwarding, FIFO service. A final
        # update becomes eligible for FP32 writeback on the following tick.
        for _ in range(min(c.updates_per_tick, len(update_fifo))):
            cmd, m, n, q, partial = update_fifo.popleft()
            tag = (cmd, m, n)
            assert visits[tag] == q
            visits[tag] += 1
            value = sums.get(tag, initial(cmd, m, n)) + partial
            if q == segments - 1:
                next_write.append((tag, value))
                sums.pop(tag, None)
            else:
                sums[tag] = value
            frame.updated += 1
        for _ in range(min(c.write_bytes_per_tick // 4, len(write_fifo))):
            tag, value = write_fifo.popleft()
            assert tag not in completed
            completed[tag] = value
            frame.written += 1
        frame.pending_updates, frame.pending_writes = len(update_fifo), len(write_fifo)
        frames.append(frame)
        t += 1

    for cmd, m, n in product(range(c.commands), range(c.m), range(c.n)):
        tag = (cmd, m, n)
        assert visits[tag] == segments
        assert completed[tag] == initial(*tag) + sum(map(mul, a[cmd][m], b[cmd][n]))
    assert not sums
    work = c.commands * c.m * c.n * c.k
    output_count = c.commands * c.m * c.n
    assert sum(f.useful_macs for f in frames) == work
    assert sum(f.tree_issues for f in frames) == sum(f.updated for f in frames) == output_count * segments
    assert sum(f.written for f in frames) == output_count
    total_a = sum(f.a_bytes for f in frames)
    total_b = sum(f.b_bytes for f in frames)
    assert (total_a, total_b) == (panel_count * waves * a_size, panel_count * x_count * b_size)
    last_issue = max(f.t for f in frames if f.tree_issues)
    core_ticks = last_issue + c.latency + 1
    end_ticks = len(frames)
    shape = c.m * c.n * c.k / (waves * r * blocks * columns * segments * v)
    steady_macs = work / (panel_count * period)
    summary = dict(
        **asdict(c),
        waves=waves,
        blocks=blocks,
        segments=segments,
        panels=panel_count,
        a_beats=a_beats,
        b_beats=b_beats,
        panel_interval=period,
        peak_macs=peak,
        useful_macs=work,
        first_issue=first,
        last_issue=last_issue,
        first_return=first + c.latency,
        last_return=core_ticks - 1,
        last_write=max(f.t for f in frames if f.written),
        cycles=end_ticks,
        a_bytes=total_a,
        b_bytes=total_b,
        write_bytes=4 * output_count,
        weight_mac_per_byte=work / total_b,
        shape_pct=100 * shape,
        steady_front_pct=100 * steady_macs / peak,
        issue_pct=100 * work / (peak * (last_issue + 1)),
        core_pct=100 * work / (peak * core_ticks),
        end_pct=100 * work / (peak * end_ticks),
        tree_end_pct=100 * output_count * segments / (trees * end_ticks),
        lane_pct=100 * c.k / (segments * v),
        macs_per_tick=work / end_ticks,
        peak_mac_ticks=sum(f.useful_macs == peak for f in frames),
        update_backlog=max(f.pending_updates for f in frames),
        write_backlog=max(f.pending_writes for f in frames),
    )
    return summary, frames


SMALL = Config()
LARGE = Config(
    m=32,
    n=16,
    k=128,
    mesh_rows=4,
    mesh_cols=4,
    trees_per_tile=4,
    lanes=16,
    a_bytes_per_tick=128,
    b_bytes_per_tick=128,
    updates_per_tick=64,
    write_bytes_per_tick=256,
)


def cases():
    yield "first_wave", replace(SMALL, m=2, latency=2)
    yield "fixed", replace(SMALL, latency=2)
    yield "switch", replace(SMALL, commands=2)
    yield "cross_k", replace(SMALL, k=8, latency=6)
    for latency, commands, m in product(range(2, 9), (1, 16), (1, 2, 3, 4, 6, 8, 12, 16, 24, 32)):
        yield (
            f"reuse_m{m}_l{latency}_c{commands}",
            replace(SMALL, m=m, latency=latency, commands=commands),
        )
    yield "aligned", LARGE
    for name, m, n, k in [
        ("tail_m", 31, 16, 128),
        ("tail_n", 32, 13, 128),
        ("tail_k", 32, 16, 113),
        ("all_tails", 31, 13, 113),
        ("one_more", 33, 17, 129),
        ("tile-p", 3, 16, 896),
        ("tile-d", 1, 16, 896),
        ("fi-pq", 7, 7, 128),
        ("fi-pv", 7, 128, 7),
    ]:
        yield name, replace(LARGE, m=m, n=n, k=k)
    for name, changes in [
        ("a64", {"a_bytes_per_tick": 64}),
        ("b64", {"b_bytes_per_tick": 64}),
        ("b32", {"b_bytes_per_tick": 32}),
        ("acc32", {"updates_per_tick": 32}),
        ("acc16", {"updates_per_tick": 16}),
        ("out32", {"write_bytes_per_tick": 32}),
        ("short_k", {"k": 16}),
        ("short_k_out32", {"k": 16, "write_bytes_per_tick": 32}),
        ("short_k_acc16", {"k": 16, "updates_per_tick": 16}),
        ("stream8", {"commands": 8}),
        ("stream32", {"commands": 32}),
        ("stream8_acc16", {"commands": 8, "updates_per_tick": 16}),
        ("stream32_acc16", {"commands": 32, "updates_per_tick": 16}),
        ("wide_mesh", {"mesh_rows": 2, "mesh_cols": 8}),
        ("tall_mesh", {"mesh_rows": 8, "mesh_cols": 2}),
    ]:
        yield name, replace(LARGE, **changes)


def write_csv(path, rows):
    with path.open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, rows[0], lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({k: round(v, 6) if isinstance(v, float) else v for k, v in row.items()})


def check_timing_examples(name, frames, latency):
    # Independent counts from the four published timing diagrams. Compare every
    # clock, including empty slots and the drain after the final return.
    two_panels = [2, 6, 8, 8, 8, 8, 8, 8, 6, 2]
    issues = {
        "first_wave": [2, 4, 2],
        "fixed": [2, 6, 8, 8, 6, 2],
        "switch": two_panels,
        "cross_k": two_panels,
    }.get(name)
    if issues is None:
        return
    for frame in frames:
        t = frame.t
        assert frame.tree_issues == (issues[t] if t < len(issues) else 0)
        source = t - latency
        assert frame.returned == (issues[source] if 0 <= source < len(issues) else 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", action="store_true", help="generate the report CSVs")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "数据")
    for key, default in asdict(SMALL).items():
        parser.add_argument("--" + key.replace("_", "-"), type=int, default=default)
    args = parser.parse_args()
    if not args.suite:
        config = Config(**{key: getattr(args, key) for key in asdict(SMALL)})
        summary, _ = simulate(config)
        for key, value in summary.items():
            print(f"{key}={value}")
        return
    summaries, traces = [], []
    for name, config in cases():
        summary, frames = simulate(config)
        check_timing_examples(name, frames, config.latency)
        summaries.append({"case": name, **summary})
        if name in ("first_wave", "fixed", "switch", "cross_k", "aligned", "acc16", "short_k_out32"):
            traces.extend({"case": name, **asdict(frame)} for frame in frames)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    write_csv(args.output_dir / "利用率汇总.csv", summaries)
    write_csv(args.output_dir / "逐拍轨迹.csv", traces)
    print(f"{len(summaries)} cases, {len(traces)} trace rows; numeric checks passed")


if __name__ == "__main__":
    main()
