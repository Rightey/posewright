import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PerspectiveCamera, Raycaster, Vector3 } from "three";
import { FigureView, fitDepthRange } from "./figure.ts";
import { FACE_GROUPS, FACE_MIRROR, applyFaceOffset, emptyFaceOffsets, faceLandmarks, faceWeights, posedLandmarks, shapedLandmarks } from "./face.ts";
import { bendPole, fabrik, solveElbow } from "./ik.ts";
import { flattenKeys, openPoseJson, type PersonPose } from "./openpose.ts";
import { animaOutline, animaStrokePx } from "./outline.ts";
import { embedPngText, encodePngRGB, linearRgbToSrgb, readPngText, SCENE_PNG_KEY } from "./png.ts";
import { mirrorPose, jointNames, jointsToPose, poseToJoints, nearestEuler, limitsFor, POSE_PRESETS, writeHand } from "./pose.ts";
import { projectToPixel } from "./project.ts";
import { headLength, layoutFigure, statureOf, footHeel, footSize, TOE_DIGITS } from "./proportions.ts";
import { buildFigureGeometry, type PartRanges } from "./mesh.ts";
import { partChoice, replacedByFeet, replacedByHands } from "./bodyParts.ts";
import { exportCameraFit, snapResolution } from "./resolution.ts";
import { BODY_PRESETS, clone, defaultScene, FIGURE_CAP, FIGURE_COLORS, makeFigure, makeProp, normalizeProp, objectNudgeAxis, scalePropSize } from "./state.ts";
import { propGeometry } from "./prop.ts";
import { clampReference, defaultReference, normalizeReference, referenceRect } from "./reference.ts";
import type { BodyParams } from "./types.ts";
import { encodeZip } from "./zip.ts";
import { poseFromWorldLandmarks, type MpLandmark } from "./poseMatch.ts";
import { posedJoints, mpFromFigure, imageFromFigure, TEST_BODY, WIDE_STANCE_ASPECT, WIDE_STANCE_IMAGE, WIDE_STANCE_WORLD, PUNCH_ASPECT, PUNCH_IMAGE, PUNCH_WORLD, PUNCH_FIST_IMAGE, type Fig } from "./poseMatchFixture.ts";
import { detectionQuality, isConfident, pickDetection, uncropLandmarks } from "./poseQuality.ts";
import { PoseModelError, poseLoadMessage, unpadLandmarks } from "./mediapipeRun.ts";
import type { Pose } from "./pose.ts";
import { Box3 } from "three";
import { compactGlb, countTriangles, loadSavedModels, mergePieces, MODEL_TRIANGLE_LIMIT, ModelImportError, modelNameFromFile, normalizeModel, prepareModel, readGltf, savedModels, type ModelAsset } from "./model.ts";
import { awkwardChairGlb, buildBoxModel, chairParts, heavyGridGlb } from "./modelFixture.ts";
import { loadModelGeometry, PropView } from "./prop.ts";
import { historySnapshot, makeModelProp } from "./state.ts";

const adult: BodyParams = {
  sex: 1,
  age: 30,
  heightCm: 175,
  mass: 0.4,
  muscle: 0.4,
  shoulder: 1,
  hip: 1,
  torso: 1,
  leg: 1,
};

describe("proportions", () => {
  it("stacks a figure to the requested height", () => {
    const segs = layoutFigure(adult);
    assert.ok(Math.abs(statureOf(segs) - 1.75) < 0.015);
  });

  it("gives children a larger head share than adults", () => {
    const child = layoutFigure({ ...adult, age: 6, heightCm: 115, sex: 0.5 });
    const grown = layoutFigure(adult);
    const childShare = headLength(child) / statureOf(child);
    const adultShare = headLength(grown) / statureOf(grown);
    assert.ok(childShare > adultShare + 0.02, `${childShare} vs ${adultShare}`);
  });

  it("widens male shoulders relative to female at the same height", () => {
    const span = (sex: number) => {
      const segs = layoutFigure({ ...adult, sex });
      const left = segs.find((s) => s.name === "upperArm.L");
      const right = segs.find((s) => s.name === "upperArm.R");
      if (!left || !right) throw new Error("missing arms");
      return Math.abs(left.head.x - right.head.x);
    };
    assert.ok(span(1) > span(0));
  });

  it("puts the figure's right arm on -X", () => {
    const segs = layoutFigure(adult);
    const right = segs.find((s) => s.name === "upperArm.R");
    const left = segs.find((s) => s.name === "upperArm.L");
    if (!right || !left) throw new Error("missing arms");
    assert.ok(right.head.x < 0);
    assert.ok(left.head.x > 0);
  });

  it("gives each foot a heel and five jointed toes", () => {
    const segs = layoutFigure(adult);
    const foot = segs.find((s) => s.name === "foot.L");
    if (!foot) throw new Error("missing foot");
    const heel = footHeel(foot);
    if (!heel) throw new Error("missing heel");
    assert.ok(heel.center.z < foot.head.z, "heel sits behind the ankle");
    assert.ok(Math.abs(heel.center.y - heel.ry - (foot.tail.y - foot.rz1)) < 0.004, "heel sole meets the ball");
    assert.equal(segs.some((s) => s.name === "hallux3.L"), false);
    for (const side of ["L", "R"] as const) {
      let bones = 0;
      for (const digit of TOE_DIGITS) {
        for (let i = 1; i <= digit.bones; i++) {
          const seg = segs.find((s) => s.name === `${digit.name}${i}.${side}`);
          assert.ok(seg, `${digit.name}${i}.${side}`);
          assert.equal(seg.parent, i === 1 ? `foot.${side}` : `${digit.name}${i - 1}.${side}`);
          bones += 1;
        }
      }
      assert.equal(bones, 14);
    }
    const hallux = segs.find((s) => s.name === "hallux1.L")!;
    const fifth = segs.find((s) => s.name === "fifth1.L")!;
    const ankle = foot.head.x;
    assert.ok(Math.abs(hallux.head.x) < Math.abs(fifth.head.x), "big toe is medial");
    assert.ok(hallux.head.x < ankle && fifth.head.x > ankle);
    const tip = segs.find((s) => s.name === "hallux2.L")!;
    assert.ok(tip.tail.z > foot.tail.z);
    const second = segs.find((s) => s.name === "second1.L")!;
    const gap = second.head.x - hallux.head.x;
    assert.ok(gap > hallux.rx0 + second.rx0 * 0.35, `toes overlap too much (${gap})`);
    const limL = limitsFor("hallux1.L");
    const limR = limitsFor("hallux1.R");
    assert.deepEqual(limL?.x, limR?.x);
    assert.deepEqual(limL?.y, limR ? [-limR.y[1], -limR.y[0]] : null);
    assert.ok(limitsFor("second1.L")!.x[1] >= 48);
    const names = jointNames();
    assert.ok(names.includes("hallux2.L"));
    assert.ok(names.includes("fifth3.R"));
    assert.equal(new Set(names).size, names.length);
  });

  it("drops the toe bones for the original foot", () => {
    const segs = layoutFigure(adult, false);
    assert.equal(segs.some((s) => s.name.startsWith("hallux")), false);
    const foot = segs.find((s) => s.name === "foot.L");
    assert.equal(foot?.kind, "box");
    assert.equal(footHeel(foot!), null);
    const view = new FigureView(makeFigure(1, "adult-m"));
    assert.equal(view.bones.has("hallux1.L"), false);
    view.data.detailedFeet = true;
    view.rebuild(true);
    assert.equal(view.bones.has("hallux2.L"), true);
    assert.equal(view.bones.has("fifth3.R"), true);
    view.data.detailedFeet = false;
    view.rebuild(true);
    assert.equal(view.bones.has("hallux1.L"), false);
    assert.equal(view.bones.has("foot.L"), true);
    assert.equal(view.markers.has("hallux1.L"), false);
  });

  it("keeps a muscular thigh from sticking past the pelvis", () => {
    const segs = layoutFigure(
      { sex: 1, age: 28, heightCm: 181, mass: 0.55, muscle: 0.88, shoulder: 1.12, hip: 0.96, torso: 1.02, leg: 1 },
      false,
    );
    const hips = segs.find((s) => s.name === "hips");
    const thigh = segs.find((s) => s.name === "upperLeg.L");
    const shin = segs.find((s) => s.name === "lowerLeg.L");
    assert.ok(hips && thigh && shin);
    const outer = Math.abs(thigh.head.x) + Math.max(thigh.rx0, thigh.rx1);
    assert.ok(outer < hips.rx0 + 0.02, `thigh outer ${outer} pelvis ${hips.rx0}`);
    assert.ok(thigh.rx1 <= thigh.rx0 + 0.002);
    assert.ok(Math.abs(shin.rx0 - thigh.rx1) < 0.002);
  });

  it("splits the torso into lower, mid, and chest", () => {
    const segs = layoutFigure(adult);
    const byName = new Map(segs.map((s) => [s.name, s]));
    const spine = byName.get("spine");
    const abdomen = byName.get("abdomen");
    const chest = byName.get("chest");
    const neck = byName.get("neck");
    if (!spine || !abdomen || !chest || !neck) throw new Error("missing torso");
    assert.equal(spine.parent, "hips");
    assert.equal(abdomen.parent, "spine");
    assert.equal(chest.parent, "abdomen");
    assert.equal(neck.parent, "chest");
    assert.ok(Math.abs(spine.tail.y - abdomen.head.y) < 1e-6);
    assert.ok(Math.abs(abdomen.tail.y - chest.head.y) < 1e-6);
    assert.ok(Math.abs(chest.tail.y - neck.head.y) < 1e-6);
    for (const seg of [spine, abdomen, chest]) {
      const len = seg.tail.y - seg.head.y;
      assert.ok(len > 0.08, `${seg.name} is too short (${len})`);
    }
    const order = jointNames();
    assert.equal(order.indexOf("abdomen"), order.indexOf("spine") + 1);
    assert.equal(order.indexOf("chest"), order.indexOf("abdomen") + 1);
  });
});

