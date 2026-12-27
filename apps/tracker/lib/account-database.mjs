// Which database the account server writes to, and how it is reached.
//
// `DATABASE_URL` is the name every tool looks for — the migration runner, CI,
// the hosting provider's own panel. `ACCOUNT_DATABASE_URL` names the database
// the account server itself uses when that is not the one `DATABASE_URL`
// points at, and wins when it is set. (On 2026-12-27 the account database
// moved from Neon, whose free plan stops a project after 100 compute-hours a
// month, to the owner's own machine; the old name kept pointing at Neon while
// the move was made, so that nothing had to be read back from a secret.)
//
// `ACCOUNT_DATABASE_CA_B64` is a certificate in base64 that the server must
// present. With it the connection is checked against that certificate — the
// owner's own, signed by nobody — and against the name in the address, so
// nothing between the account server and its database can read or change
// what passes.
//
// Two things are refused rather than left to a setting nobody reads:
//
//   - A pinned certificate next to an address that carries TLS parameters of
//     its own (`sslmode`, `sslrootcert`, ...). node-postgres lets those
//     REPLACE the certificate given here without a word — `sslmode=no-verify`
//     would drop the check and connect all the same.
//   - On the hosting platform (`VERCEL_ENV` is set), a database on another
//     machine and no certificate. It would be reached without checking who
//     answers — and it is also what a deployment does whose
//     `ACCOUNT_DATABASE_URL` went missing: it would quietly fall back to the
//     old database under `DATABASE_URL`, and serve and write stale data. A
//     failed build is the better outcome. A database on this machine — a
//     local run, CI — needs no certificate.
//
// In production without any database named, this throws as well: the server
// would otherwise run on its in-memory store and forget everything.

/** The address as a URL, or null when it is written another way (libpq's `key=value`). */
function addressOf(url) {
  if (!/^(?:postgres|postgresql):\/\/./i.test(url)) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function onThisMachine(address) {
  if (!address) return false;
  // node-postgres connects to a `host` parameter in the address, not to the
  // URL's own machine — so an address with one is not known to be here.
  if (address.searchParams.has("host")) return false;
  const host = address.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Settings for node-postgres for the account database, or null when none is named. */
export function accountDatabaseClientOptions(env = process.env) {
  const named = env.ACCOUNT_DATABASE_URL ? "ACCOUNT_DATABASE_URL" : "DATABASE_URL";
  const url = env.ACCOUNT_DATABASE_URL || env.DATABASE_URL || null;
  if (!url) {
    if (env.VERCEL_ENV === "production") {
      throw new Error("no account database is named in production: set ACCOUNT_DATABASE_URL");
    }
    return null;
  }

  if (env.ACCOUNT_DATABASE_CA_B64) {
    const ca = Buffer.from(env.ACCOUNT_DATABASE_CA_B64, "base64").toString("utf8");
    if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
      throw new Error("ACCOUNT_DATABASE_CA_B64 does not hold a certificate");
    }
    const address = addressOf(url);
    if (!address) {
      throw new Error(`${named} is not a URL, so its TLS parameters cannot be checked against ACCOUNT_DATABASE_CA_B64`);
    }
    const own = [...address.searchParams.keys()].filter(
      (key) => key.toLowerCase().startsWith("ssl") || key.toLowerCase() === "uselibpqcompat",
    );
    if (own.length > 0) {
      throw new Error(
        `${named} carries ${own.join(", ")}: with a certificate pinned, the address must leave TLS to ACCOUNT_DATABASE_CA_B64 ` +
          "(node-postgres lets those replace the certificate without a word)",
      );
    }
    return { connectionString: url, ssl: { ca, rejectUnauthorized: true } };
  }

  if (env.VERCEL_ENV && !onThisMachine(addressOf(url))) {
    throw new Error(
      `${named} names a database on another machine and ACCOUNT_DATABASE_CA_B64 is not set: ` +
        "on the hosting platform the account database is reached only against a pinned certificate",
    );
  }
  return { connectionString: url };
}
