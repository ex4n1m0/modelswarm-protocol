// Invitation codes and the sign-up policy (ADR-053, migration 0020): the
// first SIGNUP_OPEN_ACCOUNTS accounts sign up openly; from then on a sign-up
// needs an unused invitation code; every account owns ten single-use codes.
// Real route handlers with Request objects against MemoryStore via makeRig,
// as tests/account.test.ts does.

import { beforeEach, describe, expect, it } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as invitesRoute from "@/app/api/v1/account/invites/route";
import { formatInviteCode, normalizeInviteCode } from "@/lib/invite-code";
import { makeRig } from "./helpers";

const PASSWORD = "Correct-Horse-Battery-42!";

let rig: ReturnType<typeof makeRig>;
let ipCounter = 1;

beforeEach(() => {
  rig = makeRig({ accountSignupOpen: true });
  ipCounter = 1;
});

const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://tracker.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

interface SignedUp {
  res: Response;
  /** The response text, read once (a Response body cannot be read twice). */
  text: string;
  body: { userId: string; userName: string; displayName: string; signedIn: boolean };
  token: string;
  cookie: string;
}

async function signUp(fields: Record<string, unknown>): Promise<SignedUp> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { password: PASSWORD, ...fields }, { "x-forwarded-for": nextIp() }),
  );
  const text = await res.text();
  let body: SignedUp["body"] = { userId: "", userName: "", displayName: "", signedIn: false };
  try {
    body = JSON.parse(text) as SignedUp["body"];
  } catch {
    /* an error body has another shape */
  }
  const token = /msw_session=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
  return { res, text, body, token, cookie: token ? `msw_session=${token}` : "" };
}

