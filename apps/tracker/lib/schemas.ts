// Strict zod schemas for every hub request body (msp-v1 §3 + Phase B
// endpoints from DESIGN.md). `.strict()` everywhere: unknown keys — including
// inference-shaped fields like `messages`/`prompt`/`input` — are rejected
// with invalid_body (acceptance F4; ADR-001 content-blindness).
//
// Manifest schema mirrors catalog/schema-v2.json. One deliberate deviation,
// documented in the Phase B handoff: `runtime.name` is validated as a bounded
// identifier pattern instead of the schema's const value, so the tracker
// source never embeds the runtime's name (acceptance H2: no inference-runtime
// references in apps/tracker). The strict const is enforced by the CI
// golden-vector gate (scripts/validate-vectors.mjs via catalog/schema-v2.json).

import { z } from "zod";
import { AGENT_MAX_TOOLS, AGENT_SEARCH_MAX_RESULTS } from "@/lib/constants";

const Hex32 = z.string().regex(/^[0-9a-f]{64}$/, "64 lowercase hex chars");
const ProfileId = z.string().regex(/^msp1:[0-9a-f]{64}$/, "msp1:<64 hex>");
/** Base58 id shape (msp-v1 §2.1) — exported so dynamic-segment routes can
 *  validate path params against the SAME pattern without a body schema. */
export const BASE58_ID_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{8,64}$/;
const Base58Id = z.string().regex(BASE58_ID_PATTERN, "base58 id");
/** An app version as the apps name theirs: two to four numbers ("0.17.1").
 *  The version a heartbeat names, and the one an update order shows
 *  (migration 0017) — matched, never parsed. Defined up here: the machine
 *  heartbeat's schema below reads it where it is built. */
export const AppVersionString = z.string().regex(/^\d{1,5}(\.\d{1,5}){1,3}$/, "a version like 0.17.1");
const Multiaddr = z
  .string()
  .min(1)
  .max(256)
  .regex(/^\/(ip4|ip6|dns)[A-Za-z0-9._:/-]*$/i, "multiaddr must start with /ip4, /ip6, or /dns");

export const DeviceStartSchema = z
  .object({
    installationId: Base58Id,
    pubKey: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{43,64}$/, "base58 ed25519 public key"),
  })
  .strict();

export const DeviceCompleteSchema = z
  .object({
    deviceCode: z.string().min(16).max(128),
  })
  .strict();

/** POST /auth/device/claim-confirm — the device-side answer to a pending
 *  account claim (ADR-013 P2 gate (a)). Same deviceCode channel as
 *  complete; accept=false denies the claiming account and frees the code. */
export const DeviceClaimConfirmSchema = z
  .object({
    deviceCode: z.string().min(16).max(128),
    accept: z.boolean(),
  })
  .strict();

export const DeviceApproveSchema = z
  .object({
    // Format of randomUserCode(): 8 chars, no separators, ambiguous glyphs removed.
    userCode: z.string().regex(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/, "user pairing code (8 characters, e.g. AB2CDEFG)"),
  })
  .strict();

export const PeerRegisterSchema = z
  .object({
    peerId: Base58Id,
    addresses: z.array(Multiaddr).min(1).max(16),
    profiles: z.array(ProfileId).min(1).max(16),
    maxSlots: z.number().int().min(1).max(8),
    runtime: z
      .object({
        name: z.string().min(1).max(64),
        build: z.string().min(1).max(64),
      })
      .strict(),
  })
  .strict();

export const HeartbeatSchema = z
  .object({
    leaseId: z.string().regex(/^[0-9a-f]{32}$/, "128-bit hex lease id"),
    activeProfiles: z.array(ProfileId).min(0).max(16),
    freeSlots: z.number().int().min(0).max(8),
    queueMs: z.number().int().min(0).max(3_600_000),
    draining: z.boolean(),
  })
  .strict();

export const LeaseIdSchema = z
  .object({
    leaseId: z.string().regex(/^[0-9a-f]{32}$/, "128-bit hex lease id"),
  })
  .strict();

export const ChallengeStartSchema = z
  .object({
    leaseId: z.string().regex(/^[0-9a-f]{32}$/),
    profileId: ProfileId,
  })
  .strict();

