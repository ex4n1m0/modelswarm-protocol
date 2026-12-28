// I1: GET /api/v1/stats — public online counter (counts only, content-blind).

import { beforeEach, describe, expect, it } from "vitest";
import * as statsRoute from "@/app/api/v1/stats/route";
import { enroll, heartbeat, makeRig, register, seedActiveProfile, testManifest } from "./helpers";

let rig: ReturnType<typeof makeRig>;

beforeEach(() => {
  rig = makeRig();
});

const stats = async () =>
  (await (await statsRoute.GET(new Request("http://tracker.local/api/v1/stats"))).json()) as {
    peersOnline: number;
    models: { profileId: string; peers: number }[];
    downloadsTotal: number;
    accounts: number;
  };
const count = () => stats().then((s) => s.peersOnline);

describe("I1 GET /api/v1/stats", () => {
  it("counts zero with no leases", async () => {
    expect(await stats()).toEqual({
      peersOnline: 0,
      models: [],
      downloads: {},
      clientsServed: 0,
      downloadsTotal: 0,
      accounts: 0,
      signupOpen: false,
      openSeatsLeft: null,
      openSeatsTotal: null,
    });
  });

  it("says how sign-up stands (ADR-053): closed by default, and open with the seats left once the flag is up", async () => {
    // Closed: the three fields are silent, not zero — nothing may be said.
    expect(await stats()).toMatchObject({ signupOpen: false, openSeatsLeft: null, openSeatsTotal: null });
    // Open with the policy's default ten seats: ten left of ten, no accounts yet.
    rig = makeRig({ accountSignupOpen: true, accountOpenSeats: 10 });
    expect(await stats()).toMatchObject({ signupOpen: true, openSeatsLeft: 10, openSeatsTotal: 10 });
    // Every account counts — the owner's own included (the signup route's rule).
    await rig.store.createAccountUser({
      userId: "u-stat-1",
      userName: "statsuser",
      passwordHash: "x",
      displayName: "Stats User",
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 0),
    });
    expect(await stats()).toMatchObject({ signupOpen: true, openSeatsLeft: 9, openSeatsTotal: 10 });
    // Nine more: the seats are taken, and the count clamps at zero — never
    // a negative remainder, whatever the limit says against the accounts.
    for (let i = 2; i <= 10; i++) {
      await rig.store.createAccountUser({
        userId: `u-stat-${i}`,
        userName: `statsuser${i}`,
        passwordHash: "x",
        displayName: `Stats User ${i}`,
        createdAt: Date.UTC(2026, 11, 20, 12, 0, i),
      });
    }
    expect(await stats()).toMatchObject({ signupOpen: true, openSeatsLeft: 0, openSeatsTotal: 10 });
    // One past the limit: still zero left, never negative.
    await rig.store.createAccountUser({
      userId: "u-stat-11",
      userName: "statsuser11",
      passwordHash: "x",
      displayName: "Stats User 11",
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 11),
    });
    expect(await stats()).toMatchObject({ signupOpen: true, openSeatsLeft: 0, openSeatsTotal: 10 });
  });

  it("counts accounts for the landing page — the total, and nothing else", async () => {
    const before = (await stats()).accounts;
    await rig.store.createAccountUser({
      userId: "u-stat-1",
      userName: "statsuser",
      passwordHash: "x",
      displayName: "Stats User",
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 0),
    });
    await rig.store.createAccountUser({
      userId: "u-stat-2",
      userName: "statsuser2",
      passwordHash: "x",
      displayName: "Stats User 2",
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 0),
    });
    expect((await stats()).accounts).toBe(before + 2);
  });

  it("counts distinct live peers and excludes draining ones", async () => {
    const a = await enroll(rig);
    const b = await enroll(rig);
    const profile = await seedActiveProfile(rig, testManifest());
    const leaseB = await register(rig, b, [profile]);
    await register(rig, a, [profile]);

    expect(await count()).toBe(2);

    // Draining peers are not "online".
    await heartbeat(rig, b, leaseB.leaseId, { draining: true });
    expect(await count()).toBe(1);

    // Draining is one-way (msp-v1): B stays out of the counter.
    // Lapsed leases (no heartbeat past TTL) drop out entirely.
    rig.advance(10 * 60 * 1000);
    expect(await count()).toBe(0);
    expect((await stats()).models).toEqual([]);
  });

  it("counts online peers per hosted profile", async () => {
    const a = await enroll(rig);
    const b = await enroll(rig);
    const c = await enroll(rig);
    const one = await seedActiveProfile(rig, testManifest());
    const two = await seedActiveProfile(rig, { ...testManifest(), decoding_abi_version: 2 });
    // A hosts both; B and C host only `one`.
    await register(rig, a, [one, two]);
    await register(rig, b, [one]);
    await register(rig, c, [one]);

    const body = await stats();
    expect(body.peersOnline).toBe(3);
    const models = Object.fromEntries(body.models.map((m) => [m.profileId, m.peers]));
    expect(models[one]).toBe(3);
    expect(models[two]).toBe(1);
  });

  it("reports a single registered host as its model's sole online peer", async () => {
    // The one-machine swarm: a single host registers its one profile and the
    // census must show that model online — the landing page renders
    // "1 online" from exactly this shape.
    const a = await enroll(rig);
    const one = await seedActiveProfile(rig, testManifest());
    await register(rig, a, [one]);

    const body = await stats();
    expect(body.peersOnline).toBe(1);
    expect(body.models).toEqual([{ profileId: one, peers: 1 }]);
  });
});
