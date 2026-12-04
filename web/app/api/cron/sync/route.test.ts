import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const syncOneWorkout = vi.fn();
const recordSyncRun = vi.fn();
vi.mock("@/lib/sync-one", () => ({ syncOneWorkout: (...a: unknown[]) => syncOneWorkout(...a) }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
// The cron run now takes the sync lock, so a scheduled tick and a user
// pressing Sync cannot walk the same backlog at once (#604). Stubbed to
// "nothing in the way" here.
vi.mock("@/lib/sync-lock-store", () => ({ postgresLockBackend: () => ({}) }));
vi.mock("hevy2garmin", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  acquireSyncLock: async () => ({ key: "sync", token: "t", release: async () => {} }),
  recordSyncRun: (...a: unknown[]) => recordSyncRun(...a),
}));

import { GET } from "./route";

function req(headers: Record<string, string> = {}): Request {
  return new Request("http://h/api/cron/sync", { method: "GET", headers });
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.CRON_SECRET;
  delete process.env.GITHUB_PAT;
  delete process.env.GITHUB_REPO;
});
afterEach(() => vi.unstubAllGlobals());

describe("GET /api/cron/sync", () => {
  it("no CRON_SECRET configured → 401", async () => {
    const res = await GET(req({ authorization: "Bearer whatever" }));
    expect(res.status).toBe(401);
    expect(syncOneWorkout).not.toHaveBeenCalled();
  });

  it("wrong Bearer → 401", async () => {
    process.env.CRON_SECRET = "s3cret";
    const res = await GET(req({ authorization: "Bearer nope" }));
    expect(res.status).toBe(401);
  });

  it("correct Bearer + GITHUB_PAT/REPO → dispatches, no engine loop", async () => {
    process.env.CRON_SECRET = "s3cret";
    process.env.GITHUB_PAT = "pat";
    process.env.GITHUB_REPO = "drkostas/hevy2garmin";
    const fetchMock = vi.fn(async (..._a: unknown[]) => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await GET(req({ authorization: "Bearer s3cret" }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.mode).toBe("dispatch");
    expect(json.triggered).toBe(true);
    expect(syncOneWorkout).not.toHaveBeenCalled();
  });

  it("correct Bearer + no PAT → inline loop until none, counts synced", async () => {
    process.env.CRON_SECRET = "s3cret";
    syncOneWorkout
      .mockResolvedValueOnce({ status: "synced" })
      .mockResolvedValueOnce({ status: "skipped" })
      .mockResolvedValueOnce({ status: "none" });
    const res = await GET(req({ authorization: "Bearer s3cret" }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.mode).toBe("inline");
    expect(json.ran).toBe(2);
    expect(json.synced).toBe(1);
    // Unattended, so it waits out the grace period rather than beating the
    // watch's own activity to Garmin.
    expect(syncOneWorkout).toHaveBeenCalledWith(expect.anything(), { dryRun: false, respectGrace: true, graceMinutes: 30 });
    expect(recordSyncRun).toHaveBeenCalledWith(expect.anything(), { synced: 1, skipped: 1, failed: 0 }, "cron");
  });

  it("stops inline loop on deferred so it does not repeat CAP times", async () => {
    process.env.CRON_SECRET = "s3cret";
    syncOneWorkout.mockResolvedValue({ status: "deferred" });
    const res = await GET(req({ authorization: "Bearer s3cret" }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.mode).toBe("inline");
    expect(json.ran).toBe(1);
    expect(json.synced).toBe(0);
    expect(syncOneWorkout).toHaveBeenCalledTimes(1);
    expect(recordSyncRun).toHaveBeenCalledWith(expect.anything(), { synced: 0, skipped: 1, failed: 0 }, "cron");
  });

  it("skips recordSyncRun when synced, skipped, and failed are all zero", async () => {
    process.env.CRON_SECRET = "s3cret";
    syncOneWorkout.mockResolvedValue({ status: "none" });
    const res = await GET(new Request("http://h/api/cron/sync?direct=1", {
      method: "GET",
      headers: { authorization: "Bearer s3cret" },
    }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.mode).toBe("inline");
    expect(json.ran).toBe(0);
    expect(json.synced).toBe(0);
    expect(recordSyncRun).not.toHaveBeenCalled();
  });
});
