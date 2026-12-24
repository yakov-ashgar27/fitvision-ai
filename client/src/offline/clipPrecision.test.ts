// @vitest-environment node
/**
 * Evidence that the clip quantization (clipCodec.ts) keeps enough precision for what the clips are for:
 * joint angles, rep counting, technique rules and T3 metrics replayed from a stored clip must match the live
 * values to far better than MediaPipe's own noise (several degrees of jitter on a joint angle).
 */
import { describe, expect, it } from "vitest";
import type { Exercise } from "../api/types";
import { CompletedRep, EngineOptions, TechniqueEngine } from "../engine/engine";
import { CURL, LUNGE, PRESS, SQUAT } from "../engine/exercises.fixture";
import { angle, Lm, mirror } from "../engine/geometry";
import { addNoise, dropVisibility, gauss, prng, SyntheticFrame } from "../engine/perturb";
import { Kind, RepScript, script } from "../engine/synthetic";
import { ClipFrame, decodeClip, dequantizeFrame, encodeClip, quantizeFrame } from "./clipCodec";

async function roundTrip(frames: ClipFrame[]): Promise<ClipFrame[]> {
  const t0 = frames[0].t;
  const back = (await decodeClip((await encodeClip(frames.map(quantizeFrame))).bytes)).map(dequantizeFrame);
  return back.map((f) => ({ ...f, t: f.t + t0 }));
}

const CASES: [string, Exercise, Kind, RepScript[]][] = [
  ["squat", SQUAT, "squat", [{ bottom: 85 }, { bottom: 118 }, { bottom: 85, valgus: true }, { bottom: 85 }]],
  ["lunge", LUNGE, "lunge", [{ bottom: 90 }, { bottom: 70 }, { bottom: 90 }]],
  ["curl", CURL, "curl", [{ bottom: 40 }, { bottom: 40, elbowFlare: true }, { bottom: 90 }]],
  ["press", PRESS, "press", [{ bottom: 90 }, { bottom: 115 }, { bottom: 90 }]],
];

function noisy(kind: Kind, reps: RepScript[], ex: Exercise, seed: number): SyntheticFrame[] {
  const ids = ex.rules.flatMap((r) => [r.landmark_a, r.landmark_b, r.landmark_c]);
  return dropVisibility(addNoise(script(kind, reps), { seed, imageSigma: 0.004, worldSigma: 0.01 }), { seed: seed + 1, landmarks: ids, rate: 0.15, visibility: 0.55 });
}

