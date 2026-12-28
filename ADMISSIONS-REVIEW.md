# Admissions review and retention

Only a verified, active Head Teacher of the current school can list applications, download their private documents, decide an application, mark a decision sent, or link an accepted application to a pupil record. Teachers and applicants have no direct Firestore or Storage access to these records. The public portal remains opt-in and its saved dates and accepting class settings still control intake.

## School workflow

1. In Setup → Public admissions, review the privacy notice draft and save the school's approved notice and version. Saving closes the portal.
2. Load applications. Open each row to review the child, guardian, class, and private documents.
3. Award or decline a place. An award transaction checks the configured class capacity against active pupils and accepted applicants. Concurrent awards update the same class settings document, so a second award must retry and recheck occupancy. Submitted applications do not reserve places.
4. Contact the family outside SchoolHub. Only after contact, select the method and mark **Decision sent**. SchoolHub does not send the message itself.
5. When an accepted child is entered in the Student Register, link the application to the matching active pupil record. The server requires the same name, date of birth, and class. Linking prevents the child being counted twice.

An unsuccessful online application is scheduled for deletion one calendar month after **Decision sent**. The daily 02:00 UTC cleanup removes its private Storage files, Firestore record and status history, reference and request mappings, and application audit rows. The same job removes expired admissions rate-limit counters. Failed cleanup attempts remain eligible for the next run and are logged. The school must separately dispose of unsuccessful paper forms, emailed or WhatsApp copies, and previously downloaded archives under the same retention policy.

New Complete School Backups include accepted applications and their files. They omit non-accepted applications and files. An older archive remains restorable, but temporary admissions data in it is skipped so a restore cannot revive a rejected application after expiry.

## Release checks and limits

- Confirm the three intended classes and each capacity before opening the portal.
- Have the school approve and save its notice. The supplied text is a draft.
- Deploy the Functions, including the scheduled cleanup, before accepting real applications. Run a live Head Teacher review and deletion rehearsal using demonstration data; do not create a real test application for a child.
- Physical Samsung and Chrome checks of review, document download, decision, and marking sent remain required.
- Pending uploads that never reach `submitted` are outside the unsuccessful-decision timer and need a separate recovery and retention policy.
- Direct or offline pupil creation can change class occupancy after an award. The award check prevents over-awarding through this review workflow; wider pupil-register capacity rules need a separate migration that preserves offline queues.