describe("realistic default proportions", () => {
  const byName = (p: BodyParams) => new Map(layoutFigure(p).map((s) => [s.name, s]));
  const typical = (sex: number, age: number): BodyParams => ({
    sex,
    age,
    heightCm: age <= 5 ? 110 : age <= 8 ? 128 : 170,
    mass: 0.5,
    muscle: 0.5,
    shoulder: 1,
    hip: 1,
    torso: 1,
    leg: 1,
  });
  const preset = (id: string) => BODY_PRESETS.find((b) => b.id === id)!.params;

  it("puts the hip joint and crotch near real heights at every age", () => {
    const cases: [BodyParams, number, number, number][] = [
      [typical(0.5, 5), 0.47, 0.495, 0.465],
      [preset("child"), 0.47, 0.495, 0.465],
      [typical(0, 25), 0.505, 0.53, 0.49],
      [typical(1, 25), 0.505, 0.53, 0.49],
      [preset("adult-f"), 0.505, 0.53, 0.49],
      [preset("thin-f"), 0.505, 0.53, 0.49],
      [preset("average-m"), 0.505, 0.53, 0.49],
    ];
    for (const [params, hipLo, hipHi, crotchHi] of cases) {
      const segs = layoutFigure(params);
      const m = new Map(segs.map((s) => [s.name, s]));
      const H = statureOf(segs);
      const hip = m.get("upperLeg.L")!.head.y / H;
      const hips = m.get("hips")!;
      const crotch = Math.min(hips.head.y, hips.tail.y) / H;
      assert.ok(hips.tail.y > hips.head.y, "pelvis tail stays above its head");
      assert.ok(hips.head.y < hip * H, "pelvis reaches below the hip joint");
      assert.ok(hip > hipLo && hip < hipHi, "hip joint " + hip);
      assert.ok(crotch < hip - 0.025, "crotch " + crotch + " should sit below the hip joint " + hip);
      assert.ok(crotch < crotchHi, "crotch " + crotch);
    }
  });

  it("keeps adult hips, chest and shoulders near measured breadths", () => {
    const params = preset("adult-f");
    const m = byName(params);
    const H = statureOf(layoutFigure(params));
    const hipW = (2 * m.get("hips")!.rx0) / H;
    const chestW = (2 * m.get("chest")!.rx1) / H;
    assert.ok(hipW > 0.2 && hipW < 0.235, "female hip width " + hipW);
    assert.ok(chestW < 0.17, "female chest tube width " + chestW);
    const mp = typical(1, 25);
    const male = byName(mp);
    const Hm = statureOf(layoutFigure(mp));
    const shoulderOuter = (2 * Math.abs(male.get("upperArm.L")!.head.x) + 2 * male.get("upperArm.L")!.rx0) / Hm;
    assert.ok(shoulderOuter < 0.31, "male shoulder width " + shoulderOuter);
  });

  it("gives children narrower hips than adults, relative to height", () => {
    const cp = typical(0.5, 5);
    const ap = typical(0, 25);
    const child = byName(cp);
    const adultF = byName(ap);
    const cw = (2 * child.get("hips")!.rx0) / statureOf(layoutFigure(cp));
    const aw = (2 * adultF.get("hips")!.rx0) / statureOf(layoutFigure(ap));
    assert.ok(cw < aw, "child hips " + cw + " vs adult female " + aw);
    assert.ok(cw < 0.21, "child hip width " + cw);
  });

  it("lets the thighs meet under the crotch", () => {
    for (const id of ["adult-f", "adult-m", "child"]) {
      const params = preset(id);
      const m = byName(params);
      const H = statureOf(layoutFigure(params));
      const t = m.get("upperLeg.L")!;
      const inner = (t.head.x - t.rx0) / H;
      assert.ok(inner < 0.012, id + " thigh gap half-width " + inner);
    }
  });

  it("hangs the wrists and fingertips near the right heights", () => {
    // Rest pose is a T-pose, so the hanging height is the shoulder joint minus the
    // arm lengths measured along the arm.
    for (const id of ["adult-f", "adult-m"]) {
      const params = preset(id);
      const segs = layoutFigure(params);
      const m = new Map(segs.map((s) => [s.name, s]));
      const H = statureOf(segs);
      const len = (n: string) => {
        const s = m.get(n)!;
        return Math.hypot(s.tail.x - s.head.x, s.tail.y - s.head.y, s.tail.z - s.head.z);
      };
      const sh = m.get("upperArm.L")!.head;
      const tipX = Math.max(
        ...segs
          .filter((s) => /^(hand|thumb|index|middle|ring|pinky).*\.L$/.test(s.name))
          .flatMap((s) => [s.head.x, s.tail.x]),
      );
      const wrist = (sh.y - len("upperArm.L") - len("lowerArm.L")) / H;
      const tip = (sh.y - len("upperArm.L") - len("lowerArm.L") - (tipX - m.get("lowerArm.L")!.tail.x)) / H;
      assert.ok(wrist > 0.45 && wrist < 0.51, id + " wrist height " + wrist);
      assert.ok(tip > 0.34 && tip < 0.4, id + " fingertip height " + tip);
    }
  });

  it("keeps the hips bone and pelvis landmark at the hip joint", () => {
    for (const id of ["adult-f", "adult-m", "child"]) {
      const data = makeFigure(1, id);
      const view = new FigureView(data);
      const segs = layoutFigure(data.params, data.detailedFeet === true);
      const hip = segs.find((s) => s.name === "upperLeg.L")!.head;
      const bone = (view as unknown as { bones: Map<string, { getWorldPosition(v: Vector3): Vector3 }> }).bones.get("hips")!;
      const w = bone.getWorldPosition(new Vector3());
      assert.ok(Math.abs(w.y - hip.y) < 1e-6, id + " hips bone y " + w.y + " vs hip joint " + hip.y);
    }
  });
});

describe("projection and openpose sides", () => {
  it("projects a point in front of the camera to the center", () => {
    const cam = new PerspectiveCamera(90, 1, 0.1, 50);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    const px = projectToPixel(new Vector3(0, 0, 0), cam, 200, 200);
    assert.equal(px.behind, false);
    assert.ok(Math.abs(px.x - 100) < 1);
    assert.ok(Math.abs(px.y - 100) < 1);
  });

  it("puts the figure's right wrist on the image left when it faces the camera", () => {
    const view = new FigureView(makeFigure(1, "adult-m"));
    view.data.pose = {};
    view.updateSkeleton(false, null);
    const cam = new PerspectiveCamera(40, 1, 0.1, 40);
    cam.position.set(0, 1, 5);
    cam.lookAt(0, 1, 0);
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    const pose = view.samplePose(cam, 512, 512, false, new Raycaster());
    const rightWrist = pose.body[4];
    const leftWrist = pose.body[7];
    assert.equal(rightWrist.c, 1);
    assert.equal(leftWrist.c, 1);
    assert.ok(rightWrist.x < leftWrist.x, `right ${rightWrist.x} left ${leftWrist.x}`);
    assert.equal(pose.handL.length, 21);
    assert.equal(pose.handR.length, 21);
    assert.equal(pose.face.length, 68);
    view.dispose();
  });
});

describe("openpose json", () => {
  it("writes flat COCO-18 plus optional hands and face", () => {
    const zeros = (n: number) => Array.from({ length: n }, () => ({ x: 1, y: 2, c: 1 }));
    const person: PersonPose = { body: zeros(18), handL: zeros(21), handR: zeros(21), face: zeros(68) };
    const parsed = JSON.parse(openPoseJson([person], 768, 768, true)) as {
      version: number;
      canvas_width: number;
      canvas_height: number;
      people: {
        pose_keypoints_2d: number[];
        face_keypoints_2d: number[];
        hand_left_keypoints_2d: number[];
        hand_right_keypoints_2d: number[];
      }[];
    };
    assert.equal(parsed.version, 1.3);
    assert.equal(parsed.canvas_width, 768);
    assert.equal(parsed.canvas_height, 768);
    assert.equal(parsed.people[0].pose_keypoints_2d.length, 54);
    assert.equal(parsed.people[0].hand_left_keypoints_2d.length, 63);
    assert.equal(parsed.people[0].hand_right_keypoints_2d.length, 63);
    assert.equal(parsed.people[0].face_keypoints_2d.length, 204);
    assert.deepEqual(parsed.people[0].pose_keypoints_2d.slice(0, 3), [1, 2, 1]);
    assert.deepEqual(flattenKeys([], 2), [0, 0, 0, 0, 0, 0]);
  });
});

describe("resolution", () => {
  it("snaps to multiples of 8 and warns off the 64 grid", () => {
    const snapped = snapResolution(100, 100);
    assert.equal(snapped.width % 8, 0);
    assert.equal(snapped.height % 8, 0);
    assert.equal(snapped.snapped, true);
    assert.equal(snapResolution(512, 768).warn64, false);
    assert.equal(snapResolution(520, 512).warn64, true);
  });

  it("crops a square export out of a wide view without changing vertical fov", () => {
    const fit = exportCameraFit(1600, 900, 512, 512, 50);
    assert.equal(fit.fov, 50);
    assert.ok(fit.w < 1600);
    assert.ok(Math.abs(fit.h - 900) < 1);
  });
});

describe("props", () => {
  it("sits a new object on the floor and keeps a four-sided pyramid", () => {
    const box = makeProp(1, "box", 0);
    assert.equal(box.position.y, box.size.y / 2);
    assert.equal(box.id, "p1");
    assert.equal(box.name, "Cube 1");
    assert.equal(objectNudgeAxis("translate", "y"), "x");
    assert.equal(objectNudgeAxis("translate", "x"), "y");
    assert.equal(objectNudgeAxis("scale", "y"), "x");
    assert.equal(objectNudgeAxis("rotate", "y"), "y");
    assert.equal(objectNudgeAxis("translate", "z"), "z");
    const alone = scalePropSize({ x: 0.4, y: 0.2, z: 0.2 }, "x", 0.8, false);
    assert.deepEqual(alone, { x: 0.8, y: 0.2, z: 0.2 });
    const locked = scalePropSize({ x: 0.4, y: 0.2, z: 0.2 }, "y", 0.4, true);
    assert.deepEqual(locked, { x: 0.8, y: 0.4, z: 0.4 });
    const capped = scalePropSize({ x: 4, y: 2, z: 1 }, "z", 6, true);
    assert.equal(capped.x, 6);
    assert.equal(capped.y, 3);
    assert.equal(capped.z, 1.5);
    const pyramid = propGeometry("pyramid");
    assert.equal(pyramid.type, "ConeGeometry");
    const params = (pyramid as { parameters?: { radialSegments?: number; radius?: number } }).parameters;
    assert.equal(params?.radialSegments, 4);
    assert.ok(params?.radius && Math.abs(params.radius - Math.SQRT1_2) < 1e-6);
    assert.equal(normalizeProp({ kind: "wedge" } as never, 2), null);
    const kept = normalizeProp({ kind: "cylinder", size: { x: 99, y: 0, z: 0.4 }, name: "Post" }, 3);
    assert.ok(kept);
    assert.equal(kept.size.x, 6);
    assert.equal(kept.size.y, 0.02);
    assert.equal(kept.name, "Post");
    assert.deepEqual(defaultScene().props, []);
  });
});

