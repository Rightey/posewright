"""Build the runtime hand/foot parts that ship inside Posewright.

Pipeline (all on the full-resolution MakeHuman mesh, decimated at the end):
  1. extract the left hand / left foot by MakeHuman skin weights
  2. straighten the MakeHuman rest curl (hand) with MakeHuman's own weights
  3. move into Posewright rest space for the default adult (pw/segments.json)
  4. hand: centre the wrist on the forearm axis, then retarget onto Posewright's
     bones (palm length, every finger and thumb segment) so the joints the app
     rotates around sit inside the right knuckles
  5. conform the forearm / shin cuff to an ellipse that sits inside the tube limb
  6. decimate, cap the cut, keep 4 weights per vertex
  7. write src/poser/makehumanParts.data.ts (base64, int16 positions, u8 weights)

Run (see tools/makehuman/README.md):
  MH_WORK=<work folder> python tools/makehuman/build_runtime.py src/poser/makehumanParts.data.ts
"""
import sys, os, json, base64
START = os.getcwd()
HERE = os.path.dirname(os.path.abspath(__file__))
# Work folder: src/ (MakeHuman files), pw/segments.json (from dump-segments.ts), assets/ (scratch output).
ROOT = os.environ.get('MH_WORK', os.getcwd())
sys.path.insert(0, HERE)
os.chdir(ROOT)
os.makedirs('assets', exist_ok=True)
import numpy as np, trimesh
import build_parts as bp
from straighten import straighten_transforms, apply_lbs, rot_between, unit
from frames import hand_frame, foot_frame

V, F, W, B = bp.V, bp.F, bp.W, bp.B
segs = {s['name']: s for s in json.load(open('pw/segments.json'))['default']}
def P(p): return np.array([p['x'], p['y'], p['z']], float)

FINGER_MAP = {1: 'thumb', 2: 'index', 3: 'middle', 4: 'ring', 5: 'pinky'}
TOE_MAP = {1: 'hallux', 2: 'second', 3: 'third', 4: 'fourth', 5: 'fifth'}

def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)

def conform(Pm, along, axis_c, section_at, start, end, idx_a, idx_b, shrink=0.97):
    """Squeeze cuff vertices (beyond 'start' along 'along') onto an ellipse around
    axis_c, measured from the section at 'section_at'. Returns (new P, ellipse half extents)."""
    s = (Pm @ along)
    sec = Pm[np.abs(s - section_at) < 0.004]
    rel = sec - axis_c
    ea = np.abs(rel[:, idx_a]).max(); eb = np.abs(rel[:, idx_b]).max()
    out = Pm.copy()
    for i in range(len(Pm)):
        t = smoothstep(start, end, s[i])
        if t <= 0: continue
        r = Pm[i] - axis_c
        a, b = r[idx_a], r[idx_b]
        ang = np.arctan2(b / eb, a / ea)
        tgt_a = shrink * ea * np.cos(ang); tgt_b = shrink * eb * np.sin(ang)
        out[i, idx_a] = axis_c[idx_a] + (1 - t) * a + t * tgt_a
        out[i, idx_b] = axis_c[idx_b] + (1 - t) * b + t * tgt_b
    return out, (ea, eb)

def seg_T(hm, tm, hp, tp):
    """4x4 that maps MakeHuman segment hm->tm onto Posewright segment hp->tp:
    rotate the direction, stretch along it, move the head."""
    dm = tm - hm; dp = tp - hp
    Lm, Lp = np.linalg.norm(dm), np.linalg.norm(dp)
    u = dm / Lm
    S = np.eye(3) + (Lp / Lm - 1) * np.outer(u, u)
    R = rot_between(dm, dp)
    M = R @ S
    T = np.eye(4); T[:3, :3] = M; T[:3, 3] = hp - M @ hm
    return T

def blend(Pm, Wts, names, Ts):
    Ph = np.hstack([Pm, np.ones((len(Pm), 1))])
    out = np.zeros_like(Pm)
    for j, n in enumerate(names):
        T = Ts.get(n, np.eye(4))
        out += Wts[:, j:j+1] * (Ph @ T.T)[:, :3]
    return out

