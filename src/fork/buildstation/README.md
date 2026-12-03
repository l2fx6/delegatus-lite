# BuildStation (optional fork module)

Browser → Delegatus server → BuildStation. The browser never calls BuildStation
(its CORS preflight answers no `Access-Control-Allow-*` headers, so a browser
call fails). The API key stays in the browser (`localStorage`,
`fork-buildstation-api-key`) and goes to the Delegatus server in the
`X-BuildStation-Key` header with each request; the server forwards it as
`X-API-Key` and keeps nothing: no file, no cache, no log line.

- `client.ts` calls `/api/fork/buildstation/…` only, with the key header. It
  also holds the key's storage helpers and `verifyApiKey`.
- `server/` is the server side: `handler.ts` (routes), `upstream.ts` (one call
  with a timeout, no redirects, four outcomes; every text it returns has the
  key cut out) and `allowlist.ts` (the only BuildStation paths and query
  parameters the proxy forwards).
- `src/app/api/fork/buildstation/[...path]/route.ts` is the one mount. It hands
  the request to `server/handler.ts`; every route passes `keysOwnerGate`.

| Route | Answer |
| --- | --- |
| `GET verify` | `{ state: "valid" \| "rejected" \| "unreachable" }` for the key in the header |
| `GET\|POST proxy/<allowlisted path>` | BuildStation's JSON; errors carry `code`: `not_configured` (409, no key header), `rejected` (424), `unreachable` (502), `upstream` (its 4xx) |

States: 2xx is valid; 401/403 is rejected; a network error, a timeout, a
redirect, a 5xx or another non-2xx says nothing about the key and is
unreachable. The settings row saves a key only after `verify` says valid, and
shows a separate message for rejected, unreachable and "the Delegatus server
could not be asked".

Remove the feature: delete this folder and `src/app/api/fork/buildstation/`,
and remove the lazy import of `bootstrap` in `HeaderMenu.tsx` and the
`fork.buildstation.*` strings.
