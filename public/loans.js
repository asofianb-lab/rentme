'use strict';
/* Saídas avulsas de material sem projeto (empréstimo gratuito ou aluguer com valor): ler o QR e dizer com que cliente fica o material. */
S.loans = { loans: [], clients: [] }; S.lAll = false; S.lNew = false;
S.lForm = { item: '', item_id: 0, unit: '', qty: '1', client: '', due: '', notes: '', price: '' };
async function loadLoans() { S.loans = await api('GET', '/api/loans?all=1').catch(() => S.loans); }
/* uma saída com vários artigos (registada de uma vez) aparece numa só linha */
function loanGroups(L) { const m = new Map(); for (const l of L) { const k = l.batch || `${l.client_name}|${l.out_at.slice(0, 16)}|${l.out_by}`; (m.get(k) || m.set(k, []).get(k)).push(l); } return [...m.values()]; }
const lOpen = l => l.returned_qty < l.qty;
const lLate = l => lOpen(l) && l.due_on && l.due_on < todayIso();

function loanForm(F, cur, here, items) {
  return `<div class="card" id="l-form"><h2>Nova saída</h2>
    ${cur && cur.kind === 'case' && cur.content?.length ? `<div class="note" style="margin-bottom:10px"><b>Conteúdo da caixa:</b> ${esc(contentText(cur.content))}<br>A saída e a devolução valem para a caixa inteira, com tudo o que está lá dentro.</div>` : ''}
    ${here.length ? `<div class="warn" style="margin-bottom:10px">Este material já está fora: ${here.map(l => `<b>${esc(l.client_name)}</b> desde ${fmt(l.out_at.slice(0, 10))} (${l.qty - l.returned_qty} un.) <button class="btn small" data-loan="ret" data-id="${l.id}">Registar devolução</button>`).join('<br>')}</div>` : ''}
    <div class="grid2"><label class="span2">Material<input id="l-item" list="l-items" value="${esc(F.item)}" placeholder="Escreva para procurar ou leia o QR" autocomplete="off"><datalist id="l-items">${items.map(i => `<option value="${esc(i.name)}"></option>`).join('')}</datalist></label>
      <label>Quantidade<input id="l-qty" type="number" min="1" step="1" value="${esc(F.qty)}" ${F.unit ? 'readonly' : ''}></label>
      <label>${F.unit ? `Unidade` : 'Unidade (opcional)'}<input id="l-unit" value="${esc(F.unit)}" maxlength="40" placeholder="Ex.: unidade 3"></label>
      <label class="span2">Cliente<input id="l-client" list="l-clients" value="${esc(F.client)}" placeholder="Escolha da lista ou escreva um nome" autocomplete="off"><datalist id="l-clients">${S.loans.clients.map(c => `<option value="${esc(c.name)}"></option>`).join('')}</datalist></label>
      <label>Devolução prevista<input id="l-due" type="date" min="${todayIso()}" value="${esc(F.due)}"></label>
      ${S.me.role !== 'funcionario' ? `<label>Valor cobrado (€, s/ IVA)<input id="l-price" type="number" min="0" step="0.01" value="${esc(F.price)}" placeholder="0 = empréstimo sem custo"></label>` : ''}
      <label class="span2">Notas<input id="l-notes" value="${esc(F.notes)}" maxlength="300"></label></div>
    <div class="row"><button class="btn" data-loan="add">Registar saída</button>${cur ? `<button class="btn ghost" data-loan="clear">Limpar material</button>` : ''}<button class="btn ghost" data-loan="cancel">Cancelar</button></div></div>`;
}
function viewLoans() {
  const F = S.lForm, ALL = S.loans.loans, open = ALL.filter(lOpen), L = S.lAll ? ALL : open, items = S.items.filter(i => i.kind !== 'kit');
  const cur = F.item_id ? S.items.find(i => i.id === F.item_id) : null;
  const here = cur ? open.filter(l => l.item_id === cur.id && (!F.unit || l.unit === F.unit)) : [];
  return `<div class="head"><div><h1>Saídas avulsas</h1><p>Material que sai para clientes sem projeto, como empréstimo ou com um valor associado. Leia o QR do material com a câmara e diga com que cliente fica.</p></div>${S.lNew ? '' : '<button class="btn" data-loan="new">+ Nova saída</button>'}</div>
  <div class="tiles"><div class="tile"><b>${open.length}</b><span>Saídas em aberto</span></div><div class="tile"><b>${open.filter(lLate).length}</b><span>Com devolução em atraso</span></div></div>
  <div class="card"><div class="row" style="justify-content:space-between"><h2>${S.lAll ? 'Todas as saídas' : 'Em aberto'}</h2><button class="btn ghost small" data-loan="all">${S.lAll ? 'Só em aberto' : 'Ver também devolvidos'}</button></div>
    ${L.length ? `<div class="scroll"><table><thead><tr><th>Material</th><th>Cliente</th><th>Saída</th><th>Devolução</th>${S.me.role !== 'funcionario' ? '<th class="n">Valor s/ IVA</th><th>Pagamento</th>' : ''}<th></th></tr></thead><tbody>
    ${loanGroups(L).map(g => { const f = g[0], op = g.filter(lOpen), price = g.reduce((s, x) => s + x.price_cents, 0), ids = g.map(x => x.id).join(','), late = op.some(lLate), dues = op.map(x => x.due_on).filter(Boolean).sort()[0];
      return `<tr><td>${g.map(l => `<div class="lg-l"><b>${esc(l.item_name)}</b> <span class="note">× ${l.qty}${l.returned_qty && lOpen(l) ? ` (${l.returned_qty} devolvidas)` : ''}</span>${(() => { const it = S.items.find(x => x.id === l.item_id); return it && it.kind === 'case' && it.content?.length ? `<br><span class="note">Caixa com: ${esc(contentText(it.content))}</span>` : ''; })()}${l.unit ? ` <span class="note">· ${esc(l.unit)}</span>` : ''}${l.notes ? `<br><span class="note">${esc(l.notes)}</span>` : ''} ${g.length > 1 ? (lOpen(l) ? `<button class="btn ghost small" data-loan="ret" data-id="${l.id}">Devolver</button>` : '<span class="pill good">Devolvido</span>') : ''}</div>`).join('')}</td><td>${esc(f.client_name)}${g.length > 1 ? `<br><span class="note">${g.length} artigos</span>` : ''}</td>
      <td>${fmt(f.out_at.slice(0, 10))}<br><span class="note">${esc(f.out_by)}</span></td><td>${op.length ? (dues ? `<span class="${late ? 'bad' : ''}">${fmt(dues)}${late ? ' · atrasado' : ''}</span>` : '<span class="note">sem data</span>') : `<span class="pill good">Devolvido</span><br><span class="note">${fmt(g.map(x => x.returned_at || '').sort().pop().slice(0, 10))}</span>`}</td>
      ${S.me.role !== 'funcionario' ? `<td class="n">${price ? eur(price) : '<span class="note">—</span>'}</td><td>${price ? `<select data-lpay="${ids}" aria-label="Pagamento"><option value="por faturar" ${f.pay_status === 'por faturar' ? 'selected' : ''}>Por faturar</option><option value="faturado" ${f.pay_status === 'faturado' ? 'selected' : ''}>Faturado</option><option value="pago" ${f.pay_status === 'pago' ? 'selected' : ''}>Pago</option></select>` : ''}</td>` : ''}
      <td>${op.length ? `<button class="btn small" data-loan="retall" data-ids="${op.map(x => x.id).join(',')}">${g.length > 1 ? 'Devolver tudo' : 'Devolver'}</button>` : ''}${S.me.role === 'admin' ? ` <button class="btn ghost small danger" data-loan="delall" data-ids="${ids}" aria-label="Apagar">×</button>` : ''}</td></tr>`; }).join('')}</tbody></table></div>` : '<p class="note">Sem saídas.</p>'}</div>
  ${S.lNew ? loanForm(F, cur, here, items) : ''}`;
}
document.addEventListener('input', e => {
  const m = { 'l-qty': 'qty', 'l-unit': 'unit', 'l-client': 'client', 'l-due': 'due', 'l-notes': 'notes', 'l-price': 'price' }[e.target.id];
  if (m) S.lForm[m] = e.target.value;
  if (e.target.id === 'l-item') { S.lForm.item = e.target.value; const it = S.items.find(i => i.kind !== 'kit' && i.name.toLowerCase() === e.target.value.trim().toLowerCase()); S.lForm.item_id = it ? it.id : 0; if (it) render(); }
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-loan]'); if (!b) return;
  const a = b.dataset.loan, F = S.lForm;
  if (a === 'new') { S.lNew = true; render(); document.getElementById('l-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (a === 'cancel') { S.lNew = false; return render(); }
  if (a === 'clear') { S.lForm = { ...F, item: '', item_id: 0, unit: '', qty: '1' }; return render(); }
  if (a === 'all') { S.lAll = !S.lAll; return act(loadLoans); }
  if (a === 'del') { if (confirm('Apagar esta saída?')) act(() => api('DELETE', '/api/loans/' + b.dataset.id)); return; }
  if (a === 'delall') { if (confirm('Apagar esta saída?')) act(async () => { for (const id of b.dataset.ids.split(',')) await api('DELETE', '/api/loans/' + id); }); return; }
  if (a === 'retall') return act(async () => { for (const id of b.dataset.ids.split(',')) await api('PUT', '/api/loans/' + id, {}); toast('Devolução registada.'); });
  if (a === 'ret') return act(async () => { await api('PUT', '/api/loans/' + b.dataset.id, {}); toast('Devolução registada.'); });
  if (a === 'add') act(async () => {
    if (!F.item_id) throw new Error('Escolha o material.');
    const c = S.loans.clients.find(x => x.name.toLowerCase() === F.client.trim().toLowerCase());
    await api('POST', '/api/loans', { item_id: F.item_id, qty: parseInt(F.qty) || 0, unit: F.unit, client_id: c ? c.id : undefined, client_name: F.client, due_on: F.due || undefined, notes: F.notes, price_cents: F.price ? euros(F.price) : 0 });
    toast(`Saída registada: ${F.item} → ${c ? c.name : F.client}`);
    S.lNew = false;
    S.lForm = { item: '', item_id: 0, unit: '', qty: '1', client: F.client, due: F.due, notes: '', price: '' };   // mantém o cliente para ler vários QR seguidos
  });
});

document.addEventListener('change', e => { if (e.target.dataset?.lpay) act(async () => { for (const id of e.target.dataset.lpay.split(',')) await api('PUT', '/api/finance/loans/' + id, { pay_status: e.target.value }); }); });
