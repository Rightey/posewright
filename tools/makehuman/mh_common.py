import json, os, numpy as np, collections
# MakeHuman sources (CC0): base.obj, default.mhskel, default_weights.mhw. See docs/makehuman-assets.md.
SRC = os.environ.get('MH_SRC', os.path.join(os.environ.get('MH_WORK', os.getcwd()), 'src'))
def load():
    V=[];F=[];cur=None
    for line in open(os.path.join(SRC, 'makehuman_data_3dobjs_base.obj')):
        if line.startswith('v '): V.append([float(x) for x in line.split()[1:4]])
        elif line.startswith('g '): cur=line.split()[1]
        elif line.startswith('f ') and cur=='body': F.append([int(t.split('/')[0])-1 for t in line.split()[1:]])
    Vall=np.array(V);F=np.array(F)
    sk=json.load(open(os.path.join(SRC, 'makehuman_data_rigs_default.mhskel')))
    w=json.load(open(os.path.join(SRC, 'makehuman_data_rigs_default_weights.mhw')))['weights']
    W=[dict() for _ in range(len(V))]
    for b,lst in w.items():
        for i,x in lst:
            if i < len(V): W[i][b]=x
    J={k: Vall[v].mean(0) for k,v in sk['joints'].items()}
    bones={b:(J[d['head']],J[d['tail']],d['parent']) for b,d in sk['bones'].items()}
    return Vall[:13380],F,W,bones
