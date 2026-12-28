"""Rectangular combinational tile (default 4x4), one-hop A/B links, registered tile result at issue + L."""

from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TILE = 4


def ceildiv(n, d):
    return (n + d - 1) // d


@dataclass(frozen=True)
class Geometry:
    rows: int
    cols: int
    latency: int
    tile_rows: int = TILE
    tile_cols: int = TILE

    def __post_init__(self):
        if min(self.rows, self.cols, self.latency, self.tile_rows, self.tile_cols) < 1:
            raise ValueError("array dimensions, tile dimensions and latency must be positive")
        if self.rows % self.tile_rows or self.cols % self.tile_cols:
            raise ValueError("tile dimensions must divide the corresponding PE dimensions")

    @property
    def R(self):
        return self.rows // self.tile_rows

    @property
    def X(self):
        return self.cols // self.tile_cols

    @property
    def bottom_latency(self):
        return self.R * self.latency


@dataclass(frozen=True)
class Schedule:
    first: int
    step: int
    pair: int
    a: int
    b: int

    def first_issue(self, panel):
        return self.first + (panel // 2) * self.pair + (panel % 2) * self.step


def schedule(g, m, a=1, b=1):
    # b cycles gather one strip spanning all tile columns; release staggered packets
    # only after assembly. All writes to the same page must follow its last read.
    step = max(m * a, g.R * b)
    page_distance = (m - 1) * a + (g.R - 1) * g.latency + 1
    return Schedule(max(g.R * b - 1, a - 1), step, max(2 * step, page_distance), a, b)


def metrics(g, shape, fixed=False, commands=1):
    m, n, k = shape
    blocks, segments = ceildiv(n, g.cols), ceildiv(k, g.rows)
    panels = commands * blocks * segments
    a = b = 1
    if fixed:
        # The receiver accepts whole tile-column groups, up to 64 FP32s/tick.
        groups = 64 // g.tile_cols
        if groups == 0:
            raise ValueError("a tile-column group exceeds the fixed receiver width")
        a = max(ceildiv(2 * g.rows, 128), ceildiv(g.X, groups))
        b = ceildiv(2 * g.tile_rows * g.cols, 128)
    s = schedule(g, m, a, b)
    last_x = ((n - 1) % g.cols) // g.tile_cols
    last_group = s.first_issue(panels - 1) + last_x
    if blocks > 1:
        # A preceding full N block can still be returning after the tail.
        last_group = max(last_group, s.first_issue(panels - 2) + g.X - 1)
    last = last_group + (m - 1) * a + g.bottom_latency
    end = last + 1
    macs = commands * m * n * k
    peak = g.rows * g.cols
    shape_pct = 100 * n * k / (blocks * segments * peak)
    return dict(
        panels=panels,
        a_stride=a,
        b_beats=b,
        first_issue=s.first,
        first_partial=s.first + g.bottom_latency,
        first_complete=s.first_issue((segments - 1) * blocks) + g.bottom_latency,
        one_panel_gap=s.step,
        two_panel_gap=s.pair,
        page_wait=s.pair - 2 * s.step,
        last_return=last,
        cycles=end,
        useful_macs=macs,
        shape_pct=shape_pct,
        steady_pct=shape_pct * 2 * m / s.pair,
        util_pct=100 * macs / (end * peak),
        macs_per_tick=macs / end,
    )


def resident(g, shape, fixed):
    """C slabs of at most 16384 actual FP32 elements, prioritizing M reuse."""
    m, n, k = shape
    rows = min(m, 16384 // min(n, g.cols))
    cols = max(g.cols, (16384 // rows // g.cols) * g.cols)
    groups = total = 0
    for y in range(0, m, rows):
        for x in range(0, n, cols):
            slab = min(m - y, rows), min(n - x, cols), k
            assert slab[0] * slab[1] <= 16384
            groups += 1
            total += metrics(g, slab, fixed)["cycles"]
    return groups, total


EXAMPLES = {
    "first": (2, 8, 8, 2),
    "fixed": (8, 8, 8, 2),
    "switch": (9, 16, 8, 4),
    "split": (4, 8, 16, 4),
}


def example(name):
    m, n, k, L = EXAMPLES[name]
    a = [
        [
            (r + 1 if i == 0 else ((2 * i + r) % 7) - 2) if r < 8 else (5 if r == 8 else 0)
            for r in range(k)
        ]
        for i in range(m)
    ]
    b = [
        [
            ((r + 1) * (1 if j % 2 == 0 else -1)) * (1 if j < 8 else -1) if r < 8 else int(r - 8 == j)
            for j in range(n)
        ]
        for r in range(k)
    ]
    return Geometry(8, 8, L), a, b


def simulate(g, A, B, fixed=False):
    """Clock simulation with actual link deliveries, tag-checked psums and two local pages."""
    m, k, n = len(A), len(B), len(B[0])
    stats = metrics(g, (m, n, k), fixed)
    sched = schedule(g, m, stats["a_stride"], stats["b_beats"])
    weights, activations, due = (defaultdict(list) for _ in range(3))
    for p in range(stats["panels"]):
        q, block = divmod(p, ceildiv(n, g.cols))
        F = sched.first_issue(p)
        for y in range(g.R):
            k0 = q * g.rows + g.tile_rows * y
            for x in range(g.X):
                n0 = block * g.cols + g.tile_cols * x
                w = [
                    [B[r][j] if r < k and j < n else 0 for j in range(n0, n0 + g.tile_cols)]
                    for r in range(k0, k0 + g.tile_rows)
                ]
                weights[F + x - y].append((0, x, y, p, w))
            for row in range(m):
                a = [A[row][r] if r < k else 0 for r in range(k0, k0 + g.tile_rows)]
                activations[F + row * sched.a + y * g.latency].append((y, 0, p, row, a))
    pages = {}
    reads = defaultdict(int)
    C = [[0] * n for _ in range(m)]
    events = []

    def record(t, y, x, kind, p, **fields):
        events.append(dict(t=t, y=y, x=x, kind=kind, p=p, **fields))

    valid_macs = 0
    # Physically forwarded, masked columns can drain later than the last useful C.
    end = sched.first_issue(stats["panels"] - 1) + (m - 1) * sched.a + g.bottom_latency + g.X
    last_submit = None
    for t in range(end):
        for y, x, dest, p, w in weights.pop(t, []):
            record(t, y, x, "B" if y == dest else "transit", p, dest=dest, w=w)
            if y < dest:
                weights[t + 1].append((y + 1, x, dest, p, w))
            else:
                if p >= 2:
                    assert reads[y, x, p - 2] == m, ("page overwritten", t, y, x, p)
                pages[y, x, p % 2] = (p, w, t)
        psums = {}
        submitted = 0
        for y, x, p, row, out in due.pop(t, []):
            record(t, y, x, "result", p, m=row, out=out)
            if y + 1 < g.R:
                psums[y + 1, x, p, row] = out
            else:
                q, block = divmod(p, ceildiv(n, g.cols))
                n0 = block * g.cols + g.tile_cols * x
                values = out[:max(0, min(g.tile_cols, n - n0))]
                if values:
                    for j, value in enumerate(values, n0):
                        C[row][j] += value
                    record(t, y, x, "submit", p, m=row, n0=n0, out=values,
                           total=C[row][n0:n0+len(values)], complete=q == ceildiv(k, g.rows)-1)
                    submitted += len(values)
                    last_submit = t
        for y, x, p, row, a in activations.pop(t, []):
            tag, w, write = pages[y, x, p % 2]
            assert tag == p
            pin = psums.pop((y, x, p, row)) if y else [0] * g.tile_cols
            out = [pin[j] + sum(a[i] * w[i][j] for i in range(g.tile_rows)) for j in range(g.tile_cols)]
            record(t, y, x, "issue", p, m=row, a=a, w=w, pin=pin, out=out, bypass=(t == write))
            reads[y, x, p] += 1
            q, block = divmod(p, ceildiv(n, g.cols))
            valid_macs += max(0, min(g.tile_rows, k - q * g.rows - g.tile_rows * y)) * max(
                0, min(g.tile_cols, n - block * g.cols - g.tile_cols * x)
            )
            due[t + g.latency].append((y, x, p, row, out))
            if x + 1 < g.X:
                activations[t + 1].append((y, x + 1, p, row, a))
        assert not psums
        if fixed:
            assert submitted * 4 <= 256
    assert last_submit == stats["last_return"]
    assert not any((activations, weights, due))
    assert valid_macs == m * n * k
    assert C == [[sum(A[i][r] * B[r][j] for r in range(k)) for j in range(n)] for i in range(m)]
    return C, events


if __name__ == "__main__":
    import random

    rng = random.Random(4917)
    for case in range(100):
        g = Geometry(rng.choice([4, 8, 12]), rng.choice([4, 8, 16]), rng.randint(2, 8))
        m, n, k = (rng.randint(1, 19) for _ in range(3))
        A = [[rng.randrange(-8, 9) / 4 for _ in range(k)] for _ in range(m)]
        B = [[rng.randrange(-8, 9) / 4 for _ in range(n)] for _ in range(k)]
        simulate(g, A, B)
    # Multi-beat input assembly and rectangular geometry.
    simulate(Geometry(96, 32, 5), [[1] * 97], [[1] * 33 for _ in range(97)], True)
    print("101 clock-level GEMMs, page lifetimes, links and matrix products passed")