export const ChallengeCompleteSchema = z
  .object({
    leaseId: z.string().regex(/^[0-9a-f]{32}$/),
    profileId: ProfileId,
    challengeId: z.string().regex(/^[0-9a-f]{32}$/),
    timings: z
      .object({
        firstTokenMs: z.number().int().min(0).max(3_600_000),
        totalMs: z.number().int().min(0).max(3_600_000),
      })
      .strict(),
  })
  .strict();

/** POST /peers/lease — consolidated eligibility-lease issuance (ADR-012). */
export const PeerLeaseSchema = z
  .object({
    leaseId: z.string().regex(/^[0-9a-f]{32}$/),
    profileId: ProfileId,
  })
  .strict();

export const RendezvousOfferSchema = z
  .object({
    toPeerId: Base58Id,
    offer: z.string().min(1).max(4096),
  })
  .strict();

export const RendezvousAnswerSchema = z
  .object({
    toPeerId: Base58Id,
    answer: z.string().min(1).max(4096),
  })
  .strict();

export const JobResultSchema = z
  .object({
    receiptDigest: z.string().regex(/^[0-9a-f]{64}$/, "sha256 hex digest"),
    outcome: z.enum(["stop", "length", "cancelled", "error"]),
    // ADR-030 Phase B1 (additive, optional): the full counter-signed
    // ReceiptV2. When present, intake validates it (digest preimage +
    // both signatures against ENROLLED keys) and grants accounting —
    // absent = exactly the v1 digest-row behavior.
    receipt: z
      .object({
        request_id: z.string(),
        profile_id: z.string(),
        // ADR-045 S-5 (rev 2, 2026-10-20): intake-side frozen-vocabulary
        // validation — exactly the five preset enum values plus the honest
        // `unspecified` literal carried on unnegotiated paths
        // (msp-cooperative-v1 §4/§6). Trust/accounting intake REJECTS
        // out-of-vocabulary values (fail-closed, never relabeled); the
        // digest mirror in lib/receipt-v2.ts deliberately keeps
        // `preset: string` — the enum belongs to intake only.
        preset: z.enum(["fast", "balanced", "deep", "verified", "maximum", "unspecified"]),
        mode_id: z.string(),
        cohort_digest: z.string(),
        // Peer entries strict too: they sit inside the digest preimage, so
        // an unknown key here must fail schema rather than be stripped
        // before the digest check (same ADR-045 T/R B2 trap, nested level).
        peers: z.array(
          z
            .object({
              peer_id: z.string(),
              installation_id: z.string(),
              role: z.string(),
            })
            .strict(),
        ),
        started_at: z.string(),
        ended_at: z.string(),
        outcome: z.string(),
        accepted_tokens: z.number().int().nonnegative(),
        verified_tokens: z.number().int().nonnegative(),
        endpoint_seconds: z.number().int().nonnegative(),
        usage_digest: z.string(),
        budgets: z.record(z.string(), z.unknown()),
        server_signature: z.string(),
        requester_signature: z.string(),
      })
      // ADR-045 T/R B2 (zod-strip digest trap): the inner receipt object is
      // strict so unknown keys are rejected at the schema layer with
      // invalid_body instead of being silently stripped before the digest
      // check. Verified against the full Rust ReceiptV2 wire struct
      // (modelswarm-eligibility receipt_v2.rs): 16 fields, exact match, no
      // conditional serialization — legitimate traffic carries no key this
      // schema would reject.
      .strict()
      .optional(),
  })
  .strict();

/** Phase B metadata-only endpoints. */
export const SessionAuthorizeSchema = z
  .object({
    peer_ids: z.array(Base58Id).min(1).max(16),
    profile_id: ProfileId,
    mode: z.string().regex(/^[a-z][a-z0-9_]{0,23}$/),
  })
  .strict();

export const AuditSchema = z
  .object({
    peer_ids: z.array(Base58Id).min(1).max(1000),
  })
  .strict();

// -- catalog admin -----------------------------------------------------------

