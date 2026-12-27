# Admissions Phase 1 foundation

This phase prepares school-scoped admissions settings. It does not accept applications, enable a public portal, upload documents, issue offers, collect fees, or enrol students.

## Current paths

| Path | Purpose | Client access |
| --- | --- | --- |
| `schools/{schoolId}/admissionConfig/main` | One academic year, period, public instructions, immutable code, revision, and `publicEnabled: false` | None; Head Teacher callables only |
| `admissionPublicCodes/{code}` | Opaque code to school lookup for a future public endpoint | None |
| `schools/{schoolId}/admissionClasses/{hash}` | Class ID, academic year, accepting flag, capacity, warning threshold, revision | None; Head Teacher callables only |
| `schools/{schoolId}/admissionAudit/{eventId}` | Append-only settings and capacity change summaries with actor and server timestamp | None |
| `schools/{schoolId}/admissionApplications/{id}` | Reserved for later phases | None |
| `schools/{schoolId}/admission-documents/{applicationId}/{fileName}` | Reserved private Storage namespace | None |

The class document ID is a SHA-256 digest of `[academicYear, classId]`; the document retains both values. The public code is random and is an identifier, never an authorization credential. No code or configuration is created until an active Head Teacher saves settings. Reads do not create data. A school deletion removes its public-code lookup alongside the existing top-level cleanup, and its nested configuration through recursive school deletion.

## Server operations

`getAdmissionFoundation`, `saveAdmissionFoundation`, `getAdmissionClassConfig`, and `saveAdmissionClassConfig` require a verified, active Head Teacher whose school matches `expectedSchoolId`. The existing service-access wrapper also checks owner and school suspension. Saves run in transactions, use revision preconditions, and append audit events. A class must exist in the same school's class register. The foundation setter rejects `publicEnabled`, so this phase cannot open public admissions.

## Later gates

- Phase 2 must add a curated public school response, server-side period and class checks, submission abuse limits, and no-store handling for sensitive responses. The service worker currently caches same-origin navigations; a new admissions page must be excluded from caching of applicant data.
- Phase 4 must define authorized upload/download services, validation, retention, and private document delivery. Storage rules intentionally grant no direct access.
- Phase 6 must enforce capacity with transactional reservations. Phase 1 stores capacity preferences only; it does not control offers or existing student creation.
- Phase 7 requires an approved OTP provider and rate limits before status access. Reference plus phone alone is insufficient.
- Phase 8 requires a Head Teacher-only, idempotent enrolment bridge. Existing student creation permits assigned teachers and does not generate the optional visible Student ID on the server.
- Phase 9 needs separate FIS review. Current fee payments require an enrolled pupil and an outstanding charge; no provisional application payment is available.

No existing school or student data is migrated. The public portal remains disabled for all schools.