async function invitesOf(cookie: string): Promise<{ code: string; usedAt: number | null; usedBy: string | null }[]> {
  const res = await invitesRoute.GET(
    new Request("http://tracker.local/api/v1/account/invites", { headers: { cookie, "x-forwarded-for": nextIp() } }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { invites: { code: string; usedAt: number | null; usedBy: string | null }[] }).invites;
}

describe("the sign-up policy (ADR-053)", () => {
  it("the first accountOpenSeats accounts sign up without a code; the next one is told an invitation is needed", async () => {
    rig = makeRig({ accountSignupOpen: true, accountOpenSeats: 2 });
    expect((await signUp({ userName: "first" })).res.status).toBe(201);
    expect((await signUp({ userName: "second" })).res.status).toBe(201);
    const third = await signUp({ userName: "third" });
    expect(third.res.status).toBe(403);
    expect(JSON.parse(third.text)).toMatchObject({ error: { code: "invite_required" } });
  });

  it("closed is still closed: signup_closed wins, with or without a code", async () => {
    rig = makeRig({ accountSignupOpen: false });
    for (const fields of [{ userName: "nobody" }, { userName: "nobody", inviteCode: "ABCDEFGHJK" }]) {
      const r = await signUp(fields);
      expect(r.res.status).toBe(403);
      expect(JSON.parse(r.text)).toMatchObject({ error: { code: "signup_closed" } });
    }
  });

  it("display name is optional now: omitted, it is the user name; given, it is kept (trimmed)", async () => {
    const a = await signUp({ userName: "plainuser" });
    expect(a.res.status).toBe(201);
    expect(a.body.displayName).toBe("plainuser");
    const b = await signUp({ userName: "otheruser", displayName: "  Ada  " });
    expect(b.res.status).toBe(201);
    expect(b.body.displayName).toBe("Ada");
  });

  it("every new account owns ten distinct codes, and the invites route never answers another account's", async () => {
    const alice = await signUp({ userName: "alice" });
    const bob = await signUp({ userName: "bob" });
    const aliceInvites = await invitesOf(alice.cookie);
    const bobInvites = await invitesOf(bob.cookie);
    expect(aliceInvites).toHaveLength(10);
    expect(bobInvites).toHaveLength(10);
    const all = [...aliceInvites, ...bobInvites].map((i) => i.code);
    expect(new Set(all).size).toBe(20);
    for (const inv of aliceInvites) {
      expect(inv.code).toMatch(/^[A-Z0-9]{10}$/);
      expect(inv.usedAt).toBeNull();
      expect(inv.usedBy).toBeNull();
    }
    expect(normalizeInviteCode(formatInviteCode(all[0]!))).toBe(all[0]);
    // No session, no codes.
    const none = await invitesRoute.GET(new Request("http://tracker.local/api/v1/account/invites", { headers: { "x-forwarded-for": nextIp() } }));
    expect(none.status).toBe(401);
  });

  it("an existing account that predates the codes makes its ten on the first look", async () => {
    const userId = "u-old-account";
    await rig.store.createAccountUser({
      userId,
      userName: "olduser",
      passwordHash: "scrypt$65536$8$1$c2FsdA==$aGFzaA==",
      displayName: "Old",
      createdAt: rig.nowMs,
    });
    const token = "a".repeat(64);
    await rig.store.createUserSession({ token, userId, createdAt: rig.nowMs, expiresAt: rig.nowMs + 86_400_000 });
    expect((await rig.store.listAccountInvites(userId)).length).toBe(0);
    const list = await invitesOf(`msw_session=${token}`);
    expect(list).toHaveLength(10);
    expect((await rig.store.listAccountInvites(userId)).length).toBe(10);
    // A second look does not mint more.
    await invitesOf(`msw_session=${token}`);
    expect((await rig.store.listAccountInvites(userId)).length).toBe(10);
  });

  it("after the open seats, a code signs a person up once; it is taken by them and never works again", async () => {
    rig = makeRig({ accountSignupOpen: true, accountOpenSeats: 2 });
    const alice = await signUp({ userName: "alice" });
    const bob = await signUp({ userName: "bob" });
    expect(alice.res.status).toBe(201);
    expect(bob.res.status).toBe(201);
    const [first] = await invitesOf(alice.cookie);
    // As a person might type it: lower case, with the dash.
    const typed = formatInviteCode(first!.code).toLowerCase();

    const carol = await signUp({ userName: "carol", inviteCode: typed });
    expect(carol.res.status).toBe(201);
    expect(carol.body.signedIn).toBe(true);

    // The inviter sees who took it.
    const after = await invitesOf(alice.cookie);
    const used = after.find((i) => i.code === first!.code)!;
    expect(used.usedAt).not.toBeNull();
    expect(used.usedBy).toBe("carol");
    expect(after.filter((i) => i.usedAt === null)).toHaveLength(9);

    // The new account has its own ten codes.
    expect(await invitesOf(carol.cookie)).toHaveLength(10);

    // The same code again: refused, and no account is made.
    const dave = await signUp({ userName: "dave", inviteCode: first!.code });
    expect(dave.res.status).toBe(403);
    expect(JSON.parse(dave.text)).toMatchObject({ error: { code: "invite_invalid" } });
    expect(await rig.store.getAccountUserByName("dave")).toBeNull();
  });

  it("a code offered while seats remain is honoured: a bad one is refused, a good one is taken", async () => {
    const alice = await signUp({ userName: "alice" });
    expect(alice.res.status).toBe(201);
    // Seats are open (1 of 10), yet an offered code is judged.
    const bad = await signUp({ userName: "bob", inviteCode: "NOT-A-CODE" });
    expect(bad.res.status).toBe(403);
    expect(JSON.parse(bad.text)).toMatchObject({ error: { code: "invite_invalid" } });
    expect(await rig.store.getAccountUserByName("bob")).toBeNull();

    const [first] = await invitesOf(alice.cookie);
    const bob = await signUp({ userName: "bob", inviteCode: first!.code });
    expect(bob.res.status).toBe(201);
    expect((await rig.store.getAccountInvite(first!.code))?.usedByUserId).toBe(bob.body.userId);
  });

  it("a wrongly shaped code is invite_invalid, and nothing is created", async () => {
    for (const inviteCode of ["ab", "!!!", "x".repeat(65)]) {
      const r = await signUp({ userName: "shapecheck", inviteCode });
      // 65 characters fails the schema's bound first — still a 400, not 201.
      expect([400, 403]).toContain(r.res.status);
      expect(await rig.store.getAccountUserByName("shapecheck")).toBeNull();
    }
  });

  it("a code is returned only to the sign-up that took it (store): release leaves another holder's claim alone", async () => {
    const alice = await signUp({ userName: "alice" });
    const [first] = await invitesOf(alice.cookie);
    expect(await rig.store.useAccountInvite(first!.code, "user-one", rig.nowMs)).toBe(true);
    // One code, one claim: a second claim — however soon — is refused.
    expect(await rig.store.useAccountInvite(first!.code, "user-two", rig.nowMs)).toBe(false);
    expect((await rig.store.getAccountInvite(first!.code))?.usedByUserId).toBe("user-one");
    await rig.store.releaseAccountInvite(first!.code, "user-two");
    expect((await rig.store.getAccountInvite(first!.code))?.usedByUserId).toBe("user-one");
    await rig.store.releaseAccountInvite(first!.code, "user-one");
    const back = await rig.store.getAccountInvite(first!.code);
    expect(back?.usedAt).toBeNull();
    expect(back?.usedByUserId).toBeNull();
    expect(await rig.store.useAccountInvite(first!.code, "user-three", rig.nowMs)).toBe(true);
  });

  it("the seat limit holds under concurrent sign-ups: createAccountUserWithin is one step (the review of 2026-12-28)", async () => {
    // Five at once for two seats: exactly two get them. (MemoryStore's
    // method is synchronous from count to insert; Pg's holds a transaction
    // with an advisory lock.)
    const recs = Array.from({ length: 5 }, (_, i) => ({
      userId: `seat-user-${i}`,
      userName: `seatuser${i}`,
      passwordHash: "scrypt$65536$8$1$c2FsdA==$aGFzaA==",
      displayName: "Seat",
      createdAt: rig.nowMs,
    }));
    const results = await Promise.all(recs.map((rec) => rig.store.createAccountUserWithin(rec, 2)));
    expect(results.filter((r) => r === "created")).toHaveLength(2);
    expect(results.filter((r) => r === "seats_full")).toHaveLength(3);
    expect(await rig.store.countAccounts()).toBe(2);
  });

  it("ensureAccountInvites never mints more than ten — two looks at once leave exactly ten (store)", async () => {
    const alice = await signUp({ userName: "alice" });
    // A fresh owner with no codes yet, looked at twice concurrently.
    const fresh = { userId: "fresh-owner", userName: "freshowner", passwordHash: "x", displayName: "F", createdAt: rig.nowMs };
    await rig.store.createAccountUser(fresh);
    let n = 0;
    const gen = () => `FRESH${String(++n).padStart(5, "0")}`;
    await Promise.all([
      rig.store.fillAccountInvites(fresh.userId, 10, rig.nowMs, gen),
      rig.store.fillAccountInvites(fresh.userId, 10, rig.nowMs, gen),
    ]);
    expect(await rig.store.listAccountInvites(fresh.userId)).toHaveLength(10);
    expect(await rig.store.listAccountInvites(alice.body.userId)).toHaveLength(10);
  });
});
