"""Clock-level queues for independent input, accumulator and output bandwidth studies."""

import csv
from collections import defaultdict, deque
from typing import NamedTuple
from model import ROOT, Geometry, ceildiv, schedule

CASES = {
    "基线": (64, 512, 64, 256),
    "A 口减半": (32, 512, 64, 256),
    "B 口减半": (64, 256, 64, 256),
    "B 口八分之一": (64, 64, 64, 256),
    "累加减半": (64, 512, 32, 256),
    "累加四分之一": (64, 512, 16, 256),
    "写口四分之一": (64, 512, 64, 64),
}

class PortTick(NamedTuple):
    tick: int
    returned: int
    updated: int
    written: int
    update_queue: int
    write_queue: int
    final_arrivals: int
    completed_updates: int


def simulate_ports(budget, shape=(32, 96, 64), g=Geometry(32, 64, 4)):
    m, n, k = shape
    ab, bb, updates, wb = budget
    plan = schedule(g, m, ceildiv(2 * g.rows, ab), ceildiv(2 * g.tile_rows * g.cols, bb))
    blocks, segments = ceildiv(n, g.cols), ceildiv(k, g.rows)
    arrivals = defaultdict(list)
    for p in range(blocks * segments):
        q, block = divmod(p, blocks)
        width = min(g.cols, n - block * g.cols)
        for row in range(m):
            base = plan.first_issue(p) + row * plan.a + g.bottom_latency
            for x in range(ceildiv(width, g.tile_cols)):
                arrivals[base + x].append((min(g.tile_cols, width - g.tile_cols*x), q + 1 == segments))
    drain = max(arrivals)
    updateq = deque()
    pending = writeq = next_write = updated = written = t = 0
    trace = []
    while t <= drain or pending or writeq or next_write:
        groups = arrivals.get(t, ())
        count = sum(size for size, _ in groups)
        updateq.extend(groups)
        pending += count
        writeq += next_write
        next_write = 0
        room = updates
        while room and pending:
            size, last = updateq.popleft()
            amount = min(size, room)
            room -= amount
            pending -= amount
            if last:
                next_write += amount
            if amount < size:
                updateq.appendleft((size - amount, last))
        output = min(writeq, wb // 4)
        writeq -= output
        written += output
        updated += updates - room
        final_arrivals = sum(size for size, final in groups if final)
        trace.append(PortTick(t, count, updates - room, output, pending, writeq, final_arrivals, next_write))
        t += 1
    assert updated == m * n * segments and written == m * n
    return [
        t,
        drain + 1,
        round(100 * m * n * k / (t * g.rows * g.cols), 4),
        max(r.update_queue for r in trace),
        max(r.write_queue for r in trace),
    ], trace


if __name__ == "__main__":
    with (
        (ROOT / "数据/端口对照.csv").open("w", newline="") as f,
        (ROOT / "数据/端口逐拍.csv").open("w", newline="") as h,
    ):
        out, steps = [csv.writer(stream, lineterminator="\n") for stream in (f, h)]
        out.writerow(
            [
                "case",
                "a_bytes",
                "b_bytes",
                "updates",
                "write_bytes",
                "cycles",
                "resp_cycles",
                "util_pct",
                "peak_update",
                "peak_write",
            ]
        )
        steps.writerow(["case", *PortTick._fields])
        for name, budget in CASES.items():
            result, trace = simulate_ports(budget)
            out.writerow([name, *budget, *result])
            steps.writerows((name, *row) for row in trace)
