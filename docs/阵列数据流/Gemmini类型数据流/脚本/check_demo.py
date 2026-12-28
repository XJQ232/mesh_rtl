"""Compare the independent browser model with clock-level Python link and tile events."""

import json
import random
import subprocess
from collections import defaultdict, deque
from model import ROOT, Geometry, EXAMPLES, example, simulate, metrics
from ports import simulate_ports

rng = random.Random(9201)
cases = []


def collect(g, a, b, preset=None):
    result, events = simulate(g, a, b)
    # Test every event for teaching cases, and select reproducible clocks for wider sweeps.
    sampled = events if preset else rng.sample(events, min(75, len(events)))
    m,n,k=len(a),len(b[0]),len(b)
    stats=metrics(g,(m,n,k))
    frames=[[0]*7 for _ in range(stats["cycles"])]
    for e in events:
        if e["t"] >= stats["cycles"]:
            assert e["kind"] != "submit"
            continue
        counts=frames[e["t"]]
        q,block=divmod(e["p"],(n+g.cols-1)//g.cols)
        lanes=max(0,min(4,k-q*g.rows-4*e["y"]))
        cols=max(0,min(4,n-block*g.cols-4*e["x"]))
        if e["kind"]=="B":
            counts[5]+=1
        elif e["kind"]=="issue":
            counts[0]+=lanes*cols
            counts[1]+=cols if lanes else 0
            counts[6]+=1
        elif e["kind"]=="result":
            counts[2]+=cols if lanes else 0
        elif e["kind"]=="submit":
            assert len(e["out"]) == cols and e["y"] == g.R - 1
            counts[3]+=cols
            counts[4]+=cols if e["complete"] else 0
    cases.append(
        dict(
            config=dict(rows=g.rows, cols=g.cols, L=g.latency, A=a, B=b),
            name=preset,
            C=result,
            cycles=metrics(g, (len(a), len(b[0]), len(b)))["cycles"],
            events=sampled, frames=frames,
        )
    )


for name in EXAMPLES:
    collect(*example(name), preset=name)
# The preceding full block continues to return after the one-column tail.
collect(Geometry(4, 64, 2), [[1]*4], [[1]*65 for _ in range(4)])
for i in range(42):
    g = Geometry(rng.choice([4, 8, 16, 32]), rng.choice([4, 8, 12, 24]), 2 + i % 7)
    m, n, k = (rng.randint(1, 18) for _ in range(3))
    collect(
        g,
        [[rng.randint(-20, 20) / 4 for _ in range(k)] for _ in range(m)],
        [[rng.randint(-20, 20) / 4 for _ in range(n)] for _ in range(k)],
    )

# Expand submissions into individual FP32 addresses to check the batched port queues.
geometry = Geometry(8, 16, 3)
m, n, k = 9, 19, 18
_, port_events = simulate(geometry, [[1]*k for _ in range(m)], [[1]*n for _ in range(k)])
arrivals = defaultdict(list)
for e in sorted(port_events, key=lambda e: (e["t"], e["p"], e.get("m", 0), e["x"])):
    if e["kind"] == "submit":
        arrivals[e["t"]].extend([e["complete"]] * len(e["out"]))
for update_cap, write_cap in [(16,16), (3,16), (16,2)]:
    _, trace = simulate_ports((16,128,update_cap,4*write_cap), (m,n,k), geometry)
    fifo, writable, final_updates = deque(), 0, 0
    for sample in trace:
        t = sample.tick
        writable += final_updates
        fifo.extend(arrivals[t])
        served = min(update_cap, len(fifo))
        final_updates = sum(fifo.popleft() for _ in range(served))
        issued = min(write_cap, writable)
        writable -= issued
        assert tuple(sample[1:]) == (len(arrivals[t]), served, issued, len(fifo), writable,
                                     sum(arrivals[t]), final_updates)
    assert not (fifo or writable or final_updates)

adapter = """
const assert=require('node:assert/strict');
require('./gemmini_engine.js');require('./gemmini_examples.js');require('./gemmini_view.js');
for(const c of JSON.parse(require('node:fs').readFileSync(0))) {
  if(c.name)assert.deepEqual(GemminiExamples[c.name],c.config);
  const s=GemminiWS.simulate(c.config);
  assert.deepEqual(s.C,c.C);assert.equal(s.cycles,c.cycles);
  const xs=Array.from({length:s.X},(_,x)=>x);
  assert(xs.some(x=>s.response(s.cycles-1,x)));assert(xs.every(x=>!s.response(s.cycles,x)));
  const view=GemminiLab.study({meshRow:s.R,meshColumn:s.X,tileRow:4,tileColumn:4,L:s.L,tasks:[c.config]});
  const keys=['validMACs','treeIssues','results','submitted','completes','weightWrites','activationArrivals'];
  assert.deepEqual(view.frames.map(f=>keys.map(k=>f.counts[k])),c.frames);
  for(const e of c.events) {
    const v=s.probe(e.t,e.y,e.x);
    const tile=view.localAt(e.t,e.y,e.x);
    if(e.y<s.R-1)assert.equal(tile.submission,null);
    if(e.kind==='B' || e.kind==='transit'){
      assert.equal(v.packet.panel.id,e.p);assert.equal(v.packet.dest,e.dest);
      assert.equal(v.packet.local,e.kind==='B');assert.deepEqual(v.incoming,e.w);
      assert.equal(e.kind==='B' ? tile.weight.id : tile.transit.panel.id,e.p);
    }else if(e.kind==='issue'){
      assert.equal(v.issue.panel.id,e.p);assert.equal(v.issue.m,e.m);assert.equal(v.bypass,e.bypass);
      assert.equal(tile.activation.id,e.p);assert.equal(tile.issue.m,e.m);
      if(e.y===0) assert.equal(tile.pin,null);
      else {
        const upper=s.probe(e.t,e.y-1,e.x);
        assert.deepEqual([tile.pin.id,tile.pin.m],[upper.result.panel.id,upper.result.m]);
        assert.deepEqual(upper.returning.out,e.pin);
      }
      for(const key of ['a','w','pin','out']) assert.deepEqual(v.inputs[key],e[key]);
    }else if(e.kind==='result'){
      assert.equal(v.result.panel.id,e.p);assert.equal(v.result.m,e.m);
      if(4*e.x<v.result.panel.width) {
        assert.equal(tile.returned.id,e.p);assert.equal(tile.returned.m,e.m);
      }else assert.equal(tile.returned,null);
      assert.deepEqual(v.returning.out,e.out);
    }else{
      const r=s.response(e.t,e.x);
      assert.deepEqual([r.panel.id,r.m,r.n,r.complete,r.sums,r.totals],[e.p,e.m,e.n0,e.complete,e.out,e.total]);
      assert.deepEqual(tile.submission,r);
      for(let j=0;j<r.sums.length;j++){
        const h=view.historyFor(0,r.m,r.n+j)[r.panel.q];
        assert.deepEqual([h.tick,h.partial,h.total,h.complete],[e.t,e.out[j],e.total[j],e.complete]);
      }
    }
  }
}
const {split,first}=GemminiExamples;
const square=Array.from({length:32},()=>Array(32).fill(1));
const command={A:square,B:square};
const standard=GemminiLab.study({meshRow:4,meshColumn:4,tileRow:4,tileColumn:4,L:4,tasks:[command,command]});
for(const [t,submitted,completes] of [[18,0,0],[19,4,0],[20,8,0],[21,12,0],[22,16,0],
  [82,16,0],[83,16,4],[84,16,8],[85,16,12],[86,16,16],[277,4,4]]) {
  const c=standard.frames[t].counts;
  assert.deepEqual([c.submitted,c.completes],[submitted,completes]);
}
for(let n=0;n<16;n++) {
  const x=Math.floor(n/4), h=standard.historyFor(0,0,n);
  assert.deepEqual(h.map(e=>[e.tick,e.total,e.complete]),[[19+x,16,false],[83+x,32,true]]);
}
assert.equal(standard.cycles,278);
const tail=GemminiLab.study({meshRow:4,meshColumn:4,tileRow:4,tileColumn:4,L:4,
  tasks:[{A:[Array(32).fill(1)],B:Array.from({length:32},()=>Array(6).fill(1))}]});
assert.deepEqual(tail.response(20,1).sums,[16,16]);
assert.equal(tail.response(21,2),null);
assert.equal(tail.cycles,25);
assert.deepEqual([tail.totals.submitted,tail.totals.completes],[12,6]);
assert.deepEqual([19,20,23,24].map(t=>[tail.frames[t].counts.submitted,tail.frames[t].counts.completes]),
                 [[4,0],[2,0],[4,4],[2,2]]);
assert.equal(standard.frames[22].counts.results,64);
const batch=GemminiLab.study({meshRow:2,meshColumn:2,tileRow:4,tileColumn:4,L:4,tasks:[split,first]});
assert.deepEqual(batch.panels.map(p=>p.start),[1,5,9]);
assert.equal(batch.historyFor(0,0,0).at(-1).total,209);
assert.equal(batch.historyFor(1,0,0)[0].tick,17);
assert.equal(batch.frames[14].counts.completes,8);
assert.equal(batch.totals.validMACs,4*8*16+2*8*8);
const three=GemminiLab.study({meshRow:2,meshColumn:2,tileRow:4,tileColumn:4,L:4,tasks:[split,first,split]});
assert.deepEqual(three.panels.map(p=>p.task),[0,0,1,2,2]);
assert.deepEqual(three.results,[batch.results[0],batch.results[1],batch.results[0]]);
assert.equal(three.historyFor(2,0,0).at(-1).total,209);
assert.throws(()=>GemminiWS.simulate({...first,tasks:[first,split,first,split]}),RangeError);
const unequal=GemminiLab.study({meshRow:1,meshColumn:1,tileRow:4,tileColumn:4,L:3,
  tasks:[{A:Array.from({length:7},()=>[1]),B:[[2]]},{A:[[1,2,3,4,5]],B:[[1],[1],[1],[1],[1]]}]});
assert.deepEqual(unequal.panels.map(p=>p.F),[0,7,8]);
assert.deepEqual(unequal.results[1],[[15]]);
assert.equal(unequal.historyFor(1,0,0)[1].tick,11);
const g=GemminiWS.simulate(GemminiExamples.split);
assert.equal(g.probe(1,0,0).bypass,true);
assert.equal(g.probe(1,1,0).packet.local,true);assert.equal(g.probe(1,1,0).issue,null);
assert.equal(g.probe(2,1,1).packet.local,true);
assert.equal(g.probe(5,0,0).returning.out[0],30);assert.equal(g.probe(5,1,0).inputs.pin[0],30);
assert.equal(g.response(13,0).totals[0],209);
for(const opts of [{rows:6},{cols:0},{L:9}])assert.throws(()=>GemminiWS.simulate({...GemminiExamples.first,...opts}));
"""
subprocess.run(
    ["node", "-e", adapter],
    cwd=ROOT.parent / "数据流演示",
    input=json.dumps(cases),
    text=True,
    check=True,
)
print(f"{len(cases)} Python/JS comparisons, {sum(len(c['events']) for c in cases)} events passed")
