/* Leitor de QR code pela câmara (telemóvel). Usa o BarcodeDetector do browser; sem ele, a câmara do telemóvel abre o QR diretamente na app. */
let scanStream = null, scanTimer = null;
function closeScanner() {
  clearInterval(scanTimer); scanTimer = null;
  scanStream?.getTracks().forEach(t => t.stop()); scanStream = null;
  document.getElementById('scanner')?.remove();
}
function handleQr(text) {   // devolve true se for um QR desta app
  let u; try { u = new URL(text); } catch { return false; }
  const i = +u.searchParams.get('i'); if (!i) return false;
  SCAN = { c: u.searchParams.get('c') || '', i, u: +u.searchParams.get('u') || 0 }; scanPending = true;
  closeScanner(); applyScan(); render();
  return true;
}
async function openScanner() {
  if (document.getElementById('scanner')) return;
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) return toast('Este navegador não lê QR dentro da app. Use a câmara do telemóvel: ao apontar ao QR abre aqui diretamente.');
  let det; try { det = new BarcodeDetector({ formats: ['qr_code'] }); } catch { return toast('Este navegador não lê QR dentro da app. Use a câmara do telemóvel.'); }
  const ov = document.createElement('div'); ov.id = 'scanner'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-label', 'Ler QR code');
  ov.innerHTML = '<video playsinline muted autoplay></video><div class="frame"></div><div class="bar"><span>Ler QR code</span><button type="button" aria-label="Fechar">✕</button></div><div class="hint">Aponte a câmara ao QR da etiqueta</div>';
  document.body.appendChild(ov);
  ov.querySelector('button').onclick = closeScanner;
  try { scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }); }
  catch { closeScanner(); return toast('Não foi possível usar a câmara. Permita o acesso à câmara nas definições do navegador.'); }
  const v = ov.querySelector('video'); v.srcObject = scanStream; await v.play().catch(() => { });
  let last = '', lastAt = 0;
  scanTimer = setInterval(async () => {
    if (v.readyState < 2) return;
    try {
      const codes = await det.detect(v); if (!codes.length) return;
      const t = codes[0].rawValue, now = Date.now();
      if (t === last && now - lastAt < 3000) return; last = t; lastAt = now;
      if (!handleQr(t)) toast('Este QR não é de uma etiqueta Rentcase.');
    } catch { }
  }, 250);
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeScanner(); });