const LocalManifestSchema = z
  .object({
    schema_version: z.literal(2),
    hf_repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    hf_revision: z.string().regex(/^[0-9a-f]{40}$/),
    artifact_hashes: z
      .array(
        z
          .object({
            path: z.string().regex(/^[A-Za-z0-9._/-]+$/).max(200),
            sha256: Hex32,
          })
          .strict(),
      )
      .min(1)
      .max(64),
    tokenizer_hash: Hex32,
    chat_template_hash: Hex32,
    architecture_hash: Hex32,
    quantization: z
      .object({
        method: z.string().regex(/^[A-Za-z0-9_]+$/).max(24),
        bits: z.number().int().min(1).max(8),
      })
      .strict(),
    runtime: z
      .object({
        // Pattern rather than the schema-v2 const: see file header + H2.
        name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/),
        version: z.string().min(1).max(40),
        build_hash: Hex32,
      })
      .strict(),
    decoding_abi_version: z.number().int().min(1).max(255),
    speculative_capabilities: z
      .array(z.enum(["proposal_tokens", "logprobs", "batch_verify", "tree_attention"]))
      .max(8),
  })
  .strict();

// ADR-040 cloud family: a cloud profile pins provider + the provider's
// exact model id + context policy — no artifact exists to hash, the
// provider pins ARE the exactness. Field names feed the SAME canonical
// profile-id derivation as local manifests (both sides canonicalize).
const CloudManifestSchema = z
  .object({
    schema_version: z.literal(2),
    family: z.literal("cloud"),
    provider: z.enum(["deepseek", "openrouter"]),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/),
    context_tokens: z.number().int().min(1024).max(2_000_000),
    max_output_tokens: z.number().int().min(1).max(1_000_000),
    // The pinned request wire (the runtime analogue for cloud profiles).
    wire: z.literal("openai-chat-v1"),
  })
  .strict();

export const ManifestSchema = z.union([LocalManifestSchema, CloudManifestSchema]);

