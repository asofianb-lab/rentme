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
