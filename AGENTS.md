# AGENTS.md

Two independent npm apps in one folder (`client/`, `server/`); there is no root `package.json` or workspace. Run commands from each app's directory.

## Commands

- Client (Next.js 16.5, React 19, TS, Tailwind v4): `cd client` then `npm run dev` (port 3000), `npm run build`, `npm run lint`. No typecheck script — use `npx tsc --noEmit`.
- Server (Express 5, ESM JavaScript, MongoDB driver): `cd server` then `npm run dev` (nodemon) or `npm start` (port 8000).
- No tests, formatter config, CI, or migrations. `server`'s `npm test` is a stub that exits 1.
- Git: the repo root is not a git repo. `client/` is its own repo (initial commit plus uncommitted work); `server/` is outside git. Run git commands from `client/`.

## Runtime and environment

- Both apps require a `.env` in their own directory; these hold live credentials, so never print or commit their values.
- Client env: `MONGO_URI`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_BETTER_AUTH_URL`.
- Server env: `MONGO_URI`, `PORT`, `CLIENT_URL`; the server exits on boot if `MONGO_URI` is missing. `JWT_SECRET` in `server/.env` is no longer used.
- Express verifies Bearer tokens against `${CLIENT_URL}/api/auth/jwks`, so the Next app (with the Better Auth `jwt()` plugin) must be running for protected API calls to verify.
- Both apps use the fixed MongoDB database `studiospace` (collections `studios`, `bookings`, `wishlists`). The server seeds 8 studios and one demo booking only when `studios` is empty.

## Deployment env

- Client on Vercel: `NEXT_PUBLIC_API_URL` = deployed server URL, `NEXT_PUBLIC_BETTER_AUTH_URL` and `BETTER_AUTH_URL` = deployed client URL (e.g. `https://app.vercel.app`), plus `MONGO_URI`, `BETTER_AUTH_SECRET`, Google OAuth keys.
- Server host: `CLIENT_URL` = deployed client URL, `SERVER_PUBLIC_URL` = deployed server URL (used for `/uploads` URLs), plus `MONGO_URI` and `PORT`.
- `server/index.js` calls `app.listen()` on boot, so the server needs a long-running host (Render/Railway); deploying it to Vercel as-is would require a serverless entrypoint.

## Auth flow (non-obvious)

- Better Auth runs in the Next app (`client/src/lib/auth.ts`, handler at `/api/auth/[...all]`) with the MongoDB adapter, email/password + Google, the `jwt()` plugin, and `session.cookieCache` using `strategy: "jwt"` (30 days). The client (`src/lib/auth-client.ts`) uses `jwtClient()`. Express does not read Better Auth sessions.
- Better Auth's built-in `GET /api/auth/token` returns `{ token }` and `GET /api/auth/jwks` returns the public keys (stored in the `jwks` collection). Don't re-add a custom `app/api/auth/token` route — it would shadow the catch-all handler.
- `apiFetch` and uploads call `authClient.token()` and send `Authorization: Bearer <token>` to Express. `verifyJWT` in `server/index.js` verifies it with `createRemoteJWKSet` against `${CLIENT_URL}/api/auth/jwks` and sets `req.user` from the token claims (`sub`, `email`, `name`, `image`).
- Protected pages wrap content in `PrivateRoute` (redirects to `/login?callbackUrl=...`). Server-side, `src/proxy.ts` (Next.js 16's renamed middleware) also redirects unauthenticated requests to `/login` for `/dashboard`, `/add-studio`, `/my-listings`, `/my-bookings`, `/wishlist`, `/studios/edit/:path*`, and `/protected`.

## Client structure

- `src/app` — App Router routes; `src/components` — feature components; `src/components/ui` — generated shadcn (base-nova) primitives; alias `@/*` → `src/*`.
- Canonical helpers live in `src/lib`; `src/app/lib/*` files are only re-export shims.
- All CRUD data fetching is client-side via `apiFetch` in `src/lib/api.ts` (`NEXT_PUBLIC_API_URL`, default `http://localhost:8000`). Next route handlers exist only for auth; don't add proxy routes for CRUD.
- Auth pages are duplicated: `/login`, `/register` and `/(auth)/signin`, `/(auth)/signup` render the same forms. Update both sets.
- Domain types plus category/amenity lists are in `src/types/studio.ts`; categories are fixed strings, so keep seed data and forms consistent.

## Next.js 16 specifics

- `client/AGENTS.md` is auto-written by `next dev`; don't delete its blocks. Read `client/node_modules/next/dist/docs/` before using unfamiliar Next APIs.
- `next.config.ts` enables `cacheComponents`, `partialPrefetching`, `reactCompiler`, a Turbopack CSS loader rule, and unoptimized images.
- With Cache Components: don't add `runtime` route-segment exports; dynamic reads (`useSearchParams`, etc.) must sit under `<Suspense>` (existing pages do this); `params`/`searchParams` are Promises in server components (current pages are client components using `useParams`/`useSearchParams`).

## Server API notes

- `server/index.js` contains the entire API. `POST /api/upload` requires JWT, takes base64 JSON (8MB decoded limit; 15MB body limit), and saves into `server/uploads/` served at `/uploads` unless `POSTIMAGE_API_KEY` is configured.
- Booking rules: `date` is `YYYY-MM-DD`, times are `HH:MM`. Overlap/double-booking checks only consider `Confirmed` bookings. Renters may only cancel their own `Pending` bookings; hosts may confirm/complete/cancel. `totalAmount = hours × hourlyRate + securityDeposit`.
- Studio writes verify `ownerEmail === req.user.email`; `/api/my-listings` and `/api/host-bookings` are owner-scoped.
