// Changing a password (ADR-053): POST /api/v1/account/password/change — the
// current password is verified first, the rule applies to the new one, the
// account's machines and every website session end, the cookie is cleared,
// and the new password signs in where the old one no longer does. Real flag
// handlers with Request objects against MemoryStore via makeRig.

import { beforeEach, describe, expect, it } from "vitest";
import * as signupRoute from "@/app/api/v1/account/signup/route";
import * as loginRoute from "@/app/api/v1/account/login/route";
import * as meRoute from "@/app/api/v1/account/me/route";
import * as invitesRoute from "@/app/api/v1/account/invites/route";
import * as changeRoute from "@/app/api/v1/account/password/change/route";
import { LOGIN_FAILURES_PER_NAME_PER_MINUTE } from "@/lib/constants";
import { makeRig } from "./helpers";

const PASSWORD = "Correct-Horse-Battery-42!";
const NEW_PASSWORD = "Another-Long-Passphrase-77!";
const GUESSABLE = "That password is easy to guess. Use three or four unrelated words, or a long random one.";
const HAS_USER_NAME = "It must not contain your user name.";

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

interface Account {
  userId: string;
  token: string;
  userName: string;
}

async function createAccount(userName: string): Promise<Account> {
  const res = await signupRoute.POST(
    jsonPost("/api/v1/account/signup", { userName, password: PASSWORD }, { "x-forwarded-for": nextIp() }),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { userId: string };
  const token = /msw_session=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  return { userId: body.userId, token, userName };
}

function change(body: unknown, cookie?: string): Request {
  return jsonPost("/api/v1/account/password/change", body, {
    "x-forwarded-for": nextIp(),
    ...(cookie ? { cookie } : {}),
  });
}

describe("POST /api/v1/account/password/change (ADR-053)", () => {
  it("refuses a request with no live session: 401", async () => {
    const res = await changeRoute.POST(change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("a wrong current password is 401 invalid_credentials and changes nothing", async () => {
    const acct = await createAccount("alice");
    const res = await changeRoute.POST(
      change({ currentPassword: "Not-The-Password-123", newPassword: NEW_PASSWORD }, `msw_session=${acct.token}`),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_credentials" } });
    // The session and the old password still stand.
    const me = await meRoute.GET(new Request("http://tracker.local/api/v1/account/me", { headers: { cookie: `msw_session=${acct.token}` } }));
    expect(me.status).toBe(200);
    const login = await loginRoute.POST(jsonPost("/api/v1/account/login", { userName: "alice", password: PASSWORD }, { "x-forwarded-for": nextIp() }));
    expect(login.status).toBe(200);
  });

  it("a new password that breaks the rule is 400 with the rule's sentence; the same password as the current one is refused too", async () => {
    const acct = await createAccount("alice");
    const cookie = `msw_session=${acct.token}`;
    for (const [newPassword, sentence] of [
      ["Password123456", GUESSABLE],
      ["Alice-2024!brand-new", HAS_USER_NAME],
    ] as const) {
      const res = await changeRoute.POST(change({ currentPassword: PASSWORD, newPassword }, cookie));
      expect(res.status, newPassword).toBe(400);
      expect(await res.json()).toEqual({ error: { code: "invalid_body", message: sentence, retryable: false } });
    }
    const same = await changeRoute.POST(change({ currentPassword: PASSWORD, newPassword: PASSWORD }, cookie));
    expect(same.status).toBe(400);
    expect(await same.json()).toMatchObject({ error: { code: "invalid_body", message: "The new password must be different from the current one." } });
    // Nothing changed: the cookie still works and the account is untouched.
    const me = await meRoute.GET(new Request("http://tracker.local/api/v1/account/me", { headers: { cookie } }));
    expect(me.status).toBe(200);
  });

  it("the change: machines ended, every session dead (this one too), cookie cleared, old password refused, new one accepted", async () => {
    const acct = await createAccount("alice");
    const other = await createAccount("bob");
    // One machine bound to alice, one to bob: only alice's goes.
    await rig.store.bindMachineToAccount({ userId: acct.userId, installationId: "alice-machine", label: "Alice PC", now: rig.nowMs });
    await rig.store.bindMachineToAccount({ userId: other.userId, installationId: "bob-machine", label: "Bob PC", now: rig.nowMs });
    // A second browser session of alice — it dies with the first.
    const secondToken = "b".repeat(64);
    await rig.store.createUserSession({ token: secondToken, userId: acct.userId, createdAt: rig.nowMs, expiresAt: rig.nowMs + 86_400_000 });
    // The invites stay as they were.
    const invitesBefore = await rig.store.listAccountInvites(acct.userId);

    const res = await changeRoute.POST(change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, `msw_session=${acct.token}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, devicesEnded: 1 });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^msw_session=;/);
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("HttpOnly");

    // Both of alice's sessions are gone; bob's is not.
    for (const token of [acct.token, secondToken]) {
      const me = await meRoute.GET(new Request("http://tracker.local/api/v1/account/me", { headers: { cookie: `msw_session=${token}` } }));
      expect(me.status).toBe(401);
    }
    const bobMe = await meRoute.GET(new Request("http://tracker.local/api/v1/account/me", { headers: { cookie: `msw_session=${other.token}` } }));
    expect(bobMe.status).toBe(200);

    // Alice's machine binding is revoked; bob's is active.
    expect(await rig.store.getActiveAccountForInstallation("alice-machine")).toBeNull();
    expect((await rig.store.getActiveAccountForInstallation("bob-machine"))?.userId).toBe(other.userId);

    // The old password is refused, the new one signs in.
    const oldLogin = await loginRoute.POST(jsonPost("/api/v1/account/login", { userName: "alice", password: PASSWORD }, { "x-forwarded-for": nextIp() }));
    expect(oldLogin.status).toBe(401);
    const newLogin = await loginRoute.POST(jsonPost("/api/v1/account/login", { userName: "alice", password: NEW_PASSWORD }, { "x-forwarded-for": nextIp() }));
    expect(newLogin.status).toBe(200);
    const newToken = /msw_session=([0-9a-f]+)/.exec(newLogin.headers.get("set-cookie") ?? "")?.[1] ?? "";
    expect(newToken).not.toBe(acct.token);

    // The account's invitations are its own and unchanged by a password change.
    const invRes = await invitesRoute.GET(new Request("http://tracker.local/api/v1/account/invites", { headers: { cookie: `msw_session=${newToken}`, "x-forwarded-for": nextIp() } }));
    expect(invRes.status).toBe(200);
    const after = ((await invRes.json()) as { invites: { code: string; usedAt: number | null }[] }).invites;
    expect(after.map((i) => i.code).sort()).toEqual(invitesBefore.map((i) => i.code).sort());
  });

  it("a run of wrong current passwords is rate-limited per account: the next attempt is refused outright", async () => {
    const acct = await createAccount("alice");
    const cookie = `msw_session=${acct.token}`;
    for (let i = 0; i < LOGIN_FAILURES_PER_NAME_PER_MINUTE; i++) {
      const wrong = await changeRoute.POST(change({ currentPassword: `Wrong-Password-${i}-long`, newPassword: NEW_PASSWORD }, cookie));
      expect(wrong.status).toBe(401);
    }
    // Even with the right current password, the bucket is spent for this minute.
    const blocked = await changeRoute.POST(change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, cookie));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: { code: "rate_limited", retryable: true } });
    // A minute later it goes through.
    rig.advance(61_000);
    const ok = await changeRoute.POST(change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, cookie));
    expect(ok.status).toBe(200);
  });

  it("needs a JSON body: a cross-site text/plain form cannot reach it", async () => {
    const acct = await createAccount("alice");
    const res = await changeRoute.POST(
      new Request("http://tracker.local/api/v1/account/password/change", {
        method: "POST",
        headers: { "content-type": "text/plain", cookie: `msw_session=${acct.token}`, "x-forwarded-for": nextIp() },
        body: JSON.stringify({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_body" } });
  });
});
