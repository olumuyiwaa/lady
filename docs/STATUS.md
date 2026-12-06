# Project status against the 7 modules

Last reviewed 2026-11-27 across `lady` (API), `lady_frontend` (web) and `cleaner_app` (Flutter).
Based on code review; launch configuration is in [LAUNCH.md](LAUNCH.md).

| Module | Status | Notes |
|---|---|---|
| 1. Public website and localisation | Done | NL/EN routes with hreflang, sitemap, `llms.txt`, JSON-LD, B2B landing page, Dutch postcode and address lookup. |
| 2. Booking engine and pricing | Mostly done | Booking wizard, add-on marketplace (descriptions, pinned and hidden extras, "customers also add" suggestions), coupons, gift cards, frequency discounts, waiting list, Stripe checkout (iDEAL, Bancontact, SEPA through Stripe settings). |
| 3. Customer portal | Done | Timeline, chat, quality checklist, cleaner preference, invoices, referrals (default give €20 / get €20). |
| 4. Cleaner app | Done | Flutter app built and working: jobs, GPS check-in, checklists, before/after photos, earnings, leave, offline queue, background location, NL/EN. Not yet in the stores. |
| 5. Operations command centre | Done | Live map, calendar, match scoring, travel fee, complaint tickets with SLA, "Plan the day". |
| 6. B2B enterprise portal | Done | Multi-location accounts, branch-manager logins, quality report (JSON/PDF), monthly invoices, credit notes, UBL, invoice email. |
| 7. Intelligence and automation | Done in code | Email, SMS and WhatsApp (SMS fallback), AI assistant, day planner, Insights. Needs keys and accounts (see LAUNCH.md). |

## Fixed 2026-11-27

- Approving or cancelling leave clears cached slot lists at once.
- A credit note on a paid single-visit invoice can refund through Stripe (`refund: true`).
- LAUNCH.md lists the two `payment_intent` webhook events that "charge after the clean" needs.

## Open items

Features
- **Payment gateways:** Stripe only. Confirm with the client whether a second provider is expected.
- **Add-on suggestions are statistical.** They come from the business's last 180 days of bookings of the same service (counts only, no personal data) and need about 10 bookings before a percentage is shown; until then only pinned extras are suggested. Extras can be added to an existing booking before it starts (portal: up to 3h before the start; dashboard: any time before the job starts). The price and end time grow, and the extra amount is collected after the clean like the rest.
- **Charging after the clean (new, untested against live Stripe).** Customers who tick "charge me after the clean" save a card or SEPA mandate; completing the job charges what is still owed, once. Needs `prisma migrate deploy`, the `payment_intent.succeeded` and `payment_intent.payment_failed` webhook events enabled, and a test with a real Stripe test account (a card, an iDEAL-created SEPA mandate, a declined card, 3-D Secure) before launch.
- **Route optimisation.** A day's order is fixed by customer times, so what is optimised is who does which job: the planner builds greedily, then improves by moving and swapping jobs. "Also review jobs that already have a cleaner" lets it hand already-assigned jobs to a closer cleaner (single-cleaner jobs not started and 3 hours or more away, never a customer's preferred cleaner); both cleaners are notified.

Launch
- Stripe webhook and an iDEAL test payment; WhatsApp templates approved; `ANTHROPIC_API_KEY`, Google Routes API key and Resend/SendGrid/SMTP set.
- Legal pages now show a real "last updated" date (`lady_frontend/src/lib/legalDates.ts`); the Terms and Privacy text itself still needs a check against how the business works, and is English only.
- Cleaner app: Firebase push config, icons and splash, store release.
- One full staging walk-through (LAUNCH.md section 6). `scripts/stripeTestRun.js` checks webhook events, payment methods and off-session card outcomes; `.github/workflows/e2e.yml` boots the API on Postgres and runs the smoke script (first CI run not yet seen).