def finish(Pm, tris, Wts, names, seam_bone, budget):
    Pd, td, Wd = bp.decimate(Pm, tris, Wts, budget)
    loops = bp.boundary_loops(len(Pd), td)
    P2, t2, _ = bp.cap(Pd, td, loops)
    W2 = np.vstack([Wd, np.zeros((len(P2) - len(Wd), len(names)))])
    W2[len(Wd):, names.index(seam_bone)] = 1
    t2 = bp.orient_outward(P2, t2)
    m = trimesh.Trimesh(P2, t2, process=False)
    assert m.is_watertight and m.is_winding_consistent and m.volume > 0, (m.is_watertight, m.is_winding_consistent, m.volume)
    ji, jw = bp.top4(W2)
    return P2, t2, ji, jw

def build_hand(budget=1500):
    R, wr = hand_frame(B, 'L')
    used, tris = bp.submesh(bp.part_weight(bp.HAND_BONES) >= 0.5)
    names, Wts = bp.pw_weights(used, bp.hand_map, 'lowerArm.L')
    S = straighten_transforms(B, 'L', frame=R)
    Vs = apply_lbs(V[used], [W[u] for u in used], S, lambda b: b)
    Pc = (Vs - wr) @ R.T
    pw_wrist = P(segs['hand.L']['head'])
    pw_len = P(segs['middle3.L']['tail'])[0] - pw_wrist[0]
    scale = pw_len / (Pc[:, 0].max() * 0.1)
    place = lambda p: ((np.asarray(p) - wr) @ R.T) * 0.1 * scale + pw_wrist
    Pm = Pc * 0.1 * scale + pw_wrist
    def mhj(name, k):
        T = S.get(name, np.eye(4)); p = B[name][k]
        return place(T[:3, :3] @ p + T[:3, 3])
    # 1. the MakeHuman forearm droops below the palm plane; lift only the forearm cuff
    #    (lowerArm weights) so the wrist section is centred on the tube axis. The palm and
    #    fingers keep their place, so there is no kink at the knuckles.
    sec = Pm[np.abs(Pm[:, 0] - (pw_wrist[0] - 0.01)) < 0.004]
    dy = pw_wrist[1] - sec[:, 1].mean()
    shift = np.zeros(3)
    # 2. retarget onto Posewright bones
    Ts = {}
    Tl = np.eye(4); Tl[1, 3] = dy
    Ts['lowerArm.L'] = Tl
    mh_knuckle = np.mean([mhj(f'finger{f}-1.L', 0) + shift for f in (2, 3, 4, 5)], axis=0)
    pw_knuckle = np.mean([P(segs[f'{n}1.L']['head']) for n in ('index', 'middle', 'ring', 'pinky')], axis=0)
    k = (pw_knuckle[0] - pw_wrist[0]) / (mh_knuckle[0] - pw_wrist[0])
    Th = np.eye(4); Th[0, 0] = k; Th[0, 3] = pw_wrist[0] * (1 - k)
    Ts['hand.L'] = Th
    report = {}
    lateral = {}
    # Best fit of the bone-minus-mesh Z offsets as a small yaw plus a shift, so the natural
    # MakeHuman finger layout is centred on Posewright's finger bones (and OpenPose hand points).
    rows, rhs = [], []
    for f, n in FINGER_MAP.items():
        if n == 'thumb': continue
        for i in (1, 2, 3):
            for k, key in ((0, 'head'), (1, 'tail')):
                pm = mhj(f'finger{f}-{i}.L', k); pp = P(segs[f'{n}{i}.L'][key])
                rows.append([1.0, pp[0] - pw_wrist[0]]); rhs.append(pp[2] - pm[2])
    fit_a, fit_b = np.linalg.lstsq(np.array(rows), np.array(rhs), rcond=None)[0]
    # The straightened MakeHuman fingers still fan out (its rest hand is slightly spread).
    # Pull each finger's lateral drift toward the middle finger's direction and close the
    # knuckle spacing a little, so the open hand has its fingers nearly touching.
    mk = mhj('finger3-1.L', 0); mt = mhj('finger3-3.L', 1)
    mid_slope = (mt[2] - mk[2]) / (mt[0] - mk[0])
    FAN, KNUCKLE = 0.3, 0.88
    def natural_z(f, p):
        k = mhj(f'finger{f}-1.L', 0)
        kz = mk[2] + (k[2] - mk[2]) * KNUCKLE
        dx = p[0] - k[0]
        return kz + mid_slope * dx + FAN * ((p[2] - k[2]) - mid_slope * dx)
    for f, n in FINGER_MAP.items():
        for i in (1, 2, 3):
            hm = mhj(f'finger{f}-{i}.L', 0) + shift; tm = mhj(f'finger{f}-{i}.L', 1) + shift
            sp = segs[f'{n}{i}.L']; hp, tp = P(sp['head']), P(sp['tail'])
            if n != 'thumb':
                # Keep MakeHuman's own spacing across the hand (Z): Posewright's finger bones
                # fan out wider than a real hand, which left gaps between the fingers and pushed
                # the pinky past the palm edge. Curl turns about Z, so moving a finger along Z
                # does not move its pivot; only X/Y (along the finger and up/down) follow the bones.
                zh = natural_z(f, hm) + fit_a + fit_b * (hp[0] - pw_wrist[0]); zt = natural_z(f, tm) + fit_a + fit_b * (tp[0] - pw_wrist[0])
                lateral[f'{n}{i}'] = [float(hp[2] - zh), float(tp[2] - zt)]
                hp = np.array([hp[0], hp[1], zh]); tp = np.array([tp[0], tp[1], zt])
            Ts[f'{n}{i}.L'] = seg_T(hm, tm, hp, tp)
            report[f'{n}{i}'] = float(np.linalg.norm(hm - hp))
    Pm = blend(Pm, Wts, names, Ts)
    # 3. forearm cuff inside the tube
    axis_c = pw_wrist.copy()
    Pm, (ey, ez) = conform(-Pm, np.array([1.0, 0, 0]), -axis_c, -(pw_wrist[0] - 0.01), -(pw_wrist[0] - 0.008), -(pw_wrist[0] - 0.022), 1, 2)
    Pm = -Pm
    Pv, tv, ji, jw = finish(Pm, tris, Wts, names, 'lowerArm.L', budget)
    meta = dict(origin=pw_wrist.tolist(), refHandLen=float(2 * np.linalg.norm(P(segs['hand.L']['tail']) - pw_wrist)),
                seam=dict(halfY=float(ey), halfZ=float(ez)), palmScale=float(k), cuffLift=float(dy), jointOffsetsBeforeRetarget=report, boneMinusMeshZ=lateral)
    return Pv, tv, ji, jw, names, meta

