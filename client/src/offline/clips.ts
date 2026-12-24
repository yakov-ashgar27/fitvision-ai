/**
 * Local LandmarkClip storage (T4, feature flag `landmarkClips`).
 *
 * What is stored: the pose landmarks of one set (clipCodec.ts), with the workout's local id, the set number and
 * the exercise id. Never video, images or audio, and no user name, e-mail or account id.
 * Where: a separate IndexedDB database on this device ("fitvision-clips"), apart from the workout queue.
 * Network: none. This module has no network code; nothing here is uploaded, now or automatically later.
 * Uploading clips needs an explicit, separate consent flow that does not exist yet (T6 and T19).
 *
 * Safety:
 * - expiry: every clip has an expiry date (default 7 days); expired clips are deleted on every save, list and
 *   load, and an expired clip is never returned.
 * - limits: at most maxClipBytes per clip and maxTotalBytes in all (oldest clips are evicted first to make room);
 *   a recorder stops adding frames at maxFrames.
 * - unavailable or full storage (private mode, no IndexedDB, quota exceeded): every call resolves with a reason
 *   instead of throwing, so the workout itself is never affected. A failed write leaves nothing half-written
 *   (metadata and data are written in one transaction).
 * - deletion: one clip, every clip of a workout, or everything.
 */
import { ClipCorruptError, ClipFrame, CODEC_VERSION, decodeClip, dequantizeFrame, encodeClip, QFrame, quantizeFrame } from "./clipCodec";

export interface ClipLimits {
  maxTotalBytes: number;
  maxClipBytes: number;
  maxFrames: number;
  retentionDays: number;
}

export const CLIP_LIMITS: ClipLimits = {
  maxTotalBytes: 50 * 1024 * 1024,
  maxClipBytes: 5 * 1024 * 1024,
  maxFrames: 30 * 60 * 10, // 10 minutes at 30 fps
  retentionDays: 7,
};

export interface ClipMeta {
  id: string;
  workoutLocalId: string;
  setNumber: number;
  exerciseId: number;
  createdAt: number; // ms since epoch
  expiresAt: number;
  frameCount: number;
  durationMs: number;
  /** frames per second estimated from the timestamps */
  fps: number;
  bytes: number;
  codec: string;
  crc32: number;
  /** the recorder hit maxFrames and the end of the set is missing */
  truncated: boolean;
}

export type SaveResult =
  | { ok: true; meta: ClipMeta; evicted: string[] }
  | { ok: false; reason: "unavailable" | "empty" | "too-large" | "quota" | "error"; detail?: string };

export type LoadResult =
  | { ok: true; meta: ClipMeta; frames: ClipFrame[] }
  | { ok: false; reason: "unavailable" | "not-found" | "expired" | "corrupt" | "error"; detail?: string };

/** Overridable for tests. */
export const clipEnv = {
  now: () => Date.now(),
  limits: { ...CLIP_LIMITS } as ClipLimits,
  compress: true,
  /** remaining storage quota in bytes, or null when the browser cannot tell */
  freeBytes: async (): Promise<number | null> => {
    try {
      const est = await navigator.storage?.estimate?.();
      return est && est.quota != null && est.usage != null ? est.quota - est.usage : null;
    } catch {
      return null;
    }
  },
};

const DB = "fitvision-clips";
const META = "meta";
const DATA = "data";

