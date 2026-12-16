"""Build the full MakeHuman body mesh ("Detailed body mesh") that ships inside Posewright.

The body is the MakeHuman base mesh hm08 (CC0) without its hands and feet (those come from
build_runtime.py and are added at runtime), plus the two eyeball helper spheres.
It is stored in MakeHuman's own rest pose (A-pose), uniformly scaled to a 172 cm adult with
the soles at y = 0. Posewright retargets it onto the figure's bones at runtime (see
src/poser/bodyParts.ts), so it follows every proportion slider.

Run (see README.md in this folder):
  MH_WORK=<work folder> python tools/makehuman/build_body.py src/poser/makehumanBody.data.ts
"""
import sys, os, json, base64
START = os.getcwd()
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.environ.get('MH_WORK', os.getcwd())
sys.path.insert(0, HERE)
os.chdir(ROOT)
import numpy as np
import build_parts as bp
from mh_common import SRC

V, F, W, B = bp.V, bp.F, bp.W, bp.B
BUDGET = int(os.environ.get('MH_BODY_TRIS', '9000'))
REF_HEIGHT = 1.72  # matches REF_PARAMS in bodyParts.ts (dump-segments.ts "default")

def body_map(b):
    side = b[-2:] if b.endswith(('.L', '.R')) else ''
    n = b[:-2] if side else b
    if n in ('root', 'spine05', 'pelvis'): return 'hips'
    if n == 'spine04': return 'spine'
    if n == 'spine03': return 'abdomen'
    if n in ('spine02', 'spine01', 'breast', 'clavicle'): return 'chest'
    if n.startswith('shoulder') or n.startswith('upperarm'): return 'upperArm' + side
    if n.startswith('lowerarm'): return 'lowerArm' + side
    if n.startswith('wrist') or n.startswith('metacarpal') or n.startswith('finger'): return 'hand' + side
    if n.startswith('upperleg'): return 'upperLeg' + side
    if n.startswith('lowerleg'): return 'lowerLeg' + side
    if n.startswith('foot') or n.startswith('toe'): return 'foot' + side
    if n.startswith('neck'): return 'neck'
    return 'head'

def side_weight(prefixes):
    return np.array([sum(x for b, x in w.items() if any(b.startswith(p) for p in prefixes)) for w in W])

# Drop the hands and feet: build_runtime.py's parts replace them. The body keeps the band
# where the hand/foot weight is below 0.5, which overlaps the parts' wrist and ankle cuffs.
hand_w = side_weight(('wrist', 'metacarpal', 'finger'))
foot_w = side_weight(('foot', 'toe'))
keep = (hand_w < 0.5) & (foot_w < 0.5)
used, tris = bp.submesh(keep)

# uniform scale to a 172 cm adult, soles on the floor, ankles at z = 0
Vm = V * 0.1
sole = Vm[:, 1].min(); top = Vm[:, 1].max()
s0 = REF_HEIGHT / (top - sole)
ankle_z = (B['foot.L'][0][2] + B['foot.R'][0][2]) / 2 * 0.1
def canon(p):
    p = np.asarray(p, float) * 0.1
    return np.stack([p[..., 0] * s0, (p[..., 1] - sole) * s0, (p[..., 2] - ankle_z) * s0], -1)
P0 = canon(V[used])

names = sorted({body_map(b) for w in W for b in w})
idx = {n: i for i, n in enumerate(names)}
Wt = np.zeros((len(used), len(names) + 1))  # last column: breast weight, for the sex morph
for k, v in enumerate(used):
    for b, x in W[v].items():
        Wt[k, idx[body_map(b)]] += x
        if b.startswith('breast'): Wt[k, -1] += x
s = Wt[:, :-1].sum(1, keepdims=True); s[s == 0] = 1
Wt[:, :-1] /= s

Pd, td, Wd = bp.decimate(P0, tris, Wt, BUDGET)
breast = np.clip(Wd[:, -1], 0, 1)
ji, jw = bp.top4(Wd[:, :-1])

# eyeballs: MakeHuman's helper eye spheres, skinned to the head
Vall = []; eyes = []; cur = None
for line in open(os.path.join(SRC, 'makehuman_data_3dobjs_base.obj')):
    if line.startswith('v '): Vall.append([float(x) for x in line.split()[1:4]])
    elif line.startswith('g '): cur = line.split()[1]
    elif line.startswith('f ') and cur in ('helper-l-eye', 'helper-r-eye'):
        eyes.append([int(t.split('/')[0]) - 1 for t in line.split()[1:]])
