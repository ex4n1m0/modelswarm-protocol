// The browser client (/remote) derives the account's room key from the
// owner's password and keeps the chat identity's seed in this browser's
// storage, so that one page gets a Content-Security-Policy of its own: this
// site's scripts, styles and connections only, nothing third-party, nothing
// framed.
//
// The LANDING (/) carries the same policy since the landing's sign-in box
// (ADR-049, 2026-12-27). The box moves the page to /remote without leaving
// the document, so the client's first moments run in the landing's document
// — and a policy that is a header of /remote alone would not be there. In
// particular /remote says it may never be framed, and until that box every
// way into /remote was a fresh document load, so that always held; through
// a framed landing it would not have. Every other route is answered exactly
// as before.
//
//   script-src   'self' 'unsafe-inline' 'wasm-unsafe-eval'
//                                     — Next's own hydration is an inline
//                                     script; without a nonce, which only
//                                     middleware can set per request, that
//                                     needs 'unsafe-inline'. The page itself
//                                     has no inline script. And the account
//                                     key is made with hash-wasm, a
//                                     WebAssembly module: a browser refuses
//                                     to compile one unless the policy names
//                                     'wasm-unsafe-eval' (found by opening
//                                     the page in a real browser on
//                                     2026-12-27: the sign-in said "the
//                                     room's key could not be made"). That
//                                     source allows WebAssembly and still no
//                                     JavaScript evaluation.
//   style-src    'self'               — the page writes no inline style: all
//                                     of it is in its stylesheet.
//   connect-src  'self'               — the account's APIs and the hub's, all
//                                     on this origin. The LANDING loosens
//                                     this ONE directive for ONE origin:
//                                     the World Bank's open data API, read
//                                     by the world population counter
//                                     (2026-12-30). Nothing else third-party
//                                     joins, and /remote keeps 'self' alone:
//                                     the browser client must never be
//                                     loosened for the landing's sake.
//
// (A development server injects its styles as <style> elements and talks to
// itself over a websocket for reloads, so /remote looks unstyled there and
// does not hot-reload; a production build is what this is for.)

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: "/remote",
        headers: [{ key: "Content-Security-Policy", value: REMOTE_CSP }],
      },
      {
        source: "/remote/:path*",
        headers: [{ key: "Content-Security-Policy", value: REMOTE_CSP }],
      },
      // The landing: the same policy, for the reason above, plus the World
      // Bank's API in connect-src alone. `/` alone — the landing has no
      // pages under it.
      {
        source: "/",
        headers: [{ key: "Content-Security-Policy", value: LANDING_CSP }],
      },
    ];
  },
};

const REMOTE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// The landing's policy: REMOTE_CSP with the one loosening above, written as
// a replace of the one directive so the two texts can never drift apart.
const LANDING_CSP = REMOTE_CSP.replace(
  "connect-src 'self'",
  "connect-src 'self' https://api.worldbank.org",
);

export default nextConfig;
