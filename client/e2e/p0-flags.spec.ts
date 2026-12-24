/**
 * P0 feature flags in a real browser, on a phone viewport, with synthetic camera input (a scripted body fed into
 * the app's pose pipeline instead of the camera model).
 *
 * The same 10 squats are used with all flags off and all flags on. Rep 9 is seen through poor tracking: the knees
 * fall to visibility 0.55 on about half of its frames. V1 accepts 0.55 and judges the rep; with ruleConfidence on
 * it is counted but not judged.
 */
import { expect, Page, Request, test } from "@playwright/test";
import { dropVisibility } from "../src/engine/perturb";
import { script } from "../src/engine/synthetic";
import { register, replayFrames } from "./helpers";

const V1_REP_KEYS = ["duration_ms", "errors", "max_angle_deg", "min_angle_deg", "reached_depth", "rep_number"];
const ALL_FLAGS = { oneEuroFilter: true, ruleConfidence: true, repMetrics: true, landmarkClips: true };
const ALL_OFF = { oneEuroFilter: false, ruleConfidence: false, repMetrics: false, landmarkClips: false };

function frames() {
  const rep9: [number, number] = [1000 + 8 * 2800, 1000 + 8 * 2800 + 2400];
  return dropVisibility(script("squat", Array(10).fill({ bottom: 85 })), { seed: 4, landmarks: [25, 26], rate: 0.5, visibility: 0.55, from: rep9[0], to: rep9[1] }).map(
    (f) => ({ t: f.t, image: f.image, world: f.world }),
  );
}

