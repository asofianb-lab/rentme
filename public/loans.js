'use strict';
/* Empréstimos de material sem projeto: ler o QR e dizer com que cliente fica o material. */
S.loans = { loans: [], clients: [] }; S.lAll = false;
S.lForm = { item: '', item_id: 0, unit: '', qty: '1', client: '', due: '', notes: '' };
async function loadLoans() { S.loans = await api('GET', '/api/loans' + (S.lAll ? '?all=1' : '')).catch(() => S.loans); }
const lOpen = l => l.returned_qty < l.qty;
const lLate = l => lOpen(l) && l.due_on && l.due_on < todayIso();

function viewLoans() {
  const F = S.lForm, L = S.loans.loans, open = L.filter(lOpen), items = S.items.filter(i => i.kind !== 'kit');
  const cur = F.item_id ? S.items.find(i => i.id === F.item_id) : null;
  const here = cur ? open.filter(l => l.item_id === cur.id && (!F.unit || l.unit === F.unit)) : [];
  return `<div class="head"><div><h1>Empréstimos</h1><p>Material que sai para clientes sem projeto. Leia o QR do material com a câmara e diga com que cliente fica.</p></div></div>
  <div class="tiles"><div class="tile"><b>${open.length}</b><span>Empréstimos em aberto</span></div><div class="tile"><b>${open.filter(lLate).length}</b><span>Com devolução em atraso</span></div></div>
  <div class="card"><h2>Novo empréstimo</h2>
    ${here.length ? `<div class="warn" style="margin-bottom:10px">Este material já está emprestado: ${here.map(l => `<b>${esc(l.client_name)}</b> desde ${fmt(l.out_at.slice(0, 10))} (${l.qty - l.returned_qty} un.) <button class="btn small" data-loan="ret" data-id="${l.id}">Registar devolução</button>`).join('<br>')}</div>` : ''}
    <div class="grid2"><label class="span2">Material<input id="l-item" list="l-items" value="${esc(F.item)}" placeholder="Escreva para procurar ou leia o QR" autocomplete="off"><datalist id="l-items">${items.map(i => `<option value="${esc(i.name)}"></option>`).join('')}</datalist></label>
      <label>Quantidade<input id="l-qty" type="number" min="1" step="1" value="${esc(F.qty)}" ${F.unit ? 'readonly' : ''}></label>
      <label>${F.unit ? `Unidade` : 'Unidade (opcional)'}<input id="l-unit" value="${esc(F.unit)}" maxlength="40" placeholder="Ex.: unidade 3"></label>
      <label class="span2">Cliente<input id="l-client" list="l-clients" value="${esc(F.client)}" placeholder="Escolha da lista ou escreva um nome" autocomplete="off"><datalist id="l-clients">${S.loans.clients.map(c => `<option value="${esc(c.name)}"></option>`).join('')}</datalist></label>
      <label>Devolução prevista<input id="l-due" type="date" min="${todayIso()}" value="${esc(F.due)}"></label><label>Notas<input id="l-notes" value="${esc(F.notes)}" maxlength="300"></label></div>
    <div class="row"><button class="btn" data-loan="add">Registar saída</button>${cur ? `<button class="btn ghost" data-loan="clear">Limpar material</button>` : ''}</div></div>
  <div class="card"><div class="row" style="justify-content:space-between"><h2>${S.lAll ? 'Todos os empréstimos' : 'Em aberto'}</h2><button class="btn ghost small" data-loan="all">${S.lAll ? 'Só em aberto' : 'Ver também devolvidos'}</button></div>
    ${L.length ? `<div class="scroll"><table><thead><tr><th>Material</th><th>Cliente</th><th class="n">Qtd.</th><th>Saída</th><th>Devolução</th><th></th></tr></thead><tbody>
    ${L.map(l => `<tr><td><b>${esc(l.item_name)}</b>${l.unit ? `<br><span class="note">${esc(l.unit)}</span>` : ''}${l.notes ? `<br><span class="note">${esc(l.notes)}</span>` : ''}</td><td>${esc(l.client_name)}</td><td class="n">${l.qty - l.returned_qty}${l.returned_qty ? `/${l.qty}` : ''}</td>
      <td>${fmt(l.out_at.slice(0, 10))}<br><span class="note">${esc(l.out_by)}</span></td><td>${lOpen(l) ? (l.due_on ? `<span class="${lLate(l) ? 'bad' : ''}">${fmt(l.due_on)}${lLate(l) ? ' · atrasado' : ''}</span>` : '<span class="note">sem data</span>') : `<span class="pill good">Devolvido</span><br><span class="note">${fmt(l.returned_at.slice(0, 10))}</span>`}</td>
      <td>${lOpen(l) ? `<button class="btn small" data-loan="ret" data-id="${l.id}">Devolver</button>` : ''}${S.me.role === 'admin' ? ` <button class="btn ghost small danger" data-loan="del" data-id="${l.id}" aria-label="Apagar">×</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem empréstimos.</p>'}</div>`;
}
document.addEventListener('input', e => {
  const m = { 'l-qty': 'qty', 'l-unit': 'unit', 'l-client': 'client', 'l-due': 'due', 'l-notes': 'notes' }[e.target.id];
  if (m) S.lForm[m] = e.target.value;
  if (e.target.id === 'l-item') { S.lForm.item = e.target.value; const it = S.items.find(i => i.kind !== 'kit' && i.name.toLowerCase() === e.target.value.trim().toLowerCase()); S.lForm.item_id = it ? it.id : 0; if (it) render(); }
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-loan]'); if (!b) return;
  const a = b.dataset.loan, F = S.lForm;
  if (a === 'clear') { S.lForm = { ...F, item: '', item_id: 0, unit: '', qty: '1' }; return render(); }
  if (a === 'all') { S.lAll = !S.lAll; return act(loadLoans); }
  if (a === 'del') { if (confirm('Apagar este empréstimo?')) act(() => api('DELETE', '/api/loans/' + b.dataset.id)); return; }
  if (a === 'ret') return act(async () => { await api('PUT', '/api/loans/' + b.dataset.id, {}); toast('Devolução registada.'); });
  if (a === 'add') act(async () => {
    if (!F.item_id) throw new Error('Escolha o material.');
    const c = S.loans.clients.find(x => x.name.toLowerCase() === F.client.trim().toLowerCase());
    await api('POST', '/api/loans', { item_id: F.item_id, qty: parseInt(F.qty) || 0, unit: F.unit, client_id: c ? c.id : undefined, client_name: F.client, due_on: F.due || undefined, notes: F.notes });
    toast(`Saída registada: ${F.item} → ${c ? c.name : F.client}`);
    S.lForm = { item: '', item_id: 0, unit: '', qty: '1', client: F.client, due: F.due, notes: '' };   // mantém o cliente para ler vários QR seguidos
  });
});