def build_foot(budget=1300, cut=-0.65):
    R, ank = foot_frame(B, 'L')
    h, t, _ = B['lowerleg02.L']; d = (t - h) / np.linalg.norm(t - h)
    s = (V - t) @ d
    used, tris = bp.submesh((bp.part_weight(bp.FOOT_BONES) >= 0.5) & (s > cut))
    names, Wts = bp.pw_weights(used, bp.foot_map, 'lowerLeg.L')
    Pc = (V[used] - ank) @ R.T
    heel = json.load(open('pw/segments.json'))['heel']
    pw_back = heel['center']['z'] - heel['rz']
    pw_front = max(P(segs[n]['tail'])[2] for n in segs if n.startswith('hallux2') or n.startswith('second3'))
    scale = (pw_front - pw_back) / ((Pc[:, 2].max() - Pc[:, 2].min()) * 0.1)
    pw_ankle = P(segs['foot.L']['head'])
    Pm = Pc * 0.1 * scale
    Pm[:, 1] -= Pm[:, 1].min()
    Pm[:, 0] += pw_ankle[0]; Pm[:, 2] += pw_ankle[2]
    axis_c = np.array([pw_ankle[0], 0.0, pw_ankle[2]])
    Pm, (ex, ez) = conform(Pm, np.array([0, 1.0, 0]), axis_c, pw_ankle[1] + 0.04, pw_ankle[1] + 0.03, pw_ankle[1] + 0.05, 0, 2)
    Pv, tv, ji, jw = finish(Pm, tris, Wts, names, 'lowerLeg.L', budget)
    ball = P(segs['foot.L']['tail'])
    meta = dict(origin=[float(pw_ankle[0]), 0.0, float(pw_ankle[2])], refAnkleY=float(pw_ankle[1]),
                refFootLen=float((ball[2] - pw_ankle[2]) / 0.55), refHalfWidth=float(segs['foot.L']['rx1']),
                seam=dict(halfX=float(ex), halfZ=float(ez)), soleY=float(Pv[:, 1].min()))
    return Pv, tv, ji, jw, names, meta

