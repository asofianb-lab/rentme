'use strict';
/* Menu em blocos que se recolhem, botão "+" de criação rápida e pesquisa global em janela (Ctrl+K). */

/* ---------- Menu em 4 blocos ---------- */
const NAV_BLOCKS = [['Dia a dia', ['hoje', 'projetos', 'disponibilidade', 'saidas', 'avarias']], ['Cadastros', ['clientes', 'inventario', 'artistas', 'funcionarios', 'fornecedores']], ['Dinheiro', ['financeiro', 'despesas', 'recibos', 'compras', 'relatorios']], ['Mais', ['emprestimos', 'transferencias', 'parceiros', 'utilizadores']]];
try { S.navOpen = JSON.parse(localStorage.getItem('rc_nav') || '{}'); } catch { S.navOpen = {}; }
function navBlocks(groups) {
  const flat = new Map(groups.flatMap(g => g[1]).map(([k, l]) => [k, l]));
  S.navList = [...flat.entries()];
  const out = NAV_BLOCKS.map(([g, ks]) => [g, ks.filter(k => flat.has(k)).map(k => [k, flat.get(k)])]).filter(g => g[1].length);
  const used = new Set(out.flatMap(g => g[1].map(x => x[0])));   // qualquer entrada nova que não esteja nos blocos vai para "Mais"
  const rest = [...flat].filter(([k]) => !used.has(k)); if (rest.length) (out.find(g => g[0] === 'Mais') || (out.push(['Mais', []]), out[out.length - 1]))[1].push(...rest);
  return out;
}
const navIsOpen = (g, list) => S.navOpen[g] ?? (g === 'Dia a dia' || list.some(([k]) => k === S.view));
function navHead(g, list) {
  const open = navIsOpen(g, list);
  return `<button type="button" class="navgrp ng" data-ng="${esc(g)}" aria-expanded="${open}"><span>${g}</span><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" class="${open ? 'op' : ''}"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>`;
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-ng]'); if (!t) return;
  const g = t.dataset.ng, list = (S.navList && NAV_BLOCKS.find(b => b[0] === g)?.[1].filter(k => S.navList.some(x => x[0] === k)).map(k => [k])) || [];
  S.navOpen[g] = !navIsOpen(g, list); try { localStorage.setItem('rc_nav', JSON.stringify(S.navOpen)); } catch { }
  render();
});

