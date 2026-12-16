import { layoutFigure, footHeel } from "../../src/poser/proportions.ts";
import { writeFileSync } from "fs";
const base = { sex: 0.5, age: 30, heightCm: 172, mass: 0.5, muscle: 0.5, shoulder: 1, hip: 1, torso: 1, leg: 1 };
const out: Record<string, unknown> = {};
for (const [k, p, df] of [["default", base, true], ["female", {...base, sex: 0}, true], ["male", {...base, sex: 1}, true], ["child", {...base, age: 6, heightCm: 115}, true], ["heavy", {...base, mass: 1}, true], ["slim", {...base, mass: 0}, true], ["simplefeet", base, false]] as const) {
  out[k] = layoutFigure(p as any, df as boolean);
}
out["heel"] = footHeel((out["default"] as any[]).find((s) => s.name === "foot.L"));
writeFileSync(process.argv[2] ?? "segments.json", JSON.stringify(out));