describe("joint angles after a clip round trip", () => {
  it("rule angles change by < 0.05° in 3D, and in 2D wherever the limb is visible as a segment (≥ 5% of the frame)", async () => {
    // 2D image step: 2/65535 in x and y; x is scaled by the 4:3 aspect for angles. The error of an angle grows as
    // 1/segment length, so it is bounded analytically for every triplet, and checked tightly where it matters:
    // in a front view a thigh pointing at the lens shrinks to a few pixels, where the 2D angle is meaningless
    // anyway (MediaPipe's jitter alone moves it by tens of degrees; the engine uses the 3D angle there).
    const h = 1 / 65535; // half a step
    const hMax = Math.hypot(h * (4 / 3), h);
    let max2dLong = 0;
    let max3d = 0;
    let shortest = Infinity;
    for (const [, ex, kind, reps] of CASES) {
      const orig = noisy(kind, reps, ex, 7);
      const back = await roundTrip(orig);
      orig.forEach((f, i) => {
        for (const r of ex.rules)
          for (const [a, b, c] of [[r.landmark_a, r.landmark_b, r.landmark_c], [r.landmark_a, r.landmark_b, r.landmark_c].map(mirror)]) {
            const e2 = Math.abs(angle(f.image[a], f.image[b], f.image[c], false, 4 / 3) - angle(back[i].image![a], back[i].image![b], back[i].image![c], false, 4 / 3));
            const seg = (p: Lm, q: Lm) => Math.hypot((p.x - q.x) * (4 / 3), p.y - q.y);
            const L = Math.min(seg(f.image[a], f.image[b]), seg(f.image[c], f.image[b]));
            shortest = Math.min(shortest, L);
            expect(e2).toBeLessThanOrEqual(((4 * hMax) / (L - 2 * hMax)) * (180 / Math.PI) + 1e-9);
            if (L >= 0.05) max2dLong = Math.max(max2dLong, e2);
            max3d = Math.max(max3d, Math.abs(angle(f.world[a], f.world[b], f.world[c], true) - angle(back[i].world![a], back[i].world![b], back[i].world![c], true)));
          }
      });
    }
    console.info(`max rule-angle change after round trip: 3D ${max3d.toFixed(4)}°, 2D (segments ≥ 5%) ${max2dLong.toFixed(4)}°; shortest 2D segment seen ${shortest.toFixed(4)}`);
    expect(max3d).toBeLessThan(0.05);
    expect(max2dLong).toBeLessThan(0.05);
  });

  it("stays small even for very short segments (worst case ≈ step / segment length)", async () => {
    // random joints with both segments of length L in random 3D directions; world step 0.1 mm
    const rand = prng(11);
    const rows: string[] = [];
    for (const L of [0.02, 0.05, 0.1, 0.4]) {
      const frames: ClipFrame[] = [];
      for (let i = 0; i < 2000; i++) {
        const dir = () => {
          const v = [gauss(rand), gauss(rand), gauss(rand)];
          const n = Math.hypot(...v);
          return v.map((x) => (x / n) * L);
        };
        const b = [rand() - 0.5, rand() - 0.5, rand() - 0.5];
        const [da, dc] = [dir(), dir()];
        const world: Lm[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 1 }));
        world[0] = { x: b[0] + da[0], y: b[1] + da[1], z: b[2] + da[2], visibility: 1 };
        world[1] = { x: b[0], y: b[1], z: b[2], visibility: 1 };
        world[2] = { x: b[0] + dc[0], y: b[1] + dc[1], z: b[2] + dc[2], visibility: 1 };
        frames.push({ t: i * 33.3, image: null, world });
      }
      const back = await roundTrip(frames);
      let max = 0;
      frames.forEach((f, i) => (max = Math.max(max, Math.abs(angle(f.world![0], f.world![1], f.world![2], true) - angle(back[i].world![0], back[i].world![1], back[i].world![2], true)))));
      rows.push(`${(L * 100).toFixed(0)} cm: ${max.toFixed(4)}°`);
      // analytic bound: each point moves at most √3·h (h = half a step = 0.05 mm); each ray turns by at most
      // (its two endpoints' moves) / L, and the vertex is shared by both rays: error ≤ 4·√3·h / L radians
      const h = 0.00005;
      const bound = ((4 * Math.sqrt(3) * h) / (L - 2 * Math.sqrt(3) * h)) * (180 / Math.PI);
      expect(max).toBeLessThanOrEqual(bound);
    }
    console.info(`max 3D angle change by segment length: ${rows.join(", ")}`);
  });
});

function reps(ex: Exercise, frames: ClipFrame[], opts: EngineOptions): CompletedRep[] {
  const eng = new TechniqueEngine(ex, { now: () => new Date(0), ...opts });
  const out: CompletedRep[] = [];
  for (const f of frames) {
    const r = eng.process({ image: f.image, world: f.world, t: f.t });
    if (r) out.push(r);
  }
  return out;
}

