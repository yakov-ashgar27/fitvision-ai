// @vitest-environment node
// (node: real Blob streams and CompressionStream, as in browsers; jsdom's Blob has no stream())
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addNoise } from "../engine/perturb";
import { script } from "../engine/synthetic";
import { canCompress, ClipCorruptError, crc32, decodeClip, dequantizeFrame, encodeClip, FRAME_BYTES, quantizeFrame } from "./clipCodec";
import { CLIP_LIMITS, clipEnv, ClipRecorder, clipUsage, deleteAllClips, deleteClip, deleteClipsForWorkout, listClips, loadClip, saveClip } from "./clips";

const DAY = 86_400_000;
let now = Date.parse("2028-03-05T10:00:00Z");

/** 60 s of a squatting body at 30 fps, with MediaPipe-like jitter (clean synthetic data would compress unrealistically well). */
function minuteOfFrames(seed = 1) {
  const reps = Array(22).fill({ bottom: 85 });
  return addNoise(script("squat", reps), { seed, imageSigma: 0.003, worldSigma: 0.008 }).slice(0, 1800);
}
const quantized = (seed = 1) => minuteOfFrames(seed).map((f) => quantizeFrame(f));
const info = (n = 1) => ({ workoutLocalId: `w-${n}`, setNumber: n, exerciseId: 1 });

beforeEach(async () => {
  now = Date.parse("2028-03-05T10:00:00Z");
  clipEnv.now = () => now;
  clipEnv.limits = { ...CLIP_LIMITS };
  clipEnv.compress = true;
  clipEnv.freeBytes = async () => null;
  await deleteAllClips();
});
afterEach(() => vi.unstubAllGlobals());

describe("clip codec", () => {
  it("round-trips landmarks within the quantization step", async () => {
    const frames = minuteOfFrames().slice(0, 120);
    const back = (await decodeClip((await encodeClip(frames.map(quantizeFrame))).bytes)).map(dequantizeFrame);
    let maxImg = 0;
    let maxWorld = 0;
    let maxVis = 0;
    frames.forEach((f, i) => {
      expect(Math.abs(back[i].t - (f.t - frames[0].t))).toBeLessThanOrEqual(0.05 + 1e-9);
      f.image.forEach((p, k) => {
        const q = back[i].image![k];
        maxImg = Math.max(maxImg, Math.abs(p.x - q.x), Math.abs(p.y - q.y));
        maxVis = Math.max(maxVis, Math.abs((p.visibility ?? 1) - (q.visibility ?? 1)));
      });
      f.world.forEach((p, k) => {
        const q = back[i].world![k];
        maxWorld = Math.max(maxWorld, Math.abs(p.x - q.x), Math.abs(p.y - q.y), Math.abs((p.z ?? 0) - (q.z ?? 0)));
      });
    });
    expect(maxImg).toBeLessThanOrEqual(2 / 65535 / 2 + 1e-9); // half a uint16 step over [-0.5, 1.5]
    expect(maxWorld).toBeLessThanOrEqual(0.00005 + 1e-9); // half of 0.1 mm
    expect(maxVis).toBeLessThanOrEqual(0.5 / 255 + 1e-9);
  });

  it("is lossless on already-quantized frames, compressed or not", async () => {
    const q = quantized().slice(0, 300);
    for (const compress of [true, false]) {
      const enc = await encodeClip(q, { compress });
      expect(enc.compressed).toBe(compress && canCompress());
      expect(await decodeClip(enc.bytes)).toEqual(q.map((f) => ({ ...f, t: Math.round((f.t - q[0].t) * 10) / 10 })));
    }
  });

  it("clamps out-of-range values and keeps missing blocks missing", async () => {
    const f = quantizeFrame({ t: 0, image: [{ x: 9, y: -9, z: 5, visibility: 2 }], world: null });
    const back = dequantizeFrame(f);
    expect(back.world).toBeNull();
    expect(back.image![0].x).toBeCloseTo(1.5);
    expect(back.image![0].y).toBeCloseTo(-0.5);
    expect(back.image![0].visibility).toBe(1);
  });

  it("is deterministic", async () => {
    const q = quantized().slice(0, 200);
    expect(Array.from((await encodeClip(q)).bytes)).toEqual(Array.from((await encodeClip(q)).bytes));
  });

  it("detects damaged data (integrity check)", async () => {
    const q = quantized().slice(0, 200);
    for (const compress of [false, true]) {
      const { bytes } = await encodeClip(q, { compress });
      const flipped = bytes.slice();
      flipped[flipped.length - 40] ^= 0x10;
      await expect(decodeClip(flipped)).rejects.toBeInstanceOf(ClipCorruptError);
      await expect(decodeClip(bytes.slice(0, bytes.length - 10))).rejects.toBeInstanceOf(ClipCorruptError);
    }
    const bad = (await encodeClip(q, { compress: false })).bytes.slice();
    bad[0] = 0;
    await expect(decodeClip(bad)).rejects.toThrow("not a landmark clip");
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926); // standard CRC-32 check value
  });

  it("stores about 0.5 KB per frame before compression and much less after", async () => {
    const q = quantized();
    const raw = await encodeClip(q, { compress: false });
    const gz = await encodeClip(q, { compress: true });
    expect(raw.bytes.length).toBe(24 + q.length * (5 + FRAME_BYTES));
    expect(gz.bytes.length).toBeLessThan(raw.bytes.length * 0.6);
    console.info(`1 min @30 fps, jittered: ${raw.bytes.length} B raw, ${gz.bytes.length} B gzip`);
  });
});

