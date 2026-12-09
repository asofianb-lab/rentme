'use strict';
/* Janelas e navegação: confirmações dentro da app, fichas em janela, separadores e setas no projeto,
   painel lateral de consulta, novo cliente sem sair do projeto, botão Voltar do navegador, caminho no topo e saídas para tablet. */

/* ---------- Janela de pergunta (substitui o confirm() do navegador) ---------- */
function wDialog(html, onKey) {
  document.getElementById('wdlg')?.remove();
  const ov = document.createElement('div'); ov.className = 'overlay'; ov.id = 'wdlg'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
  ov.innerHTML = html; document.body.appendChild(ov); return ov;
}
function askConfirm(msg, opt = {}) {
  return new Promise(res => {
    const s = String(msg), cut = s.search(/[?.!]\s|\?$|\n/), head = cut < 0 ? s : s.slice(0, cut + 1), rest = cut < 0 ? '' : s.slice(cut + 1).trim();
    const w = s.split(/\s+/)[0].toLowerCase(), labels = { apagar: 'Apagar', anular: 'Anular', retirar: 'Retirar', revogar: 'Revogar', desligar: 'Desligar', suspender: 'Suspender', gerar: 'Gerar', terminar: 'Terminar', aplicar: 'Aplicar', criar: 'Criar', repor: 'Repor', cancelar: 'Sim, cancelar' };
    const danger = ['apagar', 'anular', 'retirar', 'revogar', 'desligar', 'suspender', 'terminar', 'repor', 'cancelar'].includes(w);
    const ov = wDialog(`<div class="card pick wcfm"><h2>${esc(head)}</h2>${rest ? `<p class="note" style="white-space:pre-line">${esc(rest)}</p>` : ''}
      <div class="row" style="justify-content:flex-end;margin-top:14px"><button type="button" class="btn ghost" id="wc-no">Voltar</button><button type="button" class="btn ${danger ? 'danger' : ''}" id="wc-ok">${esc(opt.ok || labels[w] || 'Confirmar')}</button></div></div>`);
    const done = v => { ov.remove(); document.removeEventListener('keydown', key, true); res(v); };
    const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(false); } };
    document.addEventListener('keydown', key, true);
    ov.querySelector('#wc-no').onclick = () => done(false); ov.querySelector('#wc-ok').onclick = () => done(true);
    ov.addEventListener('mousedown', e => { if (e.target === ov) done(false); });
    ov.querySelector(danger ? '#wc-no' : '#wc-ok').focus();
  });
}
(function () {
  const native = window.confirm.bind(window); let cur = null, okMsg = null;
  document.addEventListener('click', e => { cur = e; setTimeout(() => { if (cur === e) cur = null; }, 0); }, true);
  window.confirm = function (msg) {
    if (okMsg !== null && okMsg === msg) { okMsg = null; return true; }
    if (!cur || !cur.target?.isConnected) return native(msg);
    const b = cur.target.closest?.('button,a,[data-act],tr,label') || cur.target, tag = b.tagName, sig = b.outerHTML;
    askConfirm(msg).then(yes => {
      if (!yes) return;
      const el = b.isConnected ? b : [...document.querySelectorAll(tag)].find(x => x.outerHTML === sig);
      if (!el) return;
      okMsg = msg; el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); setTimeout(() => { okMsg = null; }, 80);
    });
    return false;
  };
})();

/* ---------- Fichas (cliente, artigo, artista) em janela por cima da lista ---------- */
const fWin = (html, label) => `<div class="pmodal fmodal" data-pm="bg"><div class="pm-box" role="dialog" aria-modal="true" aria-label="${esc(label)}"><button type="button" class="pm-x" data-act="wClose">✕ Fechar</button>${html}</div></div>`;
function wrapFicha(name, key, arr, label) {
  const v = window[name]; window[name] = function () {
    const id = S[key];
    if (!id || !S[arr].some(x => x.id === id)) return v();
    S[key] = null; let list; try { list = v(); } finally { S[key] = id; }
    return list + fWin(v(), label);
  };
}
wrapFicha('viewClients', 'cSel', 'clients', 'Cliente');
(function () {
  const v = viewClients; viewClients = function () {
    const h = v(); if (!S.cNew || S.cSel) return h;
    const k = h.indexOf('<div class="card" style="margin-top:16px;background:var(--bg)"><h2>Novo cliente'); if (k < 0) return h;
    setTimeout(() => { if (!document.activeElement?.closest?.('.fmodal')) document.getElementById('c-name')?.focus(); }, 50);
    return h.slice(0, k) + '</div>' + fWin(h.slice(k, h.length - 6), 'Novo cliente');
  };
})(); wrapFicha('viewArtists', 'aSel', 'artists', 'Artista'); wrapFicha('viewInventory', 'invSel', 'items', 'Artigo');
function wCloseAll() { S.cNew = false; S.cSel = null; S.cEdit = false; S.aSel = null; S.aEdit = false; S.invSel = null; S.iEdit = false; S.invCalDate = null; S.peek = null; render(); }

