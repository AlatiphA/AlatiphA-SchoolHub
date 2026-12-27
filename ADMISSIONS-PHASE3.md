# Admissions Phase 3: blank PDF forms

The public admissions page offers two A4 downloads while a school's portal is open:

- **Fillable PDF:** text inputs, date-as-text inputs in `YYYY-MM-DD` format, class/sex/relationship/disability dropdowns, document and declaration checkboxes, and a hand-signature area. The library used is the existing pinned jsPDF 2.5.1 bundle. This copy is uncompressed because its compressed AcroForm dictionary was not recognized by PDF.js.
- **Printable PDF:** the same two-page layout with blank writing boxes and no interactive widgets.

Both copies use the school's approved name, address, phone, email and saved logo from School Profile. `getAdmissionFormBranding` returns only those curated values and bounded image bytes for the resolved school; it never returns a private Storage path or token. The browser scales a decodable logo to at most 384 pixels before placing it in the PDF. A missing, oversized (over 1.5 MB) or unsupported image does not prevent the form from being downloaded; the page reports when a saved logo could not be placed. The form includes the academic year, form version, declaration, return instructions and a separate school-use-only area. It contains no final application reference or internal ID.

Downloading or filling a PDF calls no application-creation endpoint. A returned form must be checked and registered by authorised staff in the later manual-intake phase; it is not an online submission, enrolment or reservation. The public page tells applicants to confirm the school's approved return contact before sending a completed form and to use the printable copy if their PDF viewer does not retain fields.

## Acceptance and limits

Automated tests inspect the actual generated files with PDF.js: A4 size, two pages, form fields/options, empty declaration, no form widgets in the printable copy, and persistence after a fill/save/reopen cycle. A second desktop PDF engine also retained sample values. Firebase emulator tests check that branding comes from the correct school and does not expose its private Storage path.

Before release, test a fill/save/reopen cycle in the actual Samsung Internet download flow, an installed PWA, Android PDF viewers and desktop Chrome/Adobe or another supported desktop viewer. Print both copies on A4, inspect the logo and margins, and confirm the school's real return contact and privacy notice. PDF form support varies by viewer; the printable copy is the fallback.
