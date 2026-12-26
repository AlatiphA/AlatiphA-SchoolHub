# Phase 6: offline data integrity and concurrent editing

Baseline: `main` at `0d943b3`, application v40.1.257. This phase is in
progress. Do not treat the current client as conflict-safe for every record.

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

Confirmed gap: students, staff, classes, subjects and school calendar records
are still sent as direct Firestore upserts. Two devices editing the same
entity can overwrite one another. A local warning alone cannot close the
race between a cloud read and write. This requires a server transaction and
the same path for foreground and service-worker jobs.

Implementation gate:

1. Introduce a narrow, authenticated entity-save transaction with explicit
   school, role, assignment and deletion-marker checks. Use the saved base
   value to merge independent field changes and reject conflicting changes.
   Keep image metadata, staff identity links and class transfers under their
   existing stricter authorization rules.
2. Route foreground saves and durable worker jobs through that transaction.
   Preserve existing queued jobs and their request IDs during migration. On a
   conflict, retain the local edit and its base for review; never auto-clear
   the pending item.
3. Extend Sync Center review to these entities with current cloud values and
   explicit user choices. Store a local recovery snapshot before applying a
   resolution. Guard against deleted records and changed assignments.
4. Only after new clients and pending-job compatibility are tested, review
   Firestore rules for closing the old direct-update route. Coordinate any
   Functions, Hosting and rules release; do not deploy a rule that strands
   older pending edits without a recovery path.

Required tests: two simultaneous edits to the same field; independent field
edits; offline edit followed by a cloud edit; deletion and attempted stale
recreation; class transfer; suspended account; cross-school access; staff
identity fields; background-worker replay and lost acknowledgements. Run the
Firebase emulators, the full app suite and the two-device browser test.
Physical Samsung Internet/PWA checks remain a separate acceptance step when
normal school activity resumes. Do not create false attendance or fee records
for testing.
