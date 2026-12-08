'use strict';
/* Polimento visual: cor por categoria, tabelas em cartões no telemóvel, filtros guardados. */
const CAT_COLORS = ['#f59e0b', '#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#fb923c', '#60a5fa', '#facc15', '#2dd4bf', '#f87171'];
/* a mesma categoria tem sempre a mesma cor em toda a app (blocos, lista, projeto) */
function catColor(cat) { const t = String(cat || 'Sem categoria').split(' > ')[0]; let h = 0; for (const c of t) h = (h * 31 + c.charCodeAt(0)) >>> 0; return CAT_COLORS[h % CAT_COLORS.length]; }
function catDot(cat) { return cat ? `<i class="cdot" style="background:${catColor(cat)}" aria-hidden="true"></i>` : ''; }

/* filtros e vista guardados neste dispositivo */
const SAVED = ['stFilter', 'aSearch', 'cSearch', 'eSearch', 'sSearch', 'fFilter', 'rFilter', 'xFilter'];
try { const sv = JSON.parse(localStorage.getItem('rc_filters') || '{}'); for (const k of SAVED) if (typeof sv[k] === 'string') S[k] = sv[k]; } catch { }

(function () {
  const r0 = render;
  render = function () {
    r0();
    try { const o = {}; for (const k of SAVED) if (typeof S[k] === 'string' && S[k]) o[k] = S[k]; localStorage.setItem('rc_filters', JSON.stringify(o)); } catch { }
    /* no telemóvel as tabelas viram cartões: cada célula leva o nome da coluna */
    if (!matchMedia('(max-width:820px)').matches) return;
    document.querySelectorAll('.scroll > table:not(.nocards)').forEach(t => {
      const heads = [...t.querySelectorAll('thead th')].map(h => h.textContent.trim()); if (heads.length < 3) return;
      t.classList.add('rcards');
      t.querySelectorAll('tbody tr').forEach(tr => [...tr.children].forEach((td, i) => { if (td.tagName === 'TD' && !td.hasAttribute('colspan')) td.dataset.label = heads[i] || ''; }));
    });
  };
})();

/* Fundo da app: escolhido pela empresa (Administração) e igual para todos os utilizadores dela */
const BG_PRESETS = [['dinamico', 'Dinâmico', '255,140,26', '88,130,255'], ['aurora', 'Aurora', '56,189,248', '52,211,153'], ['por-do-sol', 'Pôr do sol', '251,113,133', '251,146,60'], ['floresta', 'Floresta', '52,211,153', '132,204,22'], ['oceano', 'Oceano', '59,130,246', '34,211,238'], ['solido', 'Liso', '', '']];
function applyBg(v) {
  const r = document.documentElement; v = v || 'dinamico';
  if (/^#[0-9a-f]{6}$/i.test(v)) {
    const n = parseInt(v.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255], mix = (k, t) => c.map((x, i) => Math.round(x + (t[i] - x) * k)).join(',');
    r.dataset.bg = 'custom'; r.style.setProperty('--g1', c.join(',')); r.style.setProperty('--g2', mix(.35, [255, 255, 255])); r.style.setProperty('--g3', mix(.4, [0, 0, 0])); r.style.setProperty('--g4', mix(.6, [255, 255, 255]));
  } else { r.dataset.bg = v; ['--g1', '--g2', '--g3', '--g4'].forEach(k => r.style.removeProperty(k)); }
}
function bgCard() {
  if (S.me?.role !== 'admin') return '';
  const cur = S.settings?.bg || 'dinamico', custom = /^#/.test(cur);
  return `<div class="card" style="margin-top:16px"><h2>Fundo da aplicação</h2><p class="note">Escolha o fundo que todos os utilizadores da empresa vão ver.</p>
    <div class="bgpick">${BG_PRESETS.map(([k, l, a, b]) => `<button type="button" class="bgopt ${cur === k ? 'on' : ''}" data-bg="${k}" aria-pressed="${cur === k}"><i style="background:${a ? `radial-gradient(circle at 25% 30%,rgb(${a}),transparent 65%),radial-gradient(circle at 75% 70%,rgb(${b}),transparent 65%),var(--bg)` : 'var(--bg)'}"></i><span>${l}</span></button>`).join('')}</div>
    <div class="row"><label>Cor própria <input type="color" id="bg-color" value="${custom ? cur : '#ff8c1a'}"></label><button class="btn ghost" data-bg="custom">Usar esta cor${custom ? ' ✓' : ''}</button></div></div>
  <div class="card" style="margin-top:16px"><h2>Orçamento em PDF</h2><label class="chk"><input type="checkbox" id="qp-photos" ${S.settings?.quote_photos !== false ? 'checked' : ''}> Mostrar a foto de cada artigo no orçamento</label><p class="note">Usa a cor e o logótipo da empresa (Dados da empresa). Só entram fotos leves, para o PDF não ficar pesado.</p></div>
  <div class="card" style="margin-top:16px"><h2>Cor dos botões</h2><p class="note">Cor dos botões, separadores e destaques para todos os utilizadores da empresa.</p>
    <div class="bgpick">${ACCENTS.map(([c, l]) => `<button type="button" class="bgopt ${(S.settings?.accent || '') === c ? 'on' : ''}" data-accent="${c}" aria-pressed="${(S.settings?.accent || '') === c}"><i style="background:${c || '#ff8c1a'}"></i><span>${l}</span></button>`).join('')}</div>
    <div class="row"><label>Cor própria <input type="color" id="ac-color" value="${/^#/.test(S.settings?.accent || '') ? S.settings.accent : '#ff8c1a'}"></label><button class="btn ghost" data-accent="custom">Usar esta cor</button></div></div>`;
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-bg]'); if (!t) return;
  const v = t.dataset.bg === 'custom' ? document.getElementById('bg-color').value : t.dataset.bg;
  act(() => api('PUT', '/api/settings', { bg: v }));
});
(function () { const r0 = render; render = function () { if (S.settings) applyBg(S.settings.bg); r0(); }; })();

const ACCENTS = [['', 'Laranja'], ['#2563eb', 'Azul'], ['#7c3aed', 'Violeta'], ['#db2777', 'Rosa'], ['#16a34a', 'Verde'], ['#0d9488', 'Turquesa'], ['#dc2626', 'Vermelho'], ['#475569', 'Cinzento']];
function applyAccent(v) {
  const st = document.documentElement.style, keys = ['--accent', '--accent-hover', '--accent-ink', '--accent-bg'];
  if (!/^#[0-9a-f]{6}$/i.test(v || '')) return keys.forEach(k => st.removeProperty(k));
  const n = parseInt(v.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255], lum = (.299 * c[0] + .587 * c[1] + .114 * c[2]) / 255;
  const lighter = c.map(x => Math.min(255, Math.round(x + (255 - x) * .18))).join(',');
  st.setProperty('--accent', v); st.setProperty('--accent-hover', `rgb(${lighter})`); st.setProperty('--accent-ink', lum > .6 ? '#1d1204' : '#ffffff'); st.setProperty('--accent-bg', `rgba(${c.join(',')},.14)`);
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-accent]'); if (!t) return;
  const v = t.dataset.accent === 'custom' ? document.getElementById('ac-color').value : t.dataset.accent;
  act(() => api('PUT', '/api/settings', { accent: v }));
});
(function () { const r0 = render; render = function () { if (S.settings) applyAccent(S.settings.accent); r0(); }; })();

document.addEventListener('change', e => { if (e.target.id === 'qp-photos') act(() => api('PUT', '/api/settings', { quote_photos: e.target.checked })); });
