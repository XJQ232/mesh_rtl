"""Run both public tops in one library using Verilator 5 and a C++ compiler."""
import argparse
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]

def simulate(verilator, width, work, reference=None):
    listing = 'files.f' if width == 16 else 'files_k8.f'
    sources = ['-f', listing]
    if reference:
        # Only the original Mesh and Tile differ. Compile a single copy of the core.
        sources = [f'k{width}/mac_tree_core.sv', f'k{width}/mesh_scale_pkg.sv']
        for name in ('cube_core', 'gemmini'):
            sources.extend(str(reference/name/p) for p in (reference/name/listing).read_text().splitlines()[2:])
    work.mkdir(parents=True)
    cmd = [verilator, '--binary', '--timing', '--top-module', 'mesh_tb',
           '-j', '6', '--Mdir', str(work), *sources, 'tests/mesh_tb.sv']
    subprocess.run(cmd, cwd=ROOT, check=True)
    text = subprocess.check_output([work/'Vmesh_tb'], text=True)
    trace = [line for line in text.splitlines() if line.startswith(('CYCLE ', 'C ', 'G '))]
    if f'PASS K={width}' not in text or len(trace) != 78:
        raise RuntimeError(text)
    return trace

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--verilator', default='verilator')
    parser.add_argument('--reference', type=Path, help='Optional legacy release directory')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        for k in (16,8):
            trace = simulate(args.verilator,k,Path(tmp)/f'k{k}')
            if args.reference:
                old = simulate(args.verilator,k,Path(tmp)/f'old{k}',args.reference.resolve())
                if trace != old:
                    raise RuntimeError(f'K{k} trace mismatch')
            print(f'PASS K{k}: 36 cycles, 28 Cube results, 14 Gemmini results',flush=True)

if __name__ == '__main__':
    main()