PARENT = {}
for n in FINGER_MAP.values():
    PARENT[f'{n}1.L'] = 'hand.L'; PARENT[f'{n}2.L'] = f'{n}1.L'; PARENT[f'{n}3.L'] = f'{n}2.L'
PARENT['hand.L'] = 'lowerArm.L'
for n in TOE_MAP.values():
    PARENT[f'{n}1.L'] = 'foot.L'; PARENT[f'{n}2.L'] = f'{n}1.L'; PARENT[f'{n}3.L'] = f'{n}2.L'
PARENT['foot.L'] = 'lowerLeg.L'

def pack(Pv, tv, ji, jw, names, meta):
    origin = np.array(meta['origin'])
    L = Pv - origin
    lo = L.min(0); hi = L.max(0)
    q = np.round((L - lo) / (hi - lo) * 65535 - 32768).astype(np.int16)
    w8 = np.round(jw * 255).astype(np.int32)
    # make each row sum to exactly 255
    for i in range(len(w8)):
        diff = 255 - w8[i].sum(); w8[i, np.argmax(w8[i])] += diff
    w8 = w8.astype(np.uint8)
    j8 = ji.astype(np.uint8)
    idx = tv.astype(np.uint16)
    b64 = lambda a: base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()
    return dict(joints=[str(n) for n in names], parents={str(n): PARENT.get(str(n)) for n in names},
                count=int(len(Pv)), boxMin=lo.round(6).tolist(), boxMax=hi.round(6).tolist(),
                positions=b64(q), skinIndex=b64(j8), skinWeight=b64(w8), index=b64(idx),
                meta={k: v for k, v in meta.items() if k != 'jointOffsetsBeforeRetarget'}), meta

if __name__ == '__main__':
    out_ts = os.path.abspath(os.path.join(START, sys.argv[1]))
    hand = build_hand(); foot = build_foot()
    ph, mh = pack(*hand); pf, mf = pack(*foot)
    for nm, (p, part) in {'hand': (ph, hand), 'foot': (pf, foot)}.items():
        np.savez_compressed(f'assets/runtime_{nm}_L.npz', verts=part[0], tris=part[1], joints=part[2], weights=part[3], names=np.array(part[4]))
    ts = []
    ts.append('/**\n * MakeHuman-derived hand and foot meshes for Posewright (left side; the right side is mirrored at runtime).\n *\n'
              ' * Source: MakeHuman base mesh hm08 (makehuman/data/3dobjs/base.obj) and default skin weights\n'
              ' * (makehuman/data/rigs/default_weights.mhw) from https://github.com/makehumancommunity/makehuman\n'
              ' * License: CC0 1.0 Universal. See docs/makehuman-assets.md.\n *\n'
              ' * Generated by tools/build_runtime.py in the posewright-makehuman prep folder. Do not edit by hand.\n'
              ' * Positions are int16, quantized inside boxMin..boxMax, relative to meta.origin (metres, default adult).\n'
              ' * Weights are 4 per vertex as uint8 summing to 255; skinIndex points into joints.\n */\n')
    ts.append('export type PackedPart = {\n  joints: string[];\n  parents: Record<string, string | null>;\n  count: number;\n  boxMin: number[];\n  boxMax: number[];\n  positions: string;\n  skinIndex: string;\n  skinWeight: string;\n  index: string;\n  meta: Record<string, unknown>;\n};\n\n')
    for nm, p in (('MH_HAND_L', ph), ('MH_FOOT_L', pf)):
        body = json.dumps(p, indent=2)
        ts.append(f'export const {nm}: PackedPart = {body};\n\n')
    open(out_ts, 'w').write(''.join(ts).rstrip() + '\n')
    print(json.dumps({'hand': dict(verts=ph['count'], tris=len(hand[1]), meta=mh), 'foot': dict(verts=pf['count'], tris=len(foot[1]), meta=mf),
                      'ts_bytes': os.path.getsize(out_ts)}, indent=1))