/** Runs one 10-rep set to the summary; returns every request body the app sent and the uploaded sets. */
async function runSet(page: Page, prefix: string) {
  const bodies: string[] = [];
  const sets: any[] = [];
  page.on("request", (r: Request) => {
    const body = r.postData();
    if (body) bodies.push(body);
    if (r.method() === "POST" && /\/sessions\/\d+\/sets$/.test(r.url())) sets.push(r.postDataJSON());
  });
  await replayFrames(page, frames());
  page.on("dialog", (d) => d.accept());
  await register(page, `${prefix}-${Date.now()}@test.io`);
  await page.goto("/");
  await page.getByRole("button", { name: "התחלה" }).first().click();
  await page.getByTestId("consent-box").check();
  await page.getByTestId("consent-ok").click();
  await expect(page.getByTestId("start-set")).toBeEnabled();
  await page.getByTestId("start-set").click();
  await expect(page.getByTestId("rep-counter")).toHaveText("10", { timeout: 60_000 });
  await expect(page.getByTestId("skip-rest")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("end-workout").click();
  await expect(page.getByTestId("summary-reps")).toBeVisible();
  await expect(page.getByTestId("sync-status")).toContainText("נשמר בשרת", { timeout: 30_000 });
  return { bodies, sets };
}

/** What the app keeps in IndexedDB: the local workout sets, and the clip database if it exists. */
async function deviceData(page: Page) {
  return page.evaluate(async () => {
    const open = (name: string) =>
      new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    const all = (db: IDBDatabase, store: string) =>
      new Promise<any[]>((res, rej) => {
        const q = db.transaction(store, "readonly").objectStore(store).getAll();
        q.onsuccess = () => res(q.result);
        q.onerror = () => rej(q.error);
      });
    const names = (await indexedDB.databases()).map((d) => d.name);
    const wdb = await open("fitvision");
    const workouts = await all(wdb, "workouts");
    wdb.close();
    let clips: any[] | null = null;
    let clipMagic: string[] = [];
    if (names.includes("fitvision-clips")) {
      const cdb = await open("fitvision-clips");
      clips = await all(cdb, "meta");
      clipMagic = (await all(cdb, "data")).map((d: any) => String.fromCharCode(...Array.from(new Uint8Array(d.bytes).slice(0, 4))));
      cdb.close();
    }
    return { names, sets: workouts.flatMap((w: any) => w.sets), clips, clipMagic };
  });
}

test("P0 flags all off on the device: V1 behaviour, nothing new stored or sent", async ({ page }) => {
  await page.addInitScript((f) => localStorage.setItem("fv:flags", JSON.stringify(f)), ALL_OFF);
  const { sets } = await runSet(page, "p0off");
  // the poorly tracked rep is judged as in V1: 10 reps counted, 10 uploaded, all clean
  await expect(page.getByTestId("summary-reps")).toHaveText("10");
  await expect(page.getByTestId("summary-score")).toHaveText("100");
  await expect(page.getByTestId("summary-unjudged")).toHaveCount(0);
  expect(sets).toHaveLength(1);
  expect(sets[0].reps.map((r: any) => r.rep_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (const r of sets[0].reps) expect(Object.keys(r).sort()).toEqual(V1_REP_KEYS);
  const d = await deviceData(page);
  expect(d.names).not.toContain("fitvision-clips"); // the clip store is never even created
  expect(d.sets).toHaveLength(1);
  expect(Object.keys(d.sets[0]).sort()).toEqual(["ended_at", "exercise_id", "messages", "reps", "scores", "set_number", "started_at", "synced", "valid"]);
});

test("P0 flags on: confidence, metrics and local clips work end to end, and nothing new leaves the phone", async ({ page }) => {
  await page.addInitScript((f) => localStorage.setItem("fv:flags", JSON.stringify(f)), ALL_FLAGS);
  const { sets, bodies } = await runSet(page, "p0on");

  // the summary accounts for every rep the counter showed, and says which were not judged
  await expect(page.getByTestId("summary-reps")).toHaveText("10");
  await expect(page.getByTestId("summary-unjudged")).toHaveText("1");
  await expect(page.getByTestId("summary-unjudged-note")).toBeVisible();
  await expect(page.getByTestId("summary-score")).toHaveText("100");

  // the upload is the V1 format: the 9 judged reps, renumbered, six fields each
  expect(sets).toHaveLength(1);
  expect(sets[0].reps.map((r: any) => r.rep_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const r of sets[0].reps) expect(Object.keys(r).sort()).toEqual(V1_REP_KEYS);
  // no request of any kind carried metrics, unjudged reps, confidence, clips or landmarks
  for (const b of bodies) expect(b).not.toMatch(/metrics|unjudged|confidence|certainty|withheld|FVLC|visibility|"world"/);

  const d = await deviceData(page);
  // on the device: the unjudged rep in full, metrics for the 9 judged reps
  expect(d.sets).toHaveLength(1);
  const s = d.sets[0];
  expect(s.unjudged).toHaveLength(1);
  expect(s.unjudged[0].live_rep_number).toBe(9);
  expect(s.unjudged[0].confidence).toBeLessThan(0.9);
  expect(s.metrics).toHaveLength(9);
  for (const m of s.metrics) {
    expect(m.version).toBe(1);
    expect(m.descent_ms + m.hold_ms + m.ascent_ms).toBeGreaterThan(1000);
    expect(m.peak_descent_deg_s).toBeGreaterThan(50);
  }
  // one landmark clip for the set, landmarks only, with an expiry
  expect(d.clips).toHaveLength(1);
  const c = d.clips![0];
  expect(c.setNumber).toBe(1);
  expect(c.exerciseId).toBe(sets[0].exercise_id);
  expect(c.frameCount).toBeGreaterThan(500);
  expect(c.expiresAt - c.createdAt).toBe(7 * 86_400_000);
  expect(d.clipMagic).toEqual(["FVLC"]);
});

test("P0 default flags (no device override): T1-T3 on, no landmark clips stored", async ({ page }) => {
  const { sets, bodies } = await runSet(page, "p0default");
  await expect(page.getByTestId("summary-reps")).toHaveText("10");
  await expect(page.getByTestId("summary-unjudged")).toHaveText("1");
  expect(sets[0].reps.map((r: any) => r.rep_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const r of sets[0].reps) expect(Object.keys(r).sort()).toEqual(V1_REP_KEYS);
  for (const b of bodies) expect(b).not.toMatch(/metrics|unjudged|confidence|certainty|withheld|FVLC|visibility|"world"/);
  const d = await deviceData(page);
  expect(d.sets[0].metrics).toHaveLength(9);
  expect(d.sets[0].unjudged).toHaveLength(1);
  expect(d.names).not.toContain("fitvision-clips"); // T4 stays off by default
});

