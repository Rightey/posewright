"""Extract MakeHuman left hand and left foot, move them into Posewright rest space,
remap skin weights to Posewright bone names, decimate, and write GLB + NPZ.

Imported by build_runtime.py; run that instead (see README.md in this folder).
"""
import sys, os, json, struct
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from frames import *
import numpy as np, trimesh, fast_simplification
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__))))
from straighten import straighten_transforms, apply_lbs

V, F, W, B = load()
W = W[:13380]

HAND_BONES = {'lowerarm02.L','wrist.L','metacarpal1.L','metacarpal2.L','metacarpal3.L','metacarpal4.L'} | {f'finger{f}-{i}.L' for f in range(1,6) for i in (1,2,3)}
FOOT_BONES = {'lowerleg02.L','foot.L'} | {f'toe{t}-{i}.L' for t in range(1,6) for i in (1,2,3)}

def part_weight(bones):
    return np.array([sum(x for b, x in w.items() if b in bones) for w in W])

def hand_map(b):
    if b.startswith('lowerarm02'): return 'lowerArm.L'
    if b.startswith('wrist') or b.startswith('metacarpal'): return 'hand.L'
    if b.startswith('finger'):
        f, i = b[6], b[8]
        nm = {'1':'thumb','2':'index','3':'middle','4':'ring','5':'pinky'}[f]
        return f'{nm}{i}.L'
    return None

def foot_map(b):
    if b.startswith('lowerleg02') or b.startswith('lowerleg01'): return 'lowerLeg.L'
    if b.startswith('foot'): return 'foot.L'
    if b.startswith('toe'):
        t, i = b[3], b[5]
        nm = {'1':'hallux','2':'second','3':'third','4':'fourth','5':'fifth'}[t]
        return f'{nm}{i}.L'
    return None

def submesh(mask):
    quads = np.array([f for f in F if mask[f].all()])
    tris = np.concatenate([quads[:, [0,1,2]], quads[:, [0,2,3]]])
    used = np.unique(tris)
    remap = -np.ones(len(V), int); remap[used] = np.arange(len(used))
    return used, remap[tris]

def boundary_loops(nv, tris):
    e = np.sort(np.concatenate([tris[:, [0,1]], tris[:, [1,2]], tris[:, [2,0]]]), axis=1)
    eu, cnt = np.unique(e, axis=0, return_counts=True)
    bnd = eu[cnt == 1]
    adj = {}
    for a, b in bnd:
        adj.setdefault(a, []).append(b); adj.setdefault(b, []).append(a)
    loops, seen = [], set()
    for s in adj:
        if s in seen: continue
        loop = [s]; seen.add(s); prev = None; cur = s
        while True:
            nxt = [x for x in adj[cur] if x != prev and x not in seen]
            if not nxt: break
            prev, cur = cur, nxt[0]; loop.append(cur); seen.add(cur)
        loops.append(loop)
    return loops

def cap(verts, tris, loops):
    """Close each boundary loop with a fan. The cap triangle uses the boundary edge in the
    opposite direction to the surface triangle that owns it, so winding stays consistent."""
    verts = list(verts); tris = [list(t) for t in tris]
    directed = set()
    for a, b, c in tris:
        directed.update([(a, b), (b, c), (c, a)])
    for loop in loops:
        c = np.mean([verts[i] for i in loop], axis=0)
        ci = len(verts); verts.append(c)
        for k in range(len(loop)):
            a, b = loop[k], loop[(k+1) % len(loop)]
            # if the surface traverses a->b, the cap must traverse b->a
            if (a, b) in directed:
                tris.append([b, a, ci])
            else:
                tris.append([a, b, ci])
    return np.array(verts), np.array(tris), loops

def orient_outward(verts, tris):
    m = trimesh.Trimesh(verts, tris, process=False)
    if m.volume < 0:
        tris = tris[:, ::-1]
    return tris

def pw_weights(used, mapper, cap_bone):
    names = sorted({mapper(b) for w in W for b in w if mapper(b)} | {cap_bone})
    idx = {n: i for i, n in enumerate(names)}
    out = np.zeros((len(used), len(names)))
    for k, v in enumerate(used):
        for b, x in W[v].items():
            t = mapper(b)
            if t is None:
                # weight from a bone outside the part (e.g. lowerarm01 / upper shin): fold into the seam bone
                t = cap_bone if (b.startswith('lowerarm') or b.startswith('lowerleg') or b.startswith('upperleg')) else None
            if t is None:
                continue
            out[k, idx[t]] += x
    s = out.sum(1, keepdims=True); s[s == 0] = 1
    return names, out / s

