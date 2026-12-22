// Theme previews use the same PDF drawing path as downloadable report cards.
let schoolHubPreviewPlaceholder;
async function themePreviewPlaceholder() {
  if (!schoolHubPreviewPlaceholder) schoolHubPreviewPlaceholder = fetch(new URL('./preview-no-image.jpg', document.baseURI))
    .then(async response => {
      if (!response.ok) throw new Error('Preview placeholder is unavailable.');
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = '';
      bytes.forEach(byte => { binary += String.fromCharCode(byte); });
      return `data:image/jpeg;base64,${btoa(binary)}`;
    }).catch(error => { schoolHubPreviewPlaceholder = null; console.warn('Preview placeholder unavailable:', error); return ''; });
  return schoolHubPreviewPlaceholder;
}
window.SchoolHubThemePreview = {
  async open(themeId) {
    if (!enforceGuestTrial() || !REPORT_THEMES[themeId]) return;
    if (isActiveGuest() && themeId !== 'bw') {
      requireSchoolAccountForPaidFeature('previewing a premium report theme');
      return;
    }
    const settings = DB.get(KEYS.settings, {});
    const classId = document.getElementById('reportsClassSelect')?.value;
    if (!classId || !canPrintClassReports(classId)) { alert('Select a class you can access first.'); return; }
    const results = computeClassResults(classId, settings.currentTerm, settings.currentYear);
    if (!results.length) { alert('There are no learners in this class yet.'); return; }
    const result = results[0];
    const classInfo = DB.get(KEYS.classes, []).find(item => item.id === classId);
    const theme = REPORT_THEMES[themeId];
    const previousFocus = document.activeElement;
    document.getElementById('reportThemePreviewDialog')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'reportThemePreviewDialog';
    overlay.className = 'about-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'reportThemePreviewTitle');
    overlay.innerHTML = `<div class="about-box report-theme-dialog"><div class="report-theme-dialog-head"><div><h2 id="reportThemePreviewTitle">${escapeHtml(theme.title)}</h2><p>Report theme preview · ${escapeHtml(result.student.name)} · ${escapeHtml(settings.currentTerm || '')} ${escapeHtml(settings.currentYear || '')}</p></div><button type="button" class="dialog-close-icon" data-theme-close aria-label="Close theme preview">×</button></div><div class="report-theme-image-view" data-theme-image><p role="status">Preparing the actual report PDF…</p></div><div class="report-theme-dialog-actions"><button type="button" class="btn-primary" data-theme-apply-preview>Apply ${escapeHtml(theme.title)}</button><button type="button" class="btn-secondary" data-theme-close>Close</button></div></div>`;
    document.body.appendChild(overlay);
    let preview = null, closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      preview?.destroy();
      overlay.remove();
      previousFocus?.focus();
    };
    overlay.querySelectorAll('[data-theme-close]').forEach(button => button.addEventListener('click', close));
    overlay.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
    overlay.querySelector('[data-theme-apply-preview]').addEventListener('click', async () => {
      await applyReportTheme(themeId);
      if (DB.get(KEYS.settings, {}).reportTheme === themeId) close();
    });
    overlay.querySelector('[data-theme-close]').focus();
    try {
      const previewSettings = { ...settings, reportTheme: themeId };
      const [feeBalances, assets] = await Promise.all([
        loadReportFeeBalances(classId, previewSettings),
        prepareReportAssets(result, previewSettings, classInfo).catch(error => { console.warn('Preview images unavailable:', error); return {}; })
      ]);
      if (closed) return;
      const savedRemarks = DB.get(KEYS.remarks, {})[gradeKey(classId, settings.currentTerm, settings.currentYear)]?.[result.student.id] || {};
      const remarks = reportFeeRemarks(savedRemarks, result.student.id, feeBalances);
      const doc = new (reportPdfConstructor())({ compress: true });
      const previewAssets = assets.photo ? assets : { ...assets, photo: await themePreviewPlaceholder() };
      drawReportPage(doc, result, previewSettings, computeSubjectPositions(classId, settings.currentTerm, settings.currentYear), results.length, classInfo, remarks, previewAssets);
      for (let page = 1; page <= doc.getNumberOfPages(); page++) {
        doc.setPage(page);
        drawReportPreviewWatermark(doc);
      }
      const pdfBlob = doc.output('blob');
      preview = window.SchoolHubPdfPreview.mount(pdfBlob, overlay.querySelector('[data-theme-image]'));
    } catch (error) {
      if (closed) return;
      overlay.querySelector('[data-theme-image]').innerHTML = `<p role="alert">Unable to preview this theme: ${escapeHtml(error.message || String(error))}</p>`;
    }
  }
};
