# MakeHuman assets in Posewright

Posewright embeds meshes derived from MakeHuman so that the app keeps working offline and as a single HTML file.

| File | What it holds | Used by |
| --- | --- | --- |
| `src/poser/makehumanParts.data.ts` | Left hand and left foot (the right side is mirrored at runtime) | "Hands & feet: MakeHuman" (the default) and "Detailed body mesh" |
| `src/poser/makehumanBody.data.ts` | The full body without hands and feet, plus the eyeball helper spheres | "Detailed body mesh" (per figure, off by default) |

## Source and license

- MakeHuman base mesh **hm08**: `makehuman/data/3dobjs/base.obj` (the `body`, `helper-l-eye` and `helper-r-eye` groups)
- Default skeleton: `makehuman/data/rigs/default.mhskel`
- Default skin weights: `makehuman/data/rigs/default_weights.mhw`
- Repository: https://github.com/makehumancommunity/makehuman
- License: **CC0 1.0 Universal**. MakeHuman's `LICENSE.md` and `LICENSE.ASSETS.md` put the base mesh, skeletons and weights (the "assets") under CC0, separately from the AGPL program code. Posewright uses only those assets, never MakeHuman code.

No MakeHuman targets (morphs) are used. They are also CC0, but the macro targets needed for sex, age, weight and muscle add several hundred KB even after decimation, so for now the body follows the sliders through bone lengths and girth scaling only (see Limitations).

## Pipeline

The generator scripts are in `tools/makehuman/` (Python 3 with numpy, scipy, trimesh, fast-simplification). See `tools/makehuman/README.md` for how to run them.

1. **Hands and feet** (`build_runtime.py`): cut out by skin weight, straighten MakeHuman's slightly curled rest hand with its own weights, scale to Posewright's default adult (172 cm), then retarget every finger segment onto Posewright's bones. Lengths and pivots (along the finger and up/down) follow the bones. The spacing across the hand keeps MakeHuman's natural layout, fitted with a small yaw and shift to sit on the bones, with the fan reduced so the fingers nearly touch. The forearm and shin cuffs are shrunk to fit inside the tube limbs. Then decimate (hand about 1,500 triangles, foot about 1,300) and pack (int16 positions, 4 uint8 weights per vertex, uint16 indices, base64).
2. **Body** (`build_body.py`): the hm08 body without the hand and foot regions (it keeps a band that overlaps the parts' wrist and ankle cuffs) and the two eyeball helpers. It is scaled uniformly to 172 cm in MakeHuman's own A-pose, its weights are mapped to Posewright bones, and it is decimated to about 9,000 triangles.
3. **Runtime** (`src/poser/bodyParts.ts`): decode, then mirror and scale the hand and foot. The body is retargeted onto the figure's T-pose bones: each MakeHuman bone (torso, neck and head, upper arm, forearm, thigh, shin) is turned, stretched to the Posewright segment and scaled in girth by the ratio of the figure's tube radii to the reference adult's, blended by skin weight. A small chest morph follows the sex slider. Everything is merged into the figure's single skinned mesh, so the depth, normal, mask and wire exports pick it up. OpenPose keypoints come from the bones and are unchanged.

## Limitations

- Bone-driven fit only: no MakeHuman morph targets, so sex and age change proportions, girth and the chest, not facial features or detailed muscle shapes.
- MakeHuman's A-pose is turned into the T-pose by linear blending, so the armpits and shoulders lose a little volume.
- The face landmarks (Face tab) still sit on Posewright's head layout. They roughly follow the MakeHuman face, but they are not snapped to it.
- The hand's finger bones fan out wider than the natural mesh. In views from above or below, OpenPose finger points sit up to about 2 cm sideways from the mesh fingers (index outward, pinky outward). Front and side views line up.
- The toe pivots are about 1 cm off the MakeHuman toe knuckles.
