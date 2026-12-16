from mh_common import *

def unit(v): return v/np.linalg.norm(v)

def hand_frame(B, side='L'):
    """Returns R (3x3) mapping MH coords -> canonical hand frame:
    +X = wrist->middle-knuckle (projected in palm plane), +Y = dorsal normal, +Z = toward thumb side."""
    P=lambda n: B[n+'.'+side][0]
    idx, mid, pky, wr = P('finger2-1'), P('finger3-1'), P('finger5-1'), P('wrist')
    across = idx - pky
    along = mid - wr
    n = unit(np.cross(across, along))
    # thumb side check: thumb tip lies on palm side; dorsal = opposite of palm => n already dorsal (verified)
    x = along - n*(along@n); x = unit(x)
    z = np.cross(x, n)  # right-handed: z = x cross y? we want det +1 with rows x,y,z => z = x cross y
    # check z points to thumb
    th = B['finger1-3.'+side][1]
    if (th-wr)@z < 0: z = -z
    R = np.stack([x, n, z])
    assert np.linalg.det(R) > 0
    return R, wr

def foot_frame(B, side='L'):
    """canonical foot: +Z forward (heel->toe), +Y up, +X lateral (away from midline) for left foot."""
    ankle = B['foot.'+side][0]
    heel = B['foot.'+side][1]
    toes = [B[f'toe{t}-1.'+side][0] for t in range(1,6)]
    ball = np.mean(toes, axis=0)
    fwd = ball - ankle; fwd[1]=0; fwd = unit(fwd)
    up = np.array([0,1.0,0])
    lat = unit(np.cross(up, fwd))  # ?
    # lateral for left foot = away from midline = +X-ish
    sgn = 1 if side=='L' else -1
    if lat[0]*sgn < 0: lat = -lat
    up = np.cross(fwd, lat)  # ensure orthonormal right-handed mapping
    # We want mapping: lateral->+X, up->+Y, fwd->+Z. Matrix with rows lateral, up, fwd.
    R = np.stack([lat, up, fwd])
    if np.linalg.det(R) < 0:
        raise Exception('det')
    return R, ankle
