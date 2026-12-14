# Launch checklist

Everything the code needs is in; what is left is configuration in other
systems and two content items. Tick them off in order. Run
`node scripts/stagingSmoke.js` after step 5 and again on production after step 9.

## 1. Deploy and migrate

- [ ] Set the environment from `.env.example` (see sections 2-4 for the keys that matter).
- [ ] `npm ci && npx prisma generate && npm run migrate` (the latest migrations add leave, company team members (`20261107120000_company_members`),
      customer language, WhatsApp consent and waitlist language).
- [ ] `OWNER_EMAIL=... OWNER_PASSWORD=... npm run seed` on a fresh database.
- [ ] Email: `RESEND_API_KEY` (verify your sending domain in Resend first) and `EMAIL_FROM` on that domain. SendGrid or SMTP still work as fallbacks.
- [ ] SMS: Twilio (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`). It also covers WhatsApp; without a WhatsApp sender everything goes by SMS.
- [ ] `PUBLIC_API_URL` is the public https URL of this API, no trailing slash.
- [ ] `DEFAULT_CUSTOMER_LANGUAGE=nl`.
- [ ] Scheduled jobs. Pick ONE:
      - **Cheapest:** set `RUN_WORKERS_IN_API=true` on the API and run a single API instance. The jobs run inside the API process, with no extra component.
      - **Separate worker:** add a Worker component (same repo and environment) with the command `npm run workers`. Use this once you run more than one API instance.
      Either way the same jobs run: recurring visits, unpaid deposits and referral rewards (every 5 min), reminders (hourly), retention (daily 03:30), the slot warm-up (daily 02:00, only with `REDIS_URL`) and the notification worker (only with `NOTIFICATION_QUEUE=true`). Never do both at once, or every job runs twice.
      Retention: customers not served for `CUSTOMER_RETENTION_YEARS`, default 7, are anonymised; 0 turns it off. Customers can download or erase their own data in the portal (Privacy); company accounts are erased through the office.
- [ ] Redis (optional): `REDIS_URL` (DigitalOcean gives a `rediss://` URL, paste it exactly). Without it everything still works. With `NOTIFICATION_QUEUE=true` the queue needs the worker above running, otherwise queued emails and SMS are never sent.
- [ ] Twilio: a trial account only texts verified numbers. Upgrade it and enable the Netherlands in Geo Permissions before launch.

## 2. Stripe (payments and iDEAL)

1. Use the live secret key in `STRIPE_SECRET_KEY`.
2. **iDEAL**: Stripe Dashboard → Settings → Payment methods → turn on **iDEAL** (and Bancontact,
   SEPA Direct Debit, cards if wanted). Leave `CHECKOUT_PAYMENT_METHODS` empty so Stripe shows the
   methods the account has enabled; iDEAL then appears automatically for EUR checkouts.
3. **Webhook**: Stripe Dashboard → Developers → Webhooks → add endpoint
   `https://<api host>/api/v1/webhooks/stripe` with these events:
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.expired`, `payment_intent.succeeded`, `payment_intent.payment_failed`
   (the last two settle "charge me after the clean"), `charge.dispute.created`,
   `charge.dispute.closed`, `refund.created`, `refund.updated`.
   Copy the signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRETS`.
4. `STRIPE_SECRET_KEY=sk_test_... API_BASE_URL=... node scripts/stripeTestRun.js` checks the webhook events, the enabled
   payment methods and card success / decline / 3-D Secure for off-session charges.
5. Test mode first: pay a booking with iDEAL's test bank, confirm the booking turns paid and an
   invoice appears. Then repeat once with a real €1 payment on live and refund it.

## 3. WhatsApp (Twilio)

1. Twilio Console → Messaging → WhatsApp senders: register the business number, set
   `TWILIO_WHATSAPP_FROM`.
2. Set the sender's "When a message comes in" URL to `https://<api host>/api/v1/webhooks/whatsapp`
   (POST). It handles STOP/START; requests are signature-checked with `TWILIO_AUTH_TOKEN` and
   `PUBLIC_API_URL`, so both must be right.
3. `node scripts/printWhatsappTemplates.js` prints each message in Dutch and English. Create one
   Content Template per entry (category Utility, positional variables as printed), submit for
   approval, then put each Content SID in the matching `TWILIO_WA_CONTENT_<MESSAGE>_<NL|EN>`.
   Approval takes from minutes to a couple of days. Messages without a template keep going out by SMS.
4. Tick the WhatsApp box on a test booking and check the confirmation arrives on WhatsApp, then
   reply STOP and check the next one arrives as SMS.

## 4. AI assistant

- [ ] `ANTHROPIC_API_KEY` set (empty = assistant hidden). `ASSISTANT_MODEL` defaults to `claude-haiku-5-5`.
- [ ] Fill the FAQ in the dashboard (Website → FAQ), set service descriptions, service areas and
      opening hours: the assistant answers only from these.
- [ ] Ask it five real questions in Dutch and English, including one it cannot know (it should say so).

## 4b. Road routing and monthly invoices

- [ ] `GOOGLE_DISTANCE_MATRIX_API_KEY`: a Google Cloud key with the **Routes API** enabled (the legacy Distance Matrix API is not available to new Google Cloud projects),
      restricted to the server's IP. Without it the day planner, dispatch legs and travel fee use
      straight-line estimates. Check: "Plan the day" shows "Distances are real driving distances".
      Optional: `REDIS_URL` shares the 14-day distance cache between API instances.
- [ ] Run `npm run migrate` (adds `Invoice.kind`, `periodMonth`, `periodKey`, the credit-note columns and `Booking.monthlyInvoiceId`).
- [ ] KvK number, BTW-id and IBAN are set in Business settings (a monthly invoice needs the first two).
- [ ] On staging: complete a few visits for a company account, wait for the month to end (or test
      with last month's visits), open Business accounts > Invoices, check the preview, issue it,
      open it, then open it in the company's portal. Mark it paid and check it leaves "Open".

Invoices by email: needs `SENDGRID_API_KEY` (or SMTP). Each company needs a billing email (company details). Issue with the "Email it" box ticked, or use Email / Resend on the invoice row. Send one test invoice to yourself before the first real month.

## 5. Content the code cannot supply

- [x] **Logo**: final logo is in `lady_frontend` (`public/images/logo/*`, favicon and app icons). Still upload
      it as the business logo in the dashboard (Website > Branding) so emails and PDFs use it too.
- [ ] **Legal dates**: the Terms and Privacy pages carry an `effectiveDate` string
      (`"March 2021 — Updated for 2025"` in `messages/*.json`). Set it to the real effective and
      last-updated dates, have the texts checked against how Tod Cleaning Services actually works
      (KvK/BTW numbers, cancellation fee, data retention), and update both NL and EN.

## 5b. Cleaner app release

The Flutter app ([cleaner_app](https://github.com/olumuyiwaa/cleaner_app)) is built and working. What is left:

- [ ] Firebase project: add `google-services.json` / `GoogleService-Info.plist` so push notifications register.
- [ ] Web push for the cleaner web app: run `npx web-push generate-vapid-keys`, set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` on the API. Without them the app simply hides the notifications switch.
- [ ] Run `dart run flutter_launcher_icons` and `dart run flutter_native_splash:create` (swap in a 1024x1024 logo first).
- [ ] Build with `--dart-define=API_BASE_URL=https://<production api>/api/v1` (and `STRIPE_RETURN_URL`).
- [ ] Publish to Google Play and the App Store (or distribute internally first).

## 6. Staging test of the whole flow

Run `API_BASE_URL=https://<staging api>/api/v1 node scripts/stagingSmoke.js` (see the header of the
script for the optional staff and booking checks), then walk this by hand once:

1. Site in Dutch and English; postcode checker with an Amsterdam and a far-away postcode.
2. "Build my cleaning": quote, add-on, weekly discount, coupon; book and pay with iDEAL (test).
3. Customer gets the confirmation in the chosen language (email, and WhatsApp if opted in).
4. Dashboard: booking appears; assign a cleaner (suggestions list the best match).
5. Cleaner records leave (API `POST /cleaners/me/leave`, or a manager records it under Leave);
   approve; the cleaner no longer appears in suggestions or slots for those days, and assigning
   them is refused.
6. Cleaner flow in the cleaner app (or the web cleaner portal): on my way, clock in (geofence), checklist, before/after
   photos, clock out.
7. Customer portal: sign in by SMS/email code, see the timeline and checklist, chat, review, invoice,
   change language/WhatsApp preference.
8. B2B: company account with two locations; after a few completed visits download the monthly
   statement and the **quality report (PDF)**. Add a branch manager (portal Team panel) for one
   location: after signing in with their own code they see only that location's visits, report and
   complaints, and no invoices. In the dashboard (People > Business accounts) the same report and
   the team appear for staff.
9. Complaint raised from the portal appears in Support tickets.
10. Production: repeat 1-3 with real data, then switch Stripe to live and do the €1 payment test.

## Known limits (not blockers)

- Approving or cancelling leave clears the cached slot lists at once (needs the same `REDIS_URL` for all API instances).
- Drive times are free-flowing road times (no live traffic). A leg Google cannot route is estimated.
- A credit note on a paid single-visit invoice can refund through Stripe (`refund: true` on `POST /invoices/:id/credit-note`). On a monthly invoice it does not move money: refund the customer yourself (the screen warns you).
- The cleaner mobile app lives in [cleaner_app](https://github.com/olumuyiwaa/cleaner_app) and works
  against this API (jobs, GPS check-in, checklists, photos, earnings, leave, offline queue). It is not
  in the app stores yet; see "Cleaner app release" above.
