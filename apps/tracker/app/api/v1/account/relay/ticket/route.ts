// POST /api/v1/account/relay/ticket — a signed-in account machine asks for a
// short-lived ticket to CONNECT to the owner's relay service (the standalone
// Node service behind Caddy; Deeparzak DZT1 format, 144 bytes — see
// lib/relay-connect-ticket.ts for the frame layout and its relationship to
// the unrelated ADR-038 heartbeat admission ticket).
//
// Auth is exactly the other machine routes' stack (guardPeerRequest: the MSP1
// signed envelope + the x-msp-session from auth/device/complete, the frozen
// 64 KiB body cap, the per-installation peer rate bucket). The body is {}
// exactly — a strict schema rejects anything else as invalid_body, and the
// content-type gate (every new account POST route) keeps cross-site form
// POSTs unreachable. The signing machine must be ACTIVE-bound to an account;
// unbound/revoked answer the same 404 unknown_machine as the heartbeat and
// the agent proxies (no existence oracle).
//
// The account id is resolved from the authenticated identity, never from the
// request: envelope-verified installationId -> store.getActiveAccountForInstallation
// -> the active account_machines row's user_id (the account row's identifier
// exactly as the database stores it; it enters the ticket only as a truncated
// SHA-256 digest). The ticket's publicKey is the installation's REGISTERED
// key — the same one the envelope just verified against — read back from the
// store, never from any request field.
//
// Fail closed on a misconfigured server (503 {"error":"relay-not-configured"},
// the plain shape of the guardHubStore 503 — a deployment condition outside
// the frozen msp-v1 error taxonomy): RELAY_TICKET_PRIVATE_KEY or RELAY_URL
// missing/malformed means the route issues NOTHING and nothing else breaks —
// the route can be deployed before the key is set. The private half of the
// signing key lives only in this server's environment; the relay holds the
// public half and re-verifies every ticket it receives.

import { z } from "zod";
import { bs58Decode } from "@/lib/crypto";
import { jsonErrorFor, jsonOk, logEvent } from "@/lib/errors";
import { guardPeerRequest, requireJsonContentType } from "@/lib/guard";
import { issueTicket, relayTicketConfigFromEnv } from "@/lib/relay-connect-ticket";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The empty body, strictly: {} and nothing else. Defined here rather than in
// lib/schemas.ts to keep this surface self-contained (same shape as
// DeviceLogoutSchema).
const RelayTicketBodySchema = z.object({}).strict();

/** The deployment-incomplete answer: plain body, mirroring the hub-store 503. */
function relayNotConfigured(): Response {
  return new Response(JSON.stringify({ error: "relay-not-configured" }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}

export async function POST(req: Request): Promise<Response> {
  const contentType = requireJsonContentType(req);
  if (contentType) return contentType;

  const guarded = await guardPeerRequest(req, RelayTicketBodySchema);
  if (!guarded.ok) return guarded.response;

  // The session proves the MACHINE; the ticket names its ACCOUNT. The active
  // binding is resolved from the envelope-verified installation id.
  const owner = await guarded.ctx.store.getActiveAccountForInstallation(guarded.installationId);
  if (!owner) {
    return jsonErrorFor("unknown_machine", "no active machine with that id");
  }

  // Fail closed on a missing/malformed relay configuration BEFORE minting:
  // 503 relay-not-configured, the reason logged without any value (F3).
  const config = relayTicketConfigFromEnv();
  if (!config.ok) {
    logEvent("warn", { event: "relay_ticket_not_configured", reason: config.reason });
    return relayNotConfigured();
  }

  // The frame carries the installation's registered public key — the same
  // key whose signature the envelope just verified with. Read from the
  // store; a request can never name a key here.
  const installation = await guarded.ctx.store.getInstallation(guarded.installationId);
  if (!installation) {
    // Unreachable after the guard (the envelope verified against this row),
    // answered with the house envelope-verification wording.
    return jsonErrorFor("unauthorized", "installation public key unusable");
  }
  const publicKey = bs58Decode(installation.pubKeyB58);
  if (!publicKey || publicKey.length !== 32) {
    return jsonErrorFor("unauthorized", "installation public key unusable");
  }

  const issued = issueTicket({
    accountId: owner.userId,
    publicKey,
    keyId: config.config.keyId,
    seed: config.config.seed,
    relay: config.config.relay,
    nowMs: guarded.ctx.now(),
  });
  return jsonOk({ ticket: issued.ticketBase64, relay: issued.relay, expiresMs: issued.expiresMs });
}
