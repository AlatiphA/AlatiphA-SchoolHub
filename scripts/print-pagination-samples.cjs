'use strict';
// Synthetic print fixtures for checking browser pagination without school data.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'app-4.js'), 'utf8');
const output = process.argv[2];
if (!output) throw new Error('Pass an output directory for the synthetic HTML files.');
fs.mkdirSync(output, {recursive: true});
const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const broadsheetSource = source.slice(source.indexOf('function broadsheetRows('), source.indexOf('function broadsheetAction('));
const context = {escapeHtml, ordinal: value => String(value)};
vm.createContext(context);
vm.runInContext(broadsheetSource, context);
const broadsheetCss = source.match(/getElementById\('broadsheetPrintBtn'\)[\s\S]*?const css = '([^']+)';/)?.[1];
const studentCss = source.match(/function printDetailsTable\([\s\S]*?const css='([^']+)';/)?.[1];
if (!broadsheetCss || !studentCss) throw new Error('Could not locate current print styles.');
const documentHtml = (title, css, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${css}</style></head><body>${body}</body></html>`;
for (const count of [3, 35, 120]) {
  const subjects = Array.from({length: 12}, (_, index) => ({id: `s${index}`, name: `Subject ${index + 1} with extended title`}));
  const results = Array.from({length: count}, (_, index) => ({
    student: {name: `Learner ${String(index + 1).padStart(3, '0')} with a long synthetic name`, admissionId: `ID-${index + 1}`},
    entries: subjects.filter((_, subjectIndex) => index % 7 || subjectIndex !== 0).map(subject => ({subject, total: 72.5, grade: 2})),
    avg: 72.5, aggregate: 24, position: index + 1
  }));
  const html = context.broadsheetHtml({schoolName: 'Synthetic School', classInfo: {name: 'Class 6'}, term: 'Term 1', year: '2026/2027', scheme: 'SBA', subjects, results}, true);
  fs.writeFileSync(path.join(output, `broadsheet-${count}.html`), documentHtml(`Broadsheet ${count}`, broadsheetCss, html));
}
const studentHeaders = ['Full Name','Student ID','Sex','Date of Birth','Disability','Parent/Guardian','Parent/Guardian Phone','Parent/Guardian Email','House No. / GhanaPost GPS','Age','Class'];
const studentRows = Array.from({length: 70}, (_, index) => [`Learner ${String(index + 1).padStart(3, '0')} with a long synthetic name`, `ID-${index + 1}`, 'F', '2015-01-01', '—', 'Guardian with a long synthetic name', '0240000000', `guardian${index + 1}@example.com`, 'GA-123-4567', '11', 'Class 6']);
const studentTable = `<table><thead><tr>${studentHeaders.map(value => `<th>${escapeHtml(value)}</th>`).join('')}</tr></thead><tbody>${studentRows.map(row => `<tr>${row.map(value => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
fs.writeFileSync(path.join(output, 'student-details-70.html'), documentHtml('Student details', studentCss, '<h1>Synthetic School</h1><h2>Student details</h2><p>70 records</p>' + studentTable));
console.log(output);