describe("the engine replayed from a stored clip gives the live result", () => {
  const CONFIGS: [string, EngineOptions][] = [
    ["V1", {}],
    ["all P0 options", { filter: "one-euro", confidence: true, metrics: true }],
  ];
  for (const [name, ex, kind, r] of CASES)
    for (const [cname, opts] of CONFIGS)
      it(`${name}, ${cname}: same reps, validity, violations; angles within 0.05°; metrics within 0.5 °/s and 1 ms`, async () => {
        const orig = noisy(kind, r, ex, 21);
        const live = reps(ex, orig, opts);
        const replay = reps(ex, await roundTrip(orig), opts);
        expect(replay.map((x) => [x.rep_number, x.reached_depth, x.is_valid, x.certainty, x.violated.map((v) => v.rule_id)])).toEqual(
          live.map((x) => [x.rep_number, x.reached_depth, x.is_valid, x.certainty, x.violated.map((v) => v.rule_id)]),
        );
        live.forEach((x, i) => {
          expect(Math.abs(x.min_angle_deg! - replay[i].min_angle_deg!)).toBeLessThanOrEqual(0.05 + 1e-9);
          if (x.metrics) {
            const m = replay[i].metrics!;
            for (const k of ["descent_ms", "hold_ms", "ascent_ms"] as const) expect(Math.abs(x.metrics[k]! - m[k]!)).toBeLessThanOrEqual(1);
            for (const k of ["peak_descent_deg_s", "peak_ascent_deg_s"] as const) expect(Math.abs(x.metrics[k]! - m[k]!)).toBeLessThanOrEqual(0.5);
          }
        });
      });
});

describe("codec edge cases", () => {
  const body = () => script("squat", [{ bottom: 85 }])[40];

  it("a broken point (NaN / Infinity) decodes as not seen, not as a point at 0", async () => {
    const f = body();
    const image = f.image.map((p, i) => (i === 25 ? { ...p, x: NaN } : i === 26 ? { ...p, y: Infinity } : p));
    const [back] = await roundTrip([{ t: 0, image, world: f.world }]);
    expect(back.image![25].visibility).toBe(0);
    expect(back.image![26].visibility).toBe(0);
    expect(back.image![27].visibility).toBeGreaterThan(0.9);
  });

  it("missing landmarks (a shorter array) decode as not seen; missing blocks stay missing", async () => {
    const f = body();
    const [a, b, c] = await roundTrip([
      { t: 0, image: f.image.slice(0, 20), world: null },
      { t: 33, image: null, world: f.world },
      { t: 66, image: [], world: [] },
    ]);
    expect(a.image).toHaveLength(33);
    expect(a.image![19].visibility).toBeGreaterThan(0.9);
    expect(a.image![20].visibility).toBe(0);
    expect(a.world).toBeNull();
    expect(b.image).toBeNull();
    expect(c.image).toBeNull();
    expect(c.world).toBeNull();
  });

  it("missing visibility means fully visible, as in the engine", async () => {
    const f = body();
    const [back] = await roundTrip([{ t: 0, image: f.image.map(({ visibility: _v, ...p }) => p), world: null }]);
    expect(back.image![0].visibility).toBe(1);
  });

  it("timestamps: kept to 0.1 ms, never negative, clamped beyond ~119 h", async () => {
    const f = body();
    const back = await roundTrip([
      { t: 1000, image: f.image, world: null },
      { t: 1033.37, image: f.image, world: null },
      { t: 990, image: f.image, world: null }, // earlier than the first frame
      { t: 1000 + 500 * 3_600_000, image: f.image, world: null },
    ]);
    const rel = back.map((x) => x.t - 1000);
    [0, 33.4, 0, 0xffffffff / 10].forEach((v, i) => expect(rel[i]).toBeCloseTo(v, 6));
  });

  it("extreme coordinates are clamped to the stored range, not wrapped around", async () => {
    const [back] = await roundTrip([{ t: 0, image: null, world: [{ x: 10, y: -10, z: 3.2, visibility: 1 }] }]);
    expect(back.world![0].x).toBeCloseTo(3.2767, 4);
    expect(back.world![0].y).toBeCloseTo(-3.2767, 4);
    expect(back.world![0].z).toBeCloseTo(3.2, 4);
  });
});
