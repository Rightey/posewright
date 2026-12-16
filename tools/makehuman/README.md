# MakeHuman asset generators

This script regenerates `src/poser/makehumanParts.data.ts`. See `docs/makehuman-assets.md` for the source, license and pipeline.

```sh
# 1. a work folder with the CC0 MakeHuman sources in src/
mkdir -p mh-work/src mh-work/pw
#    put these in mh-work/src/ (from github.com/makehumancommunity/makehuman, makehuman/data/):
#    makehuman_data_3dobjs_base.obj           <- 3dobjs/base.obj
#    makehuman_data_rigs_default.mhskel       <- rigs/default.mhskel
#    makehuman_data_rigs_default_weights.mhw  <- rigs/default_weights.mhw
# 2. Posewright's reference skeleton
node --experimental-strip-types tools/makehuman/dump-segments.ts mh-work/pw/segments.json
# 3. build (python3 with numpy scipy trimesh fast-simplification)
MH_WORK=mh-work python3 tools/makehuman/build_runtime.py src/poser/makehumanParts.data.ts
```

The output is deterministic for the same inputs.