/* ---------- Separadores, setas e caminho na janela ---------- */
const PTABS = [['resumo', 'Resumo'], ['material', 'Material'], ['equipa', 'Equipa'], ['dinheiro', 'Dinheiro'], ['ficheiros', 'Ficheiros']];
S.pTab = 'resumo'; S.pSeq = [];
const VIEW_LABEL = { projetos: 'Projetos', clientes: 'Clientes', inventario: 'Inventário', artistas: 'Artistas', hoje: 'Hoje' };
function pmClassify(n, cur) {
  const c = n.classList, tx = (n.tagName === 'H2' ? n.textContent : n.querySelector?.('h2')?.textContent || '').trim();
  if (c.contains('prog') || c.contains('prog-hint') || c.contains('grid2')) return 'resumo';
  if (c.contains('scroll') && /^Material/.test(n.textContent.trim())) return 'material';
  if (/^(Artistas|Equipa|Horários|Deslocações|Convites de agenda|Avisar a equipa)/.test(tx)) return 'equipa';
  if (/^Subcontratação/.test(tx)) return 'material';
  if (c.contains('sum') || c.contains('internal') || /^Pagamentos do cliente/.test(tx)) return 'dinheiro';
  if (/^(Ficheiros do projeto|Portal do cliente|Contrato de aluguer)/.test(tx) || (c.contains('row') && /Orçamento em PDF/.test(n.textContent))) return 'ficheiros';
  return cur;
}
function pmSetup(box) {
  const p = S.projects.find(x => x.id === S.sel); if (!p) return;
  if (S.pTabFor !== S.sel) { S.pTab = 'resumo'; S.pTabFor = S.sel; }
  const seq = []; for (const c of [...box.children]) { if (c.classList.contains('pm-x') || c.classList.contains('pm-bar')) continue; if (c.matches('.card[data-pid]')) seq.push(...c.children); else seq.push(c); }
  let cur = 'resumo'; for (const n of seq) { cur = pmClassify(n, cur); n.dataset.t = cur; if (cur !== S.pTab) n.classList.add('tabhide'); }
  const hint = box.querySelector('.prog-hint');
  if (S.pTab === 'resumo' && hint) hint.insertAdjacentHTML('afterend', `<div class="pm-kpi"><span><b>${eur(p.totals.total)}</b> total c/ IVA</span><span><b>${p.lines.length}</b> linhas de material</span><span><b>${(p.artists || []).length}</b> artistas</span>${p.conflicts.length ? `<span class="bad"><b>${p.conflicts.length}</b> conflito(s) de stock</span>` : ''}</div>`);
  const tabs = PTABS.map(([k, l]) => `<button type="button" role="tab" aria-selected="${S.pTab === k}" class="${S.pTab === k ? 'on' : ''}" data-act="pTab" data-tab="${k}">${l}${k === 'material' && p.lines.length ? ` <i>${p.lines.length}</i>` : ''}${k === 'equipa' && (p.artists || []).length ? ` <i>${p.artists.length}</i>` : ''}</button>`).join('');
  const i = S.pSeq.indexOf(S.sel), has = S.pSeq.length > 1 && i >= 0;
  const arrows = has ? `<span class="pm-nav"><button type="button" data-act="pNav" data-d="-1" ${i === 0 ? 'disabled' : ''} aria-label="Projeto anterior">‹</button><span>${i + 1} / ${S.pSeq.length}</span><button type="button" data-act="pNav" data-d="1" ${i === S.pSeq.length - 1 ? 'disabled' : ''} aria-label="Projeto seguinte">›</button></span>` : '';
  wBar(box, [['Projetos', 'projetos'], [p.name, S.pTab === 'resumo' ? '' : 'resumo'], S.pTab === 'resumo' ? null : [PTABS.find(t => t[0] === S.pTab)[1], '']].filter(Boolean), arrows, `<div class="pm-tabs" role="tablist" aria-label="Partes do projeto">${tabs}</div>`);
  /* ligações rápidas: ver o artigo e o cliente num painel lateral, e criar cliente sem sair daqui */
  for (const inp of box.querySelectorAll('input[data-line]')) { const td = inp.closest('tr')?.firstElementChild; if (td && !td.querySelector('.peekb')) td.insertAdjacentHTML('afterbegin', `<button type="button" class="peekb" data-peek="item:${inp.dataset.line}" title="Ver artigo ao lado" aria-label="Ver artigo ao lado">ⓘ</button>`); }
  const sel = box.querySelector('#f-clientsel'); if (sel && S.me.role !== 'funcionario') sel.insertAdjacentHTML('afterend', `<span class="pm-cli"><button type="button" class="btn ghost small" data-act="qClient">+ Novo cliente</button>${p.client_id ? `<button type="button" class="btn ghost small" data-peek="client:${p.client_id}">Ver cliente</button>` : ''}</span>`);
}
function wBar(box, crumbs, extra, tabsHtml) {
  box.querySelector('.pm-bar')?.remove();
  const x = box.querySelector('.pm-x');
  const cr = crumbs.map(([l, k], i) => i === crumbs.length - 1 ? `<b>${esc(l)}</b>` : k ? `<button type="button" class="crumb" data-crumb="${k}">${esc(l)}</button>` : `<span>${esc(l)}</span>`).join('<i class="sep">›</i>');
  const bar = document.createElement('div'); bar.className = 'pm-bar';
  bar.innerHTML = `<div class="pm-row"><div class="crumbs" role="navigation" aria-label="Caminho">${cr}</div>${extra || ''}</div>${tabsHtml || ''}`;
  bar.querySelector('.pm-row').appendChild(x); box.insertBefore(bar, box.firstChild);
}
function fichaSetup(box) {
  const kind = S.cNew && !S.cSel ? ['Clientes', 'win', 'Novo cliente'] : S.cSel ? ['Clientes', 'clientes', S.clients.find(c => c.id === S.cSel)?.name] : S.aSel ? ['Artistas', 'artistas', S.artists.find(a => a.id === S.aSel)?.name] : ['Inventário', 'inventario', S.items.find(i => i.id === S.invSel)?.name];
  wBar(box, [[kind[0], 'win'], [kind[2] || '', '']]);
}
(function () {
  const r0 = render; render = function () {
    r0();
    if (!S.me) return;
    const pm = document.querySelector('.pmodal:not(.fmodal) .pm-box');
    if (pm) { const top = pm.scrollTop; pmSetup(pm); pm.scrollTop = top; }
    const fm = document.querySelector('.fmodal .pm-box'); if (fm) fichaSetup(fm);
    peekDraw(); histSync();
  };
})();
document.addEventListener('click', e => {
  const t = e.target.closest?.('[data-act="pTab"],[data-act="pNav"],[data-act="wClose"],[data-crumb],[data-act="qClient"],[data-peek],[data-peekx]'); if (!t) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const top = () => { const b = document.querySelector('.pmodal .pm-box'); if (b) b.scrollTop = 0; };
  if (t.dataset.act === 'pTab') { S.pTab = t.dataset.tab; render(); return top(); }
  if (t.dataset.act === 'pNav') { const i = S.pSeq.indexOf(S.sel) + +t.dataset.d; if (S.pSeq[i]) { S.sel = S.pTabFor = S.pSeq[i]; S.peek = null; render(); top(); } return; }
  if (t.dataset.act === 'wClose') return wCloseAll();
  if (t.dataset.crumb) {
    const k = t.dataset.crumb;
    if (k === 'resumo') { S.pTab = 'resumo'; render(); return top(); }
    if (k === 'win') return wCloseAll();
    S.pOpen = false; S.peek = null; S.view = k; return render();
  }
  if (t.dataset.act === 'qClient') return quickClient();
  if (t.dataset.peek) { const [k, id] = t.dataset.peek.split(':'); S.peek = { k, id: +id }; return render(); }
  if (t.dataset.peekx !== undefined) { S.peek = null; return render(); }
}, true);
/* a ordem dos projetos que se vê no ecrã serve para as setas ‹ › */
function seqFrom(e) {
  const r = e.target.closest?.('[data-proj]'); if (!r || r.closest('.pmodal')) return;
  const ids = [...new Set([...document.querySelectorAll('[data-proj]')].filter(x => !x.closest('.pmodal')).map(x => +x.dataset.proj))];
  S.pSeq = ids.includes(+r.dataset.proj) ? ids : [];
}
document.addEventListener('click', seqFrom, true);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (document.getElementById('wdlg')) return;
    if (S.peek) { e.stopImmediatePropagation(); S.peek = null; return render(); }
    if (document.querySelector('.fmodal') && !document.querySelector('.overlay,#pal,#pos,#apos')) { e.stopImmediatePropagation(); return wCloseAll(); }
    return;
  }
  if (e.key === 'Enter' || e.key === ' ') seqFrom(e);
  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && S.pOpen && S.pSeq.length > 1) {
    const i = S.pSeq.indexOf(S.sel) + (e.key === 'ArrowLeft' ? -1 : 1); if (S.pSeq[i]) { e.preventDefault(); S.sel = S.pTabFor = S.pSeq[i]; render(); }
  }
}, true);
document.addEventListener('mousedown', e => { if (e.target.classList?.contains('fmodal')) wCloseAll(); });