def decimate(verts, tris, weights, target_tris):
    ratio = 1 - target_tris / len(tris)
    if ratio <= 0:
        return verts, tris, weights
    pts, faces, collapses = fast_simplification.simplify(verts.astype(np.float32), tris.astype(np.int32), target_reduction=ratio, return_collapses=True)
    # replay collapses to carry weights: each collapse merges two vertices
    parent = list(range(len(verts)))
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]; a = parent[a]
        return a
    wsum = [weights[i].copy() for i in range(len(verts))]
    cnt = [1.0] * len(verts)
    for a, b in collapses:
        ra, rb = find(a), find(b)
        if ra == rb: continue
        parent[rb] = ra
        wsum[ra] = wsum[ra] + wsum[rb]; cnt[ra] += cnt[rb]
    # map output points back to original vertices by nearest original position
    from scipy.spatial import cKDTree
    tree = cKDTree(verts)
    _, nn = tree.query(pts)
    ow = np.array([wsum[find(i)] / cnt[find(i)] for i in nn])
    return np.asarray(pts, float), np.asarray(faces, int), ow

def top4(w):
    n = len(w)
    ji = np.zeros((n, 4), np.uint16); jw = np.zeros((n, 4), np.float32)
    for i in range(n):
        order = np.argsort(-w[i])[:4]
        vals = w[i, order]; vals = np.where(vals < 0.02, 0, vals)
        vals = vals / max(vals.sum(), 1e-9)
        ji[i, :len(order)] = order; jw[i] = vals
    return ji, jw

def write_glb(path, verts, tris, ji, jw, joint_names, extras):
    """Minimal skinned GLB: one mesh, one skin with joint nodes named after Posewright bones.
    Joints are identity nodes (bind matrices identity) because vertices are already in
    Posewright figure space at rest."""
    verts = verts.astype(np.float32); tris = tris.astype(np.uint32).ravel()
    ji = ji.astype(np.uint16); jw = jw.astype(np.float32)
    ibm = np.tile(np.eye(4, dtype=np.float32).T.ravel(), (len(joint_names), 1)).astype(np.float32)  # column-major identity
    buf = bytearray(); views = []
    def add(arr, target=None):
        while len(buf) % 4: buf.append(0)
        off = len(buf); b = arr.tobytes(); buf.extend(b)
        v = {"buffer": 0, "byteOffset": off, "byteLength": len(b)}
        if target: v["target"] = target
        views.append(v); return len(views) - 1
    vp = add(verts, 34962); ip = add(tris, 34963); jp = add(ji, 34962); wp = add(jw, 34962); bp = add(ibm)
    accessors = [
        {"bufferView": vp, "componentType": 5126, "count": len(verts), "type": "VEC3", "min": verts.min(0).tolist(), "max": verts.max(0).tolist()},
        {"bufferView": ip, "componentType": 5125, "count": len(tris), "type": "SCALAR"},
        {"bufferView": jp, "componentType": 5123, "count": len(ji), "type": "VEC4"},
        {"bufferView": wp, "componentType": 5126, "count": len(jw), "type": "VEC4"},
        {"bufferView": bp, "componentType": 5126, "count": len(joint_names), "type": "MAT4"},
    ]
    nodes = [{"name": n} for n in joint_names]
    nodes.append({"name": extras["mesh_name"], "mesh": 0, "skin": 0})
    gltf = {
        "asset": {"version": "2.0", "generator": "posewright-makehuman prep", "copyright": "Derived from MakeHuman base mesh hm08, CC0 1.0"},
        "scene": 0, "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": [{"name": extras["mesh_name"], "primitives": [{"attributes": {"POSITION": 0, "JOINTS_0": 2, "WEIGHTS_0": 3}, "indices": 1, "mode": 4}], "extras": extras}],
        "skins": [{"joints": list(range(len(joint_names))), "inverseBindMatrices": 4}],
        "buffers": [{"byteLength": len(buf)}], "bufferViews": views, "accessors": accessors,
    }
    js = json.dumps(gltf, separators=(',', ':')).encode()
    while len(js) % 4: js += b' '
    while len(buf) % 4: buf.append(0)
    total = 12 + 8 + len(js) + 8 + len(buf)
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, total))
        f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(buf), 0x004E4942)); f.write(buf)
    return total

# ---------------- Posewright reference measurements (default adult, from a copy of proportions.ts) ----
segs = {s['name']: s for s in json.load(open('pw/segments.json'))['default']}
def P(p): return np.array([p['x'], p['y'], p['z']])
PW_WRIST = P(segs['hand.L']['head'])
PW_HAND_LEN = P(segs['middle3.L']['tail'])[0] - PW_WRIST[0]          # wrist -> middle fingertip (bone tail)
PW_ANKLE = P(segs['foot.L']['head'])