describe("local clip storage", () => {
  it("saves, lists and loads a clip; the metadata carries no personal data", async () => {
    const res = await saveClip(info(), quantized());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(Object.keys(res.meta).sort()).toEqual(
      ["bytes", "codec", "crc32", "createdAt", "durationMs", "exerciseId", "expiresAt", "fps", "frameCount", "id", "setNumber", "truncated", "workoutLocalId"].sort(),
    );
    expect(res.meta.fps).toBeCloseTo(30, 0);
    expect(res.meta.expiresAt - res.meta.createdAt).toBe(7 * DAY);
    expect((await listClips()).map((m) => m.id)).toEqual([res.meta.id]);
    const back = await loadClip(res.meta.id);
    expect(back.ok && back.frames.length).toBe(1800);
  });

  it("never returns an expired clip and deletes it", async () => {
    const res = await saveClip(info(), quantized().slice(0, 100));
    if (!res.ok) throw new Error("save failed");
    now += 7 * DAY;
    expect(await loadClip(res.meta.id)).toEqual({ ok: false, reason: "expired" });
    expect(await listClips()).toEqual([]);
    expect((await clipUsage()).count).toBe(0);
  });

  it("expiry boundary: available until the last millisecond, gone exactly at expiresAt", async () => {
    const res = await saveClip(info(), quantized().slice(0, 50));
    if (!res.ok) throw new Error("save failed");
    now = res.meta.expiresAt - 1;
    expect((await loadClip(res.meta.id)).ok).toBe(true);
    now = res.meta.expiresAt;
    expect(await loadClip(res.meta.id)).toEqual({ ok: false, reason: "expired" });
  });

  it("retention can be configured", async () => {
    clipEnv.limits = { ...CLIP_LIMITS, retentionDays: 1 };
    const res = await saveClip(info(), quantized().slice(0, 50));
    expect(res.ok && res.meta.expiresAt - res.meta.createdAt).toBe(DAY);
  });

  it("limit boundary: a total exactly at maxTotalBytes is allowed, one byte over evicts", async () => {
    const a = await saveClip(info(1), quantized(1).slice(0, 300));
    if (!a.ok) throw new Error("save failed");
    const probe = await saveClip(info(9), quantized(2).slice(0, 300));
    if (!probe.ok) throw new Error("save failed");
    await deleteClip(probe.meta.id);
    clipEnv.limits = { ...CLIP_LIMITS, maxTotalBytes: a.meta.bytes + probe.meta.bytes };
    const b = await saveClip(info(2), quantized(2).slice(0, 300));
    expect(b.ok && b.evicted).toEqual([]);
    await deleteClip(b.ok ? b.meta.id : "");
    clipEnv.limits = { ...CLIP_LIMITS, maxTotalBytes: a.meta.bytes + probe.meta.bytes - 1 };
    const c = await saveClip(info(3), quantized(2).slice(0, 300));
    expect(c.ok && c.evicted).toEqual([a.meta.id]);
  });

  it("deleting something that does not exist is harmless", async () => {
    expect(await deleteClip("nope")).toBe(true);
    expect(await deleteClipsForWorkout("nope")).toBe(0);
    expect(await loadClip("nope")).toEqual({ ok: false, reason: "not-found" });
  });

  it("purges expired clips when another one is saved", async () => {
    await saveClip(info(1), quantized().slice(0, 100));
    now += 8 * DAY;
    await saveClip(info(2), quantized().slice(0, 100));
    expect((await listClips()).map((m) => m.workoutLocalId)).toEqual(["w-2"]);
  });

  it("deletes one clip, the clips of a workout, or everything", async () => {
    const a = await saveClip(info(1), quantized().slice(0, 50));
    await saveClip({ ...info(1), setNumber: 2 }, quantized().slice(0, 50));
    await saveClip(info(2), quantized().slice(0, 50));
    await saveClip(info(3), quantized().slice(0, 50));
    if (!a.ok) throw new Error("save failed");
    expect(await deleteClip(a.meta.id)).toBe(true);
    expect(await loadClip(a.meta.id)).toEqual({ ok: false, reason: "not-found" });
    expect(await deleteClipsForWorkout("w-1")).toBe(1);
    expect(await deleteAllClips()).toBe(2);
    expect(await clipUsage()).toEqual({ count: 0, bytes: 0 });
  });

  it("keeps the total under maxTotalBytes by evicting the oldest clips", async () => {
    const first = await saveClip(info(1), quantized(1).slice(0, 600));
    if (!first.ok) throw new Error("save failed");
    clipEnv.limits = { ...CLIP_LIMITS, maxTotalBytes: Math.floor(first.meta.bytes * 2.5) };
    now += 1000;
    await saveClip(info(2), quantized(2).slice(0, 600));
    now += 1000;
    const third = await saveClip(info(3), quantized(3).slice(0, 600));
    expect(third.ok && third.evicted).toEqual([first.meta.id]);
    const left = await listClips();
    expect(left.map((m) => m.workoutLocalId)).toEqual(["w-2", "w-3"]);
    expect(left.reduce((s, m) => s + m.bytes, 0)).toBeLessThanOrEqual(clipEnv.limits.maxTotalBytes);
  });

  it("refuses a clip larger than maxClipBytes and an empty clip", async () => {
    clipEnv.limits = { ...CLIP_LIMITS, maxClipBytes: 1000 };
    expect(await saveClip(info(), quantized().slice(0, 300))).toMatchObject({ ok: false, reason: "too-large" });
    expect(await saveClip(info(), [])).toEqual({ ok: false, reason: "empty" });
    expect(await listClips()).toEqual([]);
  });

  it("refuses to write when the device is nearly full, and writes nothing", async () => {
    clipEnv.freeBytes = async () => 10_000;
    expect(await saveClip(info(), quantized())).toMatchObject({ ok: false, reason: "quota" });
    expect(await listClips()).toEqual([]);
  });

  it("reports a quota error from the browser instead of throwing, leaving nothing half-written", async () => {
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: any, key?: IDBValidKey) {
      if (this.name === "data") throw new DOMException("full", "QuotaExceededError");
      return realPut.call(this, value, key);
    });
    expect(await saveClip(info(), quantized().slice(0, 100))).toMatchObject({ ok: false, reason: "quota" });
    vi.restoreAllMocks();
    expect(await listClips()).toEqual([]);
  });

  it("degrades safely when IndexedDB is not available", async () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(await saveClip(info(), quantized().slice(0, 10))).toEqual({ ok: false, reason: "unavailable" });
    expect(await loadClip("x")).toEqual({ ok: false, reason: "unavailable" });
    expect(await listClips()).toEqual([]);
    expect(await deleteAllClips()).toBe(0);
  });

  it("reports a corrupt clip instead of returning wrong landmarks", async () => {
    const res = await saveClip(info(), quantized().slice(0, 100));
    if (!res.ok) throw new Error("save failed");
    // damage the stored bytes directly
    await new Promise<void>((done) => {
      const r = indexedDB.open("fitvision-clips", 1);
      r.onsuccess = () => {
        const t = r.result.transaction("data", "readwrite");
        const s = t.objectStore("data");
        s.get(res.meta.id).onsuccess = (e: any) => {
          const v = e.target.result;
          v.bytes[v.bytes.length - 5] ^= 0xff;
          s.put(v);
        };
        t.oncomplete = () => (r.result.close(), done());
      };
    });
    expect(await loadClip(res.meta.id)).toMatchObject({ ok: false, reason: "corrupt" });
  });

  it("never touches the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("XMLHttpRequest", vi.fn());
    const res = await saveClip(info(), quantized().slice(0, 100));
    if (res.ok) await loadClip(res.meta.id);
    await listClips();
    await deleteAllClips();
    expect(fetchSpy).not.toHaveBeenCalled();
    // and the module has no network code at all
    for (const f of ["clips.ts", "clipCodec.ts"]) {
      const src = readFileSync(resolve(__dirname, f), "utf8");
      expect(src).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|from "\.\.\/api/);
    }
  });
});

describe("clip recorder", () => {
  it("collects frames, skips frames without a body, and stops at maxFrames", () => {
    const r = new ClipRecorder(100);
    const frames = minuteOfFrames().slice(0, 150);
    r.push({ t: 0, image: null, world: null });
    for (const f of frames) r.push(f);
    expect(r.length).toBe(100);
    const { frames: q, truncated } = r.take();
    expect(q).toHaveLength(100);
    expect(truncated).toBe(true);
    expect(r.length).toBe(0);
    expect(r.take().truncated).toBe(false);
  });
});
