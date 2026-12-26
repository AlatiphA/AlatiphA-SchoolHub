# Phase 6: offline data integrity and concurrent editing

Baseline: `main` at `3cc0c00`, application v40.1.258. This phase is in
progress. Do not treat every legacy or specialist write path as conflict-safe.

## Verified safeguards

- Local collection writes use a durable journal and an outbox. Interrupted
  writes replay before startup work continues. The service worker has a
  separate IndexedDB queue; the local outbox remains the reopening fallback.
- Reconnect verifies the active Firebase identity and school membership before
  queued writes leave the device. Account and school changes invalidate older
  work.
- Grades, pupil attendance, staff attendance and remarks use the
  `saveSchoolRecord` transaction with a base value and server-side three-way
  merge. Setup changes use `saveSchoolProfile` with a base value. Conflict
  review retains the local edit.
- Fee and operations requests have server-side idempotency and transaction
  tests. Deletion markers prevent automatic recreation of explicitly removed
  records. Hydration does not infer deletion from an empty local cache.

## Phase 6A: local corruption guard

Confirmed defect: `DB.set` previously ignored an unreadable prior JSON value
and could replace its original bytes with a new collection. The Phase 6A
change replays a valid pending journal first, then refuses both local and
hydration writes if the prior collection is still unreadable. This preserves
the original browser data for recovery. It does not clear storage or remove
pending records.

## Phase 6B: concurrent entity edits

Confirmed gap at the baseline: students, staff, classes, subjects and school
calendar records were sent as direct Firestore upserts. Two devices editing
the same entity could overwrite one another.

The Phase 6B patch adds `saveSchoolEntity`: an authenticated Firestore
transaction with a base value, deletion-marker check, school and class
authorization, field-level merge and same-field conflict rejection. Foreground
sync and closed-PWA jobs use it for the five record types. Sync Center can
review these conflicts and saves a local recovery copy before rebasing.
The two calendar editor screens use `changeSchoolCalendar`; moving a date
checks and changes both records in one transaction. Student creation and bulk
student/staff imports also use entity transactions per record. Existing offline
queues and journal are unchanged.

Remaining direct write paths include head-teacher staff auto-linking,
specialized year rollover, image metadata repair, and explicit deletion.
Some have their own server operations or atomic markers; the others still
need migration before Firestore rules can disallow all direct entity writes.
Do not describe the rule boundary as fully closed yet.

Remaining implementation gate:

1. Migrate the remaining specialist direct entity writes to
   transactions without weakening image, staff-link or deletion protections.
2. Test a real multi-device offline edit and recovery on Samsung Internet and
   Chrome. Do not create false attendance or fee records while on vacation.
3. Only after new clients and pending-job compatibility are tested, review
   Firestore rules for closing the old direct-update route. Coordinate any
   Functions, Hosting and rules release; do not deploy a rule that strands
   older pending edits without a recovery path.

Automated coverage: unit tests check independent and same-field edits,
deletion and class restrictions, suspended and cross-school accounts, staff
link protection, conflict review, worker replay and lost acknowledgements.
`test:concurrency` runs simultaneous writes against a real Firestore emulator.
The existing Firestore/Storage rules suites remain required. A two-device
browser test and physical Samsung Internet/PWA check are pending.
