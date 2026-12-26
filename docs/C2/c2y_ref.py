#!/usr/bin/env python3
"""C2-Y bring-up oracle. Python standard library. Writes only to stdout."""
from collections import Counter, defaultdict
import argparse
import csv
from functools import lru_cache
import hashlib
from itertools import product
from pathlib import Path
import random
import struct
import sys

HERE = Path(__file__).resolve().parent
DIMS = (32,64,128)
LAYOUTS = ('RR','RC','CR','CC')
INDEX = list(product(DIMS,DIMS,DIMS,LAYOUTS))
REV = (0,4,2,6,1,5,3,7)


def loc(r,c,cm):
    s,f = (c,r) if cm else (r,c)
    return REV[(s>>1)&7] ^ ((f>>3)&7), ((s>>1)<<1) | (f>>6), ((s&1)<<3) | (f&7)


def beat(r,c,h,w,cm):
    return ((c*h+r) if cm else (r*w+c))//64


@lru_cache(None)
def constraints(m,n,k,layout):
    """Full rectangle deadlines, independent of the two-endpoint RTL shortcuts."""
    ac,bc = layout[0]=='C',layout[1]=='C'
    u,v = m//4,min(n//4,16)
    panels = list(product(range((n+63)//64),range(k//16)))
    if not bc:
        panels.sort(key=lambda t:t[::-1])
    out=[]
    for b,q in panels:
        a=[beat(4*i+3,16*q+15,m,k,ac)-i for i in range(u)]
        z=[beat(16*q+15,64*b+4*x+3,k,n,bc)-x for x in range(v)]
        assert max(a)==max(a[0],a[-1]) and max(z)==max(z[0],z[-1])
        out.append((b,q,max(a)+3,max(z)+3))
    return out


def schedule(shape,count=3):
    m,n,k,layout=shape
    idx=INDEX.index(shape)*3
    u,v=m//4,min(n//4,16)
    span=max(u,v)
    start=prev=-1
    feed=0
    for j in range(count):
        r=start+1
        panels=[]
        for b,q,ga,gb in constraints(*shape):
            r=max(r,feed+ga,feed+gb)
            panels.append([b,q,r+3])
            r+=span
        f0=panels[0][2]
        f=panels[-1][2]
        free=r
        get=f+8+v-1+u+(2 if n==32 else 0)
        done=get+3+m*n//64-1
        rec=dict(id=idx+j,chain_index=j,M=m,N=n,K=k,a_col=int(layout[0]=='C'),
                 b_col=int(layout[1]=='C'),a0=feed,b0=feed,a_last=feed+m*k//64-1,
                 b_last=feed+n*k//64-1,start=start,slot_free=free,first_west=f0,
                 first_north=f0,last_F=f,first_ps=f0+8,last_ps=f+8+u-1+v-1+3,
                 first_get=get,first_out=get+3,last_out=done,done=done,
                 interval=done-prev,panels=len(panels),ps_words=m*n*(k//16),
                 out_beats=m*n//64,macs=m*n*k,out_bytes=256)
        assert max(rec['a_last'],rec['b_last'])<free<done
        yield rec,panels
        start,feed,prev=done+1,free+1,done


def addresses(h,w,cm):
    per=defaultdict(dict)
    used=set()
    for i,j in product(range(h),range(w)):
        t=beat(i,j,h,w,cm)
        bank,addr,lane=loc(i,j,cm)
        key=(bank,addr)
        assert addr<128 and bank<8 and lane<16
        assert (bank,addr,lane) not in used
        used.add((bank,addr,lane))
        per[t][key]=per[t].get(key,0)|(1<<lane)
    assert len(per)==h*w//64
    for wp in per.values():
        assert len(wp)==len({p[0] for p in wp})
        assert sum(v.bit_count() for v in wp.values())==64
        assert all(x in (0xff,0xff00,0xffff) for x in wp.values())
    return per


def cwords(m,n):
    """Output beat index -> eight pairs (bank, address), low 32-bit lane first."""
    for t in range(m*n//64):
        yield [(((8*w+64*t)//n%4)*8+((8*w+64*t)%n%64)//8,
                ((8*w+64*t)%n//64)*32+(8*w+64*t)//n//4) for w in range(8)]


def verify_calendar(shape,row,panels,inputs):
    m,n,k,ly=shape
    u,v=m//4,min(n//4,16)
    old=set()
    forwarded=0
    updates={}
    stamps={}
    room=row['start']+1
    for b,q,f in panels:
        first_read=f-3
        # At the preceding edge of an idle panel the installed-prefix predicate
        # must still be false. At the first read it must be true.
        for t in (first_read-1,first_read):
            if t<room:
                continue
            wa=min(m*k//64,max(0,t-row['a0']-2))
            wb=min(k*n//64,max(0,t-row['b0']-2))
            a0,a1=[beat(i,q*16+15,m,k,ly[0]=='C') for i in (3,m-1)]
            b0,b1=[beat(q*16+15,j,k,n,ly[1]=='C') for j in (b*64+3,min(n,b*64+64)-1)]
            ok=(wa>a0 and wa+u>a1+1 and wb>b0 and wb+v>b1+1)
            assert ok==(t==first_read)
        room=first_read+max(u,v)
        for h,w,cm,ax,ay,rx,ry,steps,write in [
          (m,k,ly[0]=='C',4,16,0,16*q,u,inputs[0]),
          (k,n,ly[1]=='C',16,4,16*q,64*b,v,inputs[1])]:
            for phase in range(steps):
                t=f-3+phase
                seen={}
                for i,j in product(range(ax),range(ay)):
                    r=rx+i+(phase*ax if ax==4 else 0)
                    c=ry+j+(phase*ay if ax==16 else 0)
                    bank,addr,lane=loc(r,c,cm)
                    assert seen.setdefault(bank,addr)==addr
                    assert row['a0']+beat(r,c,h,w,cm)+3<=t
                    assert (bank,addr) not in write.get(t-row['a0']-2,{})
                assert len(seen)==(8 if (ax==4)==cm else 4)
        for i,g,w in product(range(u),range(4),range(v//2)):
            bank,addr=g*8+w,32*b+i
            t=f+i+8+g+2*w+1
            assert (bank,t) not in updates and addr<64
            if q:
                old.add((bank,t))
                assert t-stamps[bank,addr]>=4
                forwarded+=t-stamps[bank,addr]<=5
            else:
                assert (bank,addr) not in stamps
            stamps[bank,addr]=t
            updates[bank,t]=addr
    assert room==row['slot_free']
    for offset,words in enumerate(cwords(m,n)):
        assert len(set(bank for bank,_ in words))==8
        for bank,addr in words:
            t=row['first_get']+offset
            assert (bank,t) not in old
            gap=t-stamps.pop((bank,addr))
            assert gap>=4
            forwarded+=gap<=5
    assert not stamps and 8*len(updates)==row['ps_words']
    return forwarded


def stimulus(shape,j):
    """Integer numerators for exactly representable BF16 values, same seeds as VCS."""
    m,n,k,ly=shape
    rng=random.Random(f"{20261218+j}-{m}-{n}-{k}-{int(ly[0]=='C')}-{int(ly[1]=='C')}")
    a=[[rng.randrange(-127,128) for _ in range(k)] for _ in range(m)]
    b=[[rng.randrange(-127,128) for _ in range(n)] for _ in range(k)]
    a[0][0]=b[-1][-1]=0
    a[-1]=[1]*k
    for z in range(k//2):
        b[z+k//2][0]=-b[z][0]
    return a,b


def fp(x):
    return struct.unpack('<I',struct.pack('<f',x/64))[0]


def bf(x):
    return fp(8*x)>>16


def pack(items,bits):
    return sum(n<<(bits*i) for i,n in enumerate(items))


def inputs(matrix,cm):
    rows=zip(*matrix) if cm else matrix
    blob=[bf(v) for row in rows for v in row]
    return [pack(blob[i:i+64],16) for i in range(0,len(blob),64)]


def returns(a,b):
    bt=list(zip(*b))
    for row in a:
        for col in bt:
            yield fp(sum(x*y for x,y in zip(row,col)))


def pin_rows(shape,count):
    m,n,k,ly=shape
    u,v=m//4,min(16,n//4)
    frames=defaultdict(Counter)
    for j,(rec,panels) in enumerate(schedule(shape,count)):
        a,b=stimulus(shape,j)
        frames[rec['start']]['start']=1
        frames[rec['slot_free']]['slot_free']=1
        frames[rec['slot_free']]['preload']=int(j+1<count)
        frames[rec['done']]['done']=1
        for name,mat,cm in [('a',a,ly[0]=='C'),('b',b,ly[1]=='C')]:
            for i,payload in enumerate(inputs(mat,cm)):
                frame=frames[rec['a0']+i]
                assert not frame[name+'_valid']
                frame[name+'_valid']=1
                frame[name+'_data']=payload
        for blk,q,f in panels:
            for x in range(v):
                t=f+x
                assert not frames[t]['north_v']
                frames[t]['north_v']=1<<x
                frames[t]['north_b']=pack((bf(b[q*16+d][64*blk+4*x+l])
                    for d in range(16) for l in range(4)),16)
            for i,y in product(range(u),range(4)):
                r=4*i+y
                t=f+i+y
                vec=a[r][q*16:q*16+16]
                assert not frames[t]['west_v']>>y&1
                frames[t]['west_v']|=1<<y
                frames[t]['west_a']|=pack(map(bf,vec),16)<<(256*y)
                for x in range(v):
                    p=16*y+x
                    ans=[sum(vec[d]*b[q*16+d][64*blk+4*x+l] for d in range(16)) for l in range(4)]
                    ps=frames[t+x+8]
                    assert not ps['ps_v']>>p&1
                    ps['ps_v']|=1<<p
                    ps['ps_data']|=pack(map(fp,ans),32)<<(128*p)
        out=list(returns(a,b))
        for i in range(m*n//64):
            t=rec['first_out']+i
            frames[t]['out_valid']=1
            frames[t]['out_data']=pack(out[64*i:64*i+64],32)
    for t in range(-1,rec['done']+1):
        f=frames[t]
        yield dict(t=t,M=m,N=n,K=k,a_col=int(ly[0]=='C'),b_col=int(ly[1]=='C'),
                   **{k:f[k] for k in WIDTH})


WIDTH=dict(start=1,preload=1,slot_free=1,a_valid=1,b_valid=1,a_data=1024,b_data=1024,
           west_v=4,west_a=1024,north_v=16,north_b=1024,north_d=48,ps_v=64,ps_data=8192,
           out_valid=1,out_data=2048,done=1)
MASKS={'a_data':('a_valid',1024),'b_data':('b_valid',1024),'west_a':('west_v',256),
       'north_b':('north_v',1024),'ps_data':('ps_v',128),'out_data':('out_valid',2048)}


def emit_pins(shape,count):
    out=csv.writer(sys.stdout,lineterminator='\n')
    for j,r in enumerate(pin_rows(shape,count)):
        if not j:
            out.writerow(r)
        out.writerow(f"{v:0{(WIDTH[k]+3)//4}x}" if k in WIDTH else v for k,v in r.items())


def array_input(shape,count):
    """Headerless stimulus for the SystemVerilog replay example in README.md."""
    for r in pin_rows(shape,count):
        print(r['t'],r['start'],r['M'],r['N'],r['K'],f"{r['west_v']:x}",
              f"{r['west_a']:0256x}",f"{r['north_v']:04x}",f"{r['north_b']:0256x}")


def compare(file,shape,count):
    """Accept full width hexadecimal strings. Ignore invalid lanes only."""
    with Path(file).open(newline='') as src:
        data=csv.DictReader(src)
        fields=data.fieldnames or []
        assert len(set(fields))==len(fields) and 't' in fields and set(fields)<=set(WIDTH)|{'t','M','N','K','a_col','b_col'}
        assert 'ps_data' in fields or 'out_data' in fields,'need ps_data or out_data'
        for rec in pin_rows(shape,count):
            t=rec['t']
            got=next(data,None)
            assert got is not None and None not in got and int(got['t'])==t, f'missing or shifted t={t}'
            for key in fields:
                if key not in WIDTH:
                    assert int(got[key])==rec[key],(t,key)
                    continue
                val=got[key].strip().lower()
                digits=(WIDTH[key]+3)//4
                assert len(val)==digits, (t,key,'hex width',digits)
                if key in MASKS:
                    en,width=MASKS[key]
                    mask=rec[en] if key in ('west_a','ps_data') else bool(rec[en])
                    size=width//4
                    for i in range(digits//size):
                        if mask>>i&1:
                            part=val[digits-(i+1)*size:digits-i*size]
                            expect=(rec[key]>>(i*width))&((1<<width)-1)
                            assert part==f"{expect:0{size}x}",(t,key,'slice',i,'expected',hex(expect),'got',part)
                else:
                    assert val==f"{rec[key]:0{digits}x}",(t,key,rec[key],val)
        assert next(data,None) is None,'extra trace rows'
    print('PASS',shape,count,'commands, matched',','.join(fields))


def all_cases():
    for shape in INDEX:
        m,n,k,ly=shape
        runs=list(schedule(shape))
        first,p=runs[0]
        yield dict(M=m,N=n,K=k,layout=ly,id=first['id'],F=' '.join(str(t) for b,q,t in p),
                   first_ps=first['first_ps'],last_ps=first['last_ps'],free=first['slot_free'],
                   first_get=first['first_get'],first_out=first['first_out'],done=first['done'],
                   T=first['done']+1,I=runs[1][0]['interval'],done2=runs[1][0]['done'],done3=runs[2][0]['done'])


def records(path):
    with path.open(newline='') as f:
        return [{k:int(v) for k,v in row.items()} for row in csv.DictReader(f)]


def audit(run=None):
    total=Counter()
    if run:
        timings=records(run/'timing.csv')
        streams=records(run/'stream.csv')
        plist=defaultdict(list)
        for p in records(run/'panels.csv'):
            plist[p['id']].append([p['b'],p['q'],p['F']])
        assert len(timings)==len(streams)==len(plist)==324
        assert 'PASS stream tests=324 cube=1 R=4 X=16 D=16 J=4 OB=256' in (run/'sim.log').read_text()
        assert (run/'sim.status').read_text().strip()=='0'
        vector=hashlib.sha256(b'324\n')
        feed=hashlib.sha256()
    for shape in INDEX:
        m,n,k,ly=shape
        ab=addresses(m,k,ly[0]=='C'),addresses(k,n,ly[1]=='C')
        cold,second,third=list(schedule(shape))
        assert second[0]['interval']==third[0]['interval']
        for j,(rec,panels) in enumerate((cold,second,third)):
            forwarded=verify_calendar(shape,rec,panels,ab)
            total.update(commands=1,panels=len(panels),ps=rec['ps_words'],out=m*n,bypass_words=forwarded)
            if run:
                idx=rec['id']
                assert panels==plist[idx]
                for observed in [timings[idx],streams[idx]]:
                    for key,value in observed.items():
                        assert value==rec[key],(idx,key,value,rec[key])
                a,b=stimulus(shape,j)
                vector.update(f"{m} {n} {k} {rec['a_col']} {rec['b_col']} 0 0\n".encode())
                for mat,cm in [(a,ly[0]=='C'),(b,ly[1]=='C')]:
                    for word in inputs(mat,cm):
                        line=f"{word:0256x}\n".encode()
                        vector.update(line)
                        feed.update(line)
                gold=list(returns(a,b))
                for pos in range(0,len(gold),32):
                    vector.update(f"{pack(gold[pos:pos+32],32):0256x}\n".encode())
    if run:
        for name,digest in [('vectors',vector),('inputs',feed)]:
            assert hashlib.sha256((run/(name+'.txt')).read_bytes()).digest()==digest.digest(),name
    expected=list(all_cases())
    with (HERE/'cases.csv').open(newline='') as src:
        assert list(csv.DictReader(src))==[{k:str(v) for k,v in r.items()} for r in expected]
    print('PASS',dict(total),'including VCS events, stimulus and golden vectors' if run else 'model + cases.csv')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--case',nargs=3,type=int,choices=DIMS,metavar=('M','N','K'),default=[64]*3)
    parser.add_argument('--layout',choices=LAYOUTS,default='CR')
    parser.add_argument('--jobs',choices=[1,2,3],type=int,default=1)
    mode=parser.add_mutually_exclusive_group()
    mode.add_argument('--pins',action='store_true')
    mode.add_argument('--array-in',action='store_true',help='array replay stimulus for README.md')
    mode.add_argument('--compare',type=Path)
    mode.add_argument('--check',action='store_true')
    mode.add_argument('--archive',type=Path,metavar='VCS_RUN')
    args=parser.parse_args()
    shape=(*args.case,args.layout)
    if args.check or args.archive:
        audit(args.archive)
    elif args.pins:
        emit_pins(shape,args.jobs)
    elif args.array_in:
        array_input(shape,args.jobs)
    elif args.compare:
        compare(args.compare,shape,args.jobs)
    else:
        for row,panels in schedule(shape,args.jobs):
            print(' '.join(f'{k}={v}' for k,v in row.items()))
            print('b q read F')
            for b,q,f in panels:
                print(b,q,f-3,f)


if __name__=='__main__':
    if not __debug__:
        raise RuntimeError('Do not disable assertions')
    main()
