/* Quadro de assinatura (rato ou dedo). Usado na app (assinar no telemóvel da equipa) e no portal do cliente. */
function SignPad(canvas) {
  const r = Math.max(window.devicePixelRatio || 1, 1), w = canvas.clientWidth || 320, h = canvas.clientHeight || 160;
  canvas.width = w * r; canvas.height = h * r;
  const g = canvas.getContext('2d'); g.scale(r, r); g.lineWidth = 2.4; g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = '#111';
  let drawing = false, any = false, last = null;
  const pos = e => { const b = canvas.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  canvas.style.touchAction = 'none';
  canvas.addEventListener('pointerdown', e => { drawing = true; last = pos(e); canvas.setPointerCapture?.(e.pointerId); g.beginPath(); g.moveTo(last.x, last.y); g.lineTo(last.x + .1, last.y + .1); g.stroke(); any = true; e.preventDefault(); });
  canvas.addEventListener('pointermove', e => { if (!drawing) return; const p = pos(e); g.beginPath(); g.moveTo(last.x, last.y); g.lineTo(p.x, p.y); g.stroke(); last = p; e.preventDefault(); });
  const end = () => { drawing = false; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end); canvas.addEventListener('pointerleave', end);
  return {
    clear() { g.clearRect(0, 0, w, h); any = false; },
    isEmpty: () => !any,
    png() { const o = document.createElement('canvas'); o.width = canvas.width; o.height = canvas.height; const c = o.getContext('2d'); c.drawImage(canvas, 0, 0); return o.toDataURL('image/png'); },
  };
}
/* Formulário do portal do cliente (sem a app): <form data-signform data-url="..."> com canvas, nome e botões */
document.addEventListener('DOMContentLoaded', () => {
  const f = document.querySelector('[data-signform]'); if (!f) return;
  const pad = SignPad(f.querySelector('canvas')), msg = f.querySelector('[data-msg]'), btn = f.querySelector('[data-sign]');
  f.querySelector('[data-clear]').addEventListener('click', () => pad.clear());
  btn.addEventListener('click', async () => {
    msg.textContent = ''; const name = f.querySelector('[name=name]').value.trim();
    if (name.length < 2) { msg.textContent = 'Indique o seu nome.'; return; }
    if (pad.isEmpty()) { msg.textContent = 'Assine no quadro acima.'; return; }
    btn.disabled = true;
    try {
      const r = await fetch(f.dataset.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, signature: pad.png() }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Não foi possível assinar.');
      location.reload();
    } catch (e) { msg.textContent = e.message; btn.disabled = false; }
  });
});
