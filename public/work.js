'use strict';
/* Despesas e recibos dos funcionários (ver README: "Despesas e recibos"). Usa os globais de app.js (S, api, act, render, esc, eur, fmt, toast...). */
const X_KINDS = ['Combustível', 'Portagens', 'Refeição', 'Alojamento', 'Material', 'Outro'];
const xBlank = () => ({ project_id: '', kind: 'Combustível', amount: '', spent_on: todayIso(), description: '', file: null, fileName: '' });
S.expenses = []; S.receipts = []; S.myWork = { linked: false, rows: [] }; S.myProjects = []; S.xForm = xBlank(); S.xFilter = ''; S.rFilter = '';

async function loadWork() {
  const [ex, rc] = await Promise.all([api('GET', '/api/expenses'), api('GET', '/api/receipts')]);
  S.expenses = ex; S.receipts = rc;
  if (S.me.role === 'funcionario') { S.myProjects = await api('GET', '/api/my-projects'); S.myWork = await api('GET', '/api/my-work'); }
}
const pendingWork = () => S.me.role === 'admin' ? S.expenses.filter(x => x.status === 'pendente').length + S.receipts.filter(r => r.status === 'enviado').length : 0;

/* Lê um ficheiro: imagens são reduzidas (JPG) para caberem; PDFs seguem como estão (máx. 1,7 MB). */
function fileToData(file, { pdf = false } = {}) {
  return new Promise((res, rej) => {
    if (!file) return res(null);
    const isPdf = file.type === 'application/pdf';
    if (isPdf && !pdf) return rej(new Error('Use uma foto (JPG ou PNG).'));
    if (!isPdf && !/^image\//.test(file.type)) return rej(new Error(pdf ? 'Use PDF, JPG ou PNG.' : 'Use uma foto (JPG ou PNG).'));
    const fr = new FileReader();
    fr.onerror = () => rej(new Error('Não foi possível ler o ficheiro.'));
    fr.onload = () => {
      if (isPdf) return file.size > 1.7e6 ? rej(new Error('O PDF é demasiado grande (máximo 1,7 MB).')) : res(fr.result);
      const im = new Image();
      im.onerror = () => rej(new Error('Imagem inválida.'));
      im.onload = () => {
        const k = Math.min(1, 1600 / Math.max(im.width, im.height)), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(im.width * k)); c.height = Math.max(1, Math.round(im.height * k));
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
        let q = .82, d = c.toDataURL('image/jpeg', q);
        while (d.length > 1.6e6 && q > .4) { q -= .15; d = c.toDataURL('image/jpeg', q); }
        res(d);
      };
      im.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}

const xPill = s => `<span class="pill ${{ pendente: 'warn', aprovada: 'good', recusada: 'bad', enviado: 'warn', pago: 'good', recusado: 'bad' }[s] || 'muted'}">${{ pendente: 'Pendente', aprovada: 'Aprovada', recusada: 'Recusada', enviado: 'Enviado', pago: 'Pago', recusado: 'Recusado' }[s] || esc(s)}</span>`;
const dmy = s => s ? new Date(s).toLocaleDateString('pt-PT') : '';

function xActions(x, admin) {
  if (!admin) return x.status === 'pendente' ? `<button class="btn ghost small danger" data-xact="xdel" data-id="${x.id}">Apagar</button>` : '';
  let h = '';
  if (x.status === 'pendente') h = `<div class="row"><input class="num" id="xb-${x.id}" type="number" min="0" step="0.01" placeholder="Faturar €" title="Valor a faturar ao cliente (0 = não faturar)" aria-label="Valor a faturar ao cliente"><button class="btn small" data-xact="xok" data-id="${x.id}">Aprovar</button><button class="btn ghost small danger" data-xact="xno" data-id="${x.id}">Recusar</button></div>`;
  else if (x.status === 'aprovada') h = `<label class="chk"><input type="checkbox" data-xreimb="${x.id}" ${x.reimbursed ? 'checked' : ''}> Reembolsada</label>${x.bill_cents ? `<br><span class="note">Faturar ${eur(x.bill_cents)}</span>` : ''}`;
  return h + ` <button class="btn ghost small danger" data-xact="xdel" data-id="${x.id}" aria-label="Apagar">×</button>`;
}

function viewExpenses() {
  const fn = S.me.role === 'funcionario', admin = S.me.role === 'admin', F = S.xForm;
  const list = S.expenses.filter(x => !S.xFilter || x.status === S.xFilter);
  const pend = S.expenses.filter(x => x.status === 'pendente'), toPay = S.expenses.filter(x => x.status === 'aprovada' && !x.reimbursed);
  const sum = l => l.reduce((s, x) => s + x.amount_cents, 0);
  const form = `<div class="card"><h2>Nova despesa</h2>${S.myProjects.length ? '' : '<p class="note">Não tem projetos atribuídos neste momento.</p>'}<div class="grid2">
    <label class="span2">Projeto<select id="x-project"><option value="">Escolha o projeto</option>${S.myProjects.map(p => `<option value="${p.id}" ${String(F.project_id) === String(p.id) ? 'selected' : ''}>${esc(p.name)} (${fmt(p.start)})</option>`).join('')}</select></label>
    <label>Tipo<select id="x-kind">${X_KINDS.map(k => `<option ${F.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
    <label>Valor (€)<input id="x-amount" type="number" inputmode="decimal" min="0" step="0.01" value="${esc(F.amount)}"></label>
    <label>Data<input id="x-date" type="date" value="${esc(F.spent_on)}"></label>
    <label>Descrição (opcional)<input id="x-desc" maxlength="300" value="${esc(F.description)}" placeholder="Ex.: gasóleo da carrinha"></label>
    <label class="span2">Foto do talão ou fatura<input id="x-file" type="file" accept="image/*"></label></div>
    <button class="btn" data-xact="xadd">Enviar despesa</button></div>`;
  const rows = list.map(x => `<tr><td>${esc(x.spent_on.split('-').reverse().join('/'))}<br><span class="note">${esc(x.kind)}</span></td>
      <td>${esc(x.project)}${fn ? '' : `<br><span class="note">${esc(x.reporter)}</span>`}${x.description ? `<br><span class="note">${esc(x.description)}</span>` : ''}</td>
      <td class="n">${eur(x.amount_cents)}</td>
      <td>${xPill(x.status)}${x.note ? `<br><span class="note">${esc(x.note)}</span>` : ''}${x.status === 'aprovada' && x.reimbursed ? '<br><span class="note">Reembolsada</span>' : ''}</td>
      <td>${x.has_receipt ? `<a href="/api/expenses/${x.id}/receipt" target="_blank" rel="noopener">Ver foto</a>` : '<span class="note">Sem foto</span>'}</td>
      <td>${xActions(x, admin)}</td></tr>`).join('');
  return `<div class="head"><div><h1>Despesas</h1><p>${fn ? 'Lance as despesas que teve num projeto. O administrador aprova e a empresa reembolsa.' : 'Despesas lançadas pela equipa nos projetos.'}</p></div></div>
  ${fn ? form : `<div class="tiles"><div class="tile"><b>${pend.length}</b><span>Por aprovar (${eur(sum(pend))})</span></div><div class="tile"><b>${eur(sum(toPay))}</b><span>Aprovadas por reembolsar</span></div></div>`}
  <div class="card"><div class="tools"><select id="x-filter" aria-label="Filtrar por estado"><option value="">Todos os estados</option><option value="pendente" ${S.xFilter === 'pendente' ? 'selected' : ''}>Pendentes</option><option value="aprovada" ${S.xFilter === 'aprovada' ? 'selected' : ''}>Aprovadas</option><option value="recusada" ${S.xFilter === 'recusada' ? 'selected' : ''}>Recusadas</option></select></div>
  <div class="scroll"><table><thead><tr><th>Data</th><th>Projeto</th><th class="n">Valor</th><th>Estado</th><th>Foto</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">Sem despesas.</td></tr>'}</tbody></table></div>
  ${admin ? '<p class="note">Ao aprovar pode indicar o valor a faturar ao cliente: passa a linha "Despesas" no orçamento. Sem valor, a despesa só conta como custo do projeto.</p>' : ''}</div>`;
}

function viewPayments() {
  const fn = S.me.role === 'funcionario', admin = S.me.role === 'admin';
  if (fn) {
    const W = S.myWork;
    const rows = W.rows.map(r => {
      const rc = r.receipt, send = !rc || rc.status === 'recusado';
      return `<tr><td><b>${esc(r.name)}</b><br><span class="note">${fmt(r.start)} – ${fmt(r.end)}${r.role ? ' · ' + esc(r.role) : ''}</span></td>
        <td class="n">${r.days}</td><td class="n">${eur(r.due_cents)}</td>
        <td>${rc ? xPill(rc.status) + (rc.status === 'pago' ? `<br><span class="note">${dmy(rc.paid_at)}</span>` : '') + (rc.note ? `<br><span class="note">${esc(rc.note)}</span>` : '') : '<span class="pill muted">Por enviar</span>'}</td>
        <td>${send ? (r.can_submit ? `<div class="row"><input class="num" id="ra-${r.project_id}" type="number" min="0" step="0.01" value="${(r.due_cents / 100).toFixed(2)}" aria-label="Valor do recibo (€)"><input id="rf-${r.project_id}" type="file" accept="application/pdf,image/*" aria-label="Recibo"><button class="btn small" data-xact="radd" data-id="${r.project_id}">Enviar recibo</button></div>`
          : '<span class="note">Disponível quando o projeto terminar.</span>')
          : `<a href="/api/receipts/${rc.id}/file" target="_blank" rel="noopener">Ver recibo</a>${rc.status === 'enviado' ? ` <button class="btn ghost small danger" data-xact="rdel" data-id="${rc.id}">Apagar</button>` : ''}`}</td></tr>`;
    }).join('');
    return `<div class="head"><div><h1>Recibos</h1><p>Envie o recibo dos dias que trabalhou em cada projeto para receber o pagamento.</p></div></div>
    ${W.linked ? `<div class="card"><div class="scroll"><table><thead><tr><th>Projeto</th><th class="n">Dias</th><th class="n">A receber</th><th>Recibo</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="5">Ainda não está em nenhum projeto.</td></tr>'}</tbody></table></div>
      <p class="note">O valor a receber é o acordado com a empresa por dia de trabalho. Envie o recibo (PDF ou foto) com o valor que emitiu.</p></div>`
      : '<div class="card"><p>A sua conta ainda não está ligada à sua ficha de funcionário. Peça ao administrador para fazer a ligação.</p></div>'}`;
  }
  const list = S.receipts.filter(r => !S.rFilter || r.status === S.rFilter);
  const pend = S.receipts.filter(r => r.status === 'enviado'), paid = S.receipts.filter(r => r.status === 'pago');
  const rows = list.map(r => `<tr><td><b>${esc(r.employee)}</b><br><span class="note">${esc(r.project)}</span></td><td class="n">${r.days}</td><td class="n">${eur(r.due_cents)}</td>
    <td class="n">${eur(r.declared_cents)}${r.declared_cents !== r.due_cents ? '<br><span class="pill warn">difere</span>' : ''}</td>
    <td><a href="/api/receipts/${r.id}/file" target="_blank" rel="noopener">Ver recibo</a><br><span class="note">${dmy(r.created_at)}</span></td>
    <td>${xPill(r.status)}${r.status === 'pago' ? `<br><span class="note">${dmy(r.paid_at)}</span>` : ''}${r.note ? `<br><span class="note">${esc(r.note)}</span>` : ''}</td>
    <td>${admin ? `<div class="row">${r.status === 'enviado' ? `<button class="btn small" data-xact="rpay" data-id="${r.id}">Marcar como pago</button><button class="btn ghost small danger" data-xact="rno" data-id="${r.id}">Recusar</button>` : `<button class="btn ghost small" data-xact="rreopen" data-id="${r.id}">Reabrir</button>`}<button class="btn ghost small danger" data-xact="rdelA" data-id="${r.id}" aria-label="Apagar">×</button></div>` : ''}</td></tr>`).join('');
  return `<div class="head"><div><h1>Recibos</h1><p>Recibos enviados pela equipa para receber os dias de trabalho.</p></div></div>
  <div class="tiles"><div class="tile"><b>${pend.length}</b><span>Por pagar (${eur(pend.reduce((s, r) => s + r.declared_cents, 0))})</span></div><div class="tile"><b>${paid.length}</b><span>Pagos (${eur(paid.reduce((s, r) => s + r.declared_cents, 0))})</span></div></div>
  <div class="card"><div class="tools"><select id="r-filter" aria-label="Filtrar por estado"><option value="">Todos os estados</option><option value="enviado" ${S.rFilter === 'enviado' ? 'selected' : ''}>Por pagar</option><option value="pago" ${S.rFilter === 'pago' ? 'selected' : ''}>Pagos</option><option value="recusado" ${S.rFilter === 'recusado' ? 'selected' : ''}>Recusados</option></select></div>
  <div class="scroll"><table><thead><tr><th>Funcionário / projeto</th><th class="n">Dias</th><th class="n">Acordado</th><th class="n">Recibo</th><th>Ficheiro</th><th>Estado</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7">Sem recibos.</td></tr>'}</tbody></table></div>
  <p class="note">"Acordado" = dias no projeto × valor pago por dia. Se o valor do recibo for diferente, aparece "difere": confirme antes de pagar.</p></div>`;
}

document.addEventListener('input', e => {
  const m = { 'x-amount': 'amount', 'x-desc': 'description' }[e.target.id];
  if (m) S.xForm[m] = e.target.value;
});
document.addEventListener('change', async e => {
  const el = e.target;
  if (el.id === 'x-project') S.xForm.project_id = el.value;
  else if (el.id === 'x-kind') S.xForm.kind = el.value;
  else if (el.id === 'x-date') S.xForm.spent_on = el.value;
  else if (el.id === 'x-filter') { S.xFilter = el.value; render(); }
  else if (el.id === 'r-filter') { S.rFilter = el.value; render(); }
  else if (el.dataset?.xreimb) act(() => api('PUT', `/api/expenses/${el.dataset.xreimb}`, { reimbursed: el.checked }));
  else if (el.dataset?.ulink !== undefined) act(() => api('PUT', `/api/users/${el.dataset.ulink}`, { employee_id: el.value ? +el.value : null }));
});
document.addEventListener('click', e => {
  const t = e.target.closest('[data-xact]'); if (!t) return;
  const id = +t.dataset.id, a = t.dataset.xact;
  if (a === 'xadd') return act(async () => {
    const F = S.xForm, file = $('#x-file')?.files[0];
    const receipt = await fileToData(file);
    await api('POST', '/api/expenses', { project_id: +F.project_id, kind: F.kind, amount_cents: euros(F.amount) || 0, spent_on: F.spent_on, description: F.description, receipt });
    S.xForm = xBlank(); toast('Despesa enviada. Fica pendente até o administrador aprovar.');
  });
  if (a === 'xok') return act(() => api('PUT', `/api/expenses/${id}`, { status: 'aprovada', bill_cents: euros($('#xb-' + id).value) || 0 }));
  if (a === 'xno') { const note = prompt('Motivo da recusa (opcional):'); if (note === null) return; return act(() => api('PUT', `/api/expenses/${id}`, { status: 'recusada', note })); }
  if (a === 'xdel') { if (confirm('Apagar esta despesa?')) act(() => api('DELETE', `/api/expenses/${id}`)); return; }
  if (a === 'radd') return act(async () => {
    const file = $('#rf-' + id)?.files[0]; if (!file) throw new Error('Escolha o ficheiro do recibo.');
    const data = await fileToData(file, { pdf: true });
    await api('POST', '/api/receipts', { project_id: id, declared_cents: euros($('#ra-' + id).value) || 0, file: data, file_name: file.name });
    toast('Recibo enviado. A empresa vai confirmar o pagamento.');
  });
  if (a === 'rdel' || a === 'rdelA') { if (confirm('Apagar este recibo?')) act(() => api('DELETE', `/api/receipts/${id}`)); return; }
  if (a === 'rpay') return act(() => api('PUT', `/api/receipts/${id}`, { status: 'pago' }));
  if (a === 'rno') { const note = prompt('Motivo da recusa (ex.: valor errado):'); if (note === null) return; return act(() => api('PUT', `/api/receipts/${id}`, { status: 'recusado', note })); }
  if (a === 'rreopen') return act(() => api('PUT', `/api/receipts/${id}`, { status: 'enviado' }));
});
