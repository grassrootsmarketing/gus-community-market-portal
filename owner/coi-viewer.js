// owner/coi-viewer.js (2026-12-22): shows a certificate of insurance inside the owner panel.
//
// Why: many certificates are fillable ACORD forms. Chrome's built-in PDF viewer shows such a form for a moment and
// then redraws the form fields itself; when the form names a font the file does not carry, the typed values vanish
// and only the signature picture is left. The stored file is fine. This viewer draws each page to a canvas with
// pdf.js (vendored under /vendor/pdfjs), which paints the values the form already holds.
//
// The signed link is fetched once into memory and never kept or put in an address bar. "Download original" hands
// over the untouched bytes. Images (JPG, PNG) are shown as images. No apostrophes in the strings below on purpose.
(function () {
  var blobUrl = null;
  function esc(e) { if (e.key === 'Escape') closeCoiViewer(); }
  function closeCoiViewer() {
    var m = document.getElementById('coiViewerModal'); if (m) m.remove();
    if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
    document.removeEventListener('keydown', esc);
  }
  function note(body, text, bad) {
    body.innerHTML = ''; var p = document.createElement('div');
    p.style.cssText = 'padding:28px 20px; font-size:0.95rem; text-align:center; color:' + (bad ? '#8a1c1c' : '#1f3d2a') + ';';
    p.textContent = text; body.appendChild(p);
  }
  async function showCoiViewer(url, label) {
    closeCoiViewer();
    var m = document.createElement('div'); m.id = 'coiViewerModal';
    m.style.cssText = 'position:fixed; inset:0; background:rgba(15,44,23,0.6); display:flex; align-items:stretch; justify-content:center; z-index:1100; padding:12px;';
    m.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Certificate of insurance" style="background:#ffffff; border-radius:14px; max-width:1000px; width:100%; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 20px 60px rgba(0,0,0,0.3);">'
      + '<div style="display:flex; align-items:center; gap:10px; padding:12px 16px; border-bottom:1px solid #d9e2da; flex-wrap:wrap;">'
      + '<strong id="coiViewerTitle" style="flex:1; min-width:160px; color:#0f2c17; font-size:1rem;"></strong>'
      + '<a id="coiViewerDownload" style="display:none; background:#ffffff; color:#14532d; border:1.5px solid #14532d; border-radius:8px; padding:7px 12px; font-size:0.85rem; font-weight:700; text-decoration:none;">Download original</a>'
      + '<button type="button" data-close="1" style="background:#14532d; color:#ffffff; border:0; border-radius:8px; padding:8px 14px; font-size:0.85rem; font-weight:700; cursor:pointer;">Close</button>'
      + '</div><div id="coiViewerBody" style="flex:1; overflow:auto; background:#eef2ee; padding:12px;"></div></div>';
    m.addEventListener('click', function (e) { if (e.target === m || e.target.closest('[data-close]')) closeCoiViewer(); });
    document.body.appendChild(m); document.addEventListener('keydown', esc);
    m.querySelector('#coiViewerTitle').textContent = label || 'Certificate of insurance';
    var body = m.querySelector('#coiViewerBody'); note(body, 'Loading the certificate…');
    var stillOpen = function () { return document.getElementById('coiViewerModal') === m; };
    try {
      var resp = await fetch(url, { credentials: 'omit', cache: 'no-store' });
      if (!resp.ok) throw new Error('fetch ' + resp.status);
      var type = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      var buf = await resp.arrayBuffer();
      if (!stillOpen()) return;
      var head = new Uint8Array(buf.slice(0, 5));
      var isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;   // %PDF
      var isImage = !isPdf && /^image\/(png|jpe?g|webp|gif)$/.test(type);
      blobUrl = URL.createObjectURL(new Blob([buf], { type: isPdf ? 'application/pdf' : (isImage ? type : 'application/octet-stream') }));
      var dl = m.querySelector('#coiViewerDownload'); dl.href = blobUrl; dl.download = 'certificate-of-insurance' + (isPdf ? '.pdf' : isImage ? '.' + type.split('/')[1].replace('jpeg', 'jpg') : ''); dl.style.display = '';
      if (isImage) {
        body.innerHTML = ''; var img = document.createElement('img'); img.alt = 'Certificate of insurance'; img.src = blobUrl;
        img.style.cssText = 'display:block; max-width:100%; margin:0 auto; background:#ffffff; box-shadow:0 2px 10px rgba(0,0,0,0.15);'; body.appendChild(img); return;
      }
      if (!isPdf) { note(body, 'This file is not a PDF or a picture, so it cannot be shown here. Use Download original to open it.', true); return; }
      var pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
      var doc = await pdfjs.getDocument({ data: new Uint8Array(buf), standardFontDataUrl: '/vendor/pdfjs/standard_fonts/', isEvalSupported: false, enableXfa: false }).promise;
      if (!stillOpen()) { doc.destroy(); return; }
      body.innerHTML = '';
      var width = Math.max(320, Math.min(body.clientWidth - 24, 960));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      for (var n = 1; n <= doc.numPages; n++) {
        var page = await doc.getPage(n);
        var base = page.getViewport({ scale: 1 });
        var vp = page.getViewport({ scale: (width / base.width) * dpr });
        var c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        c.style.cssText = 'display:block; width:' + Math.floor(vp.width / dpr) + 'px; max-width:100%; height:auto; margin:0 auto 12px; background:#ffffff; box-shadow:0 2px 10px rgba(0,0,0,0.15);';
        c.setAttribute('aria-label', 'Certificate page ' + n + ' of ' + doc.numPages);
        body.appendChild(c);
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        if (!stillOpen()) { doc.destroy(); return; }
      }
      m.dataset.pages = String(doc.numPages);   // lets a test see that drawing finished
    } catch (e) {
      console.error('certificate viewer:', e && e.message);
      if (stillOpen()) note(body, blobUrl ? 'This certificate could not be drawn here. Use Download original to open the file.' : 'The certificate could not be loaded. Close this and press View document again.', true);
    }
  }
  window.showCoiViewer = showCoiViewer; window.closeCoiViewer = closeCoiViewer;
})();