function open(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB, 1);
    } catch {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "id" });
      if (!db.objectStoreNames.contains(DATA)) db.createObjectStore(DATA, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error ?? new Error("transaction aborted"));
  });
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function allMeta(db: IDBDatabase): Promise<ClipMeta[]> {
  const t = db.transaction(META, "readonly");
  const all = await req(t.objectStore(META).getAll() as IDBRequest<ClipMeta[]>);
  return all.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

async function removeIds(db: IDBDatabase, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const t = db.transaction([META, DATA], "readwrite");
  for (const id of ids) {
    t.objectStore(META).delete(id);
    t.objectStore(DATA).delete(id);
  }
  await done(t);
}

async function purge(db: IDBDatabase): Promise<ClipMeta[]> {
  const now = clipEnv.now();
  const all = await allMeta(db);
  await removeIds(
    db,
    all.filter((m) => m.expiresAt <= now).map((m) => m.id),
  );
  return all.filter((m) => m.expiresAt > now);
}

const isQuota = (e: unknown) => e instanceof DOMException && (e.name === "QuotaExceededError" || e.name === "NS_ERROR_DOM_QUOTA_REACHED");
const uid = () => (typeof globalThis.crypto?.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export interface ClipInfo {
  workoutLocalId: string;
  setNumber: number;
  exerciseId: number;
}

/** Saves one set's frames on this device. Never throws. */
export async function saveClip(info: ClipInfo, frames: QFrame[], truncated = false): Promise<SaveResult> {
  if (!frames.length) return { ok: false, reason: "empty" };
  let db: IDBDatabase | null = null;
  try {
    db = await open();
    if (!db) return { ok: false, reason: "unavailable" };
    const kept = await purge(db);
    const enc = await encodeClip(frames, { compress: clipEnv.compress });
    const L = clipEnv.limits;
    if (enc.bytes.length > L.maxClipBytes || enc.bytes.length > L.maxTotalBytes) return { ok: false, reason: "too-large", detail: `${enc.bytes.length} bytes` };
    // make room inside our own budget, oldest first
    const evicted: string[] = [];
    let total = kept.reduce((s, m) => s + m.bytes, 0);
    for (const m of kept) {
      if (total + enc.bytes.length <= L.maxTotalBytes) break;
      evicted.push(m.id);
      total -= m.bytes;
    }
    const free = await clipEnv.freeBytes();
    if (free !== null && free < 2 * enc.bytes.length) return { ok: false, reason: "quota", detail: `${free} bytes free` };
    const now = clipEnv.now();
    const durationMs = Math.round(frames[frames.length - 1].t - frames[0].t);
    const meta: ClipMeta = {
      id: uid(),
      ...info,
      createdAt: now,
      expiresAt: now + L.retentionDays * 86_400_000,
      frameCount: frames.length,
      durationMs,
      fps: durationMs > 0 ? Math.round(((frames.length - 1) * 1000 * 10) / durationMs) / 10 : 0,
      bytes: enc.bytes.length,
      codec: `fvlc${CODEC_VERSION}${enc.compressed ? "+gzip" : ""}`,
      crc32: enc.crc32,
      truncated,
    };
    const t = db.transaction([META, DATA], "readwrite");
    const finished = done(t);
    try {
      for (const id of evicted) {
        t.objectStore(META).delete(id);
        t.objectStore(DATA).delete(id);
      }
      t.objectStore(META).put(meta);
      t.objectStore(DATA).put({ id: meta.id, bytes: enc.bytes });
    } catch (e) {
      t.abort(); // all or nothing: no metadata without its data
      finished.catch(() => undefined);
      throw e;
    }
    await finished;
    return { ok: true, meta, evicted };
  } catch (e) {
    return isQuota(e) ? { ok: false, reason: "quota" } : { ok: false, reason: "error", detail: String(e) };
  } finally {
    db?.close();
  }
}

/** Loads and verifies a clip. An expired clip is deleted and not returned. Never throws. */
export async function loadClip(id: string): Promise<LoadResult> {
  let db: IDBDatabase | null = null;
  try {
    db = await open();
    if (!db) return { ok: false, reason: "unavailable" };
    const t = db.transaction([META, DATA], "readonly");
    const [meta, data] = await Promise.all([
      req(t.objectStore(META).get(id) as IDBRequest<ClipMeta | undefined>),
      req(t.objectStore(DATA).get(id) as IDBRequest<{ id: string; bytes: Uint8Array } | undefined>),
    ]);
    if (!meta || !data) return { ok: false, reason: "not-found" };
    if (meta.expiresAt <= clipEnv.now()) {
      await removeIds(db, [id]);
      return { ok: false, reason: "expired" };
    }
    const q = await decodeClip(new Uint8Array(data.bytes));
    if (q.length !== meta.frameCount) return { ok: false, reason: "corrupt", detail: "frame count differs from metadata" };
    return { ok: true, meta, frames: q.map(dequantizeFrame) };
  } catch (e) {
    return e instanceof ClipCorruptError ? { ok: false, reason: "corrupt", detail: e.message } : { ok: false, reason: "error", detail: String(e) };
  } finally {
    db?.close();
  }
}

async function withDb<T>(fallback: T, fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
  let db: IDBDatabase | null = null;
  try {
    db = await open();
    return db ? await fn(db) : fallback;
  } catch {
    return fallback;
  } finally {
    db?.close();
  }
}

/** Clips on this device that have not expired, oldest first. */
export const listClips = () => withDb<ClipMeta[]>([], purge);

export const clipUsage = () =>
  withDb({ count: 0, bytes: 0 }, async (db) => {
    const all = await purge(db);
    return { count: all.length, bytes: all.reduce((s, m) => s + m.bytes, 0) };
  });

/** Deletes one clip. Resolves true when the store was reachable. */
export const deleteClip = (id: string) => withDb(false, async (db) => (await removeIds(db, [id]), true));

export const deleteClipsForWorkout = (workoutLocalId: string) =>
  withDb(0, async (db) => {
    const ids = (await allMeta(db)).filter((m) => m.workoutLocalId === workoutLocalId).map((m) => m.id);
    await removeIds(db, ids);
    return ids.length;
  });

export const deleteAllClips = () =>
  withDb(0, async (db) => {
    const ids = (await allMeta(db)).map((m) => m.id);
    await removeIds(db, ids);
    return ids.length;
  });

/** Collects one set's frames in memory, quantized as they arrive (~0.5 KB per frame), up to maxFrames. */
export class ClipRecorder {
  private frames: QFrame[] = [];
  truncated = false;
  constructor(private readonly maxFrames = clipEnv.limits.maxFrames) {}

  push(f: ClipFrame): void {
    if (!f.image && !f.world) return; // no body in view: nothing to keep
    if (this.frames.length >= this.maxFrames) {
      this.truncated = true;
      return;
    }
    this.frames.push(quantizeFrame(f));
  }

  get length(): number {
    return this.frames.length;
  }

  /** Hands over the frames collected so far and starts empty again. */
  take(): { frames: QFrame[]; truncated: boolean } {
    const out = { frames: this.frames, truncated: this.truncated };
    this.frames = [];
    this.truncated = false;
    return out;
  }
}
