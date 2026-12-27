# Admissions Phase 2: public intake

Phase 2 adds an opt-in school admissions page and server-only online submission. It does not enrol a child, reserve a place, collect a fee, generate a printable form, or provide a parent status lookup.

## Activation and isolation

An active, verified Head Teacher saves the academic year, opening and closing dates, school privacy notice and version, and an accepting class. Only the Head Teacher can enable the portal. Saving foundation settings closes it again. The public URL uses a random 128-bit school code; it is a locator, not an authorization token. `resolveAdmissionPortal` returns a curated school name, instructions, notice, year and class options. It does not return school IDs or private configuration.

`submitPublicAdmission` rechecks the code, school state, period, class and notice version on the server. The application, reference mapping, idempotency receipt and rate counters are created in a Firestore transaction under the resolved school. Each application starts as `submission_pending`; optional image/PDF bytes are checked for type and size, saved through the Admin SDK to `schools/{schoolId}/admission-documents/{applicationId}/`, and the application then becomes `submitted` in a second transaction. Applicants see a reference only after that confirmation. A retry with the same request ID and identical data returns the same reference, including after the school closes the portal. Reusing an ID with changed data is rejected. New submissions are blocked when the portal is closed or the school is suspended.

Client Firestore and Storage rules deny admissions data and documents for every role. No Firebase download URL is issued. The existing token-revocation trigger covers the admissions document prefix. The page is excluded from the app shell service worker navigation cache and never queues applicant data offline. The authenticated setup script is precached so existing offline startup remains intact.

## Operational limits and next gates

- Public submission is capped per hour by IP, per day by guardian phone and school. Firestore `admissionRateLimits.expireAt` requires a production TTL policy before release to prevent indefinite retention of pseudonymous counters.
- An interrupted upload can leave a private `submission_pending` application and possibly uploaded files. The same unchanged request can resume. Staff recovery and retention cleanup need an approved procedure before live intake.
- School-authored notice text and retention period need legal/operational approval before a Head Teacher enables the portal. The minimum notice length is a guard, not a privacy-policy approval.
- Anonymous public intake can be spammed within the rate limits. Monitor Cloud Functions and usage; consider App Check or a privacy-compatible abuse control before broad rollout.
- Phase 3 adds the blank fillable/printable PDF. Phase 4 adds authorized manual intake and document access. Phase 5 adds staff review. Phase 6 adds capacity reservations. Phase 7 adds verified parent status lookup. Phase 8 adds deliberate Student Register conversion.

Keep the public portal closed in production until the remaining operational gates are approved and tested on real devices. Phase 2 code and tests are local only until separately authorized for commit, push and deployment.