describe("serialization", () => {
  it("round-trips scene state through JSON", () => {
    const scene = defaultScene();
    const copy = clone(scene);
    assert.equal(copy.figures.length, 1);
    assert.equal(copy.figures[0].params.heightCm, scene.figures[0].params.heightCm);
    assert.equal(copy.figures[0].pose["upperArm.L"]?.z, scene.figures[0].pose["upperArm.L"]?.z);
  });

  it("assigns eight figures eight different mask colors", () => {
    const colors = Array.from({ length: FIGURE_CAP }, (_, i) => makeFigure(i + 1).color);
    assert.equal(colors.length, 8);
    assert.equal(new Set(colors).size, FIGURE_COLORS.length);
  });

  it("curls the fingers into the palm and leaves the thumb opposed", () => {
    const pose: Record<string, { x: number; y: number; z: number }> = {};
    writeHand(pose, "L", "fist");
    writeHand(pose, "R", "fist");
    assert.deepEqual(pose["index1.L"], { x: 0, y: 0, z: -85 });
    assert.deepEqual(pose["index2.L"], { x: 0, y: 0, z: -95 });
    assert.deepEqual(pose["index3.L"], { x: 0, y: 0, z: -70 });
    assert.ok((pose["thumb1.L"]?.z ?? 0) > 0);
    assert.equal(pose["index1.R"]?.z, 85);
    assert.ok((pose["thumb1.R"]?.z ?? 0) < 0);
    const finger = limitsFor("index1.L");
    const thumb = limitsFor("thumb1.L");
    assert.ok(finger && pose["index1.L"].z >= finger.z[0] && pose["index1.L"].z <= finger.z[1]);
    assert.ok(thumb && pose["thumb1.L"].z >= thumb.z[0] && pose["thumb1.L"].z <= thumb.z[1]);
    const right = limitsFor("index1.R");
    assert.ok(right && pose["index1.R"].z >= right.z[0] && pose["index1.R"].z <= right.z[1]);
  });

  it("mirrors limb euler signs", () => {
    const mirrored = mirrorPose({ "upperArm.L": { x: 1, y: 2, z: -72 } }, "L2R");
    assert.deepEqual(mirrored["upperArm.R"], { x: 1, y: -2, z: 72 });
  });

  it("keeps a mirrored arm when IK would otherwise restore the old targets", () => {
    const view = new FigureView(makeFigure(1, "adult-m"));
    const localOf = (bone: string) => {
      const p = new Vector3();
      view.bones.get(bone)!.getWorldPosition(p);
      view.mesh.worldToLocal(p);
      return p;
    };
    view.data.pose["upperArm.L"] = { x: 0, y: 50, z: -80 };
    view.data.pose["lowerArm.L"] = { x: 0, y: -90, z: 0 };
    view.updateSkeleton(false, null);
    view.captureTargets();
    const restRight = localOf("hand.R").clone();
    view.data.ik = true;
    view.updateSkeleton(false, null);
    view.bakePose(false);
    view.data.pose = mirrorPose(view.data.pose, "L2R");
    view.data.ik = false;
    view.updateSkeleton(false, null);
    view.captureTargets();
    view.data.ik = true;
    view.updateSkeleton(false, null);
    const hand = localOf("hand.R");
    const target = view.data.ikTargets.handR;
    assert.ok(hand.distanceTo(restRight) > 0.15);
    assert.ok(hand.distanceTo(new Vector3(target.x, target.y, target.z)) < 0.08);
  });

  it("round-trips a full joint-angle table", () => {
    const names = jointNames();
    assert.ok(names.includes("spine"));
    assert.ok(names.includes("abdomen"));
    assert.ok(names.includes("thumb3.R"));
    assert.equal(new Set(names).size, names.length);
    const pose = jointsToPose([{ name: "upperArm.L", x: 0, y: 1, z: -42 }]);
    const back = poseToJoints(pose);
    assert.deepEqual(
      back.find((j) => j.name === "upperArm.L"),
      { name: "upperArm.L", x: 0, y: 1, z: -42 },
    );
    assert.deepEqual(
      back.find((j) => j.name === "hips"),
      { name: "hips", x: 0, y: 0, z: 0 },
    );
  });

  it("lets the upper arm twist past 90 degrees", () => {
    const lim = limitsFor("upperArm.L");
    assert.ok(lim);
    assert.ok(lim.x[0] <= -160);
    assert.ok(lim.x[1] >= 160);
    const kept = nearestEuler({ x: 10, y: 170, z: 10 }, { x: 190, y: 10, z: 190 });
    assert.ok(Math.abs(kept.x - 190) < 1);
    assert.ok(Math.abs(kept.y - 10) < 1);
    assert.ok(Math.abs(kept.z - 190) < 1);
  });

  it("arches the cobra preset backward instead of folding forward", () => {
    const cobra = POSE_PRESETS.find((p) => p.id === "cobra");
    assert.ok(cobra);
    assert.equal(cobra.plant, true);
    assert.equal(cobra.rotation?.x, 90);
    assert.ok((cobra.pose.spine?.x ?? 0) < 0);
    assert.ok((cobra.pose.chest?.x ?? 0) < 0);
    assert.ok((cobra.pose["lowerArm.L"]?.y ?? 0) < -60);
  });
});

describe("depth range", () => {
  it("keeps a foreground box from flattening the figure", () => {
    const fitted = fitDepthRange([2.0, 2.4], [1.0, 2.2]);
    assert.ok(fitted);
    const figureShare = (2.4 - 2.0) / (fitted.far - fitted.near);
    assert.ok(figureShare > 0.45, String(figureShare));
    assert.ok(fitted.near > 1.5);
  });

  it("still includes a prop that is only slightly closer than the figure", () => {
    const fitted = fitDepthRange([2.2, 2.5], [2.08]);
    assert.ok(fitted);
    assert.ok(fitted.near <= 2.08);
    assert.ok(fitted.far >= 2.5);
  });

  it("fits a figure on its own, and a prop when there is no figure", () => {
    const figure = fitDepthRange([2, 2.4], []);
    const prop = fitDepthRange([], [1, 1.4]);
    assert.ok(figure && figure.near < 2 && figure.far > 2.4);
    assert.ok(prop && prop.near < 1 && prop.far > 1.4);
    assert.equal(fitDepthRange([], []), null);
  });
});

describe("files", () => {
  it("encodes an 8-bit RGB png", () => {
    const png = encodePngRGB(8, 8, new Uint8Array(8 * 8 * 3).fill(10));
    assert.equal(png[0], 137);
    assert.equal(png[1], 80);
    assert.equal(String.fromCharCode(...png.subarray(12, 16)), "IHDR");
    assert.equal((png[16] << 24) | (png[17] << 16) | (png[18] << 8) | png[19], 8);
  });

  it("round-trips a scene through a PNG text chunk", () => {
    const png = encodePngRGB(2, 2, new Uint8Array(2 * 2 * 3).fill(40));
    const scene = JSON.stringify({ version: 1, state: { figures: [{ name: "図" }] } });
    const stored = embedPngText(png, SCENE_PNG_KEY, scene);
    assert.equal(readPngText(stored, SCENE_PNG_KEY), scene);
    assert.equal(readPngText(png, SCENE_PNG_KEY), null);
    assert.equal(String.fromCharCode(...stored.subarray(stored.length - 8, stored.length - 4)), "IEND");
  });

  it("maps linear mid-gray to a brighter sRGB byte", () => {
    const out = linearRgbToSrgb(new Uint8Array([0, 128, 255]));
    assert.equal(out[0], 0);
    assert.equal(out[2], 255);
    assert.ok(out[1] > 170 && out[1] < 200, String(out[1]));
  });

  it("stores a zip entry", () => {
    const zip = encodeZip([{ name: "openpose.png", data: new Uint8Array([1, 2, 3, 4]) }]);
    assert.equal(zip[0], 0x50);
    assert.equal(zip[1], 0x4b);
    const text = new TextDecoder().decode(zip);
    assert.ok(text.includes("openpose.png"));
  });
});

describe("ik", () => {
  it("reaches a target two segments away", () => {
    const solved = fabrik(
      [new Vector3(0, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 2, 0)],
      [1, 1],
      new Vector3(0, 0, 2),
      12,
    );
    assert.ok(solved[2].distanceTo(new Vector3(0, 0, 2)) < 0.05);
  });

  it("keeps bone lengths in a two-bone solve", () => {
    const elbow = solveElbow(new Vector3(0, 0, 0), new Vector3(1.2, 0.2, 0.4), 0.8, 0.7, new Vector3(0, 0, -1), new Vector3());
    const root = new Vector3(0, 0, 0);
    const target = new Vector3(1.2, 0.2, 0.4);
    const d1 = elbow.distanceTo(root);
    const d2 = elbow.distanceTo(target);
    assert.ok(Math.abs(d1 - 0.8) < 0.05, `upper ${d1}`);
    assert.ok(d2 < 0.75);
  });
});

describe("face", () => {
  it("has 68 landmarks", () => {
    assert.equal(faceLandmarks(0.22).length, 68);
  });

  it("keeps a neutral face on the rest landmarks and opens the jaw", () => {
    const rest = faceLandmarks(0.22);
    const neutral = shapedLandmarks(0.22, { jaw: 0, smile: 0, brow: 0, blink: 0, mouth: 1 });
    assert.equal(neutral.length, 68);
    assert.ok(Math.abs(neutral[8].y - rest[8].y) < 1e-6);
    const open = shapedLandmarks(0.22, { jaw: 1, smile: 0, brow: 0, blink: 0, mouth: 1 });
    assert.ok(open[8].y < rest[8].y);
    const shut = shapedLandmarks(0.22, { jaw: 0, smile: 0, brow: 0, blink: 1, mouth: 1 });
    const span = (pts: { y: number }[], a: number, b: number) => {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = a; i <= b; i++) {
        lo = Math.min(lo, pts[i].y);
        hi = Math.max(hi, pts[i].y);
      }
      return hi - lo;
    };
    assert.ok(span(shut, 36, 41) < span(rest, 36, 41));
  });

  it("covers every landmark with one group", () => {
    const seen = new Set<number>();
    for (const group of FACE_GROUPS) {
      assert.equal(group.names.length, group.to - group.from + 1);
      for (let i = group.from; i <= group.to; i++) {
        assert.equal(seen.has(i), false);
        seen.add(i);
      }
    }
    assert.equal(seen.size, 68);
  });

  it("moves neighbors unless the drag is isolated, and mirrors X", () => {
    const zeros = emptyFaceOffsets();
    const chin = applyFaceOffset(zeros, 8, { x: 0, y: -0.02, z: 0 }, { isolate: false, mirror: true });
    assert.ok(Math.abs(chin[8].y + 0.02) < 1e-6);
    assert.ok(chin[7].y < -0.005 && chin[7].y > chin[8].y);
    assert.ok(Math.abs(chin[0].y) < 1e-4);
    const alone = applyFaceOffset(zeros, 8, { x: 0, y: -0.02, z: 0 }, { isolate: true, mirror: false });
    assert.ok(Math.abs(alone[8].y + 0.02) < 1e-6);
    assert.ok(Math.abs(alone[7].y) < 1e-6);
    const partner = FACE_MIRROR[36];
    assert.ok(partner != null && partner !== 36);
    assert.equal(FACE_MIRROR[partner], 36);
    const eye = applyFaceOffset(zeros, 36, { x: 0.02, y: 0, z: 0 }, { isolate: true, mirror: true });
    assert.ok(Math.abs(eye[36].x - 0.02) < 1e-6);
    assert.ok(Math.abs(eye[partner].x + 0.02) < 1e-6);
    const weights = faceWeights(8, false);
    assert.equal(weights[8], 1);
    assert.ok(weights[7] < 1 && weights[7] > 0.4);
    assert.equal(weights[0], 0);
    const posed = posedLandmarks(0.22, { jaw: 0, smile: 0, brow: 0, blink: 0, mouth: 1 }, chin);
    assert.ok(posed[8].y < shapedLandmarks(0.22)[8].y - 0.01);
  });
});

describe("anima outline", () => {
  it("uses a 4px stroke at a 768 short side", () => {
    assert.equal(animaStrokePx(768, 1152), 4);
    assert.equal(animaStrokePx(1536, 1024), 5);
  });

  it("draws a complementary edge and keeps the interior", () => {
    const w = 12;
    const h = 12;
    const color = new Uint8Array(w * h * 3);
    const depth = new Uint8Array(w * h * 3);
    const mask = new Uint8Array(w * h * 3);
    for (let y = 2; y < 10; y++) {
      for (let x = 2; x < 10; x++) {
        const o = (y * w + x) * 3;
        color[o] = 200;
        color[o + 1] = 160;
        color[o + 2] = 80;
        depth[o] = depth[o + 1] = depth[o + 2] = x < 6 ? 200 : 40;
        mask[o] = 10;
        mask[o + 1] = 200;
        mask[o + 2] = 10;
      }
    }
    const out = animaOutline(color, depth, mask, w, h);
    const at = (x: number, y: number) => {
      const o = (y * w + x) * 3;
      return [out[o], out[o + 1], out[o + 2]];
    };
    assert.deepEqual(at(0, 0), [0, 0, 0]);
    assert.deepEqual(at(5, 5), [55, 95, 175]);
    assert.deepEqual(at(4, 6), [200, 160, 80]);
  });
});

