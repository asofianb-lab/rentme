'use strict';
/* Financeiro (só administradores): faturação, custos, lucro, estado de pagamento dos clientes e pendentes (despesas e pagamentos a colaboradores). */
S.fFilter = { status: '', pay: '', year: '' }; S.purchases = []; S.pNew = false; S.pForm = null;
const PAY = { 'por faturar': 'Por faturar', 'faturado': 'Faturado', 'pago': 'Pago' };
const payPill = s => `<span class="pill ${s === 'pago' ? 'good' : s === 'faturado' ? 'warn' : 'muted'}">${PAY[s] || s}</span>`;
const finRow = p => ({ p, base: p.totals.base, total: p.totals.total, cost: p.totals.base - p.totals.profit, profit: p.totals.profit, est: p.totals.profit_est, dev: p.totals.profit - p.totals.profit_est, margin: p.totals.margin_pct });

/* Custo de uma compra repartido por meses (amortização): { 'AAAA-MM': cêntimos } */
function buyAlloc(b) {
  const n = b.amortize_months > 1 ? b.amortize_months : 1, total = b.qty * b.unit_cents, per = Math.floor(total / n), out = {};
  let y = +b.bought_on.slice(0, 4), m = +b.bought_on.slice(5, 7);
  for (let i = 0; i < n; i++) { out[`${y}-${String(m).padStart(2, '0')}`] = (i === n - 1 ? total - per * (n - 1) : per); if (++m > 12) { m = 1; y++; } }
  return out;
}
function viewFinance() {
  const f = S.fFilter, rows = S.projects.filter(p => p.status !== 'Cancelado').map(finRow);
  const years = [...new Set(rows.map(r => r.p.start.slice(0, 4)))].sort().reverse();
  const shown = rows.filter(r => (!f.status || r.p.status === f.status) && (!f.pay || r.p.pay_status === f.pay) && (!f.year || r.p.start.startsWith(f.year)));
  const sum = (list, k) => list.reduce((s, r) => s + r[k], 0);
  const firm = shown.filter(r => ['Confirmado', 'Efetuado'].includes(r.p.status));
  const toBill = firm.filter(r => r.p.pay_status === 'por faturar'), billed = firm.filter(r => r.p.pay_status === 'faturado'), paid = firm.filter(r => r.p.pay_status === 'pago');
  const exPend = S.expenses.filter(x => x.status === 'pendente'), exToPay = S.expenses.filter(x => x.status === 'aprovada' && !x.reimbursed);
  const rcPend = S.receipts.filter(r => r.status === 'enviado');
  const allocs = (S.purchases || []).flatMap(b => Object.entries(buyAlloc(b))).filter(([m]) => !f.year || m.startsWith(f.year)), buyTotal = allocs.reduce((s, [, c]) => s + c, 0);
  const lns = (S.loans?.loans || []).filter(l => l.price_cents > 0 && (!f.year || l.out_at.startsWith(f.year))), loanBase = lns.reduce((s, l) => s + l.price_cents, 0);
  const owed = (S.purchases || []).filter(b => b.pay_status === 'por pagar').reduce((s, b) => s + b.qty * b.unit_cents, 0);
  const months = {};
  firm.forEach(r => { const m = r.p.start.slice(0, 7); (months[m] ||= { base: 0, cost: 0, profit: 0, n: 0, buy: 0 }); months[m].base += r.base; months[m].cost += r.cost; months[m].profit += r.profit; months[m].n++; });
  lns.forEach(l => { const m = l.out_at.slice(0, 7); (months[m] ||= { base: 0, cost: 0, profit: 0, n: 0, buy: 0, avul: 0 }); months[m].avul = (months[m].avul || 0) + l.price_cents; });
  allocs.forEach(([m, c]) => { (months[m] ||= { base: 0, cost: 0, profit: 0, n: 0, buy: 0 }); months[m].buy += c; });
  const mname = m => new Date(m + '-01T00:00:00Z').toLocaleDateString('pt-PT', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `<div class="head"><div><h1>Financeiro</h1><p>Faturação, custos, lucro e pagamentos. Valores com IVA, exceto custos e lucro (sem IVA).</p></div><button class="btn ghost" data-fact2="csv">Exportar CSV</button></div>
  <div class="tiles">
    <div class="tile"><b>${eur(sum(firm, 'total'))}</b><span>Confirmado + efetuado (c/ IVA)</span></div>
    <div class="tile"><b>${eur(sum(shown.filter(r => !['Cancelado'].includes(r.p.status)), 'total'))}</b><span>Em pipeline, inclui rascunhos (c/ IVA)</span></div>
    <div class="tile"><b>${eur(sum(toBill, 'total'))}</b><span>Por faturar (${toBill.length})</span></div>
    <div class="tile"><b>${eur(sum(billed, 'total'))}</b><span>A receber, faturado (${billed.length})</span></div>
    <div class="tile"><b>${eur(sum(paid, 'total'))}</b><span>Recebido (${paid.length})</span></div>
    <div class="tile"><b>${eur(sum(firm, 'profit'))}</b><span>Lucro dos projetos (s/ IVA)</span></div>
    <div class="tile click" data-nav="emprestimos"><b>${eur(loanBase)}</b><span>Saídas avulsas com valor (s/ IVA, ${lns.length})</span></div>
    <div class="tile"><b>${eur(buyTotal)}</b><span>Compras de material no período (s/ IVA)</span></div>
    <div class="tile click" data-nav="compras"><b>${eur(owed)}</b><span>A pagar a fornecedores (s/ IVA)</span></div>
    <div class="tile"><b class="${sum(firm, 'profit') + loanBase - buyTotal < 0 ? 'bad' : ''}">${eur(sum(firm, 'profit') + loanBase - buyTotal)}</b><span>Lucro líquido (após compras)</span></div></div>
  ${forecastCard()}
  ${payrollCard()}
  <div class="card"><h2>A tratar</h2><div class="tiles">
    <button class="tile click" data-nav="despesas"><b>${exPend.length}</b><span>Despesas por aprovar (${eur(exPend.reduce((s, x) => s + x.amount_cents, 0))})</span></button>
    <button class="tile click" data-nav="despesas"><b>${exToPay.length}</b><span>Despesas aprovadas por reembolsar (${eur(exToPay.reduce((s, x) => s + x.amount_cents, 0))})</span></button>
    <button class="tile click" data-nav="recibos"><b>${rcPend.length}</b><span>Recibos de colaboradores por pagar (${eur(rcPend.reduce((s, r) => s + r.declared_cents, 0))})</span></button></div></div>
  <div class="card"><h2>Projetos</h2><div class="tools">
    <select id="fin-status" aria-label="Estado"><option value="">Todos os estados</option>${STATUSES_UI.filter(s => s !== 'Cancelado').map(s => `<option ${f.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
    <select id="fin-pay" aria-label="Pagamento"><option value="">Todos os pagamentos</option>${Object.entries(PAY).map(([k, v]) => `<option value="${k}" ${f.pay === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <select id="fin-year" aria-label="Ano"><option value="">Todos os anos</option>${years.map(y => `<option ${f.year === y ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
    <div class="scroll"><table><thead><tr><th>Projeto</th><th>Datas</th><th>Estado</th><th class="n">Total c/ IVA</th><th class="n">Custos</th><th class="n">Lucro previsto</th><th class="n">Lucro real</th><th class="n">Desvio</th><th class="n">Margem</th><th>Pagamento</th><th>Fatura</th></tr></thead><tbody>
    ${shown.map(r => `<tr data-fin="${r.p.id}"><td class="click" data-cproj="${r.p.id}" tabindex="0"><b>${esc(r.p.name)}</b><br><span class="note">${esc(r.p.client)}</span></td><td>${fmt(r.p.start)} – ${fmt(r.p.end)}</td><td><span class="pill muted">${esc(r.p.status)}</span></td>
      <td class="n">${eur(r.total)}</td><td class="n">${eur(r.cost)}</td><td class="n">${eur(r.est)}</td><td class="n"><b class="${r.profit < 0 ? 'bad' : ''}">${eur(r.profit)}</b></td><td class="n ${r.dev < 0 ? 'bad' : ''}">${r.dev ? (r.dev > 0 ? '+' : '') + eur(r.dev) : '—'}</td><td class="n">${String(r.margin).replace('.', ',')} %</td>
      <td><select data-fin-pay aria-label="Pagamento de ${esc(r.p.name)}">${Object.entries(PAY).map(([k, v]) => `<option value="${k}" ${r.p.pay_status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>${r.p.pay_status === 'pago' ? `<br><span class="note">em ${fmt(r.p.paid_at)}</span>` : ''}</td>
      <td><input data-fin-ref value="${esc(r.p.invoice_ref)}" placeholder="Nº da fatura" maxlength="60" size="12" aria-label="Fatura de ${esc(r.p.name)}">${r.p.moloni_export ? `<br><span class="note">Orçamento Moloni ${esc(r.p.moloni_export.number)}</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="9">Nenhum projeto.</td></tr>'}</tbody>
    ${shown.length ? `<tfoot><tr><th colspan="3">Total (${shown.length})</th><th class="n">${eur(sum(shown, 'total'))}</th><th class="n">${eur(sum(shown, 'cost'))}</th><th class="n">${eur(sum(shown, 'est'))}</th><th class="n">${eur(sum(shown, 'profit'))}</th><th class="n">${eur(sum(shown, 'dev'))}</th><th colspan="3"></th></tr></tfoot>` : ''}</table></div>
    <p class="note">Escolha "Pago" quando o cliente liquidar; a data de hoje fica registada. Lucro previsto = o que o orçamento estima (material, equipa, deslocações); lucro real = depois de despesas aprovadas e prémios; desvio = diferença.</p></div>
  <div class="card"><h2>Por mês (projetos confirmados e efetuados pela data de início; compras repartidas pelos meses de amortização)</h2>${Object.keys(months).length ? `<div class="scroll"><table><thead><tr><th>Mês</th><th class="n">Projetos</th><th class="n">Faturação s/ IVA</th><th class="n">Custos</th><th class="n">Lucro projetos</th><th class="n">Avulsas</th><th class="n">Compras</th><th class="n">Lucro líquido</th></tr></thead><tbody>
    ${Object.keys(months).filter(m => months[m].n || months[m].avul || m <= todayIso().slice(0, 7)).sort().reverse().map(m => `<tr><td>${mname(m).replace(/^./, c => c.toUpperCase())}</td><td class="n">${months[m].n}</td><td class="n">${eur(months[m].base)}</td><td class="n">${eur(months[m].cost)}</td><td class="n">${eur(months[m].profit)}</td><td class="n">${eur(months[m].avul || 0)}</td><td class="n">${eur(months[m].buy)}</td><td class="n"><b>${eur(months[m].profit + (months[m].avul || 0) - months[m].buy)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem projetos confirmados ou compras.</p>'}</div>`;
}
const STATUSES_UI = ['Rascunho', 'Orçamento enviado', 'Pendente', 'Confirmado', 'Efetuado', 'Cancelado'];

document.addEventListener('change', e => {
  const el = e.target;
  if (el.id === 'fin-status') { S.fFilter.status = el.value; return render(); }
  if (el.id === 'fin-pay') { S.fFilter.pay = el.value; return render(); }
  if (el.id === 'fin-year') { S.fFilter.year = el.value; return render(); }
  const tr = el.closest?.('tr[data-fin]');
  if (tr && (el.matches('[data-fin-pay]') || el.matches('[data-fin-ref]'))) {
    return act(() => api('PUT', `/api/finance/projects/${tr.dataset.fin}`, { pay_status: tr.querySelector('[data-fin-pay]').value, invoice_ref: tr.querySelector('[data-fin-ref]').value }));
  }
});
document.addEventListener('click', e => {
  if (e.target.closest?.('[data-fact2=csv]')) {
    const f = S.fFilter, q = v => `"${String(v ?? '').replace(/"/g, '""')}"`, n = c => (c / 100).toFixed(2).replace('.', ',');
    const rows = S.projects.filter(p => p.status !== 'Cancelado' && (!f.status || p.status === f.status) && (!f.pay || p.pay_status === f.pay) && (!f.year || p.start.startsWith(f.year)));
    const csv = ['Projeto;Cliente;Início;Fim;Estado;Base s/ IVA;Total c/ IVA;Custos;Lucro;Pagamento;Fatura;Pago em']
      .concat(rows.map(p => [q(p.name), q(p.client), p.start, p.end, q(p.status), n(p.totals.base), n(p.totals.total), n(p.totals.base - p.totals.profit), n(p.totals.profit), q(PAY[p.pay_status]), q(p.invoice_ref), p.paid_at || ''].join(';'))).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' })); a.download = 'financeiro.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
});

/* ---------- Compras ---------- */
const pBlank = () => ({ supplier_id: '', pay_status: 'por pagar', due_on: '', amortize: '0', fileData: '', fileName: '', item_id: '', new_name: '', category_id: '', price: '', qty: '1', unit: '', bought_on: todayIso(), invoice_ref: '', notes: '', warehouse_id: '' });
function viewPurchases() {
  const F = S.pForm || (S.pForm = pBlank()), list = S.purchases || [], tot = list.reduce((s, b) => s + b.qty * b.unit_cents, 0);
  const ints = S.warehouses.filter(w => !w.external), sup = S.warehouses.filter(w => w.external);
  const simple = S.items.filter(i => i.kind === 'simple');
  const cats = [...new Set(S.categories.map(c => c))];
  return `<div class="head"><div><h1>Compras</h1><p>Material comprado a fornecedores. Entra automaticamente no inventário e o custo reduz o lucro no Financeiro.</p></div><button class="btn" data-pact="new">Registar compra</button></div>
  <div class="tiles"><div class="tile"><b>${list.length}</b><span>Compras</span></div><div class="tile"><b>${eur(tot)}</b><span>Total gasto (s/ IVA)</span></div><div class="tile"><b>${eur(Math.round(tot * 1.23))}</b><span>Total (c/ IVA 23 %)</span></div></div>
  ${S.pNew ? `<div class="card"><h2>Nova compra</h2><div class="grid2">
    <label>Fornecedor<select id="p-supplier"><option value="">— Sem fornecedor —</option>${sup.map(w => `<option value="${w.id}" ${+F.supplier_id === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>
    <label>Data da compra<input id="p-date" type="date" value="${esc(F.bought_on)}"></label>
    <label class="span2">Artigo<select id="p-item"><option value="">➕ Novo artigo no inventário</option>${simple.map(i => `<option value="${i.id}" ${+F.item_id === i.id ? 'selected' : ''}>${esc(i.cat)} · ${esc(i.name)}</option>`).join('')}</select></label>
    ${F.item_id ? '' : `<label>Nome do novo artigo<input id="p-name" value="${esc(F.new_name)}" maxlength="120"></label>
    <label>Categoria<select id="p-cat"><option value="">— Escolha —</option>${S.categories.map(c => `<option value="${c.id}" ${+F.category_id === c.id ? 'selected' : ''}>${esc(c.path || c.name)}</option>`).join('')}</select></label>
    <label>Preço de aluguer por dia (s/ IVA) €<input id="p-price" type="number" min="0" step="0.01" value="${esc(F.price)}"></label>`}
    <label>Quantidade<input id="p-qty" type="number" min="1" step="1" value="${esc(F.qty)}"></label>
    <label>Preço unitário de compra (s/ IVA) €<input id="p-unit" type="number" min="0" step="0.01" value="${esc(F.unit)}"></label>
    <label>Armazém de destino<select id="p-wh">${ints.map(w => `<option value="${w.id}" ${+F.warehouse_id === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>
    <label>Nº da fatura<input id="p-ref" value="${esc(F.invoice_ref)}" maxlength="60"></label>
    <label>Pagamento ao fornecedor<select id="p-pay"><option value="por pagar" ${F.pay_status === 'por pagar' ? 'selected' : ''}>Por pagar</option><option value="pago" ${F.pay_status === 'pago' ? 'selected' : ''}>Pago</option></select></label>
    <label>Vencimento<input id="p-due" type="date" value="${esc(F.due_on)}"></label>
    <label>Amortizar o custo em (meses)<input id="p-am" type="number" min="0" max="120" step="1" value="${esc(F.amortize)}"></label>
    <label>Fatura do fornecedor (PDF/imagem)<input id="p-file" type="file" accept=".pdf,image/*"></label>
    <label class="span2">Notas<input id="p-notes" value="${esc(F.notes)}" maxlength="500"></label></div>
    <p class="note">Total: <b>${eur(Math.round((parseFloat(String(F.qty).replace(',', '.')) || 0) * (parseFloat(String(F.unit).replace(',', '.')) || 0) * 100))}</b> sem IVA.</p>
    <div class="row"><button class="btn" data-pact="add">Registar e adicionar ao inventário</button><button class="btn ghost" data-pact="cancel">Cancelar</button></div></div>` : ''}
  <div class="card"><h2>Histórico de compras</h2>${list.length ? `<div class="scroll"><table><thead><tr><th>Data</th><th>Artigo</th><th>Fornecedor</th><th>Fatura</th><th>Pagamento</th><th class="n">Qtd.</th><th class="n">Unitário</th><th class="n">Total s/ IVA</th><th></th></tr></thead><tbody>
    ${list.map(b => `<tr><td>${fmt(b.bought_on)}</td><td><b>${esc(b.item_name)}</b>${b.notes ? `<br><span class="note">${esc(b.notes)}</span>` : ''}</td><td>${esc(b.supplier || '—')}</td><td>${esc(b.invoice_ref) || '—'}${b.has_file ? `<br><a href="/api/purchase-files/${b.id}" target="_blank" rel="noopener">Ver fatura</a>` : ''}</td><td><select data-ppay="${b.id}" aria-label="Pagamento"><option value="por pagar" ${b.pay_status === 'por pagar' ? 'selected' : ''}>Por pagar</option><option value="pago" ${b.pay_status === 'pago' ? 'selected' : ''}>Pago</option></select>${b.pay_status === 'pago' && b.paid_at ? `<br><span class="note">em ${fmt(b.paid_at)}</span>` : b.due_on ? `<br><span class="note ${b.due_on < todayIso() ? 'bad' : ''}">vence ${fmt(b.due_on)}</span>` : ''}${b.amortize_months > 1 ? `<br><span class="note">amortiza em ${b.amortize_months} meses</span>` : ''}</td><td class="n">${b.qty}</td><td class="n">${eur(b.unit_cents)}</td><td class="n"><b>${eur(b.qty * b.unit_cents)}</b></td><td><button class="btn ghost small danger" data-pact="del" data-id="${b.id}">Anular</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há compras registadas.</p>'}</div>`;
}
const pVal = v => Math.round(parseFloat(String(v).replace(',', '.')) * 100);
document.addEventListener('input', e => {
  const m = { 'p-name': 'new_name', 'p-price': 'price', 'p-qty': 'qty', 'p-unit': 'unit', 'p-ref': 'invoice_ref', 'p-notes': 'notes', 'p-date': 'bought_on', 'p-due': 'due_on', 'p-am': 'amortize' }[e.target.id];
  if (m && S.pForm) S.pForm[m] = e.target.value;
});
document.addEventListener('change', async e => {
  if (e.target.id === 'p-file') { const f = e.target.files[0]; if (!f) { S.pForm.fileData = ''; S.pForm.fileName = ''; return; }
    try { S.pForm.fileData = await readDataUrl(f); S.pForm.fileName = f.name; } catch (er) { toast(er.message); e.target.value = ''; } return; }
  if (e.target.dataset?.ppay) return act(() => api('PUT', '/api/purchases/' + e.target.dataset.ppay, { pay_status: e.target.value }));
  const m = { 'p-supplier': 'supplier_id', 'p-pay': 'pay_status', 'p-item': 'item_id', 'p-cat': 'category_id', 'p-wh': 'warehouse_id' }[e.target.id];
  if (m && S.pForm) { S.pForm[m] = e.target.value; render(); }
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-pact]'); if (!b) return;
  const a = b.dataset.pact, F = S.pForm || (S.pForm = pBlank());
  if (a === 'new') { S.pNew = true; S.pForm = pBlank(); S.pForm.warehouse_id = String((S.warehouses.find(w => !w.external) || {}).id || ''); render(); }
  else if (a === 'cancel') { S.pNew = false; render(); }
  else if (a === 'add') act(async () => {
    const body = { supplier_id: +F.supplier_id || null, bought_on: F.bought_on, qty: Math.round(parseFloat(String(F.qty).replace(',', '.'))), unit_cents: pVal(F.unit), warehouse_id: +F.warehouse_id, invoice_ref: F.invoice_ref, notes: F.notes, pay_status: F.pay_status, due_on: F.due_on || undefined, amortize_months: parseInt(F.amortize) || 0 };
    if (F.fileData) { body.file = F.fileData; body.file_name = F.fileName; }
    if (F.item_id) body.item_id = +F.item_id; else { body.new_name = F.new_name; body.category_id = +F.category_id; body.price_cents = F.price === '' ? 0 : pVal(F.price); }
    await api('POST', '/api/purchases', body); S.pNew = false; S.pForm = null; toast('Compra registada e stock atualizado.');
  });
  else if (a === 'del') { if (confirm('Anular esta compra? O stock comprado será retirado do inventário.')) act(async () => { await api('DELETE', '/api/purchases/' + b.dataset.id); toast('Compra anulada.'); }); }
});

/* ---------- Relatórios ---------- */
S.rYear = String(new Date().getFullYear());
function viewReports() {
  const y = S.rYear, py = String(+y - 1), eurS = c => eur(c);
  const firm = S.projects.filter(p => ['Confirmado', 'Efetuado'].includes(p.status));
  const years = [...new Set(S.projects.map(p => p.start.slice(0, 4)).concat([y, py]))].sort().reverse();
  const inY = (p, yy) => p.start.startsWith(yy);
  const agg = (list) => ({ n: list.length, base: list.reduce((s, p) => s + p.totals.base, 0), profit: list.reduce((s, p) => s + p.totals.profit, 0) });
  const A = agg(firm.filter(p => inY(p, y))), B = agg(firm.filter(p => inY(p, py)));
  const delta = (a, b) => b ? `${a >= b ? '+' : ''}${Math.round((a - b) / b * 100)} %` : '—';
  const MN = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
  const mon = (yy, m) => agg(firm.filter(p => p.start.startsWith(`${yy}-${String(m + 1).padStart(2, '0')}`)));
  const maxBase = Math.max(1, ...MN.flatMap((_, m) => [mon(y, m).base, mon(py, m).base]));
  const bar = (v, cls) => `<span class="rbar ${cls}" style="display:inline-block;height:10px;border-radius:3px;width:${Math.round(v / maxBase * 100)}%;min-width:${v ? 2 : 0}px"></span>`;
  const byClient = {};
  firm.filter(p => inY(p, y)).forEach(p => { const k = p.client || '(sem cliente)'; (byClient[k] ||= []).push(p); });
  const clients = Object.entries(byClient).map(([k, l]) => ({ k, ...agg(l) })).sort((a, b) => b.base - a.base);
  const items = {};
  firm.filter(p => inY(p, y)).forEach(p => (p.lines || []).filter(l => !l.external).forEach(l => { const o = (items[l.item_id] ||= { name: l.name, qty: 0, rev: 0, n: new Set() }); o.qty += l.qty; o.rev += l.line_total; o.n.add(p.id); }));
  const buy = {}; (S.purchases || []).forEach(b => { if (b.item_id) buy[b.item_id] = (buy[b.item_id] || 0) + b.qty * b.unit_cents; });
  const itemRows = Object.entries(items).map(([id, o]) => ({ id: +id, ...o, n: o.n.size, buy: buy[id] || 0 })).sort((a, b) => b.rev - a.rev).slice(0, 15);
  const quoted = S.projects.filter(p => inY(p, y) && p.status !== 'Rascunho'), won = quoted.filter(p => ['Confirmado', 'Efetuado'].includes(p.status));
  const wonVal = won.reduce((s, p) => s + p.totals.base, 0), quotedVal = quoted.filter(p => p.status !== 'Cancelado').reduce((s, p) => s + p.totals.base, 0) + quoted.filter(p => p.status === 'Cancelado').reduce((s, p) => s + p.totals.base, 0);
  const yp = firm.filter(p => inY(p, y)).map(p => ({ p, t: p.totals })).sort((a, b) => b.t.profit - a.t.profit);
  const sumT = k => yp.reduce((s, r) => s + (r.t[k] || 0), 0), mpill = m => `<span class="pill ${m < 15 ? 'bad' : m < 30 ? 'warn' : 'good'}">${String(m).replace('.', ',')} %</span>`;
  const projCard = `<div class="card"><h2>Rentabilidade por projeto (${y})</h2>${yp.length ? `<p class="note">Faturação sem IVA, menos o que o projeto custou (material de fornecedores, equipa, deslocações, despesas e subcontratos). Ordenado pelo lucro.</p>
    <div class="tiles" style="margin:8px 0"><div class="tile"><b>${eurS(sumT('eq_profit'))}</b><span>Margem do equipamento</span></div><div class="tile"><b>${eurS(sumT('crew_profit'))}</b><span>Margem da equipa</span></div><div class="tile"><b>${eurS(sumT('commission'))}</b><span>Comissões de artistas</span></div><div class="tile"><b>${eurS(sumT('trip_profit'))}</b><span>Margem das deslocações</span></div></div>
    <div class="scroll"><table><thead><tr><th>Projeto</th><th>Cliente</th><th class="n">Faturação</th><th class="n">Custos</th><th class="n">Lucro</th><th class="n">Margem</th></tr></thead><tbody>
    ${yp.map(({ p, t }) => `<tr><td><b>${esc(p.name)}</b><div class="note">${p.start}</div></td><td>${esc(p.client || '—')}</td><td class="n">${eurS(t.base)}</td><td class="n">${eurS(t.base - t.profit)}</td><td class="n"><b>${eurS(t.profit)}</b></td><td class="n">${mpill(t.margin_pct)}</td></tr>`).join('')}</tbody></table></div>
    <p class="note">${yp.filter(r => r.t.margin_pct < 15).length ? `${yp.filter(r => r.t.margin_pct < 15).length} projeto(s) com margem abaixo de 15 %: vale a pena rever preços ou custos.` : 'Todos os projetos com margem acima de 15 %.'}</p>` : '<p class="note">Sem projetos confirmados ou efetuados neste ano.</p>'}</div>`;
  return `<div class="head"><div><h1>Relatórios</h1><p>Projetos confirmados e efetuados, por data de início. Valores sem IVA.</p></div>
    <select id="rep-year" aria-label="Ano">${years.map(v => `<option ${v === y ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
  <div class="tiles"><div class="tile"><b>${eurS(A.base)}</b><span>Faturação ${y} (${delta(A.base, B.base)} vs ${py})</span></div><div class="tile"><b>${eurS(A.profit)}</b><span>Lucro dos projetos (${delta(A.profit, B.profit)})</span></div>
    <div class="tile"><b>${A.n}</b><span>Projetos (${delta(A.n, B.n)})</span></div><div class="tile"><b>${quoted.length ? Math.round(won.length / quoted.length * 100) : 0} %</b><span>Orçamentos ganhos (${won.length} de ${quoted.length})${quotedVal ? ' · ' + Math.round(wonVal / quotedVal * 100) + ' % em valor' : ''}</span></div></div>
  <div class="card"><h2>Faturação por mês: ${y} vs ${py}</h2><div class="scroll"><table><thead><tr><th>Mês</th><th>${y}</th><th class="n">${y}</th><th>${py}</th><th class="n">${py}</th></tr></thead><tbody>
    ${MN.map((n, m) => { const a = mon(y, m), b = mon(py, m); return `<tr><td>${n}</td><td style="width:30%">${bar(a.base, 'cur')}</td><td class="n">${eurS(a.base)}</td><td style="width:30%">${bar(b.base, 'prev')}</td><td class="n">${eurS(b.base)}</td></tr>`; }).join('')}</tbody></table></div></div>
  <div class="card"><h2>Rentabilidade por cliente (${y})</h2>${clients.length ? `<div class="scroll"><table><thead><tr><th>Cliente</th><th class="n">Projetos</th><th class="n">Faturação</th><th class="n">Lucro</th><th class="n">Margem</th></tr></thead><tbody>
    ${clients.map(c => `<tr><td><b>${esc(c.k)}</b></td><td class="n">${c.n}</td><td class="n">${eurS(c.base)}</td><td class="n">${eurS(c.profit)}</td><td class="n">${c.base ? (c.profit / c.base * 100).toFixed(1).replace('.', ',') : 0} %</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem projetos neste ano.</p>'}</div>
  ${projCard}
  <div class="card"><h2>Equipamento que mais rende (${y})</h2>${itemRows.length ? `<div class="scroll"><table><thead><tr><th>Artigo</th><th class="n">Projetos</th><th class="n">Unidades</th><th class="n">Receita</th><th class="n">Compras registadas</th></tr></thead><tbody>
    ${itemRows.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="n">${r.n}</td><td class="n">${r.qty}</td><td class="n">${eurS(r.rev)}</td><td class="n">${r.buy ? eurS(r.buy) + ` <span class="note">(${(r.rev / r.buy).toFixed(1).replace('.', ',')}×)</span>` : '—'}</td></tr>`).join('')}</tbody></table></div><p class="note">Receita = valor das linhas do orçamento (antes do desconto). "×" compara a receita com o que foi comprado através de Compras.</p>` : '<p class="note">Sem material alugado neste ano.</p>'}</div>`;
}
document.addEventListener('change', e => { if (e.target.id === 'rep-year') { S.rYear = e.target.value; render(); } });