/* ---------- Painel lateral de consulta ---------- */
function peekHtml() {
  const k = S.peek.k;
  if (k === 'item') {
    const i = S.items.find(x => x.id === S.peek.id); if (!i) return '';
    const p = S.projects.find(x => x.id === S.sel), a = i.kind !== 'kit' ? invAvail(i, p?.start || todayIso(), p?.end || p?.start || todayIso()) : null;
    const stock = i.kind === 'kit' ? '' : Object.entries(i.stock || {}).map(([w, n]) => `<tr><th>${esc((S.warehouses || []).find(x => x.id === +w)?.name || 'Armazém')}</th><td class="n">${n}</td></tr>`).join('');
    return `<h2>${esc(i.name)}</h2><p class="note">${esc(i.cat || '')}${i.kind === 'case' ? ' · Caixa' : i.kind === 'kit' ? ' · Kit' : ''}</p>
      ${i.has_image ? `<img class="pk-img" alt="" src="/api/items/${i.id}/image?v=${encodeURIComponent(i.image_credit || '')}">` : ''}
      ${a ? `<div class="pk-box ${a.free < 0 ? 'bad' : ''}"><b>${a.free}</b> livres nas datas deste projeto <span class="note">(${a.total} no total, ${a.used} reservados)</span></div>` : ''}
      ${stock ? `<table><tbody>${stock}</tbody></table>` : ''}
      ${S.me.role !== 'funcionario' && i.price_cents != null ? `<p class="note">${eur(i.price_cents)} por dia</p>` : ''}
      ${a?.uses?.length ? `<h3>Reservado em</h3><ul class="pk-ul">${a.uses.map(u => `<li><b>${esc(u.p.name)}</b> <span class="note">${fmt(u.p.start)} · ${u.qty} un.</span></li>`).join('')}</ul>` : ''}
      <button type="button" class="btn ghost small" data-pkgo="inventario:${i.id}">Abrir ficha completa</button>`;
  }
  const c = S.clients.find(x => x.id === S.peek.id); if (!c) return '';
  const ps = S.projects.filter(p => p.client_id === c.id).sort((a, b) => b.start.localeCompare(a.start));
  const ln = (l, v) => v ? `<tr><th>${l}</th><td>${esc(v)}</td></tr>` : '';
  return `<h2>${esc(c.name)}</h2><table><tbody>${ln('NIF', c.vat)}${ln('Contacto', c.contact)}${ln('Telefone', c.phone)}${ln('Email', c.email)}${ln('Morada', [c.address, [c.zip, c.city].filter(Boolean).join(' ')].filter(Boolean).join(', '))}${ln('Desconto', c.discount ? c.discount + ' %' : '')}${ln('Notas', c.notes)}</tbody></table>
    <h3>Projetos (${ps.length})</h3><ul class="pk-ul">${ps.slice(0, 6).map(p => `<li><b>${esc(p.name)}</b> <span class="note">${fmt(p.start)} · ${esc(p.status)}</span></li>`).join('') || '<li class="note">Sem projetos.</li>'}</ul>
    <button type="button" class="btn ghost small" data-pkgo="clientes:${c.id}">Abrir ficha completa</button>`;
}
function peekDraw() {
  document.getElementById('peek')?.remove();
  if (!S.peek || !S.pOpen) { S.peek = null; return; }
  const h = peekHtml(); if (!h) { S.peek = null; return; }
  const d = document.createElement('aside'); d.id = 'peek'; d.setAttribute('aria-label', 'Consulta rápida');
  d.innerHTML = `<button type="button" class="pk-x" data-peekx aria-label="Fechar painel">✕</button>${h}`;
  document.body.appendChild(d);
}
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-pkgo]'); if (!b) return;
  const [v, id] = b.dataset.pkgo.split(':'); S.peek = null; S.pOpen = false; S.view = v; S[v === 'clientes' ? 'cSel' : 'invSel'] = +id; S.menuOpen = false; render();
}, true);