describe("reference photo overlay", () => {
  const crop = { x: 0, y: 0, w: 400, h: 600 };
  const base = { scale: 1, offsetX: 0, offsetY: 0 };

  it("contains the photo in the export crop and centres it", () => {
    // Wide photo: limited by width.
    assert.deepEqual(referenceRect(crop, 800, 400, base), { x: 0, y: 200, w: 400, h: 200 });
    // Tall photo: limited by height.
    assert.deepEqual(referenceRect(crop, 300, 900, base), { x: 100, y: 0, w: 200, h: 600 });
  });

  it("scales about the centre and offsets by a share of the crop", () => {
    assert.deepEqual(referenceRect(crop, 800, 400, { ...base, scale: 2 }), { x: -200, y: 100, w: 800, h: 400 });
    const moved = referenceRect(crop, 800, 400, { ...base, offsetX: 0.25, offsetY: -0.1 });
    assert.equal(moved.x, 100);
    assert.equal(moved.y, 140);
  });

  it("clamps settings and keeps defaults for bad values", () => {
    const c = clampReference({ ...defaultReference(), opacity: 3, scale: 0, offsetX: 9, offsetY: Number.NaN });
    assert.equal(c.opacity, 1);
    assert.equal(c.scale, 0.1);
    assert.equal(c.offsetX, 1);
    assert.equal(c.offsetY, 0);
    assert.equal(defaultReference().inFront, false);
    assert.equal(defaultReference().visible, true);
  });

  it("restores a saved reference only when it holds an embedded image", () => {
    const src = "data:image/png;base64,iVBORw0KGgo=";
    const saved = normalizeReference({ src, opacity: 0.3, inFront: true, name: "pose.jpg" });
    assert.equal(saved?.src, src);
    assert.equal(saved?.opacity, 0.3);
    assert.equal(saved?.inFront, true);
    assert.equal(saved?.name, "pose.jpg");
    assert.equal(normalizeReference({ src: "https://example.com/a.png" }), null);
    assert.equal(normalizeReference({ src: "blob:abc" }), null);
    assert.equal(normalizeReference(null), null);
    assert.equal(normalizeReference(undefined), null);
  });
});

describe("makehuman hands and feet", () => {
  const boneIndexFor = (segs: ReturnType<typeof layoutFigure>) => new Map(segs.map((s, i) => [s.name, i]));
  const centroid = (geom: ReturnType<typeof buildFigureGeometry>, r: { start: number; count: number }) => {
    const pos = geom.getAttribute("position");
    const c = new Vector3();
    for (let i = r.start; i < r.start + r.count; i++) c.add(new Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
    return c.multiplyScalar(1 / r.count);
  };

  it("sizes the foot like the detailed foot layout", () => {
    for (const params of [adult, { ...adult, sex: 0, age: 8, heightCm: 128, mass: 0.2 }, { ...adult, sex: 0.3, mass: 0.9 }]) {
      const foot = layoutFigure(params, true).find((s) => s.name === "foot.L")!;
      const size = footSize(params);
      assert.ok(Math.abs(foot.tail.z - foot.head.z - size.length * 0.55) < 1e-6);
      assert.ok(Math.abs(foot.rx1 - size.halfWidth) < 1e-6);
    }
  });

  it("decodes, places and mirrors the parts in the figure mesh", () => {
    const segs = layoutFigure(adult, true);
    const index = boneIndexFor(segs);
    const geom = buildFigureGeometry(segs, adult, index, { hands: true, feet: true });
    const ranges = geom.userData.partRanges as PartRanges;
    assert.deepEqual(Object.keys(ranges).sort(), ["footL", "footR", "handL", "handR"]);
    const hl = centroid(geom, ranges.handL!);
    const hr = centroid(geom, ranges.handR!);
    assert.ok(Math.abs(hl.x + hr.x) < 1e-4 && Math.abs(hl.y - hr.y) < 1e-4 && Math.abs(hl.z - hr.z) < 1e-4);
    const wrist = segs.find((s) => s.name === "hand.L")!;
    assert.ok(hl.x > wrist.head.x && hl.x < wrist.head.x + 0.15, `hand centroid ${hl.x}`);
    const fl = centroid(geom, ranges.footL!);
    const fr = centroid(geom, ranges.footR!);
    assert.ok(Math.abs(fl.x + fr.x) < 1e-4 && fl.z > 0);
    assert.ok(geom.getAttribute("barycentric"));
    const sw = geom.getAttribute("skinWeight");
    const si = geom.getAttribute("skinIndex");
    for (const r of Object.values(ranges)) {
      for (let i = r!.start; i < r!.start + r!.count; i++) {
        const sum = sw.getX(i) + sw.getY(i) + sw.getZ(i) + sw.getW(i);
        assert.ok(Math.abs(sum - 1) < 1e-4);
        assert.ok(si.getX(i) < segs.length);
      }
    }
    // Every right hand vertex is skinned to right side bones.
    const names = segs.map((s) => s.name);
    for (let i = ranges.handR!.start; i < ranges.handR!.start + ranges.handR!.count; i++) {
      if (sw.getX(i) > 0) assert.ok(names[si.getX(i)].endsWith(".R"), names[si.getX(i)]);
    }
  });

  it("keeps the hands and feet independent", () => {
    const segs = layoutFigure(adult, true);
    const index = boneIndexFor(segs);
    const keys = (hands: boolean, feet: boolean) =>
      Object.keys(buildFigureGeometry(segs, adult, index, { hands, feet }).userData.partRanges as PartRanges).sort();
    assert.deepEqual(keys(true, false), ["handL", "handR"]);
    assert.deepEqual(keys(false, true), ["footL", "footR"]);
    assert.deepEqual(keys(false, false), []);
  });

  it("maps older files onto the two checkboxes", () => {
    assert.deepEqual(partChoice({}), { hands: true, feet: false });
    assert.deepEqual(partChoice({ bodyModel: "makehuman-hands-feet", detailedFeet: true }), { hands: true, feet: true });
    assert.deepEqual(partChoice({ bodyModel: "tube", detailedFeet: true }), { hands: false, feet: false });
    assert.deepEqual(partChoice({ bodyModel: "tube", detailedHands: true, detailedFeet: true }), { hands: true, feet: false });
    assert.deepEqual(partChoice({ detailedHands: false, detailedFeet: true }), { hands: false, feet: true });
    const fig = makeFigure(1, "adult-m");
    assert.equal(fig.detailedHands, false);
    assert.equal(fig.detailedFeet, false);
  });

  it("binds the toes to the foot when the toe joints are off", () => {
    const segs = layoutFigure(adult, false);
    const index = boneIndexFor(segs);
    const geom = buildFigureGeometry(segs, adult, index, { hands: true, feet: true });
    const ranges = geom.userData.partRanges as PartRanges;
    const si = geom.getAttribute("skinIndex");
    const sw = geom.getAttribute("skinWeight");
    const used = new Set<string>();
    for (let i = ranges.footL!.start; i < ranges.footL!.start + ranges.footL!.count; i++) {
      for (let k = 0; k < 4; k++) {
        const w = [sw.getX(i), sw.getY(i), sw.getZ(i), sw.getW(i)][k];
        if (w > 0) used.add(segs[[si.getX(i), si.getY(i), si.getZ(i), si.getW(i)][k]].name);
      }
    }
    assert.ok(used.has("foot.L"));
    for (const n of used) assert.ok(["foot.L", "lowerLeg.L"].includes(n), n);
  });

  it("keeps the tube hands and feet when asked, and skips the replaced tubes otherwise", () => {
    const segs = layoutFigure(adult, true);
    const index = boneIndexFor(segs);
    const tube = buildFigureGeometry(segs, adult, index);
    assert.deepEqual(tube.userData.partRanges, {});
    assert.ok(replacedByHands("index3.R") && replacedByHands("hand.L") && !replacedByHands("foot.L"));
    assert.ok(replacedByFeet("hallux2.L") && replacedByFeet("foot.L") && !replacedByFeet("hand.R"));
    assert.ok(!replacedByHands("lowerArm.L") && !replacedByFeet("lowerLeg.R"));
    const mh = buildFigureGeometry(segs, adult, index, { hands: true, feet: true });
    assert.ok(mh.getAttribute("position").count < tube.getAttribute("position").count * 2);
  });

  it("stands on the floor and leaves the OpenPose keypoints alone", () => {
    const cam = new PerspectiveCamera(35, 1, 0.1, 100);
    cam.position.set(0.3, 1, 4);
    cam.lookAt(0, 0.9, 0);
    cam.updateMatrixWorld(true);
    const rc = new Raycaster();
    const sample = (hands: boolean, detailed: boolean) => {
      const fig = makeFigure(1, "adult-f");
      fig.detailedHands = hands;
      fig.detailedFeet = detailed;
      writeHand(fig.pose, "L", "fist");
      const view = new FigureView(fig);
      view.updateSkeleton(true, null);
      return { view, json: openPoseJson([view.samplePose(cam, 768, 768, false, rc)], 768, 768, true) };
    };
    for (const detailed of [false, true]) {
      const a = sample(false, detailed);
      const b = sample(true, detailed);
      assert.equal(a.json, b.json);
      // Tube feet stand at the floor. Relaxed toes curl the MakeHuman toe pads about a centimeter
      // below it, and soleY reports that real low point so snap-to-ground lifts the figure.
      // The sole depends on the feet only, not on the hands.
      assert.equal(a.view.soleY(), b.view.soleY());
      if (!detailed) assert.ok(Math.abs(a.view.soleY()) < 0.01, "tube sole " + a.view.soleY());
      const sole = b.view.soleY();
      assert.ok(detailed ? sole < 0 && sole > -0.02 : Math.abs(sole) < 0.01, "sole " + sole);
      assert.ok(Number.isFinite(b.view.surfaceMinY()));
    }
  });

});

describe("pose match", () => {
  const put = (lm: MpLandmark[], index: number, fig: { x: number; y: number; z: number }, visibility = 1) => {
    lm[index] = { x: fig.x, y: -fig.y, z: -fig.z, visibility };
  };
  const standing = () => {
    const lm: MpLandmark[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0 }));
    put(lm, 23, { x: 0.1, y: 0, z: 0 });
    put(lm, 24, { x: -0.1, y: 0, z: 0 });
    put(lm, 11, { x: 0.2, y: 0.55, z: 0 });
    put(lm, 12, { x: -0.2, y: 0.55, z: 0 });
    put(lm, 13, { x: 0.55, y: 0.55, z: 0 });
    put(lm, 14, { x: -0.55, y: 0.55, z: 0 });
    put(lm, 15, { x: 0.85, y: 0.55, z: 0 });
    put(lm, 16, { x: -0.85, y: 0.55, z: 0 });
    put(lm, 19, { x: 1.02, y: 0.55, z: 0 });
    put(lm, 17, { x: 1.0, y: 0.52, z: 0 });
    put(lm, 20, { x: -1.02, y: 0.55, z: 0 });
    put(lm, 18, { x: -1.0, y: 0.52, z: 0 });
    put(lm, 25, { x: 0.1, y: -0.45, z: 0 });
    put(lm, 26, { x: -0.1, y: -0.45, z: 0 });
    put(lm, 27, { x: 0.1, y: -0.9, z: 0 });
    put(lm, 28, { x: -0.1, y: -0.9, z: 0 });
    put(lm, 31, { x: 0.1, y: -0.95, z: 0.16 });
    put(lm, 32, { x: -0.1, y: -0.95, z: 0.16 });
    put(lm, 0, { x: 0, y: 0.78, z: 0.08 });
    put(lm, 7, { x: 0.08, y: 0.72, z: 0 });
    put(lm, 8, { x: -0.08, y: 0.72, z: 0 });
    return lm;
  };
  const nearZero = (euler: { x: number; y: number; z: number } | undefined, label: string) => {
    assert.ok(euler, label);
    for (const axis of ["x", "y", "z"] as const) assert.ok(Math.abs(euler[axis]) < 12, `${label} ${axis} ${euler[axis]}`);
  };

  it("keeps a T-pose near the rest angles", () => {
    const pose = poseFromWorldLandmarks(standing());
    assert.ok(pose);
    nearZero(pose["upperArm.L"], "upper arm L");
    nearZero(pose["upperArm.R"], "upper arm R");
    nearZero(pose["upperLeg.L"], "thigh L");
    nearZero(pose["lowerLeg.L"], "shin L");
    nearZero(pose.spine, "spine");
    assert.equal(pose["index1.L"], undefined);
  });

  it("lowers a hanging arm and bends a knee forward", () => {
    const lm = standing();
    put(lm, 13, { x: 0.22, y: 0.25, z: 0 });
    put(lm, 15, { x: 0.22, y: -0.05, z: 0 });
    put(lm, 19, { x: 0.22, y: -0.2, z: 0.04 });
    put(lm, 17, { x: 0.22, y: -0.18, z: -0.02 });
    put(lm, 25, { x: 0.1, y: -0.4, z: 0.22 });
    put(lm, 27, { x: 0.1, y: -0.78, z: -0.02 });
    const pose = poseFromWorldLandmarks(lm);
    assert.ok(pose);
    assert.ok((pose["upperArm.L"]?.z ?? 0) < -60, `arm z ${pose["upperArm.L"]?.z}`);
    assert.ok((pose["lowerLeg.L"]?.x ?? 0) > 15, `knee x ${pose["lowerLeg.L"]?.x}`);
  });

  it("reaches the left arm forward and pitches the torso", () => {
    const lm = standing();
    put(lm, 13, { x: 0.2, y: 0.42, z: 0.7 });
    put(lm, 15, { x: 0.2, y: 0.42, z: 1.0 });
    put(lm, 11, { x: 0.2, y: 0.42, z: 0.28 });
    put(lm, 12, { x: -0.2, y: 0.42, z: 0.28 });
    const pose = poseFromWorldLandmarks(lm);
    assert.ok(pose);
    assert.ok((pose["upperArm.L"]?.y ?? 0) < -50, `arm y ${pose["upperArm.L"]?.y}`);
    assert.ok((pose.spine?.x ?? 0) > 8, `spine x ${pose.spine?.x}`);
  });

  it("leaves a hidden forearm alone and still poses a waist-up photo", () => {
    const lm = standing();
    put(lm, 15, { x: 0.85, y: 0.55, z: 0 }, 0);
    const pose = poseFromWorldLandmarks(lm, { "lowerArm.L": { x: 3, y: 4, z: 5 } });
    assert.ok(pose);
    assert.equal(pose["lowerArm.L"], undefined);
    for (const index of [23, 24, 25, 26, 27, 28]) lm[index].visibility = 0;
    const upper = poseFromWorldLandmarks(lm);
    assert.ok(upper);
    assert.ok(upper["upperArm.R"]);
    assert.equal(upper["upperLeg.L"], undefined);
    lm[11].visibility = 0;
    lm[12].visibility = 0;
    assert.equal(poseFromWorldLandmarks(lm), null);
  });

  it("bends the left elbow toward the front of the arm", () => {
    const lm = standing();
    put(lm, 13, { x: 0.45, y: 0.5, z: 0.28 });
    put(lm, 15, { x: 0.75, y: 0.5, z: 0 });
    const pose = poseFromWorldLandmarks(lm);
    assert.ok(pose);
    assert.ok((pose["lowerArm.L"]?.y ?? 0) < -20, `elbow y ${pose["lowerArm.L"]?.y}`);
  });
});

