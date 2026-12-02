/* Fundo animado da página de venda: quadrados Rentcase que flutuam, ligam-se entre si quando estão perto e fogem do rato. */
(() => {
  const host = document.querySelector('.pbg'); if (!host) return;
  const cv = document.createElement('canvas'); cv.setAttribute('aria-hidden', 'true'); cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
  host.appendChild(cv); const g = cv.getContext('2d');
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let W = 0, H = 0, dpr = 1, nodes = [], mx = -9999, my = -9999, sy = scrollY, raf = 0, last = 0;
  const COL = [[255, 140, 26], [255, 140, 26], [20, 33, 61], [111, 147, 230]];
  const rnd = (a, b) => a + Math.random() * (b - a);
  function size() {
    dpr = Math.min(devicePixelRatio || 1, 2); W = innerWidth; H = innerHeight;
    cv.width = W * dpr; cv.height = H * dpr; g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round(Math.min(70, Math.max(24, W * H / 24000)));
    nodes = Array.from({ length: n }, (_, k) => ({ x: rnd(0, W), y: rnd(0, H), vx: rnd(-.18, .18), vy: rnd(-.14, .14), s: rnd(8, 22), r: rnd(0, 6.28), vr: rnd(-.004, .004), c: COL[k % COL.length], z: rnd(.3, 1) }));
  }
  function rr(x, y, s, r) { g.beginPath(); g.roundRect ? g.roundRect(x - s / 2, y - s / 2, s, s, s * .26) : g.rect(x - s / 2, y - s / 2, s, s); }
  function frame(t) {
    const dt = Math.min(32, t - last || 16) / 16; last = t;
    g.clearRect(0, 0, W, H);
    const par = (scrollY - sy) * .25; sy = scrollY;
    const R = 150, R2 = R * R;
    for (const p of nodes) {
      const dx = p.x - mx, dy = p.y - my, d2 = dx * dx + dy * dy;
      if (d2 < 170 * 170) { const d = Math.sqrt(d2) || 1, f = (1 - d / 170) * .9; p.vx += dx / d * f * .12; p.vy += dy / d * f * .12; }
      p.vx *= .985; p.vy *= .985;
      p.vx += rnd(-.004, .004); p.vy += rnd(-.004, .004);
      p.x += p.vx * dt * (.6 + p.z); p.y += p.vy * dt * (.6 + p.z) - par * p.z * .08; p.r += p.vr * dt;
      if (p.x < -30) p.x = W + 30; else if (p.x > W + 30) p.x = -30;
      if (p.y < -30) p.y = H + 30; else if (p.y > H + 30) p.y = -30;
    }
    g.lineWidth = 1;
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
      if (d2 < R2) { g.strokeStyle = `rgba(${a.c[0]},${a.c[1]},${a.c[2]},${(1 - Math.sqrt(d2) / R) * .22})`; g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); }
    }
    for (const p of nodes) {
      g.save(); g.translate(p.x, p.y); g.rotate(p.r); g.globalAlpha = .16 + p.z * .22; g.fillStyle = `rgb(${p.c[0]},${p.c[1]},${p.c[2]})`;
      rr(0, 0, p.s * (.7 + p.z * .5)); g.fill(); g.restore();
    }
    if (mx > -999) { const gr = g.createRadialGradient(mx, my, 0, mx, my, 220); gr.addColorStop(0, 'rgba(255,140,26,.14)'); gr.addColorStop(1, 'rgba(255,140,26,0)'); g.fillStyle = gr; g.fillRect(mx - 220, my - 220, 440, 440); }
    raf = requestAnimationFrame(frame);
  }
  size(); addEventListener('resize', size);
  addEventListener('pointermove', e => { mx = e.clientX; my = e.clientY; }, { passive: true });
  addEventListener('pointerleave', () => { mx = my = -9999; });
  document.addEventListener('visibilitychange', () => { cancelAnimationFrame(raf); if (!document.hidden && !still) raf = requestAnimationFrame(frame); });
  if (still) { last = 0; frame(16); cancelAnimationFrame(raf); } else raf = requestAnimationFrame(frame);
})();