/* ---------- Novo cliente sem sair do projeto ---------- */
function quickClient() {
  const f = (id, l, ph = '', type = 'text') => `<label>${l}<input id="qc-${id}" type="${type}" maxlength="200" placeholder="${ph}"></label>`;
  const ov = wDialog(`<div class="card pick"><h2>Novo cliente</h2><p class="note">Fica guardado na lista de clientes e escolhido neste projeto.</p>
    <div class="grid2">${f('name', 'Nome', 'Nome da empresa ou pessoa')}${f('vat', 'NIF')}${f('email', 'Email', '', 'email')}${f('phone', 'Telefone', '', 'tel')}</div><label style="display:block;margin-top:8px">Morada<input id="qc-address" maxlength="200"></label>
    <p class="err" id="qc-err" role="alert"></p><div class="row" style="justify-content:flex-end"><button type="button" class="btn ghost" id="qc-x">Cancelar</button><button type="button" class="btn" id="qc-ok">Guardar e escolher</button></div></div>`);
  const close = () => { ov.remove(); document.removeEventListener('keydown', key, true); };
  const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } };
  document.addEventListener('keydown', key, true);
  ov.querySelector('#qc-x').onclick = close; ov.addEventListener('mousedown', e => { if (e.target === ov) close(); });
  const g = id => ov.querySelector('#qc-' + id).value.trim();
  ov.querySelector('#qc-ok').onclick = async () => {
    if (!g('name')) { ov.querySelector('#qc-err').textContent = 'Escreva o nome do cliente.'; ov.querySelector('#qc-name').focus(); return; }
    try {
      const r = await api('POST', '/api/clients', { name: g('name'), vat: g('vat'), email: g('email'), phone: g('phone'), address: g('address'), zip: '', city: '', contact: '', notes: '', kind: 'final', discount: 0 });
      await api('PUT', `/api/projects/${S.sel}`, { client_id: r.id }); close(); toast('Cliente criado e escolhido.'); await load(); render();
    } catch (e) { ov.querySelector('#qc-err').textContent = e.message; }
  };
  ov.querySelector('#qc-name').focus();
}