describe("pose match improvements", () => {
  const IDX: Record<number, string> = {
    11: "upperArm.L", 13: "lowerArm.L", 15: "hand.L",
    12: "upperArm.R", 14: "lowerArm.R", 16: "hand.R",
    23: "upperLeg.L", 25: "lowerLeg.L", 27: "foot.L",
    24: "upperLeg.R", 26: "lowerLeg.R", 28: "foot.R",
    31: "foot.L.tail", 32: "foot.R.tail",
  };
  const BODY_KEYS = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

  /** MediaPipe-style points of a posed figure, with simple head landmarks. */
  const figurePoints = (pose: Pose): Record<number, Fig> => {
    const j = posedJoints(pose);
    const out: Record<number, Fig> = {};
    for (const [k, name] of Object.entries(IDX)) {
      const p = j[name];
      out[Number(k)] = { x: p.x, y: p.y, z: p.z };
    }
    const mid = j["upperArm.L"].clone().add(j["upperArm.R"]).multiplyScalar(0.5);
    out[7] = { x: mid.x + 0.075, y: mid.y + 0.2, z: mid.z };
    out[8] = { x: mid.x - 0.075, y: mid.y + 0.2, z: mid.z };
    out[0] = { x: mid.x, y: mid.y + 0.19, z: mid.z + 0.1 };
    out[2] = { x: mid.x + 0.03, y: mid.y + 0.22, z: mid.z + 0.08 };
    out[5] = { x: mid.x - 0.03, y: mid.y + 0.22, z: mid.z + 0.08 };
    for (const [side, , pinky, index] of [["L", 15, 17, 19], ["R", 16, 18, 20]] as const) {
      const w = j["hand." + side];
      const d = j["hand." + side + ".tail"].clone().sub(w);
      out[index] = { x: w.x + d.x * 1.6, y: w.y + d.y * 1.6, z: w.z + d.z * 1.6 };
      out[pinky] = { x: w.x + d.x * 1.5, y: w.y + d.y * 1.5, z: w.z + d.z * 1.5 };
    }
    return out;
  };

  const solvedPoints = (solved: Partial<Pose>, previous: Pose = {}) => figurePoints({ ...previous, ...solved } as Pose);

  /** Mean distance in the picture plane (figure x, y) between two sets of joints, metres. */
  const planeError = (a: Record<number, Fig>, b: Record<number, Fig>, keys = BODY_KEYS) => {
    let sum = 0;
    for (const k of keys) sum += Math.hypot(a[k].x - b[k].x, a[k].y - b[k].y);
    return sum / keys.length;
  };

  const perspectiveCamera = (aspect: number) => {
    const cam = new PerspectiveCamera(40, aspect, 0.05, 80);
    cam.position.set(0.3, 1.3, 4.2);
    cam.lookAt(0, 1.0, 0);
    cam.updateMatrixWorld(true);
    return cam;
  };
  const perspectiveImage = (pts: Record<number, Fig>, cam: PerspectiveCamera): MpLandmark[] => {
    const lm: MpLandmark[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
    for (const [k, p] of Object.entries(pts)) {
      const v = new Vector3(p.x, p.y, p.z).project(cam);
      lm[Number(k)] = { x: (v.x + 1) / 2, y: (1 - v.y) / 2, z: v.z, visibility: 1 };
    }
    return lm;
  };
  const cameraOptions = (cam: PerspectiveCamera) => {
    const right = new Vector3();
    const up = new Vector3();
    const back = new Vector3();
    cam.matrixWorld.extractBasis(right, up, back);
    return {
      fov: cam.fov,
      right: { x: right.x, y: right.y, z: right.z },
      up: { x: up.x, y: up.y, z: up.z },
      forward: { x: -back.x, y: -back.y, z: -back.z },
    };
  };

  const bentElbow: Pose = {
    "upperArm.L": { x: 0, y: 0, z: -70 }, "lowerArm.L": { x: 0, y: -80, z: 0 },
    "upperArm.R": { x: 0, y: 0, z: 70 }, "lowerArm.R": { x: 0, y: 80, z: 0 },
  };
  const asym: Pose = {
    "upperArm.L": { x: 0, y: -60, z: -20 }, "lowerArm.L": { x: 0, y: -50, z: 0 },
    "upperArm.R": { x: 0, y: 0, z: 80 },
  };

  it("matches synthetic perspective projections of known poses", () => {
    const aspect = 0.75;
    const cam = perspectiveCamera(aspect);
    const poses: Record<string, Pose> = {
      rest: {},
      bentElbow,
      asym,
      reach: { "upperArm.L": { x: 0, y: -85, z: 0 }, "upperArm.R": { x: 0, y: 85, z: 0 } },
      knee: { "upperLeg.L": { x: -40, y: 0, z: 0 }, "lowerLeg.L": { x: 70, y: 0, z: 0 } },
      wave: {
        "upperArm.L": { x: 0, y: 0, z: 60 }, "lowerArm.L": { x: 0, y: -90, z: 0 },
        "upperLeg.R": { x: -30, y: 0, z: 0 }, "lowerLeg.R": { x: 50, y: 0, z: 0 },
      },
      turn: { hips: { x: 0, y: 45, z: 0 }, "upperArm.R": { x: 0, y: 0, z: 60 } },
    };
    for (const [name, truth] of Object.entries(poses)) {
      const pts = figurePoints(truth);
      const image = perspectiveImage(pts, cam);
      const solved = poseFromWorldLandmarks(mpFromFigure(pts), {}, {
        landmarks: image,
        aspect,
        camera: cameraOptions(cam),
        segments: layoutFigure(TEST_BODY, true),
      });
      assert.ok(solved, name);
      const projected = perspectiveImage(solvedPoints(solved), cam);
      let sum = 0;
      for (const k of BODY_KEYS) sum += Math.hypot(projected[k].x - image[k].x, projected[k].y - image[k].y);
      const err = sum / BODY_KEYS.length;
      assert.ok(err < 0.02, `${name} mean projected error ${err.toFixed(4)}`);
    }
  });

  it("keeps a forward-reaching arm forward when world z has the wrong sign", () => {
    const truth: Pose = { "upperArm.L": { x: 0, y: -85, z: 0 }, "upperArm.R": { x: 0, y: 85, z: 0 } };
    const pts = figurePoints(truth);
    const world = mpFromFigure(pts);
    for (const i of [13, 15, 14, 16]) world[i] = { ...world[i], z: -world[i].z };
    const solved = poseFromWorldLandmarks(world, {}, { landmarks: imageFromFigure(pts), aspect: 1 });
    assert.ok(solved);
    const got = solvedPoints(solved);
    for (const k of [13, 15, 14, 16]) assert.ok(got[k].z > 0.2, `joint ${k} z ${got[k].z}`);
    assert.ok(planeError(got, pts) < 0.03, `plane error ${planeError(got, pts)}`);
  });

  it("does not snap the upper arm across the chest for a slight backward elbow bend", () => {
    for (const back of [5, 10, 15]) {
      const truth: Pose = { "upperArm.L": { x: 0, y: 0, z: -60 }, "lowerArm.L": { x: 0, y: back, z: 0 } };
      const pts = figurePoints(truth);
      const solved = poseFromWorldLandmarks(mpFromFigure(pts), {}, { landmarks: imageFromFigure(pts), aspect: 1 });
      assert.ok(solved, `back ${back}`);
      const upper = solved["upperArm.L"];
      assert.ok(upper, `upper arm back ${back}`);
      assert.ok(Math.abs(upper.x) < 90, `back ${back} upperArm x ${upper.x}`);
      assert.ok(Math.abs(upper.y) < 90, `back ${back} upperArm y ${upper.y}`);
      const got = solvedPoints(solved);
      // The wrist stays on the figure's left side, not swung across the chest.
      assert.ok(got[15].x > 0.2, `back ${back} wrist x ${got[15].x}`);
    }
  });

  it("turns the hips for a 45 degree torso turn and a back view", () => {
    const turned = figurePoints({ hips: { x: 0, y: 45, z: 0 } });
    const t = poseFromWorldLandmarks(mpFromFigure(turned), {}, { landmarks: imageFromFigure(turned), aspect: 1 });
    assert.ok(t);
    assert.ok(Math.abs((t.hips?.y ?? 0) - 45) < 8, `turn hips y ${t.hips?.y}`);

    const back = figurePoints({ hips: { x: 0, y: 180, z: 0 } });
    const b = poseFromWorldLandmarks(mpFromFigure(back), {}, { landmarks: imageFromFigure(back), aspect: 1 });
    assert.ok(b);
    assert.ok(Math.abs(Math.abs(b.hips?.y ?? 0) - 180) < 8, `back hips y ${b.hips?.y}`);
  });

  it("replaces a non-zero previous hips rotation", () => {
    const pts = figurePoints({});
    const previous: Pose = { hips: { x: 0, y: 40, z: 0 } };
    const solved = poseFromWorldLandmarks(mpFromFigure(pts), previous, { landmarks: imageFromFigure(pts), aspect: 1 });
    assert.ok(solved);
    assert.ok(solved.hips, "hips written");
    assert.ok(Math.abs(solved.hips.y) < 5, `hips y ${solved.hips.y}`);
  });

  it("mirrors a flipped overlay without turning the figure around", () => {
    const pts = figurePoints(asym);
    const world = mpFromFigure(pts);
    const image = imageFromFigure(pts);
    const plain = poseFromWorldLandmarks(world, {}, { landmarks: image, aspect: 1 });
    const flipped = poseFromWorldLandmarks(world, {}, { landmarks: image, aspect: 1, flipX: true });
    assert.ok(plain && flipped);
    assert.ok(Math.abs(flipped.hips?.y ?? 0) < 10, `flipped hips y ${flipped.hips?.y}`);
    const a = solvedPoints(plain);
    const f = solvedPoints(flipped);
    // The flipped result is the plain result mirrored in x with left and right swapped.
    const swap: Record<number, number> = { 11: 12, 12: 11, 13: 14, 14: 13, 15: 16, 16: 15, 23: 24, 24: 23, 25: 26, 26: 25, 27: 28, 28: 27 };
    let sum = 0;
    for (const k of BODY_KEYS) {
      const m = swap[k];
      sum += Math.hypot(f[k].x + a[m].x, f[k].y - a[m].y);
    }
    const err = sum / BODY_KEYS.length;
    assert.ok(err < 0.02, `mirror error ${err.toFixed(4)}`);
  });

  it("leaves the legs alone in a waist-up photo", () => {
    const pts = figurePoints({ "upperArm.L": { x: 0, y: 0, z: -40 } });
    const image = imageFromFigure(pts, 1, 0.9);
    for (const i of [25, 26, 27, 28, 29, 30, 31, 32]) {
      image[i] = { ...image[i], y: 1.15, visibility: 0.1 };
    }
    const previous: Pose = { "upperLeg.L": { x: -20, y: 0, z: 0 }, "lowerLeg.R": { x: 30, y: 0, z: 0 } };
    const solved = poseFromWorldLandmarks(mpFromFigure(pts), previous, { landmarks: image, aspect: 1 });
    assert.ok(solved);
    assert.ok(solved["upperArm.L"]);
    for (const name of ["upperLeg.L", "lowerLeg.L", "foot.L", "upperLeg.R", "lowerLeg.R", "foot.R"]) {
      assert.equal(solved[name], undefined, name);
    }
  });

  it("never writes fingers or toes", () => {
    const pts = figurePoints(bentElbow);
    const previous: Pose = { "index1.L": { x: 10, y: 0, z: 0 }, "thumb1.R": { x: 5, y: 5, z: 0 } };
    const solved = poseFromWorldLandmarks(mpFromFigure(pts), previous, { landmarks: imageFromFigure(pts), aspect: 1 });
    assert.ok(solved);
    for (const name of Object.keys(solved)) {
      assert.ok(!/^(thumb|index|middle|ring|pinky|hallux|second|third|fourth|fifth)/.test(name), name);
    }
  });

  it("matches a real-photo-like landmark set", () => {
    // A person standing at a slight angle, left forearm raised, right arm down,
    // right knee bent: projected with a portrait camera, then given the kind of
    // imperfect visibility scores and noisy world depth MediaPipe returns.
    const truth: Pose = {
      hips: { x: 0, y: 15, z: 0 },
      "upperArm.L": { x: 0, y: 0, z: -35 }, "lowerArm.L": { x: 0, y: -100, z: 0 },
      "upperArm.R": { x: 0, y: 0, z: 75 },
      "upperLeg.R": { x: -25, y: 0, z: 0 }, "lowerLeg.R": { x: 45, y: 0, z: 0 },
    };
    const aspect = 0.75;
    const cam = perspectiveCamera(aspect);
    const pts = figurePoints(truth);
    const image = perspectiveImage(pts, cam);
    const jitter = [0.004, -0.003, 0.002, -0.005, 0.003, -0.002, 0.005, -0.004];
    image.forEach((p, i) => {
      if ((p.visibility ?? 0) === 0) return;
      p.x += jitter[i % jitter.length];
      p.y += jitter[(i + 3) % jitter.length];
      p.visibility = 0.72 + 0.25 * ((i % 5) / 4);
    });
    const world = mpFromFigure(pts);
    // World depth is unreliable: squash it and flip the sign on the left arm.
    world.forEach((p, i) => {
      p.z *= 0.6;
      p.visibility = image[i].visibility;
    });
    for (const i of [13, 15]) world[i].z = -world[i].z;

    const solved = poseFromWorldLandmarks(world, {}, {
      landmarks: image,
      aspect,
      camera: cameraOptions(cam),
      segments: layoutFigure(TEST_BODY, true),
    });
    assert.ok(solved);
    for (const name of Object.keys(solved)) {
      const e = solved[name]!;
      assert.ok(Number.isFinite(e.x) && Number.isFinite(e.y) && Number.isFinite(e.z), name);
      assert.ok(!/^(thumb|index|middle|ring|pinky|hallux|second|third|fourth|fifth)/.test(name), name);
    }
    assert.ok(Math.abs((solved.hips?.y ?? 0) - 15) < 35, `hips y ${solved.hips?.y}`);
    const projected = perspectiveImage(solvedPoints(solved), cam);
    let sum = 0;
    for (const k of BODY_KEYS) sum += Math.hypot(projected[k].x - image[k].x, projected[k].y - image[k].y);
    const err = sum / BODY_KEYS.length;
    assert.ok(err < 0.03, `real-photo-like projected error ${err.toFixed(4)}`);
    // The raised left forearm stays in front of the body, not flipped behind.
    const got = solvedPoints(solved);
    assert.ok(got[15].z > got[13].z - 0.05, `left wrist z ${got[15].z} elbow z ${got[13].z}`);
  });

  it("maps padded detections back into the original image", () => {
    const pad = 0.5;
    const mapped = unpadLandmarks([{ x: 0.25, y: 0.75, z: 0.1, visibility: 0.8 }], pad);
    assert.ok(Math.abs(mapped[0].x - 0) < 1e-9, `x ${mapped[0].x}`);
    assert.ok(Math.abs(mapped[0].y - 1) < 1e-9, `y ${mapped[0].y}`);
    const centre = unpadLandmarks([{ x: 0.5, y: 0.5, z: 0 }], pad);
    assert.ok(Math.abs(centre[0].x - 0.5) < 1e-9 && Math.abs(centre[0].y - 0.5) < 1e-9);
    assert.equal(mapped[0].visibility, 0.8);
  });

  it("does not bend straight legs toward the camera when the photo's legs are a bit short", () => {
    // Real photos often show the legs 10-25% shorter than the world landmarks
    // say. Foreshortening alone would read that as thighs pointing at the camera.
    const pts = figurePoints({});
    const world = mpFromFigure(pts);
    const hipY = (world[23].y + world[24].y) / 2;
    for (const i of [25, 26, 27, 28, 29, 30, 31, 32]) world[i] = { ...world[i], y: hipY + (world[i].y - hipY) * 1.22 };
    const solved = poseFromWorldLandmarks(world, {}, { landmarks: imageFromFigure(pts), aspect: 1 });
    assert.ok(solved);
    for (const side of ["L", "R"]) {
      assert.ok(Math.abs(solved["upperLeg." + side]?.x ?? 0) < 12, `thigh ${side} pitch ${solved["upperLeg." + side]?.x}`);
      assert.ok((solved["lowerLeg." + side]?.x ?? 0) < 12, `knee ${side} bend ${solved["lowerLeg." + side]?.x}`);
    }
  });

  it("points at a blocking extension when the model download gets no answer", () => {
    const blocked = poseLoadMessage(new PoseModelError("model", "download blocked or offline (NetworkError when attempting to fetch resource.)", true));
    assert.match(blocked, /extension/);
    assert.match(blocked, /storage\.googleapis\.com/);
    assert.match(blocked, /www\.gstatic\.com/);
    assert.match(blocked, /another browser/);
    assert.match(blocked, /Details: download blocked or offline/);
    const http = poseLoadMessage(new PoseModelError("model", "download failed (HTTP 503)"));
    assert.match(http, /^Could not load the pose model\. Check the connection/);
    assert.doesNotMatch(http, /extension/);
    const crashed = poseLoadMessage(new PoseModelError("run", "the pose model stopped with an error (Aborted())"));
    assert.match(crashed, /could not run in this browser/);
    assert.doesNotMatch(crashed, /No person/);
  });

  it("keeps the wide stance of a real photo (real MediaPipe landmarks)", () => {
    const aspect = WIDE_STANCE_ASPECT;
    const solved = poseFromWorldLandmarks(WIDE_STANCE_WORLD, {}, {
      landmarks: WIDE_STANCE_IMAGE,
      aspect,
      segments: layoutFigure(TEST_BODY, true),
    });
    assert.ok(solved);
    const got = solvedPoints(solved);
    // Photo points in view space (x right, y up), units of image height.
    const img = (i: number) => ({ x: WIDE_STANCE_IMAGE[i].x * aspect, y: -WIDE_STANCE_IMAGE[i].y });
    const fig = (i: number) => ({ x: got[i].x, y: got[i].y });
    // Feet apart relative to leg height: the photo's A-shape must survive.
    const spread = (q: (i: number) => { x: number; y: number }) =>
      (q(27).x - q(28).x) / ((q(23).y + q(24).y) / 2 - (q(27).y + q(28).y) / 2);
    const want = spread(img);
    assert.ok(want > 0.35, `photo spread ${want}`);
    assert.ok(Math.abs(spread(fig) - want) < 0.05, `feet spread ${spread(fig).toFixed(3)} vs photo ${want.toFixed(3)}`);
    // Shins point the way the photo shows, seen from the front.
    const ang = (q: (i: number) => { x: number; y: number }, a: number, b: number) =>
      (Math.atan2(q(b).x - q(a).x, q(a).y - q(b).y) * 180) / Math.PI;
    for (const [knee, ankle] of [[25, 27], [26, 28]]) {
      const d = ang(fig, knee, ankle) - ang(img, knee, ankle);
      assert.ok(Math.abs(d) < 4, `shin ${knee}-${ankle} off by ${d.toFixed(1)} deg`);
    }
    // The stepped-out left leg is splayed out to her left (screen right).
    assert.ok(ang(fig, 23, 27) > 10, `left leg splay ${ang(fig, 23, 27).toFixed(1)}`);
    // She faces the camera: no large pelvis turn, no deep knee bend.
    assert.ok(Math.abs(solved.hips?.y ?? 0) < 12, `hips yaw ${solved.hips?.y}`);
    for (const side of ["L", "R"]) assert.ok((solved["lowerLeg." + side]?.x ?? 0) < 35, `knee ${side} ${solved["lowerLeg." + side]?.x}`);
    // Arms still match: right hand hangs at her side, left elbow sticks out.
    assert.ok(got[16].y < got[24].y && got[16].x < got[12].x + 0.05, "right hand hangs at her side");
    assert.ok(got[13].x > got[11].x, "left elbow out to the side");
  });

  it("picks the person over a skeleton fitted to a foreground fist (real MediaPipe landmarks)", () => {
    const fist = detectionQuality(PUNCH_FIST_IMAGE, PUNCH_ASPECT);
    assert.equal(fist.plausible, false);
    assert.ok(fist.issues.includes("upside down"), fist.issues.join(","));
    const person = detectionQuality(PUNCH_IMAGE, PUNCH_ASPECT);
    assert.ok(person.plausible, person.issues.join(","));
    assert.ok(person.tilt < 35, `tilt ${person.tilt}`);
    assert.equal(pickDetection([fist, null, person]), 2);
    // The standing photo is good enough on its own, so no extra tries are needed.
    assert.ok(isConfident(detectionQuality(WIDE_STANCE_IMAGE, WIDE_STANCE_ASPECT)));
  });

  it("keeps a punching man upright with hidden legs (real MediaPipe landmarks)", () => {
    const kneeling: Pose = { "upperLeg.L": { x: -80, y: 0, z: 0 }, "lowerLeg.L": { x: 120, y: 0, z: 0 } };
    for (const previous of [{} as Pose, kneeling]) {
      const solved = poseFromWorldLandmarks(PUNCH_WORLD, previous, {
        landmarks: PUNCH_IMAGE,
        aspect: PUNCH_ASPECT,
        segments: layoutFigure(TEST_BODY, true),
      });
      assert.ok(solved);
      // The legs are behind the counter: their guessed knees and ankles are not used.
      for (const name of ["upperLeg.L", "lowerLeg.L", "foot.L", "upperLeg.R", "lowerLeg.R", "foot.R"]) {
        assert.equal(solved[name], undefined, name);
      }
      const j = posedJoints({ ...previous, ...solved } as Pose);
      // A slight forward lean stays a slight lean.
      const up = j["neck"].clone().sub(j["spine"]).normalize();
      const lean = (Math.acos(Math.min(1, up.y)) * 180) / Math.PI;
      assert.ok(lean < 35, `torso lean ${lean.toFixed(1)}`);
      assert.ok(up.z > -0.1, "does not lean back");
      // The punching hand reaches toward the camera, in front of the shoulder.
      const reach = j["hand.R"].z - j["upperArm.R"].z;
      assert.ok(reach > 0.2, `right hand forward ${reach.toFixed(2)}`);
      // The other fist stays low, below the chest.
      assert.ok(j["hand.L"].y < j["upperArm.L"].y - 0.3, "left hand low");
      // Elbows bend the natural way (joint limits keep the forearm from folding backward).
      for (const side of ["L", "R"]) assert.ok((solved["lowerArm." + side]?.x ?? 0) <= 1, `elbow ${side}`);
      if (previous === kneeling) {
        // A waist-up result leaves the old legs as they were, as before.
        assert.deepEqual(solved["upperLeg.L"], undefined);
      } else {
        assert.ok(j["upperLeg.L"].y - j["foot.L"].y > 0.75, "standing legs");
      }
    }
  });

  it("does not pose legs whose feet are hidden", () => {
    const pts = figurePoints({ "upperLeg.L": { x: -60, y: 0, z: 0 }, "lowerLeg.L": { x: 90, y: 0, z: 0 } });
    const image = imageFromFigure(pts, 1, 0.5);
    const world = mpFromFigure(pts);
    const both = poseFromWorldLandmarks(world, {}, { landmarks: image, aspect: 1 });
    assert.ok(both?.["upperLeg.L"], "visible foot: leg posed");
    // In the app both landmark sets carry the photo's scores.
    for (const i of [29, 31]) {
      image[i] = { ...image[i], visibility: 0.2 };
      world[i] = { ...world[i], visibility: 0.2 };
    }
    const hidden = poseFromWorldLandmarks(world, {}, { landmarks: image, aspect: 1 });
    assert.ok(hidden);
    assert.equal(hidden["upperLeg.L"], undefined);
    assert.ok(hidden["upperLeg.R"], "the other leg is still posed");
    // Knees and ankles with middling scores are guesses too.
    const unsure = imageFromFigure(pts, 1, 0.5);
    const unsureWorld = mpFromFigure(pts);
    for (const i of [26, 28]) {
      unsure[i] = { ...unsure[i], visibility: 0.45 };
      unsureWorld[i] = { ...unsureWorld[i], visibility: 0.45 };
    }
    assert.equal(poseFromWorldLandmarks(unsureWorld, {}, { landmarks: unsure, aspect: 1 })?.["upperLeg.R"], undefined);
  });

  it("limits a torso lean read only from a short torso", () => {
    const pts = figurePoints({});
    const image = imageFromFigure(pts, 1, 0.5);
    // Hips squeezed up toward the shoulders in the photo, world depth flat.
    const sh = (image[11].y + image[12].y) / 2;
    for (const i of [23, 24]) image[i] = { ...image[i], y: sh + (image[i].y - sh) * 0.45 };
    const solved = poseFromWorldLandmarks(mpFromFigure(pts), {}, { landmarks: image, aspect: 1 });
    assert.ok(solved);
    const j = posedJoints(solved as Pose);
    const up = j["neck"].clone().sub(j["spine"]).normalize();
    const lean = (Math.acos(Math.min(1, up.y)) * 180) / Math.PI;
    assert.ok(lean < 37, `lean ${lean.toFixed(1)}`);
    assert.ok(lean > 15, `still leans ${lean.toFixed(1)}`);
  });

  it("marks joints at or past a crop's cut edge as unseen", () => {
    const pts: MpLandmark[] = [
      { x: 0.5, y: 0.2, z: 0, visibility: 0.9, presence: 0.9 },
      { x: 0.5, y: 0.98, z: 0, visibility: 0.9, presence: 0.9 },
      { x: 0.5, y: 1.2, z: 0, visibility: 0.9, presence: 0.9 },
      { x: 0.0, y: 0.5, z: 0, visibility: 0.9, presence: 0.9 },
    ];
    // Top 60% of the photo, drawn 1:1 at the top-left of the canvas.
    const out = uncropLandmarks(pts, { x0: 0, y0: 0, x1: 1, y1: 0.6 }, { offX: 0, offY: 0, scaleX: 1, scaleY: 0.6 });
    assert.ok(Math.abs(out[0].y - 0.12) < 1e-9);
    assert.equal(out[0].visibility, 0.9);
    assert.equal(out[1].visibility, 0, "right at the cut");
    assert.equal(out[2].presence, 0, "below the cut");
    assert.equal(out[3].visibility, 0.9, "the photo's own left edge is not a cut");
  });

});

describe("figure mesh winding", () => {
  // Faces must be counter-clockwise from outside so front-face culling keeps the
  // near surface. Inside-out shapes hid the nose and the chest volumes.
  const bodyParams: BodyParams = { sex: 0, age: 30, heightCm: 168, mass: 0.5, muscle: 0.5, shoulder: 1, hip: 1, torso: 1, leg: 1 };
  for (const [label, choice] of [["tube", { hands: false, feet: false }], ["detailed", { hands: true, feet: true }]] as const) {
    it(`faces outward on the ${label} figure, head and chest included`, () => {
      const segs = layoutFigure(bodyParams, true);
      const index = new Map(segs.map((s, i) => [s.name, i]));
      const geom = buildFigureGeometry(segs, bodyParams, index, choice);
      const pos = geom.getAttribute("position");
      const nrm = geom.getAttribute("normal");
      const idx = geom.getIndex();
      const count = idx ? idx.count : pos.count;
      const at = (k: number) => (idx ? idx.getX(k) : k);
      let bad = 0;
      let total = 0;
      const p = [new Vector3(), new Vector3(), new Vector3()];
      const n = new Vector3();
      for (let k = 0; k + 2 < count; k += 3) {
        n.set(0, 0, 0);
        for (let j = 0; j < 3; j++) {
          const v = at(k + j);
          p[j].set(pos.getX(v), pos.getY(v), pos.getZ(v));
          n.add(new Vector3(nrm.getX(v), nrm.getY(v), nrm.getZ(v)));
        }
        const face = new Vector3().subVectors(p[1], p[0]).cross(new Vector3().subVectors(p[2], p[0]));
        if (face.lengthSq() < 1e-14) continue;
        total++;
        if (face.dot(n) < 0) bad++;
      }
      assert.ok(total > 0);
      assert.ok(bad / total < 0.01, `${bad} of ${total} faces point inward`);
    });
  }
});


describe("imported glTF / GLB props", () => {
  it("reads a GLB, counts triangles per node and drops textures from the stored copy", () => {
    const file = awkwardChairGlb(60_000);
    const doc = readGltf(file);
    assert.equal(countTriangles(doc.json), 6 * 12);
    const asset = prepareModel(file, "Wooden_Chair.glb");
    assert.equal(asset.triangles, 72);
    assert.equal(asset.name, "Wooden Chair");
    assert.ok(asset.bytes.length < file.length - 59_000, "texture bytes are not stored");
    const compact = readGltf(asset.bytes).json;
    assert.equal(compact.images, undefined);
    assert.equal(compact.materials, undefined);
    assert.equal(countTriangles(compact), 72);
    // Same file twice gives the same asset id, so it is stored once.
    assert.equal(prepareModel(file, "again.glb").id, asset.id);
    assert.equal(modelNameFromFile("C:\\models\\chair.gltf"), "chair");
  });

  it("merges the pieces with their node transforms into one geometry", () => {
    const tri = { position: [0, 0, 0, 1, 0, 0, 0, 1, 0], normal: [0, 0, 1, 0, 0, 1, 0, 0, 1], index: [0, 1, 2] };
    const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1];
    const mirrored = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const m = mergePieces([
      { ...tri, matrix: moved },
      { ...tri, matrix: mirrored },
    ]);
    assert.equal(m.position.length, 18);
    assert.deepEqual(Array.from(m.position.slice(0, 3)), [5, 0, 0]);
    assert.deepEqual(Array.from(m.position.slice(9, 12)), [-0, 0, 0].map((v) => v + 0));
    assert.equal(m.position[12], -1);
    assert.deepEqual(Array.from(m.index), [0, 1, 2, 3, 5, 4], "the mirrored piece keeps facing out");
    // Normals stay +Z for both (the mirror flips X only).
    assert.ok(Math.abs(m.normal![2] - 1) < 1e-6 && Math.abs(m.normal![11] - 1) < 1e-6);
    const n = normalizeModel(m);
    assert.ok(Math.abs(Math.max(n.size.x, n.size.y, n.size.z) - 1) < 1e-6);
    for (let i = 0; i < n.position.length; i++) assert.ok(Math.abs(n.position[i]) <= 0.5 + 1e-6);
  });

  it("scales a huge, sideways, off-centre chair to about a metre, centred and on the floor", async () => {
    const asset = prepareModel(awkwardChairGlb(), "chair.glb");
    const geo = await loadModelGeometry(asset);
    assert.equal(geo.geometry.index!.count, 72 * 3);
    // Lying on its back: the 91 cm height runs along Z, so Z is the 1 m side.
    assert.ok(Math.abs(geo.size.z - 1) < 1e-6, "largest side is 1 m: " + JSON.stringify(geo.size));
    assert.ok(Math.abs(geo.size.x - 44 / 91) < 1e-4);
    assert.ok(Math.abs(geo.size.y - 42 / 91) < 1e-4);
    const bb = geo.geometry.boundingBox!;
    assert.ok(Math.abs(bb.min.x + 0.5) < 1e-6 && Math.abs(bb.max.y - 0.5) < 1e-6 && Math.abs(bb.max.z - 0.5) < 1e-6);
    const prop = makeModelProp(3, 0, asset.name, asset.id, geo.size);
    prop.position.x = 1.2;
    prop.position.z = -0.4;
    const view = new PropView(prop);
    view.group.updateMatrixWorld(true);
    const world = new Box3().setFromObject(view.group);
    assert.ok(Math.abs(world.min.y) < 1e-6, "sits on the floor");
    assert.ok(Math.abs((world.min.x + world.max.x) / 2 - 1.2) < 1e-6, "centred on its origin in X");
    assert.ok(Math.abs((world.min.z + world.max.z) / 2 + 0.4) < 1e-6, "centred on its origin in Z");
    assert.ok(Math.abs(world.max.z - world.min.z - 1) < 1e-6);
    view.dispose();
  });

  it("refuses more than 80,000 triangles with a message to export a lighter mesh", () => {
    assert.equal(MODEL_TRIANGLE_LIMIT, 80_000);
    assert.equal(prepareModel(heavyGridGlb(200), "ok.glb").triangles, 80_000);
    assert.throws(
      () => prepareModel(heavyGridGlb(201), "scan.glb"),
      (e: unknown) => e instanceof ModelImportError && /80,802 triangles/.test(e.message) && /lighter mesh/.test(e.message),
    );
  });

  it("explains bad or unsupported files instead of crashing", () => {
    const msg = (bytes: Uint8Array) => {
      try {
        prepareModel(bytes, "x.gltf");
        return "";
      } catch (e) {
        assert.ok(e instanceof ModelImportError);
        return (e as Error).message;
      }
    };
    assert.match(msg(buildBoxModel(chairParts(), { externalBin: true })), /separate file/);
    assert.match(msg(buildBoxModel(chairParts(), { extensionsRequired: ["KHR_draco_mesh_compression"] })), /Draco/);
    assert.match(msg(new TextEncoder().encode("solid cube\nfacet normal 0 0 1")), /not a glTF/);
    assert.match(msg(new Uint8Array(4)), /empty|not a glTF/);
    assert.equal(prepareModel(buildBoxModel(chairParts(), { embeddedGltf: true }), "embedded.gltf").triangles, 72);
    assert.ok(compactGlb(readGltf(buildBoxModel(chairParts(), { embeddedGltf: true }))).length > 0);
  });

  it("stores the GLB once in a saved scene, and undo snapshots hold only the asset id", () => {
    const asset: ModelAsset = prepareModel(awkwardChairGlb(), "chair.glb");
    const assets = new Map([[asset.id, asset]]);
    const size = { x: 0.48, y: 0.46, z: 1 };
    const a = makeModelProp(1, 0, "chair", asset.id, size);
    const b = { ...clone(a), id: "p2", name: "chair copy" };
    const scene = defaultScene();
    scene.props = [a, b, makeProp(3, "box", 2)];
    const models = savedModels(scene.props, assets);
    assert.deepEqual(Object.keys(models), [asset.id]);
    const json = JSON.stringify({ version: 1, state: scene, models });
    const needle = models[asset.id].glb.slice(0, 64);
    assert.equal(json.split(needle).length - 1, 1, "the bytes appear once");
    const back = loadSavedModels(JSON.parse(json).models);
    assert.equal(back.length, 1);
    assert.deepEqual(Array.from(back[0].bytes), Array.from(asset.bytes));
    const snap = JSON.stringify(historySnapshot(scene));
    assert.ok(!snap.includes(needle), "no GLB in the undo snapshot");
    assert.ok(snap.length < 6000, "no vertices in the undo snapshot: " + snap.length);
    assert.equal(normalizeProp(JSON.parse(snap).props[1], 2)?.model, asset.id);
    assert.equal(normalizeProp({ ...a, model: undefined }, 1), null);
  });
});