export const CandidateSchema = z
  .object({
    manifest: ManifestSchema,
    display_name: z.string().min(1).max(80),
    status: z.enum(["candidate", "deprecated"]).optional(),
    provenance: z
      .object({
        resolvedBy: z.string().max(80).optional(),
        resolvedAt: z.string().datetime({ offset: true }).optional(),
        reviewedBy: z.string().max(80).optional(),
        licenseEvidenceUrl: z.string().url().max(300).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const PromoteSchema = z
  .object({
    profileId: ProfileId,
  })
  .strict();

// -- community model requests (ADR-023) --------------------------------------
// Exactly what a resolver run needs and the tracker can verify — every field
// is an artifact pointer filled by the desktop from the public HF Hub API.
// Content-blind by construction: no field can carry prompt/completion data.
export const ModelRequestSchema = z
  .object({
    hf_repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(120),
    hf_revision: z.string().regex(/^[0-9a-f]{40}$/),
    artifact_path: z.string().regex(/^[A-Za-z0-9._/-]+$/).max(200),
    artifact_sha256: Hex32,
    artifact_bytes: z.number().int().min(1).max(200_000_000_000),
    // Resolver re-derives both from the artifact itself; these are display hints.
    quant_method: z.string().regex(/^[A-Za-z0-9_]+$/).max(24),
    quant_bits: z.number().int().min(1).max(8),
    display_name: z.string().min(1).max(80),
    note: z.string().max(280).optional(),
  })
  .strict();

export const ModelRequestResolveSchema = z
  .object({
    id: z.number().int().min(1),
    resolution: z.enum(["promoted", "rejected"]),
  })
  .strict();

// -- website accounts (migration 0008; account layer over device enrollment)

/** Account user name — the account's identifier (migration 0012; the column
 *  used to be an email address, until the owner asked for "user name and
 *  password", 2026-11-29): trimmed + lowercased before validation and
 *  stored that way, so "Alice" and "alice" are one account by construction.
 *  3–32 characters out of letters, digits, `.`, `_`, `-`; the first and the
 *  last character are a letter or a digit. */
const AccountUserName = z
  .string()
  .trim()
  .min(3)
  .max(32)
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/, "user name: 3-32 characters, letters, digits, . _ -");

/** The widest a new account password can be on the wire, in UTF-16 units:
 *  twice the rule's 128 code points (lib/password-policy's
 *  PASSWORD_MAX_LENGTH — a test holds the two together; this file does not
 *  import that module, which would load the password estimator, about
 *  800 KB, into every route that has a schema). */
export const ACCOUNT_PASSWORD_WIRE_MAX_UNITS = 128 * 2;

/** A new account password as it arrives on the wire (sign-up, the admin
 *  reset). ONLY an upper bound: the rule itself (lib/password-policy) is
 *  applied by the routes, where the user name is known too and the rule's
 *  sentence can be the error message — parseJsonBody reports an issue
 *  count, never a schema's message. Zod counts UTF-16 units and the rule
 *  counts code points (up to two units each), so this cap is the widest
 *  string the rule may accept: nothing the rule accepts is refused here. */
const AccountPasswordInput = z.string().max(ACCOUNT_PASSWORD_WIRE_MAX_UNITS);

export const AccountSignupSchema = z
  .object({
    userName: AccountUserName,
    password: AccountPasswordInput,
    // Optional since ADR-053: a create form with two fields sends none and
    // the account's display name is then its user name (the route does it).
    displayName: z.string().trim().min(1).max(64).optional(),
    // An invitation code (migration 0020, ADR-053): needed after the first
    // open accounts, optional before; taken as typed — the route normalises
    // it (capitals, no dashes).
    inviteCode: z.string().trim().max(64).optional(),
  })
  .strict();

/** POST /api/v1/account/password/change (ADR-053): a signed-in person's
 *  own password change. `currentPassword` is verified like a sign-in (any
 *  candidate reaches verification, so a wrong one is 401, not 400);
 *  `newPassword` is only bounded here — the rule (lib/password-policy) is
 *  applied by the route, where the account's user name is known. */
export const AccountPasswordChangeSchema = z
  .object({
    currentPassword: z.string().min(1).max(ACCOUNT_PASSWORD_WIRE_MAX_UNITS),
    newPassword: AccountPasswordInput,
  })
  .strict();

export const AccountLoginSchema = z
  .object({
    userName: AccountUserName,
    // Login bounds are looser than signup: any candidate password is run
    // through verification so the failure is 401 invalid_credentials, not a
    // 400 that would reveal which side was wrong. The cap is the one a
    // password can be SET with, in the same units: anything that could have
    // been chosen must be able to reach verification (a security review
    // finding, 2026-12-20: the old 128 left an account with characters
    // outside the Basic Multilingual Plane unable to sign in).
    password: z.string().min(1).max(ACCOUNT_PASSWORD_WIRE_MAX_UNITS),
  })
  .strict();

/** POST /auth/device/login (ADR-046) — the DeepMulti client's sign-in. The
 *  DEVICE signs the envelope (so the binding lands on the key that asked);
 *  the body carries the ACCOUNT's credentials, bounded like AccountLoginSchema
 *  (any candidate password reaches verification — one 401 for both sides). */
export const DeviceLoginSchema = z
  .object({
    userName: AccountUserName,
    password: z.string().min(1).max(ACCOUNT_PASSWORD_WIRE_MAX_UNITS),
    // The client's CONFIRMED answer to a 409 already_bound: move a machine
    // that is active under another account into this one. Absent = refuse.
    move: z.boolean().optional(),
  })
  .strict();

/** POST /auth/device/logout (ADR-046) — an empty body. */
export const DeviceLogoutSchema = z.object({}).strict();

/** POST /account/devices/approve — same pairing-code alphabet as the admin
 *  DeviceApproveSchema above, plus an optional machine label. */
export const AccountDeviceApproveSchema = z
  .object({
    userCode: z.string().regex(
      /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/,
      "user pairing code (8 characters, e.g. AB2CDEFG)",
    ),
    label: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const AccountMachineLabelSchema = z
  .object({
    label: z.string().trim().min(1).max(64),
  })
  .strict();

/** POST /api/v1/account/browser/register — the browser client registers its
 *  chat identity on the signed-in website session (migration 0018). Who it is
 *  in the room — a libp2p Ed25519 peer id with its public key, both as the
 *  hub's records carry them — what it is called, the room it registers for,
 *  and its own proof that it holds the identity's key: an Ed25519 signature
 *  (URL-safe base64) over "DeepMulti-browser-own-v1|<peerId>|<roomId>|<tsMs>".
 *  The route checks the proof, the key→id binding and the age of tsMs — a
 *  machine's chat proof (0015) it only keeps. The name is one line of at most
 *  32 characters. */
export const AccountBrowserRegisterSchema = z
  .object({
    peerId: z.string().regex(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/, "a libp2p Ed25519 peer id"),
    // Both as the hub's records carry them: URL-safe base64 without padding
    // (lib/hub-crypto.ts b64decode) — of the 36-byte libp2p PublicKey
    // protobuf, and of the 64-byte signature. Exact shapes, so what reaches
    // the columns never exceeds them, and a malformed encoding is told apart
    // from a proof that does not verify. The key→id binding stays the
    // verifier's to judge.
    publicKeyB64: z.string().regex(/^[A-Za-z0-9_-]{48}$/, "a libp2p Ed25519 public key, URL-safe base64"),
    sigB64: z.string().regex(/^[A-Za-z0-9_-]{86}$/, "an Ed25519 signature, URL-safe base64"),
    name: z
      .string()
      .trim()
      .min(1)
      // No control character and no line or paragraph separator: a name is
      // one line, on every display and in the database.
      .refine((name) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name), "a single line")
      // Characters, as the column (varchar(32)) counts them — not UTF-16
      // units, of which a character outside the Basic Multilingual Plane is two.
      .refine((name) => Array.from(name).length <= 32, "at most 32 characters"),
    roomId: z.string().regex(/^[0-9a-f]{32}$/, "32 lowercase hex room id"),
    tsMs: z.number().int().min(0).max(8.64e15),
  })
  .strict();

/** POST /account/machines/{installationId}/heartbeat — the machine liveness
 *  touch plus optional contact info (migration 0011). Identity is still the
 *  signed envelope + session; the timestamp is server-side. signalingDeviceId
 *  is the rd15 mailbox id (16 lowercase hex): PRESENT means set (null clears
 *  it — sharing off; the string maps the machine for in-app connect),
 *  ABSENT keeps the stored one (bare liveness payloads, old clients).
 *  displayName auto-fills the machine's label while unnamed. roomId
 *  (migration 0013) is the machine's room as an id the app derives OFF-LINE
 *  from the room word — the word itself never reaches the tracker — under
 *  the same PRESENT-means-set rule: a present null means the machine left
 *  its room. Named MachineHeartbeatSchema because HeartbeatSchema above is
 *  the frozen peer lease heartbeat (/peers/heartbeat). */
export const MachineHeartbeatSchema = z
  .object({
    signalingDeviceId: z
      .string()
      .regex(/^[0-9a-f]{16}$/, "16 lowercase hex signaling device id")
      .nullable()
      .optional(),
    roomId: z.string().regex(/^[0-9a-f]{32}$/, "32 lowercase hex room id").nullable().optional(),
    // chatPeerId (migration 0015) is the identity of the machine's chat node —
    // the one the other machines of its room talk to its agent through
    // (ADR-019 step 3, in the app repo). Said in EVERY heartbeat while that
    // node is up: a heartbeat that does not say it CLEARS it (not the
    // signaling mapping's rule), so a machine on a build without it stops
    // being talkable at once.
    // Its shape is one libp2p Ed25519 peer id, and it comes with the chat
    // identity's own signature over its installation id — stored, never
    // checked here (the app checks it). Both or neither.
    chatPeerId: z
      .string()
      .regex(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/, "a libp2p Ed25519 peer id")
      .nullable()
      .optional(),
    chatPeerProof: z.string().regex(/^[A-Za-z0-9+/]{86}==$/, "an Ed25519 signature, base64").optional(),
    displayName: z.string().trim().min(1).max(64).optional(),
    // 2026-12-20: the machine's own name for itself. The app on that machine
    // says it in the heartbeats right after its Settings changed the name,
    // and it is SET — over whatever the row holds, a rename made on the
    // website included. Only those heartbeats carry it (the app stops once
    // its list reads the name), so a rename made on the website is not
    // undone by every heartbeat. Absent keeps the stored label, and
    // displayName above still fills an unnamed row.
    label: z.string().trim().min(1).max(64).optional(),
    // 2026-12-22 (app repo ADR-026, migration 0017): the app's version, and
    // the machine's last word on its update order. Only an app that has
    // seen `updateOrders` in the directory sends them, so a tracker from
    // before this change — whose strict schema would refuse the whole
    // heartbeat — never meets them.
    appVersion: AppVersionString.optional(),
    update: z
      .object({
        state: z.enum(["taken", "downloading", "installing", "done", "failed", "current"]),
        // The version it reached, or why it stopped: another machine's
        // text, stored to be SHOWN as text and bounded here.
        note: z.string().trim().min(1).max(200).nullable().optional(),
        // The moment of the order the word is about — the `orderedAt` the
        // directory showed for it, in epoch milliseconds. A word about an
        // order that was made again is not laid on the new one. Absent when
        // the machine does not say (the app that came back after an
        // install knows no order).
        order: z.number().int().min(0).max(8.64e15).nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((body) => (body.chatPeerId ?? null) === null || body.chatPeerProof !== undefined, {
    message: "a chat identity comes with its proof",
    path: ["chatPeerProof"],
  })
  .refine((body) => body.chatPeerProof === undefined || (body.chatPeerId ?? null) !== null, {
    message: "a proof comes with its chat identity",
    path: ["chatPeerId"],
  });

/** POST /api/v1/account/machines/[target]/update — one machine of the
 *  account orders an update for another (migration 0017, app repo ADR-026).
 *  The body carries nothing that is executed: the ordering machine may say
 *  the version it had seen, which is stored to be shown. */
export const MachineUpdateOrderSchema = z
  .object({
    version: AppVersionString.optional(),
  })
  .strict();

/** POST /api/v1/account/machines/[target]/remove — one machine of the
 *  account removes another from the list (release 0.21.0). An empty body,
 *  like the sign-out's: the path names the machine, and nothing else is
 *  said. */
export const MachineRemoveSchema = z.object({}).strict();

/** POST /admin/account/reset-password — ops password recovery (no
 *  self-service reset exists); sets a new hash for a known user name. The
 *  new password meets the account rule (lib/password-policy), which the
 *  route applies. */
export const AdminAccountResetSchema = z
  .object({
    userName: AccountUserName,
    newPassword: AccountPasswordInput,
  })
  .strict();

// -- DeepClaw agent completions proxy (POST /account/agent/completions) ------
// The public app's agent turn: OpenAI-style messages (string content, or an
// array of content parts for vision), optional function-calling tools, and an
// optional output-token bound. The SERVER injects the model id and the paid
// upstream key — the client sends neither, nor a provider url or any other
// inference knob: the top level is .strict(), so model / api_key / url /
// stream / temperature and every other unlisted field are 400 invalid_body.
// Message and tool objects PASS THROUGH unknown keys (the OpenAI wire carries
// fields this schema does not enumerate — tool_calls, tool_call_id, name,
// refusal, ...); only the outer shape and the array lengths are bounded. The
// 4 MiB body cap (AGENT_MAX_BODY_BYTES) is the real ceiling.

const AgentMessageSchema = z
  .object({
    // Bounded string, not an enum: the role vocabulary is the upstream's
    // (system/user/assistant/tool/...), not a frozen MSP one.
    role: z.string().min(1).max(32),
    // null: an assistant turn that only calls tools. Array: vision content
    // parts (text / image_url), forwarded verbatim. Absent: passthrough keys
    // only (e.g. a bare tool_calls turn).
    content: z.union([z.string(), z.array(z.unknown()), z.null()]).optional(),
  })
  .passthrough();

const AgentToolSchema = z
  .object({
    type: z.literal("function"),
    function: z
      .object({
        name: z.string().min(1).max(256),
      })
      .passthrough(),
  })
  .passthrough();

export const AgentCompletionsSchema = z
  .object({
    messages: z.array(AgentMessageSchema).min(1).max(512),
    tools: z.array(AgentToolSchema).max(AGENT_MAX_TOOLS).optional(),
    max_tokens: z.number().int().min(1).max(8192).optional(),
  })
  .strict();

// -- DeepClaw agent web search (POST /account/agent/search) ----------------
// The app's agent asks for a web search: the query text and an optional
// bound on the result count. The SERVER names the provider, the engine and
// the key — the client sends none of them, and not the upstream's raw knobs
// either: the top level is .strict(), so model / url / key / count /
// search_engine and every other unlisted field are 400 invalid_body. The
// query is trimmed and then bounded (500 chars): a blank or whitespace-only
// one is refused.

export const AgentSearchSchema = z
  .object({
    query: z.string().trim().min(1).max(500),
    max_results: z.number().int().min(1).max(AGENT_SEARCH_MAX_RESULTS).optional(),
  })
  .strict();
