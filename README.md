# Otlob In API

Backend API for **Otlob In**, a multi-stop grocery and local delivery platform for Nabroh & surrounding villages.

## Tech Stack

- **Runtime & Language:** Node.js (see `.nvmrc`: `26.15.1`), TypeScript (`noEmit` + native Node TypeScript execution)
- **Framework:** Express 5, Socket.IO
- **Database & ORM:** PostgreSQL (`pg`), Drizzle ORM & `drizzle-kit`
- **Validation & Docs:** Zod, `@asteasolutions/zod-to-openapi`, `swagger-ui-express`
- **Auth & Security:** `jose` (JWT access/refresh tokens), `bcryptjs`, `helmet`, `cors`, `express-rate-limit`
- **Media, Push & Logging:** `multer`, `sharp` (WebP compression), `firebase-admin` (FCM), `pino` / `pino-http`

## Prerequisites

- **Node.js:** `26.15.1` (matches `.nvmrc`)
- **PostgreSQL:** running instance accessible via `DATABASE_URL`

## Getting Started

1. **Install dependencies:**

   ```bash
   npm install
   ```

2. **Configure environment variables:**

   ```bash
   cp .env.example .env
   ```

   Update `.env` with your PostgreSQL connection string and JWT secrets (at least 32 characters each).

3. **Run database migrations:**

   ```bash
   npm run db:migrate
   ```

4. **Seed initial data (optional):**

   ```bash
   npm run db:seed
   ```

   Seeds initial platform settings, Nabroh & village delivery zones, starter categories, starter master catalog items, and initial admin/shipping company accounts.

5. **Start the development server:**

   ```bash
   npm run dev
   ```

   The server listens on `PORT` (default `4000`).

## Available Scripts

| Script | Command | Description |
| --- | --- | --- |
| `npm run dev` | `node --watch --env-file=.env src/server.ts` | Start server in watch mode |
| `npm start` | `node --env-file=.env src/server.ts` | Start server |
| `npm run typecheck` | `tsc --noEmit` | Run TypeScript type checking |
| `npm run db:generate` | `drizzle-kit generate` | Generate Drizzle SQL migrations from `src/db/schema/index.ts` |
| `npm run db:migrate` | `drizzle-kit migrate` | Apply migrations from `./drizzle` |
| `npm run db:seed` | `node --env-file=.env src/db/seed.ts` | Seed starter database records |
| `npm test` | `NODE_ENV=test UPLOAD_DIR=/tmp/otlob-in-test-uploads node --env-file=.env --test tests/**/*.test.ts` | Run unit and integration tests |

## Environment Variables

Defined and validated in `src/config/env.ts` (see `.env.example`):

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `4000` | HTTP server port |
| `NODE_ENV` | No | `development` | `development`, `test`, or `production` |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string |
| `JWT_ACCESS_SECRET` | Yes | — | Access token signing secret (min 32 chars) |
| `JWT_REFRESH_SECRET` | Yes | — | Refresh token signing secret (min 32 chars) |
| `UPLOAD_DIR` | No | `/tmp/otlob-in-uploads` | Local directory for compressed WebP uploads |
| `OPENFOODFACTS_USER_AGENT` | No | `OtlobIn-API/1.0 (contact@otlobin.eg)` | User-Agent header for Open Food Facts lookups |
| `FIREBASE_PROJECT_ID` | No | `""` | Firebase Admin project ID (FCM) |
| `FIREBASE_CLIENT_EMAIL` | No | `""` | Firebase Admin service account email |
| `FIREBASE_PRIVATE_KEY` | No | `""` | Firebase Admin private key |
| `CORS_ORIGIN` | No | `*` | `*` or comma-separated allowed origins |

## API Endpoints & Docs

- **Health Check:** `GET /health`
- **Swagger / OpenAPI Docs:** `GET /docs`
- **Uploaded Media:** `/uploads` (served from `UPLOAD_DIR`)
- **API v1 Route Groups:**
  - `/api/v1/auth` — Customer OTP auth, staff login, token refresh/logout, FCM device tokens
  - `/api/v1/customer` — Delivery areas, customer addresses, categories, stores, and product search
  - `/api/v1/cart` — Multi-stop cart management (up to 4 stores)
  - `/api/v1/orders` — COD checkout, order tracking, store stop replacement/continue, cancellation, ratings, and issues
  - `/api/v1/store` — Store profile, working hours, staff, sub-categories, barcode/master catalog lookup, products/variants, and stop fulfillment
  - `/api/v1/driver` — Availability, GPS location updates, available/active orders, arrival geofencing, delivery & COD failure handling
  - `/api/v1/admin` — Platform settings, categories, delivery zones/areas, master catalog, stores, drivers, shipping companies, commission claims, issues, and customer moderation

### Realtime (Socket.IO)

Initialized alongside the HTTP server in `src/server.ts` (`src/realtime/socket.ts`). Clients authenticate with a JWT token and join role-appropriate rooms (`user:<id>`, `drivers:available`, `admin:alerts`, `store:<storeId>`), plus `order:subscribe` for `order:<parentOrderId>` updates.

### Background Jobs

`src/server.ts` starts the SLA escalation poller (`src/jobs/sla-escalation.job.ts`) on a 15-second interval.

## Project Structure

```text
├── drizzle/               # Generated Drizzle SQL migrations & meta snapshots
├── src/
│   ├── app.ts             # Express app setup, middleware, docs & route mounting
│   ├── server.ts          # HTTP server, Socket.IO, SLA poller & graceful shutdown
│   ├── config/            # Environment validation & domain constants
│   ├── db/                # Drizzle pool/client, schema modules & seed script
│   ├── docs/              # OpenAPI 3.0.3 spec builder
│   ├── jobs/              # Background SLA escalation poller
│   ├── middlewares/       # Auth, validation, rate limiting, upload & error handling
│   ├── modules/           # Route handlers & Zod schemas (auth, customer, cart, orders, store, driver, admin)
│   ├── realtime/          # Socket.IO authentication & room management
│   ├── services/          # Business logic (pricing, checkout, lifecycle, tokens, FCM, Open Food Facts, images)
│   └── utils/             # Error helpers, order code & validation utilities
├── tests/
│   ├── integration/       # End-to-end API integration tests
│   └── unit/              # Service unit tests
├── drizzle.config.ts
├── package.json
└── tsconfig.json
```