/* ---------- Criar rápido ---------- */
function quickActions() {
  const has = k => (S.navList || []).some(x => x[0] === k), admin = S.me?.role === 'admin', out = [];
  const go = (view, flag, focus) => () => { S.pOpen = false; S.menuOpen = false; S.view = view; if (flag) S[flag] = true; render(); for (const ms of [60, 300]) setTimeout(() => { const n = document.querySelector(focus); if (n && document.activeElement !== n && !document.getElementById('pal')) { n.scrollIntoView({ block: 'center' }); n.focus(); } }, ms); };
  if (has('projetos')) out.push({ label: 'Novo projeto', kw: 'novo criar adicionar projeto evento orcamento', run: () => act(async () => { const p = await api('POST', '/api/projects', { name: 'Novo projeto', client: '', start: todayIso(), end: todayIso() }); S.view = 'projetos'; S.sel = p.id; S.pOpen = true; S.menuOpen = false; }) });
  if (has('clientes')) out.push({ label: 'Novo cliente', kw: 'novo criar adicionar cliente empresa', run: go('clientes', 'cNew', '#c-name') });
  if (has('inventario') && admin) out.push({ label: 'Novo artigo', kw: 'novo criar adicionar artigo material equipamento inventario', run: go('inventario', 'iNew', '#n-name') });
  if (has('artistas') && admin) out.push({ label: 'Novo artista', kw: 'novo criar adicionar artista banda dj', run: go('artistas', 'aNew', '#a-name') });
  if (has('despesas')) out.push({ label: 'Nova despesa', kw: 'nova criar adicionar despesa gasto', run: go('despesas', null, '#x-project') });
  return out;
}
function ensureFab() {
  let f = document.getElementById('fab');
  if (!f) {
    f = document.createElement('div'); f.id = 'fab';
    f.innerHTML = '<div class="fab-menu" id="fab-menu" role="menu" hidden></div><button type="button" class="fab-btn" id="fab-btn" aria-label="Criar ou pesquisar" aria-haspopup="menu" aria-expanded="false" title="Criar ou pesquisar">+</button>';
    document.body.appendChild(f);
  }
  f.hidden = !(S.me && S.me.role !== 'funcionario' && document.querySelector('.app'));
}
function fabClose() { const m = document.getElementById('fab-menu'); if (m) m.hidden = true; document.getElementById('fab-btn')?.setAttribute('aria-expanded', 'false'); }
document.addEventListener('click', e => {
  const btn = e.target.closest('#fab-btn');
  if (btn) {
    const m = document.getElementById('fab-menu'), open = m.hidden;
    if (open) { m.innerHTML = `<button type="button" role="menuitem" data-fab="search">Pesquisar <kbd>Ctrl K</kbd></button>` + quickActions().map((a, i) => `<button type="button" role="menuitem" data-fab="${i}">${esc(a.label)}</button>`).join(''); m.hidden = false; btn.setAttribute('aria-expanded', 'true'); m.querySelector('button')?.focus(); }
    else fabClose();
    return;
  }
  const it = e.target.closest('[data-fab]');
  if (it) { const k = it.dataset.fab; fabClose(); return k === 'search' ? palOpen() : quickActions()[+k]?.run(); }
  if (!e.target.closest('#fab')) fabClose();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.getElementById('fab-menu')?.hidden) { fabClose(); document.getElementById('fab-btn')?.focus(); } });