/* ---------- Botão Voltar do navegador e do telemóvel ---------- */
let hLast = null, hBusy = false;
const hState = () => ({ v: S.view, w: S.pOpen ? 'p' : S.cNew ? 'n' : S.cSel ? 'c' : S.aSel ? 'a' : S.invSel ? 'i' : '', id: S.pOpen ? S.sel : S.cSel || S.aSel || S.invSel || 0 });
function histSync() {
  if (hBusy || !S.me) return;
  const s = hState(), base = s.v + '|' + s.w;
  if (!hLast) { history.replaceState({ rc: s }, ''); }
  else if (base !== hLast.v + '|' + hLast.w) history.pushState({ rc: s }, '');
  else if (s.id !== hLast.id) history.replaceState({ rc: s }, '');
  hLast = s;
}
window.addEventListener('popstate', e => {
  const s = e.state?.rc; if (!s || !S.me) return;
  hBusy = true;
  S.peek = null; S.pOpen = s.w === 'p'; S.cNew = s.w === 'n'; S.cSel = s.w === 'c' ? s.id : null; S.aSel = s.w === 'a' ? s.id : null; S.invSel = s.w === 'i' ? s.id : null;
  S.cEdit = S.aEdit = S.iEdit = false; S.menuOpen = false; S.view = s.v; if (s.w === 'p') S.sel = s.id;
  hLast = s; render(); hBusy = false;
  if (s.v === 'saidas' && typeof loadChecks === 'function') act(loadChecks);
});

