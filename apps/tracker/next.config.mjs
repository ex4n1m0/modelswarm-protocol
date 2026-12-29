// The browser client (/remote) derives the account's room key from the
// owner's password and keeps the chat identity's seed in this browser's
// storage, so that one page gets a Content-Security-Policy of its own: this
// site's scripts, styles and connections only, nothing third-party, nothing
// framed.
//
// The LANDING carried the same policy while its sign-in box (ADR-049,
// 2026-12-27) moved the page to /remote without leaving the document, so
// the client's first moments ran in the landing's document. Since ADR-054
// (2026-12-30) the landing is one column of words and three plain anchors —
// no script of its own, no box, no same-document move — so it carries no
// policy again, and every way into /remote is a fresh document load under
// /remote's own header. Every other route is answered as before.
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
//                                     on this origin.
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

export default nextConfig;
