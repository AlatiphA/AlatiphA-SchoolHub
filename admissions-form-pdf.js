(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SchoolHubAdmissionsPdf = api;
})(globalThis, function () {
  'use strict';
  const FORM_VERSION = 'ADMISSIONS-FORM-1.2';
  const disability = ['None', 'Visual', 'Hearing', 'Speech', 'Physical', 'Intellectual', 'Autism',
    'Chronic Health (e.g. Epilepsy)', 'Multiple Disabilities', 'Other'];
  const clean = (value, limit = 200) => String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit);
  const filename = (year, fillable) => `SchoolHub-admissions-${clean(year, 9).replace('/', '-')}-${fillable ? 'fillable' : 'printable'}-v1-2.pdf`;

  function generate(library, branding, classes, academicYear, fillable) {
    if (!library?.jsPDF || !library.AcroFormTextField || !library.AcroFormComboBox || !library.AcroFormCheckBox) {
      throw Error('The PDF form library is unavailable. Reopen the page and try again.');
    }
    if (!branding?.available || !clean(branding.schoolName) || !String(branding.privacyNotice || '').trim()
      || !/^\d{4}\/\d{4}$/.test(academicYear || '')) {
      throw Error('The school form details are unavailable. Reopen the school admissions link.');
    }
    // jsPDF 2.5.1's compressed AcroForm dictionary is ignored by PDF.js.
    const pdf = new library.jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: !fillable });
    pdf.setProperties({ title: `${clean(branding.schoolName)} admissions form`,
      subject: `Blank ${academicYear} school admissions form`, creator: 'AlatiphA SchoolHub',
      keywords: `admissions, ${FORM_VERSION}` });
    const ink = [25, 42, 32], green = [31, 61, 45], gold = [139, 103, 20], gray = [91, 108, 96];
    const useColor = rgb => pdf.setTextColor(...rgb);
    const footer = (page, total) => {
      pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7.5); useColor(gray);
      pdf.text(`${FORM_VERSION}  ·  ${academicYear}  ·  Page ${page} of ${total}`, 16, 293);
      pdf.text('A blank form is not a submitted application.', 194, 293, { align: 'right' });
    };
    const section = (title, y) => {
      pdf.setFillColor(...green); pdf.roundedRect(16, y - 5, 178, 9, 2, 2, 'F');
      pdf.setFont('helvetica', 'bold'); pdf.setFontSize(10); pdf.setTextColor(255, 255, 255);
      pdf.text(title, 20, y + 1);
    };
    const field = (name, title, x, y, width, height = 10, type = 'text', options = [], maxLength = 200) => {
      pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8); useColor(ink);
      pdf.text(title, x, y);
      pdf.setFillColor(255, 255, 255); pdf.setDrawColor(143, 157, 146);
      pdf.roundedRect(x, y + 3, width, height, 1.5, 1.5, 'FD');
      if (!fillable) return;
      const entry = type === 'choice' ? new library.AcroFormComboBox() : new library.AcroFormTextField();
      entry.fieldName = name; entry.x = x + 0.5; entry.y = y + 3.5;
      entry.width = width - 1; entry.height = height - 1;
      entry.fontName = 'helvetica'; entry.fontSize = 10; entry.color = '#000000';
      if (type === 'choice') { entry.edit = false; entry.setOptions(['', ...options]); entry.value = ''; }
      else { entry.value = ''; entry.maxLength = maxLength; entry.multiline = name === 'additional_support_details'; }
      pdf.addField(entry);
    };
    const check = (name, title, x, y) => {
      pdf.setFillColor(255, 255, 255); pdf.setDrawColor(90, 109, 96);
      pdf.rect(x, y - 4, 5, 5, 'FD');
      pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8.5); useColor(ink);
      pdf.text(title, x + 8, y);
      if (!fillable) return;
      const entry = new library.AcroFormCheckBox();
      entry.fieldName = name; entry.x = x; entry.y = y - 4;
      entry.width = 5; entry.height = 5; entry.appearanceState = 'Off'; entry.value = 'Off';
      pdf.addField(entry);
    };
    const years = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => String(last - index));
    const months = Array.from({ length: 12 }, (_, index) => String(index + 1).padStart(2, '0'));
    const days = Array.from({ length: 31 }, (_, index) => String(index + 1).padStart(2, '0'));
    const academicStart = Number(academicYear.slice(0, 4));
    const academicEnd = Number(academicYear.slice(5));
    const birthYears = years(1900, Math.max(new Date().getUTCFullYear(), academicStart));
    const signingYears = years(academicStart - 1, academicEnd + 2);
    const dateFields = (name, title, x, y, widths, height, availableYears, yearLabel = 'Year') => {
      if (title) {
        pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8); useColor(ink);
        pdf.text(title, x, y - 4);
      }
      const [yearWidth, monthWidth, dayWidth] = widths;
      field(name + '_year', yearLabel, x, y, yearWidth, height, 'choice', availableYears);
      field(name + '_month', 'Month', x + yearWidth + 3, y, monthWidth, height, 'choice', months);
      field(name + '_day', 'Day', x + yearWidth + monthWidth + 6, y, dayWidth, height, 'choice', days);
    };

    // Page one: centered identity with separate location and contact lines.
    let logoIncluded = false;
    if (/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(branding.logoDataUrl || '')) {
      try {
        pdf.addImage(branding.logoDataUrl, branding.logoDataUrl.startsWith('data:image/png') ? 'PNG' : 'JPEG',
          96, 7, 18, 18, undefined, 'FAST');
        logoIncluded = true;
      } catch (_) { /* The form remains usable if the saved school logo cannot be decoded. */ }
    }
    pdf.setFont('helvetica', 'bold'); useColor(green);
    const schoolName = clean(branding.schoolName, 200);
    const nameSize = schoolName.length > 55 ? 11 : 14;
    pdf.setFontSize(nameSize);
    const nameLines = pdf.splitTextToSize(schoolName, 178);
    let nameY = logoIncluded ? 30 : 20;
    for (const line of nameLines) { pdf.text(line, 105, nameY, { align: 'center' }); nameY += nameSize > 11 ? 5 : 4.4; }
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8.5); useColor(ink);
    const address = clean(branding.address, 400);
    const contact = [branding.phone && `Phone: ${clean(branding.phone, 80)}`,
      branding.email && `Email: ${clean(branding.email, 254)}`].filter(Boolean).join('  ·  ');
    let contactY = Math.max(39, nameY + 1);
    const addressLines = address ? pdf.splitTextToSize(/^address\s*:/i.test(address) ? address : `Address: ${address}`, 178) : [];
    const contactLines = contact ? pdf.splitTextToSize(contact, 178) : [];
    const needsOverflow = addressLines.length > 2 || contactLines.length > 2
      || addressLines.length + contactLines.length > 4;
    const shownAddress = addressLines.slice(0, 2);
    const shownContact = contactLines.slice(0, Math.max(1, (needsOverflow ? 3 : 4) - shownAddress.length));
    const contactOverflow = shownAddress.length < addressLines.length || shownContact.length < contactLines.length;
    if (address) {
      for (const line of shownAddress) { pdf.text(line, 105, contactY, { align: 'center' }); contactY += 4; }
    }
    if (contact) {
      for (const line of shownContact) {
        pdf.text(line, 105, contactY, { align: 'center' }); contactY += 4;
      }
    }
    if (contactOverflow) { pdf.setFontSize(7); useColor(gray); pdf.text('Full contact details follow with the privacy notice.', 105, 59, { align: 'center' }); }
    const ruleY = Math.min(62, Math.max(55, contactY + 2, contactOverflow ? 62 : 0));
    pdf.setDrawColor(...gold); pdf.setLineWidth(0.7); pdf.line(16, ruleY, 194, ruleY);
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(15); useColor(green);
    pdf.text('Blank application for admission', 105, 66, { align: 'center' });
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8.5); useColor(ink);
    pdf.text(`Academic year ${academicYear}  ·  ${FORM_VERSION}`, 105, 73, { align: 'center' });
    pdf.text('One form per child. Downloading or filling this form does not submit an application.', 105, 79, { align: 'center' });

    section('1. Child and class', 89);
    const classNames = [...new Set((Array.isArray(classes) ? classes : [])
      .map(item => clean(item?.name, 100)).filter(Boolean))];
    field('class_applied_for', 'Class applied for', 16, 100, 178, 10, 'choice', classNames);
    field('child_full_name', 'Child full name', 16, 118, 178);
    field('child_sex', 'Sex', 16, 136, 84, 10, 'choice', ['Male', 'Female']);
    dateFields('child_birth', '', 110, 136, [27, 25, 26], 10, birthYears, 'Birth year');
    field('previous_school', 'Previous school (optional)', 16, 154, 84);
    field('previous_class', 'Previous class (optional)', 110, 154, 84);
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7); useColor(gray);
    pdf.text('Check that each selected date is a real calendar date, including leap years.', 16, 171);

    section('2. Disability and additional support', 180);
    field('disability_category', 'Disability category (optional; blank is not None)', 16, 191, 178, 10, 'choice', disability);
    field('disability_other_description', 'If Other, describe (optional)', 16, 209, 178);
    field('additional_support_details', 'Additional support details (optional)', 16, 227, 178, 18, 'text', [], 1000);

    section('3. Documents supplied (all optional)', 259);
    check('passport_photo_attached', 'Passport photograph', 16, 270);
    check('birth_certificate_attached', 'Birth certificate', 91, 270);
    check('previous_report_attached', 'Previous report', 16, 281);
    check('transfer_certificate_attached', 'Transfer certificate', 91, 281);
    check('other_document_attached', 'Other document', 151, 281);

    // Page two: guardian declaration, hand signature and school-only registration.
    pdf.addPage();
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(11); useColor(green);
    pdf.text(clean(branding.schoolName, 140), 105, 19, { align: 'center' });
    pdf.setFontSize(14); pdf.text('Admission application · continued', 105, 30, { align: 'center' });
    pdf.setDrawColor(...gold); pdf.line(16, 35, 194, 35);
    section('4. Parent or guardian', 45);
    field('guardian_full_name', 'Parent or guardian full name', 16, 56, 178);
    field('guardian_relationship', 'Relationship to child', 16, 76, 84, 10, 'choice', ['Mother', 'Father', 'Guardian', 'Other']);
    field('guardian_primary_phone', 'Primary phone (include country code if needed)', 110, 76, 84, 10, 'text', [], 30);
    field('guardian_alternative_phone', 'Alternative phone (optional)', 16, 96, 84, 10, 'text', [], 30);
    field('guardian_email', 'Email (optional)', 110, 96, 84, 10, 'text', [], 254);
    field('guardian_residential_address', 'Residential address', 16, 116, 178, 12, 'text', [], 500);
    field('guardian_occupation', 'Occupation (optional)', 16, 138, 178, 10, 'text', [], 120);

    section('5. Parent or guardian declaration', 160);
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8.8); useColor(ink);
    const declaration = `I am the parent or authorised guardian of this child. The information in this form is accurate. I have read the school's admissions privacy notice (${clean(branding.privacyVersion, 80) || 'current version'}) and agree that the school may use these details to review this application.`;
    pdf.text(pdf.splitTextToSize(declaration, 177), 16, 172);
    check('guardian_declaration', 'I confirm the declaration above.', 16, 197);
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8); useColor(ink);
    pdf.text('Parent/guardian signature (sign after filling or print and sign)', 16, 209);
    pdf.setFillColor(255, 255, 255); pdf.setDrawColor(143, 157, 146);
    pdf.roundedRect(16, 212, 112, 17, 1.5, 1.5, 'FD');
    dateFields('declaration_date', 'Date signed', 138, 209, [18, 16, 16], 17, signingYears);

    section('School use only · staff registration', 243);
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8.5); useColor(ink);
    pdf.text('Received by: _____________________   Date: ______________   Channel: ____________________', 16, 256);
    pdf.text('Application reference (assigned by staff after registration): ___________________________', 16, 269);
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8); useColor(green);
    pdf.text('Return instructions', 16, 278);
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7.5); useColor(ink);
    pdf.text('Save the completed PDF and return it through the school\'s approved email or WhatsApp contact,', 16, 283);
    pdf.text('or print and deliver it to the school office. Confirm the return contact with the school.', 16, 288);
    // Carry the exact school notice with both the fillable and printable form.
    const notice = String(branding.privacyNotice).trim().slice(0, 4000);
    pdf.addPage();
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(13); useColor(green);
    pdf.text('School admissions privacy notice', 105, 22, { align: 'center' });
    pdf.setFontSize(9); useColor(ink);
    pdf.text(`${clean(branding.schoolName)} · ${clean(branding.privacyVersion, 80)}`, 105, 31, { align: 'center' });
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(9);
    const lines = pdf.splitTextToSize(notice + '\n\nSchoolHub handling of unfinished online forms: if an online submission is interrupted, its unfinished record and partial uploads are scheduled for deletion once it is at least seven days old and has not been retried in the previous day. The school handles forms and copies returned by email, WhatsApp or on paper separately.', 178);
    let y = 44;
    if (contactOverflow) {
      pdf.setFont('helvetica', 'bold'); pdf.text('School contact details', 16, y); y += 6;
      pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8);
      for (const line of [...addressLines, ...contactLines]) {
        if (y > 276) { pdf.addPage(); y = 22; }
        pdf.text(line, 16, y); y += 4;
      }
      y += 6;
      pdf.setFontSize(9);
    }
    for (const line of lines) {
      if (y > 276) { pdf.addPage(); y = 22; }
      pdf.text(line, 16, y);
      y += 4.5;
    }
    const total = pdf.getNumberOfPages();
    for (let page = 1; page <= total; page++) { pdf.setPage(page); footer(page, total); }
    return { pdf, logoIncluded, filename: filename(academicYear, fillable), formVersion: FORM_VERSION };
  }

  return { generate, FORM_VERSION, disability, filename };
});
