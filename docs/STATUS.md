# Project status against the 7 modules

Last reviewed 2026-11-21 across `lady` (API), `lady_frontend` (web) and `cleaner_app` (Flutter).
Based on code review; launch configuration is in [LAUNCH.md](LAUNCH.md).

| Module | Status | Notes |
|---|---|---|
| 1. Public website and localisation | Done | NL/EN routes with hreflang, sitemap, `llms.txt`, JSON-LD, B2B landing page, Dutch postcode and address lookup. |
| 2. Booking engine and pricing | Mostly done | Booking wizard, add-ons, coupons, gift cards, frequency discounts, waiting list, Stripe checkout (iDEAL, Bancontact, SEPA through Stripe settings). |
| 3. Customer portal | Done | Timeline, chat, quality checklist, cleaner preference, invoices, referrals (default give €20 / get €20). |
| 4. Cleaner app | Done | Flutter app built and working: jobs, GPS check-in, checklists, before/after photos, earnings, leave, offline queue, background location, NL/EN. Not yet in the stores. |
| 5. Operations command centre | Done | Live map, calendar, match scoring, travel fee, complaint tickets with SLA, "Plan the day". |
| 6. B2B enterprise portal | Done | Multi-location accounts, branch-manager logins, quality report (JSON/PDF), monthly invoices, credit notes, UBL, invoice email. |
| 7. Intelligence and automation | Done in code | Email, SMS and WhatsApp (SMS fallback), AI assistant, day planner, Insights. Needs keys and accounts (see LAUNCH.md). |

## Open items

Features
- **Smart add-on marketplace:** add-ons are plain per-service options; there is no recommendation or upsell logic yet.
- **Payment gateways:** Stripe only. Confirm with the client whether a second provider is expected.
- **Route optimisation:** the day planner chooses which cleaner takes each unassigned job and minimises driving. It does not reorder a day's stops, because customer times are fixed.

Launch
- Stripe webhook and an iDEAL test payment; WhatsApp templates approved; `ANTHROPIC_API_KEY`, Google Distance Matrix key and SendGrid/SMTP set.
- Terms and Privacy `effectiveDate` still holds the placeholder text.
- Confirm the final logo is in place (LAUNCH.md and the frontend README disagreed at last review).
- Cleaner app: Firebase push config, icons and splash, store release.
- One full staging walk-through (LAUNCH.md section 6). No end-to-end test suite exists; there are unit tests only.