def build_hand(target_tris=1400):
    R, wr = hand_frame(B, 'L')
    w = part_weight(HAND_BONES)
    used, tris = submesh(w >= 0.5)
    loops = boundary_loops(len(used), tris)
    names, Wts = pw_weights(used, hand_map, 'lowerArm.L')
    # straighten the MakeHuman rest curl (LBS with MakeHuman's own weights, on the full-res part)
    S = straighten_transforms(B, 'L', frame=R)
    Vs = apply_lbs(V[used], [W[u] for u in used], S, lambda b: b)
    Pw = (Vs - wr) @ R.T                          # dm, canonical hand frame, wrist at origin
    Pw, tris, Wts = decimate(Pw, tris, Wts, target_tris)
    loops = boundary_loops(len(Pw), tris)
    # scale: match wrist -> middle fingertip. Fingertip flesh extends past the last joint,
    # so use the mesh tip along +X.
    tip = Pw[:, 0].max()
    scale = PW_HAND_LEN / (tip * 0.1)              # m per dm-unit
    Pm = Pw * 0.1 * scale
    Pm = Pm + PW_WRIST                              # canonical axes == Posewright figure axes for the left hand
    Pw2, tris2, loops = cap(Pm, tris, loops)
    # cap centre gets the seam bone
    Wts2 = np.vstack([Wts, np.zeros((len(Pw2) - len(Wts), len(names)))])
    for lp_i in range(len(Wts), len(Pw2)):
        Wts2[lp_i, names.index('lowerArm.L')] = 1
    tris2 = orient_outward(Pw2, tris2)
    return dict(verts=Pw2, tris=tris2, names=names, w=Wts2, scale=scale, src_verts=len(used), loops=loops, tip=tip)

def build_foot(target_tris=1200, cut=-0.65):
    R, ank = foot_frame(B, 'L')
    h, t, _ = B['lowerleg02.L']; d = (t - h) / np.linalg.norm(t - h)
    s = (V - t) @ d
    w = part_weight(FOOT_BONES)
    used, tris = submesh((w >= 0.5) & (s > cut))
    names, Wts = pw_weights(used, foot_map, 'lowerLeg.L')
    Pw = (V[used] - ank) @ R.T
    Pw, tris, Wts = decimate(Pw, tris, Wts, target_tris)
    # scale: Posewright foot length = heel back to longest toe tip
    heel = json.load(open('pw/segments.json'))['heel']
    pw_back = heel['center']['z'] - heel['rz']
    pw_front = max(P(segs[n]['tail'])[2] for n in segs if n.startswith('hallux2') or n.startswith('second3'))
    # add toe tip radius roughly: tube cap is at tail, so tip ~ tail
    pw_len = pw_front - pw_back
    mh_len = (Pw[:, 2].max() - Pw[:, 2].min()) * 0.1
    scale = pw_len / mh_len
    Pm = Pw * 0.1 * scale
    # place: ankle over PW ankle in x/z; sole on the floor y=0
    Pm[:, 0] += PW_ANKLE[0]
    Pm[:, 1] -= Pm[:, 1].min()
    Pm[:, 2] += PW_ANKLE[2]
    loops = boundary_loops(len(Pm), tris)
    Pw2, tris2, loops = cap(Pm, tris, loops)
    Wts2 = np.vstack([Wts, np.zeros((len(Pw2) - len(Wts), len(names)))])
    for i in range(len(Wts), len(Pw2)):
        Wts2[i, names.index('lowerLeg.L')] = 1
    tris2 = orient_outward(Pw2, tris2)
    return dict(verts=Pw2, tris=tris2, names=names, w=Wts2, scale=scale, src_verts=len(used), loops=loops, pw_len=pw_len, mh_len=mh_len)

if __name__ == '__main__':
    import base64, gzip
    report = {}
    for name, fn, budget in [('hand_L', build_hand, 1400), ('foot_L', build_foot, 1200)]:
        r = fn(budget)
        ji, jw = top4(r['w'])
        path = f'assets/{name}.glb'
        size = write_glb(path, r['verts'], r['tris'], ji, jw, r['names'], {"mesh_name": name, "space": "posewright figure space, rest T-pose, metres, default adult 172cm androgynous", "side": "L"})
        np.savez_compressed(f'assets/{name}.npz', verts=r['verts'], tris=r['tris'], joints=ji, weights=jw, names=np.array(r['names']))
        raw = open(path, 'rb').read()
        report[name] = dict(verts=len(r['verts']), tris=len(r['tris']), src_verts=r['src_verts'], joints=r['names'],
                            glb_bytes=size, base64_bytes=len(base64.b64encode(raw)), gzip_bytes=len(gzip.compress(raw, 9)),
                            gzip_base64_bytes=len(base64.b64encode(gzip.compress(raw, 9))), scale=float(r['scale']),
                            bbox_min=r['verts'].min(0).round(4).tolist(), bbox_max=r['verts'].max(0).round(4).tolist(),
                            boundary_loops=[len(l) for l in r['loops']])
        if 'pw_len' in r: report[name].update(pw_len=r['pw_len'], mh_len=r['mh_len'])
    json.dump(report, open('assets/report.json', 'w'), indent=1)
    print(json.dumps(report, indent=1))
