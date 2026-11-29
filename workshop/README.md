# B.O.B. workshops

The Cloudflare Worker serves the Building on a Budget registration form and same-origin API. GitHub Pages continues to serve the existing storefront. The seed event is **Agentic Income — Lesson 1: From Problem to Opportunity**, a closed 50-minute workshop with its date, time and Meet link unset.

## Develop and test

Use Node 24. The checks require no provider credentials.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npx wrangler d1 migrations apply DB --local
npm run dev
```

Open `http://localhost:8787/workshop/agentic-income-lesson-1` to see the draft. To exercise registration locally, put disposable synthetic values for `TOKEN_SIGNING_KEY` and `SUPPRESSION_HMAC_KEY` in a gitignored `.dev.vars`. Create a separate published fixture in local D1 with a future start, end equal to start plus 3000 seconds, approved timestamp and a fake conforming Meet URL. The local adapter accepts the in-form fixture Turnstile token and records mock send acceptance in D1. Leave the seeded draft alone. Local mode is only for loopback development.

The tests exercise the Worker handlers with real SQLite constraints and a D1 API shim, a controlled clock and mocked provider endpoints. For runtime validation, apply migrations with Wrangler and submit against local D1. See the [operator runbook](RUNBOOK.md) for the deployment, verification and recovery sequence.

## Files

| Files | Purpose |
|---|---|
| `src/index.ts`, `public/` | Public form, private cookie receipt and calendar, opt-out, branded assets |
| `src/security.ts`, `src/model.ts` | Access and Turnstile verification, token helpers, config gates, schedule validation |
| `src/admin.ts`, `src/google.ts` | Authenticated event management, audited export, optional organizer-only conference setup |
| `src/outbox.ts`, `src/presentation.ts` | Dispatch, quotas, retry and webhook processing, HTML and text mail, ICS |
| `migrations/` | D1 model, atomic registration and lifecycle triggers, closed initial event |
| `wrangler.jsonc`, `test/`, `.github/workflows/workshop.yml` | Isolated environment configuration, mock tests and CI |

The browser requires JavaScript for Turnstile and to read the unsubscribe token from the URL fragment. The fragment stays out of HTTP requests until the participant confirms by POST. The receipt uses a one-hour Secure, HttpOnly cookie. The confirmation attachment provides calendar access without a third-party calendar URL containing a private meeting link.