/* ---------- Saída e devolução em modo tablet ---------- */
try { S.chkBig = localStorage.getItem('rc_chkbig'); } catch { S.chkBig = null; }
const chkIsBig = () => S.chkBig === '1' || (S.chkBig === null && matchMedia('(pointer:coarse)').matches && innerWidth >= 600);
(function () {
  const v0 = viewChecks;
  viewChecks = function () {
    const swap = `<button type="button" class="btn ghost small" data-act="chkBig">${chkIsBig() ? 'Ver como tabela' : 'Modo tablet (botões grandes)'}</button>`;
    if (!chkIsBig()) return v0().replace(/(<div class="head">[\s\S]*?)<\/div><\/div>/, `$1</div><div>${swap}</div></div>`);
    const st = chkState() || {}, mode = st.mode || 'out', list = chkProjects(), c = S.chk, rows = c?.rows || [];
    const cur = r => mode === 'out' ? r.out_qty : r.in_qty, max = r => mode === 'out' ? r.qty : r.out_qty;
    const sum = (f) => rows.reduce((s, r) => s + f(r), 0), done = sum(cur), all = sum(max), left = rows.filter(r => cur(r) < max(r)).length;
    return `<div class="head"><div><h1>Saída e devolução</h1></div><div>${swap}</div></div>
    <div class="chkbig">
      <select id="chk-proj" class="cb-proj" aria-label="Projeto"><option value="">Escolha o projeto…</option>${list.map(p => `<option value="${p.id}" ${+st.pid === p.id ? 'selected' : ''}>${esc(p.name)} · ${fmt(p.start)}</option>`).join('')}</select>
      <div class="cb-mode" role="group" aria-label="Modo"><button type="button" class="${mode === 'out' ? 'on' : ''}" data-chk="mode" data-mode="out">Saída</button><button type="button" class="${mode === 'in' ? 'on' : ''}" data-chk="mode" data-mode="in">Devolução</button></div>
      ${c && rows.length ? `<div class="cb-sum"><div class="cb-bar"><i style="width:${all ? Math.round(done / all * 100) : 0}%"></i></div><b>${done} / ${all}</b> unidades ${mode === 'out' ? 'saídas' : 'devolvidas'}</div>
        ${left ? `<button type="button" class="cb-all" data-act="chkAll">${mode === 'out' ? 'Dar saída a tudo' : 'Marcar tudo como devolvido'}</button>` : `<div class="ok cb-ok">✔ ${mode === 'out' ? 'Todo o material saiu.' : 'Todo o material voltou.'}</div>`}
        <ul class="cb-list">${rows.map(r => { const n = cur(r), m = max(r), miss = r.out_qty > r.in_qty && r.in_qty > 0;
          return `<li class="${n >= m && m > 0 ? 'full' : ''}"><div class="cb-name"><b>${esc(r.name)}</b>${miss ? `<span class="note bad">Em falta: ${r.out_qty - r.in_qty}</span>` : ''}<span class="note">Reservado ${r.qty} · Saiu ${r.out_qty} · Devolvido ${r.in_qty}</span></div>
          <div class="cb-ctl"><button type="button" data-chk="d" data-item="${r.item_id}" data-d="-1" ${n <= 0 ? 'disabled' : ''} aria-label="Menos uma unidade de ${esc(r.name)}">−</button><output>${n}<small>/${m}</small></output><button type="button" data-chk="d" data-item="${r.item_id}" data-d="1" ${n >= m ? 'disabled' : ''} aria-label="Mais uma unidade de ${esc(r.name)}">+</button></div></li>`; }).join('')}</ul>
        <p style="margin:14px 0 0"><a class="btn ghost" href="/api/checks/${st.pid}/sheet.pdf" target="_blank" rel="noopener">Folha de processo (PDF)</a></p>`
        : c ? '<p class="note">Este projeto não tem material do armazém.</p>' : '<p class="note cb-empty">Escolha o projeto para começar.</p>'}
    </div>`;
  };
})();
document.addEventListener('click', async e => {
  const t = e.target.closest?.('[data-act="chkBig"],[data-act="chkAll"]'); if (!t) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (t.dataset.act === 'chkBig') { S.chkBig = chkIsBig() ? '0' : '1'; try { localStorage.setItem('rc_chkbig', S.chkBig); } catch { } return render(); }
  const st = chkState(); if (!st?.pid || !S.chk) return;
  const mode = st.mode || 'out', todo = S.chk.rows.filter(r => (mode === 'out' ? r.out_qty < r.qty : r.in_qty < r.out_qty));
  if (!(await askConfirm(mode === 'out' ? `Dar saída a todo o material deste projeto? Fica tudo marcado como saído (${todo.length} artigo${todo.length === 1 ? '' : 's'} por sair).` : `Marcar tudo como devolvido? Fica tudo marcado como devolvido (${todo.length} artigo${todo.length === 1 ? '' : 's'}).`, { ok: mode === 'out' ? 'Dar saída' : 'Marcar devolvido' }))) return;
  act(async () => { for (const r of todo) S.chk = await api('POST', '/api/checks/' + st.pid, { item_id: r.item_id, mode, qty: mode === 'out' ? r.qty : r.out_qty }); toast(mode === 'out' ? 'Todo o material saiu.' : 'Todo o material voltou.'); });
}, true);