/* ---------- Pesquisa global em janela ---------- */
S.pal = null;
function palItems(q) {
  const n = gNorm(q).trim(), has = (...f) => gNorm(f.join(' ')).includes(n), out = [], sec = (t, rows) => rows.length && out.push({ sec: t }, ...rows);
  sec('Criar', quickActions().filter(a => !n || has(a.label, a.kw)).map(a => ({ t: '+', label: a.label, run: a.run })));
  if (n.length >= 2) {
    const nw = (a, l) => a.slice(0, l);
    sec('Projetos', nw(S.projects.filter(p => has(p.name, p.client, p.location)), 5).map(p => ({ t: 'Projeto', label: p.name, sub: `${fmt(p.start)} · ${p.status}${p.client ? ' · ' + p.client : ''}`, run: () => { S.view = 'projetos'; S.sel = p.id; S.pOpen = true; S.menuOpen = false; render(); } })));
    if (S.navList?.some(x => x[0] === 'projetos')) sec('Criar projeto para…', nw(S.clients.filter(c => has(c.name)), 2).map(c => ({ t: '+', label: `Novo projeto para ${c.name}`, run: () => act(async () => { const p = await api('POST', '/api/projects', { name: 'Novo projeto', client: c.name, start: todayIso(), end: todayIso() }); S.view = 'projetos'; S.sel = p.id; S.pOpen = true; S.menuOpen = false; }) })));
    const go = (t, view, key, arr, sub) => sec(t, nw(arr, 5).map(x => ({ t, label: x.name, sub: sub(x), run: () => { S.pOpen = false; S.view = view; S[key] = x.id; S.menuOpen = false; render(); window.scrollTo(0, 0); } })));
    if (S.me.role !== 'funcionario') {
      go('Cliente', 'clientes', 'cSel', S.clients.filter(c => has(c.name, c.vat, c.contact, c.email, c.phone)), c => c.vat || c.email || '');
      go('Material', 'inventario', 'invSel', S.items.filter(i => has(i.name, i.cat)), i => i.cat);
      go('Colaborador', 'funcionarios', 'eSel', S.employees.filter(e => has(e.name, e.role, e.phone)), e => e.role || '');
      go('Artista', 'artistas', 'aSel', S.artists.filter(x => has(x.name, x.genre)), x => x.genre || '');
      go('Fornecedor', 'fornecedores', 'sSel', extWh().filter(w => has(w.name, w.vat, w.contact)), w => w.contact || '');
    }
  }
  sec('Ir para', (S.navList || []).filter(([k, l]) => !n || has(l)).slice(0, n ? 6 : 20).map(([k, l]) => ({ t: 'Página', label: l, run: () => { S.pOpen = false; S.menuOpen = false; S.view = k; render(); window.scrollTo(0, 0); } })));
  return out;
}
function palDraw() {
  const el = document.getElementById('pal'); if (!el) return;
  const items = palItems(S.pal.q), real = items.filter(x => !x.sec); S.pal.items = real; S.pal.i = Math.max(0, Math.min(S.pal.i, real.length - 1));
  let k = -1;
  el.querySelector('#pal-list').innerHTML = real.length ? items.map(x => x.sec ? `<div class="pal-sec" role="presentation">${esc(x.sec)}</div>` : (k++, `<button type="button" role="option" id="pal-o${k}" class="pal-it ${k === S.pal.i ? 'on' : ''}" aria-selected="${k === S.pal.i}" data-pal="${k}"><span class="pal-t">${esc(x.t)}</span><span class="pal-l">${esc(x.label)}${x.sub ? `<small>${esc(x.sub)}</small>` : ''}</span></button>`)).join('') : '<p class="note" style="padding:14px">Sem resultados.</p>';
  el.querySelector('#pal-q').setAttribute('aria-activedescendant', real.length ? 'pal-o' + S.pal.i : '');
  el.querySelector('.pal-it.on')?.scrollIntoView({ block: 'nearest' });
}
function palOpen() {
  if (!S.me || S.me.role === 'funcionario' || document.getElementById('pal')) return;
  S.pal = { q: '', i: 0, prev: document.activeElement };
  const el = document.createElement('div'); el.id = 'pal';
  el.innerHTML = '<div class="pal-box" role="dialog" aria-modal="true" aria-label="Pesquisa global"><input id="pal-q" type="search" role="combobox" aria-expanded="true" aria-controls="pal-list" placeholder="Pesquisar projetos, clientes, material… ou criar algo" autocomplete="off" aria-label="Pesquisar"><div id="pal-list" role="listbox"></div><div class="pal-foot note">↑ ↓ para escolher · Enter para abrir · Esc para fechar</div></div>';
  document.body.appendChild(el); palDraw(); el.querySelector('#pal-q').focus();
}
function palClose() { const p = S.pal?.prev; document.getElementById('pal')?.remove(); S.pal = null; p?.focus?.(); }
function palRun(i) { const it = S.pal?.items?.[i]; if (!it) return; palClose(); it.run(); }
document.addEventListener('click', e => {
  if (!S.pal) return; const it = e.target.closest('[data-pal]'); if (it) return palRun(+it.dataset.pal);
  if (e.target.id === 'pal') palClose();
});
document.addEventListener('input', e => { if (S.pal && e.target.id === 'pal-q') { S.pal.q = e.target.value; S.pal.i = 0; palDraw(); } });
document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
  if (!S.pal && S.me && S.me.role !== 'funcionario' && (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey))) { e.preventDefault(); e.stopImmediatePropagation(); return palOpen(); }
  if (!S.pal) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return palClose(); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = S.pal.items.length; if (n) { S.pal.i = (S.pal.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; palDraw(); } }
  else if (e.key === 'Enter') { e.preventDefault(); palRun(S.pal.i); }
  else if (e.key === 'Tab') { e.preventDefault(); }
}, true);

(function () { const r0 = render; render = function () { r0(); ensureFab(); }; })();
