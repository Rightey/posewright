# MakeHuman assets in Posewright

Posewright embeds meshes derived from MakeHuman so that the app keeps working offline and as a single HTML file.

| File | What it holds | Used by |
| --- | --- | --- |
| `src/poser/makehumanParts.data.ts` | Left hand and left foot (the right side is mirrored at runtime) | "Detailed hands" (on by default) and "Detailed feet" (off by default, which also adds the toe joints); the rest of the figure is the tube body |

## Source and license

- MakeHuman base mesh **hm08**: `makehuman/data/3dobjs/base.obj` (the `body` group)
- Default skeleton: `makehuman/data/rigs/default.mhskel`
- Default skin weights: `makehuman/data/rigs/default_weights.mhw`
- Repository: https://github.com/makehumancommunity/makehuman
- License: **CC0 1.0 Universal**. MakeHuman's `LICENSE.md` and `LICENSE.ASSETS.md` put the base mesh, skeletons and weights (the "assets") under CC0, separately from the AGPL program code. Posewright uses only those assets, never MakeHuman code.


## Pipeline

The generator scripts are in `tools/makehuman/` (Python 3 with numpy, scipy, trimesh, fast-simplification). See `tools/makehuman/README.md` for how to run them.

1. **Hands and feet** (`build_runtime.py`): cut out by skin weight, straighten MakeHuman's slightly curled rest hand with its own weights, scale to Posewright's default adult (172 cm), then retarget every finger segment onto Posewright's bones. Lengths and pivots (along the finger and up/down) follow the bones. The spacing across the hand keeps MakeHuman's natural layout, fitted with a small yaw and shift to sit on the bones, with the fan reduced so the fingers nearly touch. The forearm and shin cuffs are shrunk to fit inside the tube limbs. Then decimate (hand about 1,500 triangles, foot about 1,300) and pack (int16 positions, 4 uint8 weights per vertex, uint16 indices, base64).
2. **Runtime** (`src/poser/bodyParts.ts`): decode, then mirror and scale the hand and foot to the figure. The hands scale evenly with hand length; the feet scale by width, ankle height and length. Everything is merged into the figure's single skinned mesh, so the depth, normal, mask and wire exports pick it up. OpenPose keypoints come from the bones and are unchanged.

## Limitations

- The hand's finger bones fan out wider than the natural mesh. In views from above or below, OpenPose finger points sit up to about 2 cm sideways from the mesh fingers (index outward, pinky outward). Front and side views line up.
- The toe pivots are about 1 cm off the MakeHuman toe knuckles.
- Older scenes saved with the "Hands & feet" dropdown set to "Tube (original)" load with both checkboxes off, so they keep their tube hands and feet.
- Older scenes saved with the dropdown on "MakeHuman hands & feet" and Detailed feet off load with Detailed hands on and Detailed feet off, so they now show the classic tube feet instead of MakeHuman feet without toe joints.