describe("IK enable, toggle and presets", () => {
  type View = InstanceType<typeof FigureView>;
  const bonesOf = (v: View) => (v as unknown as { bones: Map<string, { getWorldPosition(p: Vector3): Vector3 }> }).bones;
  const joints = (v: View) => {
    const out = new Map<string, Vector3>();
    for (const [name, bone] of bonesOf(v)) out.set(name, bone.getWorldPosition(new Vector3()));
    return out;
  };
  const maxDrift = (a: Map<string, Vector3>, b: Map<string, Vector3>) => {
    let max = 0;
    let who = "";
    for (const [name, p] of a) {
      const d = p.distanceTo(b.get(name)!);
      if (d > max) {
        max = d;
        who = name;
      }
    }
    return { max, who };
  };
  // Mirrors PoserEngine.setIk.
  const setIk = (v: View, on: boolean, limits = true) => {
    if (v.data.ik === on) return;
    if (on) v.syncIkTargets(limits);
    else {
      v.updateSkeleton(limits, null);
      v.bakePose(limits);
    }
    v.data.ik = on;
    v.updateSkeleton(limits, null);
  };
  const placed = (id: string) => {
    const data = makeFigure(1, id);
    data.position = { x: 0.7, y: 0.1, z: -1.2 };
    data.rotation = { x: 0, y: 35, z: 0 };
    data.rotationY = 35;
    data.scale = 1.15;
    return new FigureView(data);
  };

  it("turning IK on does not move any joint, for every pose preset", () => {
    for (const id of ["adult-f", "adult-m", "child"]) {
      for (const preset of POSE_PRESETS) {
        const v = placed(id);
        v.data.pose = clone(preset.pose) as Pose;
        v.updateSkeleton(true, null);
        const before = joints(v);
        setIk(v, true);
        const d = maxDrift(before, joints(v));
        assert.ok(d.max < 1e-5, id + " " + preset.id + " moved " + d.who + " by " + d.max);
      }
    }
  });

  it("toggling IK and FK twenty times leaves the pose unchanged", () => {
    for (const preset of POSE_PRESETS) {
      for (const limits of [true, false]) {
        const v = placed("adult-m");
        v.data.pose = clone(preset.pose) as Pose;
        v.updateSkeleton(limits, null);
        const before = joints(v);
        for (let i = 0; i < 20; i++) {
          setIk(v, true, limits);
          setIk(v, false, limits);
        }
        const d = maxDrift(before, joints(v));
        assert.ok(d.max < 1e-4, preset.id + " limits " + limits + " drifted " + d.who + " by " + d.max);
      }
    }
  });

  it("a pose preset applied while IK is on gives exactly that pose", () => {
    const run = POSE_PRESETS.find((p) => p.id === "run")!;
    for (const preset of POSE_PRESETS) {
      if (preset.plant || preset.rotation) continue;
      const ref = placed("adult-f");
      ref.data.pose = clone(preset.pose) as Pose;
      ref.updateSkeleton(true, null);
      const want = joints(ref);

      const v = placed("adult-f");
      v.data.pose = clone(run.pose) as Pose;
      v.updateSkeleton(true, null);
      setIk(v, true);
      // Mirrors PoserEngine.applyPosePreset with IK on.
      v.data.pose = clone(preset.pose) as Pose;
      v.data.pelvisOffset = { x: 0, y: 0, z: 0 };
      v.syncIkTargets(true);
      assert.equal(v.data.ik, true);
      const d = maxDrift(want, joints(v));
      assert.ok(d.max < 1e-5, preset.id + " off by " + d.max + " at " + d.who);
      // And turning IK off afterwards keeps it.
      setIk(v, false);
      const d2 = maxDrift(want, joints(v));
      assert.ok(d2.max < 1e-4, preset.id + " after FK off by " + d2.max + " at " + d2.who);
    }
  });

  it("a stale target pulls the limb, which is why presets must re-sync", () => {
    const v = placed("adult-f");
    v.updateSkeleton(true, null);
    setIk(v, true);
    const before = joints(v);
    v.data.pose = clone(POSE_PRESETS.find((p) => p.id === "sit")!.pose) as Pose;
    v.updateSkeleton(true, null);
    // Without a re-sync the feet are still held at the standing targets.
    const foot = joints(v).get("foot.L")!;
    assert.ok(foot.distanceTo(before.get("foot.L")!) < 1e-3);
  });

  it("dragging a hand target still reaches it and the elbow moves smoothly", () => {
    const v = new FigureView(makeFigure(1, "adult-m"));
    v.data.pose = {};
    v.updateSkeleton(true, null);
    setIk(v, true);
    const start = { ...v.data.ikTargets.handL };
    let lastElbow: Vector3 | null = null;
    for (let i = 1; i <= 20; i++) {
      const k = i / 20;
      // Pull the hand in toward the chest and forward: the arm must bend.
      v.data.ikTargets.handL = { x: start.x - 0.35 * k, y: start.y + 0.25 * k, z: start.z + 0.25 * k };
      v.updateSkeleton(true, null);
      const j = joints(v);
      const hand = j.get("hand.L")!;
      const want = new Vector3(v.data.ikTargets.handL.x, v.data.ikTargets.handL.y, v.data.ikTargets.handL.z);
      assert.ok(hand.distanceTo(want) < 2e-3, "hand misses target by " + hand.distanceTo(want));
      const elbow = j.get("lowerArm.L")!;
      if (lastElbow) assert.ok(elbow.distanceTo(lastElbow) < 0.05, "elbow jumped " + elbow.distanceTo(lastElbow));
      lastElbow = elbow;
    }
    // A straight arm pulled in bends with the elbow behind (figure -Z).
    const shoulder = joints(v).get("upperArm.L")!;
    const hand = joints(v).get("hand.L")!;
    const mid = shoulder.clone().add(hand).multiplyScalar(0.5);
    assert.ok(lastElbow!.z < mid.z, "elbow should point back");
  });

  it("bendPole keeps a bent limb's direction and defaults for a straight one", () => {
    const root = new Vector3(0, 0, 0);
    const end = new Vector3(0, -0.5, 0);
    const def = new Vector3(0, -0.1, -1);
    const bent = bendPole(root, end, new Vector3(0.1, -0.25, 0), end, def, 0.3);
    assert.ok(bent.x > 0.29 && Math.abs(bent.z) < 1e-9, "bent keeps +X side");
    const straight = bendPole(root, end, new Vector3(0, -0.25, 0), end, def, 0.3);
    assert.ok(straight.distanceTo(def) < 1e-12, "straight uses the default pole");
    const mid = solveElbow(root, new Vector3(0, -0.6, 0), 0.3, 0.3, def, new Vector3());
    assert.ok(mid.distanceTo(new Vector3(0, -0.3, 0)) < 1e-9, "full reach is straight, not nudged");
  });
});
