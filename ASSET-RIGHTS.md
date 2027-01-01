# SchoolHub asset rights register

This register tracks provenance evidence that must be kept outside the app as well as in the repository. It does not establish ownership by itself.

| Asset | Current evidence | Action |
| --- | --- | --- |
| `icon.svg`, PNG app icons and touch icon | Files exist in the repository; author/commission record not included | Operator to retain design source, commission agreement or licence |
| `screenshot-mobile-demo.png`, `screenshot-desktop-demo.png` | Demonstration screenshots included; source data and permission record not included | Confirm all people, schools and records shown are demonstration data |
| `landing-mobile-demo.png`, `landing-desktop-demo.png` | Captured from the local SchoolHub app in a temporary browser session with Firebase disabled; three fictional pupils, three fictional classes and one fictional staff record were created only in that session. No production school data was loaded. | Retain these captures for the public landing preview; recapture after major dashboard redesigns. |
| `landing-attendance-demo.png` | Captured from SchoolHub's pupil attendance table in an isolated local guest workspace with Firebase disabled. Three fictional pupils were marked Present, Present and Absent for a demonstration date; no production school data was loaded. The image shows a close-up of the Student and Status columns. | Retain the fictional-data provenance and recapture when the attendance interface changes materially. |
| `preview-no-image.jpg` | File included; creator/licence record not included | Record source and reuse permission |
| Bundled jsPDF, XLSX, html2canvas and PDF.js | Vendor licence files are included under `vendor/` | Preserve licence/notice files on release and review updates before replacement |
| Repository `LICENSE` and app copyright footer | The root file contains Apache 2.0 text while the app footer says “All Rights Reserved”; scope and copyright ownership are not documented | Decide and document which code and assets the root licence covers before changing either notice |
| School logos, pupil photographs, staff signatures and uploaded admissions documents | Supplied through individual school workspaces, not repository assets | Schools should document authority, permitted uses, retention and access; SchoolHub should provide safe deletion and export tools |

Do not describe the image rights as verified until the missing provenance records are collected.
