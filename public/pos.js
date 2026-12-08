'use strict';
/* Modo caixa (POS) para juntar material a um projeto: mosaicos grandes, toque para somar, talão ao lado. */
S.pos = null;
const POS_COLORS = ['#f59e0b', '#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#fb923c', '#60a5fa', '#facc15'];
const posProj = () => S.projects.find(p => p.id === S.sel);
const posTop = c => String(c || 'Sem categoria').split(' > ')[0];
const posQty = (p, id, wh) => p.lines.filter(l => l.item_id === id && (wh == null || l.warehouse_id === wh)).reduce((s, l) => s + l.qty, 0);
function posFree(i, p, wh) {
  if (i.kind === 'kit') return null;
  const w = S.warehouses.find(x => x.id === wh);
  if (w?.external) { const e = i.ext_stock?.[wh]; return e ? e.qty : null; }
  const total = i.usable_by?.[wh] ?? i.stock?.[wh] ?? 0, used = S.projects.filter(q => q.status !== 'Cancelado' && q.start <= p.end && q.end >= p.start).reduce((s, q) => s + q.lines.filter(l => l.item_id === i.id && l.warehouse_id === wh).reduce((a, l) => a + l.qty, 0), 0);
  return total - used;
}
function posOpen() {
  const p = posProj(); if (!p) return;
  const tot = id => S.items.reduce((a, i) => a + (i.usable_by?.[id] ?? i.stock?.[id] ?? 0), 0), w = S.addWh ?? [...intWh()].sort((a, b) => tot(b.id) - tot(a.id))[0]?.id;
  S.pos = { cat: 'all', q: '', wh: w, mult: 1, ticket: false };
  document.body.style.overflow = 'hidden'; posDraw();
}
async function posClose() {
  S.pos = null; document.getElementById('pos')?.remove(); document.body.style.overflow = '';
  try { await load(); } catch { } render();
}
function posTiles(p) {
  const P = S.pos, q = P.q.trim().toLowerCase();
  let list = S.items.filter(i => i.kind !== 'case' || true);
  if (q) list = list.filter(i => (i.name + ' ' + i.cat).toLowerCase().includes(q));
  else if (P.cat === 'kits') list = list.filter(i => i.kind === 'kit');
  else if (P.cat === 'sel') list = list.filter(i => posQty(p, i.id) > 0);
  else if (P.cat !== 'all') list = list.filter(i => posTop(i.cat) === P.cat && i.kind !== 'kit');
  const colorOf = c => POS_COLORS[[...new Set(S.items.map(i => posTop(i.cat)))].indexOf(posTop(c)) % POS_COLORS.length];
  return list.map(i => {
    const n = posQty(p, i.id, i.kind === 'kit' ? null : P.wh), free = posFree(i, p, P.wh), col = colorOf(i.cat);
    const low = free !== null && free <= 0;
    return `<div class="pos-tile ${n ? 'sel' : ''} ${low ? 'low' : ''}" style="--c:${col}" data-pos="add" data-id="${i.id}" tabindex="0" role="button" aria-label="Adicionar ${esc(i.name)}">
      ${n ? `<span class="pos-badge">${n}</span>` : ''}
      ${i.has_image ? `<img src="/api/items/${i.id}/image?v=${encodeURIComponent(i.image_credit || '')}${S.iiv || ''}" alt="" loading="lazy">` : `<span class="pos-ph">${esc(i.name.trim().slice(0, 2).toUpperCase())}</span>`}
      <b>${esc(i.name)}</b>
      <span class="pos-meta">${i.kind === 'kit' ? 'Kit · adiciona o conteúdo' : i.kind === 'case' ? 'Caixa' : ''}</span>
      <span class="pos-free ${low ? 'bad' : ''}">${free === null ? '' : free <= 0 ? (free < 0 ? 'Falta ' + -free : 'Esgotado') : free + ' livres'}</span>
      ${n && i.kind !== 'kit' ? `<span class="pos-step"><button type="button" data-pos="dec" data-id="${i.id}" aria-label="Menos um">−</button><button type="button" data-pos="inc" data-id="${i.id}" aria-label="Mais um">+</button></span>` : ''}
    </div>`;
  }).join('') || '<p class="note" style="grid-column:1/-1;padding:20px">Nada encontrado.</p>';
}
function posTicket(p) {
  const t = p.totals, nm = l => esc(l.name) + (S.warehouses.length > 2 || l.external ? ` <span class="note">${esc(S.warehouses.find(w => w.id === l.warehouse_id)?.name || '')}</span>` : '');
  return `<div class="pos-ticket-h"><b>Talão</b><span class="note">${fmt(p.start)}${p.end !== p.start ? ' a ' + fmt(p.end) : ''} · ${t.days} dia${t.days > 1 ? 's' : ''}</span></div>
  <div class="pos-lines">${p.lines.map(l => `<div class="pos-line"><div class="pos-ln"><b>${nm(l)}</b><span class="note">${eur(l.price_cents)} × ${l.qty}${l.rule_applied ? ` · tarifa ${(Math.round(l.factor * 100) / 100).toLocaleString('pt-PT')}×` : ''}</span></div>
      <div class="pos-lq"><button type="button" data-pos="ldec" data-id="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Menos">−</button><input type="number" min="0" value="${l.qty}" data-pos="lset" data-id="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Quantidade de ${esc(l.name)}"><button type="button" data-pos="linc" data-id="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Mais">+</button></div>
      <div class="pos-lt">${eur(l.line_total)}</div><button type="button" class="pos-x" data-pos="lrm" data-id="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Remover ${esc(l.name)}">✕</button></div>`).join('') || '<p class="note" style="padding:14px">Toque num artigo para o adicionar.</p>'}</div>
  ${p.conflicts.length ? `<div class="conflict" style="margin:8px">Falta stock: ${p.conflicts.map(c => `${esc(c.item)} (precisa ${c.need}, livres ${c.free})`).join('; ')}</div>` : ''}
  <div class="pos-tot"><div><span>Material</span><b>${eur(t.eq_base ?? t.sub)}</b></div>${p.discount ? `<div><span>Desconto ${p.discount}%</span><b>−${eur(t.disc)}</b></div>` : ''}<div class="big"><span>Total do projeto (sem IVA)</span><b>${eur(t.base)}</b></div></div>`;
}
function posDraw() {
  const P = S.pos, p = posProj(); if (!P || !p) return;
  let el = document.getElementById('pos');
  const prev = { g: el?.querySelector('.pos-grid')?.scrollTop || 0, t: el?.querySelector('.pos-lines')?.scrollTop || 0, tabs: el?.querySelector('.pos-tabs')?.scrollLeft || 0, focusQ: document.activeElement?.id === 'pos-q' };
  if (!el) { el = document.createElement('div'); el.id = 'pos'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Adicionar material'); document.body.appendChild(el); }
  const tops = [...new Set(S.items.filter(i => i.kind !== 'kit').map(i => posTop(i.cat)))].sort((a, b) => a.localeCompare(b, 'pt'));
  const nsel = new Set(p.lines.map(l => l.item_id)).size, qtyAll = p.lines.reduce((s, l) => s + l.qty, 0);
  const tab = (k, label, extra = '') => `<button type="button" class="pos-tab ${P.cat === k && !P.q ? 'on' : ''}" data-pos="cat" data-k="${esc(k)}">${esc(label)}${extra}</button>`;
  el.innerHTML = `<div class="pos-top"><div class="pos-title"><b>${esc(p.name)}</b><span class="note">${p.client ? esc(p.client) + ' · ' : ''}Material</span></div>
      <input id="pos-q" type="search" placeholder="Procurar artigo..." value="${esc(P.q)}" autocomplete="off" aria-label="Procurar artigo">
      <select id="pos-wh" aria-label="Armazém de origem">${whOpts(P.wh)}</select>
      <div class="pos-mult" role="group" aria-label="Quantidade por toque">${[1, 5, 10].map(m => `<button type="button" class="${P.mult === m ? 'on' : ''}" data-pos="mult" data-m="${m}">×${m}</button>`).join('')}</div>
      <button type="button" class="btn" data-pos="done">Concluído</button></div>
    <div class="pos-body"><div class="pos-main"><div class="pos-tabs">${tab('all', 'Tudo')}${tab('sel', 'No projeto', nsel ? ` <i>${nsel}</i>` : '')}${tops.map(c => tab(c, c)).join('')}${S.items.some(i => i.kind === 'kit') ? tab('kits', 'Kits') : ''}</div>
      <div class="pos-grid">${posTiles(p)}</div></div>
      <aside class="pos-ticket ${P.ticket ? 'open' : ''}">${posTicket(p)}</aside></div>
    <button type="button" class="pos-bar" data-pos="ticket"><span>${nsel} artigo${nsel === 1 ? '' : 's'} · ${qtyAll} un.</span><b>${eur(p.totals.base)}</b><span>${P.ticket ? 'Fechar talão' : 'Ver talão'}</span></button>`;
  el.querySelector('.pos-grid').scrollTop = prev.g; el.querySelector('.pos-lines').scrollTop = prev.t; el.querySelector('.pos-tabs').scrollLeft = prev.tabs;
  if (prev.focusQ) { const q = el.querySelector('#pos-q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}
/* alterações com resposta imediata: atualiza já no ecrã e envia a quantidade final ao servidor, uma de cada vez por linha */
const posSending = new Map();
function posSet(itemId, wh, qty) {
  const p = posProj(); if (!p) return; qty = Math.max(0, Math.min(100000, Math.round(qty) || 0));
  const l = p.lines.find(x => x.item_id === itemId && x.warehouse_id === wh);
  if (l) { l.qty = qty; l.line_total = Math.round(qty * l.price_cents * (l.factor || 1)); if (!qty) p.lines = p.lines.filter(x => x !== l); }
  else if (qty) { const it = S.items.find(i => i.id === itemId); p.lines.push({ item_id: itemId, warehouse_id: wh, qty, name: it.name, price_cents: it.price_cents, factor: 1, line_total: qty * it.price_cents * (p.totals?.days || 1), kind: it.kind, content: [], external: !!S.warehouses.find(w => w.id === wh)?.external }); }
  posDraw();
  const key = itemId + ':' + wh, st = posSending.get(key) || { busy: false, want: 0 }; st.want = qty; posSending.set(key, st);
  if (st.busy) return; st.busy = true;
  (async () => {
    let sent = null;
    try {
      while (sent !== st.want) { sent = st.want; const full = await api('PUT', `/api/projects/${p.id}/lines/${itemId}`, { qty: sent, warehouse_id: wh }); if (sent === st.want) { const i = S.projects.findIndex(x => x.id === p.id); if (i >= 0) S.projects[i] = full; } }
    } catch (e) {
      let m = e.message; if (e.data?.conflicts?.length) m += ' Falta: ' + e.data.conflicts.map(c => `${c.item} (precisa ${c.need}, livres ${c.free})`).join('; ');
      toast(m); try { const full = await api('GET', `/api/projects/${p.id}`); const i = S.projects.findIndex(x => x.id === p.id); if (i >= 0) S.projects[i] = full; } catch { }
    } finally { st.busy = false; posSending.delete(key); if (S.pos) posDraw(); }
  })();
}
async function posKit(id, n) {
  const p = posProj(); try { const full = await api('POST', `/api/projects/${p.id}/add-kit`, { item_id: id, n, warehouse_id: S.pos.wh }); const i = S.projects.findIndex(x => x.id === p.id); if (i >= 0) S.projects[i] = full; navigator.vibrate?.(15); } catch (e) { toast(e.message); } posDraw();
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-pos]'); if (!t || !S.pos) return;
  const a = t.dataset.pos, id = +t.dataset.id, P = S.pos, p = posProj(), wh = t.dataset.wh ? +t.dataset.wh : P.wh;
  if (a === 'add' || a === 'inc') {
    e.stopPropagation(); const it = S.items.find(i => i.id === id); if (!it) return;
    if (it.kind === 'kit') return posKit(id, P.mult);
    navigator.vibrate?.(10); return posSet(id, P.wh, posQty(p, id, P.wh) + (a === 'inc' ? 1 : P.mult));
  }
  if (a === 'dec') { e.stopPropagation(); return posSet(id, P.wh, posQty(p, id, P.wh) - 1); }
  if (a === 'linc') return posSet(id, wh, posQty(p, id, wh) + 1);
  if (a === 'ldec') return posSet(id, wh, posQty(p, id, wh) - 1);
  if (a === 'lrm') return posSet(id, wh, 0);
  if (a === 'cat') { P.cat = t.dataset.k; P.q = ''; return posDraw(); }
  if (a === 'mult') { P.mult = +t.dataset.m; return posDraw(); }
  if (a === 'ticket') { P.ticket = !P.ticket; return posDraw(); }
  if (a === 'done') return posClose();
}, true);
document.addEventListener('keydown', e => {
  if (!S.pos) return;
  if (e.key === 'Escape') return posClose();
  const t = e.target.closest?.('.pos-tile'); if (t && (e.key === 'Enter' || e.key === ' ') && !e.target.closest('button')) { e.preventDefault(); t.click(); }
});
document.addEventListener('input', e => { if (S.pos && e.target.id === 'pos-q') { S.pos.q = e.target.value; posDraw(); } });
document.addEventListener('change', e => {
  if (!S.pos) return;
  if (e.target.id === 'pos-wh') { S.pos.wh = +e.target.value; S.addWh = S.pos.wh; posDraw(); }
  if (e.target.dataset?.pos === 'lset') posSet(+e.target.dataset.id, +e.target.dataset.wh, parseInt(e.target.value, 10) || 0);
});
document.addEventListener('click', e => { if (e.target.closest('[data-act="posOpen"]')) posOpen(); });

/* Modo caixa para artistas: mosaicos para juntar ao projeto, talão com o valor ao cliente editável */
S.apos = null;
const aposProj = () => S.projects.find(p => p.id === S.sel);
function aposDraw() {
  const p = aposProj(); if (!p || !S.apos) return;
  let el = document.getElementById('apos'); if (!el) { el = document.createElement('div'); el.id = 'apos'; document.body.appendChild(el); }
  const q = S.apos.q.trim().toLowerCase(), prev = { g: el.querySelector('.pos-grid')?.scrollTop || 0, f: document.activeElement?.id === 'apos-q' };
  const list = S.artists.filter(a => !q || (a.name + ' ' + (a.genre || '')).toLowerCase().includes(q));
  const on = id => p.artists.find(x => x.artist_id === id);
  const tiles = list.map((a, k) => { const sel = on(a.id), col = POS_COLORS[k % POS_COLORS.length];
    return `<div class="pos-tile ${sel ? 'sel' : ''}" style="--c:${col}" data-apos="tog" data-id="${a.id}" tabindex="0" role="button" aria-pressed="${!!sel}" aria-label="${sel ? 'Retirar' : 'Adicionar'} ${esc(a.name)}">
      ${sel ? '<span class="pos-badge">✓</span>' : ''}${a.has_image ? `<img src="/api/artists/${a.id}/image?v=${S.aiv || 0}" alt="" loading="lazy">` : `<span class="pos-ph">${esc(a.name.trim().slice(0, 2).toUpperCase())}</span>`}<b>${esc(a.name)}</b>
      <span class="pos-meta">${esc(a.genre || 'Artista')}</span></div>`; }).join('') || '<p class="note" style="grid-column:1/-1;padding:20px">Nenhum artista encontrado. Crie artistas no menu Artistas.</p>';
  const tk = p.artists.map(a => `<div class="pos-line"><div class="pos-ln"><b>${esc(a.name)}</b><span class="note">${esc(a.genre || '')} · comissão ${eur(a.commission_cents)}</span></div>
      <div class="pos-lt"><input class="num" type="number" min="0" step="0.01" value="${(a.fee_cents / 100).toFixed(2)}" data-apos="fee" data-id="${a.artist_id}" aria-label="Valor ao cliente de ${esc(a.name)}" style="width:110px"></div>
      <button type="button" class="pos-x" data-apos="rm" data-id="${a.artist_id}" aria-label="Retirar ${esc(a.name)}">✕</button></div>`).join('') || '<p class="note" style="padding:14px">Toque num artista para o juntar ao projeto.</p>';
  const tot = p.artists.reduce((s, a) => s + a.fee_cents, 0);
  el.innerHTML = `<div class="pos-top"><div class="pos-title"><b>${esc(p.name)}</b><span class="note">Artistas</span></div>
    <input id="apos-q" type="search" placeholder="Procurar artista ou género..." value="${esc(S.apos.q)}" autocomplete="off" aria-label="Procurar artista">
    <button type="button" class="btn" data-apos="done">Concluído</button></div>
    <div class="pos-body"><div class="pos-main"><div class="pos-grid">${tiles}</div></div>
    <aside class="pos-ticket ${S.apos.ticket ? 'open' : ''}"><div class="pos-ticket-h"><b>Artistas do projeto</b><span class="note">${p.artists.length} artista${p.artists.length === 1 ? '' : 's'}</span></div><div class="pos-lines">${tk}</div>
    <div class="pos-tot" style="padding:12px 14px;display:flex;justify-content:space-between"><span>Total artistas</span><b>${eur(tot)}</b></div></aside></div>
    <button type="button" class="pos-bar" data-apos="ticket"><span>${p.artists.length} artista${p.artists.length === 1 ? '' : 's'}</span><b>${eur(tot)}</b><span>${S.apos.ticket ? 'Fechar lista' : 'Ver lista'}</span></button>`;
  el.querySelector('.pos-grid').scrollTop = prev.g;
  if (prev.f) { const i = el.querySelector('#apos-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}
async function aposApi(m, id, body) {
  const p = aposProj();
  try { const full = await api(m, `/api/projects/${p.id}/artists/${id}`, body); const i = S.projects.findIndex(x => x.id === p.id); if (i >= 0 && full?.artists) S.projects[i] = full; else { const f = await api('GET', `/api/projects/${p.id}`); S.projects[i] = f; } }
  catch (e) { toast(e.message); }
  aposDraw();
}
document.addEventListener('click', async e => {
  const o = e.target.closest('[data-act="aposOpen"]'); if (o) { S.apos = { q: '', ticket: false }; document.body.style.overflow = 'hidden'; return aposDraw(); }
  const t = e.target.closest('[data-apos]'); if (!t || !S.apos) return;
  const a = t.dataset.apos, id = +t.dataset.id, p = aposProj();
  if (a === 'tog') return aposApi(p.artists.some(x => x.artist_id === id) ? 'DELETE' : 'PUT', id, p.artists.some(x => x.artist_id === id) ? undefined : {});
  if (a === 'rm') return aposApi('DELETE', id);
  if (a === 'ticket') { S.apos.ticket = !S.apos.ticket; return aposDraw(); }
  if (a === 'done') { S.apos = null; document.getElementById('apos')?.remove(); document.body.style.overflow = document.querySelector('.pm-box') ? 'hidden' : ''; try { await load(); } catch { } render(); }
}, true);
document.addEventListener('change', e => { const t = e.target; if (S.apos && t.dataset?.apos === 'fee') aposApi('PUT', +t.dataset.id, { fee_cents: euros(t.value) || 0 }); });
document.addEventListener('input', e => { if (S.apos && e.target.id === 'apos-q') { S.apos.q = e.target.value; aposDraw(); } });
document.addEventListener('keydown', e => { if (!S.apos) return; if (e.key === 'Escape') { e.stopPropagation(); document.querySelector('[data-apos="done"]')?.click(); } else if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset?.apos === 'tog') { e.preventDefault(); e.target.click(); } }, true);
