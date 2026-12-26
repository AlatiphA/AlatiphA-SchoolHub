# Pinned browser bundles

These files are unchanged copies of the pinned browser bundles previously loaded from the listed CDN URLs. Each file also matches the corresponding distribution file in the named npm package archive byte for byte. Do not update a bundle without updating its package version, app references, worker precache paths, licence notice, and checksum.

| Bundle | npm archive | Licence | SHA-256 | Previous CDN URL |
|---|---|---|---|---|
| Firebase App compat | `firebase@13.4.0` | Apache-2.0 | `d7e73ad203850588e0c95a2b4c026fa49aac4a9b357ca53e1d26d7badc8af816` | https://www.gstatic.com/firebasejs/13.4.0/firebase-app-compat.js |
| Firebase Auth compat | `firebase@13.4.0` | Apache-2.0 | `08820a53b534d1427cbf08455103e249954deca2ae8a751a44246db2ee020f4f` | https://www.gstatic.com/firebasejs/13.4.0/firebase-auth-compat.js |
| Firebase Firestore compat | `firebase@13.4.0` | Apache-2.0 | `7517b9cf5b1a7b91c2397cd1fbdb990d2da159b209e500bda65194036e6c0bc0` | https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore-compat.js |
| Firebase Storage compat | `firebase@13.4.0` | Apache-2.0 | `4e22c21474bd5ec57a0b8d5f75a72f64ade0a2e7b716f98997bab1ab456ba3e6` | https://www.gstatic.com/firebasejs/13.4.0/firebase-storage-compat.js |
| Firebase Functions compat | `firebase@13.4.0` | Apache-2.0 | `90bad510e9f3d886e9f404b5b341cef01c2cfe27ff61bac1be417196f0d3ba40` | https://www.gstatic.com/firebasejs/13.4.0/firebase-functions-compat.js |
| jsPDF | `jspdf@2.5.1` | MIT | `98ccf17aa10c20bb1301762618fcc9b6ab3a4e7f26b6071d64d0b41154df3875` | https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js |
| html2canvas | `html2canvas@1.4.1` | MIT | `e87e550794322e574a1fda0c1549a3c70dae5a93d9113417a429016838eab8cb` | https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js |
| SheetJS XLSX | `xlsx@0.18.5` | Apache-2.0 | `c9506197caf809a075b6dee1da0d36fb19da7158ffe8a88e7b0c96c5d8623c99` | https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js |

The accompanying licence texts are in `licenses/`. The Firebase package archive identifies Apache-2.0 in its npm metadata but does not include a standalone licence file; `firebase-13.4.0-APACHE-2.0.txt` contains the standard Apache-2.0 text already shipped with SchoolHub PDF.js. The package-specific jsPDF, html2canvas, and XLSX licence files were copied from their matching npm archives.

Firebase Messaging remains an on-demand external script; Google Fonts remains optional and external. Neither is part of the mandatory offline shell.