Vall = np.array(Vall)
eu = np.unique(np.concatenate(eyes))
er = -np.ones(len(Vall), int); er[eu] = np.arange(len(eu))
et = []
for f in eyes:
    f = [er[i] for i in f]
    et += [[f[0], f[1], f[2]]] + ([[f[0], f[2], f[3]]] if len(f) == 4 else [])
Pe = canon(Vall[eu]); te = np.array(et) + len(Pd)
Pv = np.vstack([Pd, Pe]); tv = np.vstack([td, te])
jie = np.zeros((len(Pe), 4), np.uint16); jie[:, 0] = idx['head']
jwe = np.zeros((len(Pe), 4), np.float32); jwe[:, 0] = 1
ji = np.vstack([ji, jie]); jw = np.vstack([jw, jwe]); breast = np.concatenate([breast, np.zeros(len(Pe))])

# MakeHuman reference segments, in the same canonical space, for runtime retargeting
J = lambda b, k: canon(B[b][k]).tolist()
ref = {'torso': [J('spine05', 0), J('neck01', 0)], 'head': [J('neck01', 0), J('head', 1)]}
for sd in ('L', 'R'):
    ref[f'upperArm.{sd}'] = [J(f'upperarm01.{sd}', 0), J(f'lowerarm01.{sd}', 0)]
    ref[f'lowerArm.{sd}'] = [J(f'lowerarm01.{sd}', 0), J(f'wrist.{sd}', 0)]
    ref[f'hand.{sd}'] = [J(f'wrist.{sd}', 0), J(f'finger3-1.{sd}', 0)]
    ref[f'upperLeg.{sd}'] = [J(f'upperleg01.{sd}', 0), J(f'lowerleg01.{sd}', 0)]
    ref[f'lowerLeg.{sd}'] = [J(f'lowerleg01.{sd}', 0), J(f'foot.{sd}', 0)]
    ref[f'foot.{sd}'] = [J(f'foot.{sd}', 0), J(f'foot.{sd}', 1)]

lo = Pv.min(0); hi = Pv.max(0)
q = np.round((Pv - lo) / (hi - lo) * 65535 - 32768).astype(np.int16)
w8 = np.round(jw * 255).astype(np.int32)
for i in range(len(w8)):
    w8[i, np.argmax(w8[i])] += 255 - w8[i].sum()
b64 = lambda a: base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()
assert len(Pv) < 65536 and len(names) < 256
part = dict(joints=names, parents={n: None for n in names}, count=int(len(Pv)), boxMin=lo.round(6).tolist(), boxMax=hi.round(6).tolist(),
            positions=b64(q), skinIndex=b64(ji.astype(np.uint8)), skinWeight=b64(w8.astype(np.uint8)), index=b64(tv.astype(np.uint16)),
            meta=dict(origin=[0, 0, 0], refHeight=REF_HEIGHT, scale=float(s0), ref=ref,
                      breast=b64(np.round(breast * 255).astype(np.uint8)), eyeVertices=int(len(Pe))))
out_ts = os.path.abspath(os.path.join(START, sys.argv[1]))
hdr = ('/**\n * MakeHuman-derived full body mesh for Posewright\'s "Detailed body mesh" option (no hands or feet;\n'
       ' * those come from makehumanParts.data.ts). Stored in MakeHuman\'s A-pose rest, scaled to a 172 cm adult.\n *\n'
       ' * Source: MakeHuman base mesh hm08 (makehuman/data/3dobjs/base.obj, body and helper-l/r-eye groups) and default\n'
       ' * skin weights (makehuman/data/rigs/default_weights.mhw) from https://github.com/makehumancommunity/makehuman\n'
       ' * License: CC0 1.0 Universal. See docs/makehuman-assets.md.\n *\n'
       ' * Generated by tools/makehuman/build_body.py. Do not edit by hand.\n */\n'
       'import type { PackedPart } from "./makehumanParts.data.ts";\n\n')
open(out_ts, 'w').write(hdr + 'export const MH_BODY: PackedPart = ' + json.dumps(part, indent=2) + ';\n')
print(json.dumps(dict(verts=len(Pv), tris=len(tv), body_tris=len(td), eye_tris=len(te), joints=names, bytes=os.path.getsize(out_ts), scale=s0)))