/* ---------- Saídas avulsas: material em blocos (modo caixa) ---------- */
S.ltq = ''; S.ltc = '';
(function () {
  const lf = loanForm;
  loanForm = function (F, cur, here, items) {
    const q = S.ltq.trim().toLowerCase(), cats = [...new Set(items.map(i => i.cat))].sort();
    const tile = i => { const on = F.item_id === i.id, show = (!q || i.name.toLowerCase().includes(q)) && (!S.ltc || i.cat === S.ltc);
      return `<button type="button" class="pos-tile lt-t ${on ? 'sel' : ''}" data-lt="${i.id}" data-n="${esc(i.name.toLowerCase())}" data-c="${esc(i.cat)}" style="--c:${catColor(i.cat)};${show ? '' : 'display:none'}" aria-pressed="${on}">
        ${i.has_image ? `<img alt="" loading="lazy" src="/api/items/${i.id}/image?v=${encodeURIComponent(i.image_credit || '')}">` : `<span class="pos-ph">${esc(i.name.slice(0, 2).toUpperCase())}</span>`}<b>${esc(i.name)}</b>${on ? `<i class="pos-n">${esc(F.qty)}</i>` : ''}</button>`; };
    return `<div class="card lt-card"><h2>Escolha o material</h2><p class="note">Toque num bloco para escolher. Volte a tocar para somar mais uma unidade.</p>
      <div class="tools"><input id="lt-q" type="search" placeholder="Procurar material…" value="${esc(S.ltq)}" aria-label="Procurar material"><select id="lt-c" aria-label="Categoria"><option value="">Todas as categorias</option>${cats.map(c => `<option ${S.ltc === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
      <div class="pos-grid lt-grid">${items.map(tile).join('')}</div></div>` + lf(F, cur, here, items);
  };
})();
document.addEventListener('click', e => {
  const t = e.target.closest?.('[data-lt]'); if (!t) return;
  const id = +t.dataset.lt, F = S.lForm, it = S.items.find(i => i.id === id); if (!it) return;
  if (F.item_id === id && !F.unit) F.qty = String((parseInt(F.qty) || 0) + 1); else { F.item = it.name; F.item_id = id; F.qty = '1'; F.unit = ''; }
  render(); document.getElementById('l-form')?.scrollIntoView({ block: 'nearest' });
}, true);
document.addEventListener('input', e => { if (e.target.id !== 'lt-q') return; S.ltq = e.target.value; ltFilter(); });
document.addEventListener('change', e => { if (e.target.id === 'lt-c') { S.ltc = e.target.value; ltFilter(); } });
function ltFilter() { const q = S.ltq.trim().toLowerCase(); document.querySelectorAll('.lt-t').forEach(b => { b.style.display = (!q || b.dataset.n.includes(q)) && (!S.ltc || b.dataset.c === S.ltc) ? '' : 'none'; }); }
