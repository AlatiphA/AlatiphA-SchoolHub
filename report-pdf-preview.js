// Render the actual generated PDF into an image for SchoolHub's in-app reviews.
window.SchoolHubPdfPreview = (() => {
  let pdfjsPromise;
  function library() {
    if (!pdfjsPromise) pdfjsPromise = import('./vendor/pdfjs/pdf.min.mjs').then(pdfjs => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', document.baseURI).href;
      return pdfjs;
    }).catch(error => { pdfjsPromise = null; throw error; });
    return pdfjsPromise;
  }

  function mount(blob, host) {
    host.innerHTML = '<div class="report-pdf-image-status" role="status">Rendering the report preview…</div><img class="report-pdf-image" alt="" hidden><div class="report-pdf-image-pages" hidden><button type="button" data-pdf-previous aria-label="Previous PDF page">Previous</button><span data-pdf-page-status></span><button type="button" data-pdf-next aria-label="Next PDF page">Next</button></div>';
    const image = host.querySelector('img');
    const status = host.querySelector('.report-pdf-image-status');
    const controls = host.querySelector('.report-pdf-image-pages');
    const previous = host.querySelector('[data-pdf-previous]');
    const next = host.querySelector('[data-pdf-next]');
    const pageStatus = host.querySelector('[data-pdf-page-status]');
    let disposed = false, loadingTask, pdf, renderTask, pageNumber = 1;

    async function renderPage(number) {
      if (!pdf || disposed) return;
      previous.disabled = next.disabled = true;
      status.textContent = `Rendering page ${number} of ${pdf.numPages}…`;
      status.hidden = false;
      const page = await pdf.getPage(number);
      if (disposed) return;
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const canvasContext = canvas.getContext('2d');
      if (!canvasContext) throw new Error('This device cannot draw the PDF preview.');
      try {
        renderTask = page.render({ canvas, canvasContext, viewport });
        await renderTask.promise;
        if (disposed) return;
        image.src = canvas.toDataURL('image/png');
        image.alt = `Report card PDF page ${number} of ${pdf.numPages}`;
        image.hidden = false;
        pageNumber = number;
        pageStatus.textContent = `Page ${number} of ${pdf.numPages}`;
        controls.hidden = pdf.numPages < 2;
        status.hidden = true;
        previous.disabled = number <= 1;
        next.disabled = number >= pdf.numPages;
      } finally {
        renderTask = null;
        canvas.width = canvas.height = 0;
        page.cleanup();
      }
    }

    const ready = (async () => {
      const pdfjs = await library();
      if (disposed) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (disposed) return;
      loadingTask = pdfjs.getDocument({
        data: bytes,
        standardFontDataUrl: new URL('./vendor/pdfjs/standard_fonts/', document.baseURI).href
      });
      pdf = await loadingTask.promise;
      if (disposed) return;
      await renderPage(1);
    })().catch(error => {
      if (disposed) return;
      image.hidden = true;
      controls.hidden = true;
      status.hidden = false;
      status.textContent = 'The image preview could not load on this device. Save the original PDF to inspect it.';
      console.warn('Report PDF image preview failed:', error);
    });
    const navigate = number => renderPage(number).catch(error => {
      if (disposed) return;
      status.hidden = false;
      status.textContent = 'This PDF page could not be rendered. Save the original PDF to inspect it.';
      previous.disabled = next.disabled = false;
      console.warn('Report PDF page render failed:', error);
    });
    previous.addEventListener('click', () => { if (pageNumber > 1) navigate(pageNumber - 1); });
    next.addEventListener('click', () => { if (pdf && pageNumber < pdf.numPages) navigate(pageNumber + 1); });
    return {
      ready,
      destroy() {
        disposed = true;
        renderTask?.cancel();
        loadingTask?.destroy();
        image.removeAttribute('src');
      }
    };
  }
  return { mount };
})();
