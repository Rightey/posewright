"""Straighten the MakeHuman rest-pose finger curl with linear-blend skinning,
using MakeHuman's own default weights, then retarget the hand into Posewright's
rest hand frame (wrist at origin, fingers along +X, dorsal +Y, thumb side +Z).

Used by tools/build_parts.py."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from frames import hand_frame

def unit(v):
    n = np.linalg.norm(v)
    return v / n if n > 1e-12 else v

def rot_between(a, b):
    """Rotation matrix taking unit vector a to unit vector b."""
    a = unit(a); b = unit(b)
    v = np.cross(a, b); c = float(a @ b)
    if np.linalg.norm(v) < 1e-10:
        if c > 0: return np.eye(3)
        axis = unit(np.cross(a, [1.0, 0, 0]) if abs(a[0]) < 0.9 else np.cross(a, [0, 1.0, 0]))
        K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
        return np.eye(3) + 2 * K @ K
    K = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + K + K @ K * (1 / (1 + c))

def bone_T(Rm, pivot_from, pivot_to):
    T = np.eye(4); T[:3, :3] = Rm
    T[:3, 3] = pivot_to - Rm @ pivot_from
    return T

def straighten_transforms(B, side='L', frame=None, flatten=True):
    """Return {mh_bone_name: 4x4} in MakeHuman space that straightens each finger.

    Fingers 2-5: phalanges 2 and 3 are rotated onto the direction of phalanx 1, so the
    finger becomes straight. If flatten, phalanx 1 is then rotated about the knuckle so
    the straight finger lies parallel to the palm plane (no droop), keeping its spread.
    Thumb: segments 2 and 3 are straightened onto segment 1's direction; the thumb's
    natural opposition angle is kept."""
    S = side
    n_dorsal = frame[1] if frame is not None else None
    out = {}
    for f in range(2, 6):
        names = [f'finger{f}-{i}.{S}' for i in (1, 2, 3)]
        heads = [B[n][0] for n in names]; tails = [B[n][1] for n in names]
        d = [unit(tails[i] - heads[i]) for i in range(3)]
        target = d[0]
        if flatten and n_dorsal is not None:
            flat = d[0] - n_dorsal * float(d[0] @ n_dorsal)
            target = unit(flat)
        R1 = rot_between(d[0], target)
        out[names[0]] = bone_T(R1, heads[0], heads[0])
        new_tail1 = heads[0] + R1 @ (tails[0] - heads[0])
        R2 = rot_between(d[1], target)
        out[names[1]] = bone_T(R2, heads[1], new_tail1)
        new_tail2 = new_tail1 + R2 @ (tails[1] - heads[1])
        R3 = rot_between(d[2], target)
        out[names[2]] = bone_T(R3, heads[2], new_tail2)
    names = [f'finger1-{i}.{S}' for i in (1, 2, 3)]
    heads = [B[n][0] for n in names]; tails = [B[n][1] for n in names]
    d = [unit(tails[i] - heads[i]) for i in range(3)]
    out[names[0]] = np.eye(4)
    R2 = rot_between(d[1], d[0]); out[names[1]] = bone_T(R2, heads[1], heads[1])
    new_tail2 = heads[1] + R2 @ (tails[1] - heads[1])
    R3 = rot_between(d[2], d[0]); out[names[2]] = bone_T(R3, heads[2], new_tail2)
    return out

def apply_lbs(points, weights_per_vertex, transforms, index_map):
    """points: (n,3); weights_per_vertex: list of {mh_bone: w}; transforms keyed by mh bone;
    index_map maps mh bone -> bone whose transform is used (e.g. metacarpal -> wrist identity)."""
    out = np.zeros_like(points)
    P = np.hstack([points, np.ones((len(points), 1))])
    for i, w in enumerate(weights_per_vertex):
        acc = np.zeros(3); tot = 0.0
        for b, x in w.items():
            key = index_map(b)
            T = transforms.get(key, np.eye(4))
            acc += x * (T @ P[i])[:3]; tot += x
        out[i] = acc / tot if tot > 0 else points[i]
    return out
