"""Recreate the two text inputs consumed by tb/l0_tb.sv in a fresh run directory."""
import argparse
from pathlib import Path

from c2y_ref import INDEX, inputs, pack, returns, stimulus


def write_vectors(vectors, feeds):
    print(3 * len(INDEX), file=vectors)
    for shape in INDEX:
        m, n, k, layout = shape
        ac, bc = (int(c == "C") for c in layout)
        for job in range(3):
            a, b = stimulus(shape, job)
            print(m, n, k, ac, bc, 0, 0, file=vectors)
            for matrix, col_major in ((a, ac), (b, bc)):
                for word in inputs(matrix, col_major):
                    line = f"{word:0256x}\n"
                    vectors.write(line)
                    feeds.write(line)
            gold = list(returns(a, b))
            for i in range(0, len(gold), 32):
                print(f"{pack(gold[i:i + 32], 32):0256x}", file=vectors)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path, help="existing simulation working directory")
    dest = parser.parse_args().run_dir
    if (dest / "inputs.txt").exists() or (dest / "vectors.txt").exists():
        parser.error("inputs.txt or vectors.txt already exists")
    with (dest / "vectors.txt").open("x", newline="\n") as vectors, \
         (dest / "inputs.txt").open("x", newline="\n") as feeds:
        write_vectors(vectors, feeds)
