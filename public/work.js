'use strict';
/* Despesas e recibos dos colaboradores (ver README: "Despesas e recibos"). Usa os globais de app.js (S, api, act, render, esc, eur, fmt, toast...). */
const X_KINDS = ['Combustível', 'Portagens', 'Refeição', 'Alojamento', 'Material', 'Outro'];
const xBlank = () => ({ project_id: '', kind: 'Combustível', amount: '', spent_on: todayIso(), description: '', file: null, fileName: '' });
S.expenses = []; S.receipts = []; S.myWork = { linked: false, rows: [] }; S.myProjects = []; S.xForm = xBlank(); S.xFilter = ''; S.rFilter = '';

async function loadWork() {
  const [ex, rc] = await Promise.all([api('GET', '/api/expenses').catch(() => []), api('GET', '/api/receipts').catch(() => [])]);
  S.expenses = ex; S.receipts = rc;
  S.purchases = S.me.role === 'admin' ? await api('GET', '/api/purchases').catch(() => []) : [];
  if (S.me.role === 'funcionario') { S.myProjects = await api('GET', '/api/my-projects'); S.myWork = await api('GET', '/api/my-work'); S.myAgenda = await api('GET', '/api/my-agenda').catch(() => ({ linked: false, rows: [] })); }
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
      : '<div class="card"><p>A sua conta ainda não está ligada à sua ficha de colaborador. Peça ao administrador para fazer a ligação.</p></div>'}`;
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
  <div class="scroll"><table><thead><tr><th>Colaborador / projeto</th><th class="n">Dias</th><th class="n">Acordado</th><th class="n">Recibo</th><th>Ficheiro</th><th>Estado</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7">Sem recibos.</td></tr>'}</tbody></table></div>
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

/* ---------- Ficheiros dos projetos ---------- */
const fSize = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const fIcon = n => ({ pdf: 'PDF', png: 'IMG', jpg: 'IMG', jpeg: 'IMG', gif: 'IMG', webp: 'IMG', doc: 'DOC', docx: 'DOC', xls: 'XLS', xlsx: 'XLS', ppt: 'PPT', pptx: 'PPT', zip: 'ZIP' }[(n.split('.').pop() || '').toLowerCase()] || 'FICH');
const shareUrl = t => `${location.origin}/s/${S.me.slug}/${t}`;
function fileRows(files, staff, pid) {
  if (!files.length) return '<p class="note">Ainda não há ficheiros.</p>';
  return `<div class="tablewrap"><table><thead><tr><th>Ficheiro</th><th>Tamanho</th><th>Enviado por</th>${staff ? '<th>Visível à equipa</th><th>Ligação pública</th><th></th>' : ''}</tr></thead><tbody>${files.map(f => `<tr>
    <td><a href="/api/files/${f.id}" target="_blank" rel="noopener"><span class="pill muted">${fIcon(f.name)}</span> ${esc(f.name)}</a></td><td>${fSize(f.size)}</td><td>${esc(f.uploader)} <span class="note">${new Date(f.created_at).toLocaleDateString('pt-PT')}</span></td>
    ${staff ? `<td><input type="checkbox" data-fvis="${f.id}" data-pid="${pid}" ${f.visible_crew ? 'checked' : ''} aria-label="Visível à equipa"></td>
    <td>${f.shared ? `<div class="row"><button class="btn ghost small" data-fact="fcopy" data-id="${f.id}" data-url="${esc(shareUrl(f.share_token))}">Copiar link</button><button class="btn ghost small" data-fact="funshare" data-id="${f.id}" data-pid="${pid}">Revogar</button></div>` : `<button class="btn ghost small" data-fact="fshare" data-id="${f.id}" data-pid="${pid}">Criar link</button>`}</td>
    <td><button class="btn ghost small danger" data-fact="fdel" data-id="${f.id}" data-pid="${pid}" aria-label="Apagar ${esc(f.name)}">×</button></td>` : ''}</tr>`).join('')}</tbody></table></div>`;
}
function filesBlock(p) {
  return `<div class="card"><h2>Ficheiros do projeto</h2>
    <p class="note">PDF, imagens, Word, Excel, PowerPoint, ZIP, DWG… (máx. 8 MB cada). Os ficheiros visíveis ficam disponíveis a todos os colaboradores da equipa do projeto, na página "Projetos" deles. O link público abre o ficheiro sem iniciar sessão — use para clientes ou externos.</p>
    ${fileRows(p.files || [], true, p.id)}
    <div class="row" style="margin-top:10px"><input id="pf-file" type="file" multiple aria-label="Escolher ficheiros"><label><input type="checkbox" id="pf-vis" checked> Visível à equipa</label><button class="btn" data-fact="fadd" data-pid="${p.id}">Anexar</button></div></div>`;
}
function readDataUrl(file) {
  return new Promise((res, rej) => {
    if (file.size > 8e6) return rej(new Error(`"${file.name}" é demasiado grande (máximo 8 MB).`));
    const fr = new FileReader(); fr.onerror = () => rej(new Error('Não foi possível ler o ficheiro.')); fr.onload = () => res(fr.result); fr.readAsDataURL(file);
  });
}
/* Colaborador: lista dos meus projetos e detalhe com ficheiros */
S.myProjId = null; S.myProj = null;
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dayDiff = iso => Math.round((new Date(iso + 'T00:00:00Z') - new Date(localDay() + 'T00:00:00Z')) / 864e5);
const hhmm = (a, b) => a ? a + (b ? ' - ' + b : '') : '';
const fmtLong = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('pt-PT', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
const telHref = p => 'tel:' + String(p || '').replace(/[^\d+]/g, '');
const ackPill = r => r.changed ? '<span class="pill" style="background:#f59e0b;color:#1b2430">Alterado</span>' : r.acked_at ? '<span class="pill good">Confirmado ✓</span>' : '<span class="pill muted">Por confirmar</span>';
function scheduleRows(sch) {
  if (!sch.length) return '<p class="note">Ainda não há horários definidos.</p>';
  let last = null;
  return `<div class="tablewrap"><table><tbody>${sch.map(h => { const d = h.day !== last ? `<b>${fmtLong(h.day)}</b>` : ''; last = h.day; return `<tr><td style="width:34%">${d}</td><td style="width:26%"><b>${h.start_time ? esc(hhmm(h.start_time, h.end_time)) : 'todo o dia'}</b></td><td>${esc(h.label)}</td></tr>`; }).join('')}</tbody></table></div>`;
}
const ackBtn = r => !r.acked_at ? `<button class="btn" data-fact="fack" data-id="${r.id}">Confirmo que vi a escala</button>` : r.changed ? `<button class="btn" data-fact="fack" data-id="${r.id}">Vi as alterações</button>` : '';
/* Ecrã "Hoje": o próximo trabalho do colaborador em destaque */
function todayCard() {
  const A = S.myAgenda || { linked: false, rows: [] };
  if (!A.linked) return '<div class="card"><h2>O meu próximo trabalho</h2><p class="note">A sua conta ainda não está ligada a uma ficha de colaborador. Peça ao administrador.</p></div>';
  const n = A.rows[0];
  if (!n) return '<div class="card"><h2>O meu próximo trabalho</h2><p class="note">Não tem trabalhos marcados. Bom descanso!</p></div>';
  const d0 = dayDiff(n.start), live = d0 <= 0, when = live ? 'HOJE' : d0 === 1 ? 'AMANHÃ' : `EM ${d0} DIAS`;
  const today = localDay(), day = live ? today : n.start, sch = n.schedule.filter(h => h.day === day);
  const alert = n.changed ? '<p class="note" style="background:#fef3c7;color:#92400e;padding:8px 12px;border-radius:8px">⚠ A escala mudou desde que a confirmou. Veja os detalhes.</p>' : '';
  return `<div class="card" style="border-left:6px solid ${live ? '#f59e0b' : 'var(--accent, #6b7280)'}"><div class="row" style="justify-content:space-between"><span class="pill" style="background:${live ? '#f59e0b' : '#6b7280'};color:${live ? '#1b2430' : '#fff'}">${when}</span>${ackPill(n)}</div>
    <h2 style="margin:8px 0 2px;font-size:22px">${esc(n.name)}</h2><p class="note">${fmt(n.start)} a ${fmt(n.end)}${n.role ? ' · ' + esc(n.role) : ''}</p>${alert}
    <div class="grid2" style="margin:8px 0">${n.call_time ? `<div><div class="note">Chamada</div><b style="font-size:20px">${esc(hhmm(n.call_time, n.end_time))}</b></div>` : ''}${n.vehicle ? `<div><div class="note">Viatura</div><b>${esc(n.vehicle)}</b></div>` : ''}</div>
    ${n.location ? `<p><b>Local:</b> ${esc(n.location)}</p>` : ''}
    ${sch.length ? `<h2 style="font-size:14px;margin:10px 0 4px">${live ? 'Horários de hoje' : 'Horários do primeiro dia'}</h2>${scheduleRows(sch)}` : ''}
    <div class="row" style="margin-top:12px">${ackBtn(n)}<button class="btn ghost" data-fact="fopen" data-id="${n.id}">Ver detalhes</button>
      ${n.location ? `<a class="btn ghost" href="${mapsDir(n.location)}" target="_blank" rel="noopener">Como chegar</a>` : ''}
      ${A.phone ? `<a class="btn ghost" href="${telHref(A.phone)}">Ligar ao escritório</a>` : ''}
      <a class="btn ghost" href="/api/my-projects/${n.id}/processo.pdf" target="_blank" rel="noopener">Folha de processo e carga</a></div></div>`;
}
const myAgendaTodo = () => S.me.role === 'funcionario' ? (S.myAgenda?.rows || []).filter(r => !r.acked_at || r.changed).length : 0;
/* Colaborador: lista dos meus projetos e detalhe com horários e ficheiros */
S.myIcal = ''; S.myProjId = null; S.myProj = null; S.myAgenda = { linked: false, rows: [] };
function viewMyProjects() {
  if (S.myProjId && S.myProj) {
    const p = S.myProj, m = p.mine;
    return `<h1>${esc(p.name)}</h1><p><button class="btn ghost small" data-fact="fback">← Os meus projetos</button></p>
      ${m?.changed ? '<div class="card" style="background:#fef3c7;color:#92400e"><b>⚠ Houve alterações nesta escala</b> desde que a confirmou (datas, local, horários ou chamada). Confira abaixo e confirme de novo.</div>' : ''}
      ${m ? `<div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">A minha escala</h2>${ackPill({ ...m, id: p.id })}</div>
        <div class="grid2" style="margin:10px 0"><div><div class="note">Data</div><b>${fmt(p.start)} a ${fmt(p.end)}</b></div>${m.call_time ? `<div><div class="note">Chamada</div><b style="font-size:20px">${esc(hhmm(m.call_time, m.end_time))}</b></div>` : ''}
          ${m.role ? `<div><div class="note">Função</div><b>${esc(m.role)}</b></div>` : ''}${m.vehicle ? `<div><div class="note">Viatura</div><b>${esc(m.vehicle)}</b></div>` : ''}</div>
        <div class="row">${ackBtn({ ...m, id: p.id })}<a class="btn ghost" href="/api/my-projects/${p.id}/processo.pdf" target="_blank" rel="noopener">Folha de processo e carga (PDF)</a>${p.phone ? `<a class="btn ghost" href="${telHref(p.phone)}">Ligar ao escritório</a>` : ''}</div></div>` : ''}
      <div class="card"><h2>Horários</h2>${scheduleRows(p.schedule || [])}</div>
      <div class="card"><h2>Local e logística</h2><p>${fmt(p.start)} a ${fmt(p.end)} · ${esc(p.status)}</p>
        ${p.location ? `<p><b>Local:</b> ${esc(p.location)}</p><p class="row"><a class="btn ghost small" href="${mapsSearch(p.location)}" target="_blank" rel="noopener">Abrir no Google Maps</a><a class="btn ghost small" href="${mapsDir(p.location)}" target="_blank" rel="noopener">Como chegar</a></p>` : ''}
        ${p.lodging ? `<p><b>Dormidas:</b> ${esc(p.lodging)}</p>` : ''}${p.meals ? `<p><b>Refeições:</b> ${esc(p.meals)}</p>` : ''}
        <p class="note">Equipa: ${p.crew.map(c => esc(c.name) + (c.role ? ' (' + esc(c.role) + ')' : '')).join(', ') || '—'}</p></div>
      <div class="card"><h2>Ficheiros</h2>${fileRows(p.files, false, p.id)}</div>`;
  }
  const ag = S.myAgenda?.rows || [];
  const icalUrl = S.myIcal ? `${location.origin}/ical/${S.me.slug}/${S.myIcal}.ics` : '';
  return `<h1>Hoje</h1>${todayCard()}
    ${ag.length > 1 ? `<div class="card"><h2>Os próximos trabalhos</h2><div class="tablewrap"><table><thead><tr><th>Projeto</th><th>Datas</th><th>Chamada</th><th></th><th></th></tr></thead><tbody>${ag.slice(1).map(r => `<tr><td>${esc(r.name)}</td><td>${fmt(r.start)} a ${fmt(r.end)}</td><td>${esc(hhmm(r.call_time, r.end_time) || '-')}</td><td>${ackPill(r)}</td><td><button class="btn small" data-fact="fopen" data-id="${r.id}">Abrir</button></td></tr>`).join('')}</tbody></table></div></div>` : ''}
    <div class="card"><h2>Todos os meus projetos</h2>${S.myProjects.length ? `<div class="tablewrap"><table><thead><tr><th>Projeto</th><th>Datas</th><th>Estado</th><th></th></tr></thead><tbody>${S.myProjects.map(p => `<tr><td>${esc(p.name)}</td><td>${fmt(p.start)} a ${fmt(p.end)}</td><td>${esc(p.status)}</td><td><button class="btn small" data-fact="fopen" data-id="${p.id}">Abrir</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Não está em nenhum projeto de momento.</p>'}</div>
    <div class="card"><h2>O meu calendário no telemóvel</h2><p class="note">Veja as suas escalas (com chamada, viatura e local) no Google Calendar, Apple Calendar ou Outlook. Fica sempre atualizado.</p>
      ${icalUrl ? `<div class="row"><input readonly value="${esc(icalUrl)}" aria-label="Ligação do calendário" style="flex:1"><button class="btn ghost small" data-fact="fical-copy" data-url="${esc(icalUrl)}">Copiar</button></div>
        <div class="row" style="margin-top:8px"><a class="btn small" href="${esc(icalUrl.replace(/^https?:/, 'webcal:'))}">Adicionar ao calendário</a><button class="btn ghost small danger" data-fact="fical" data-on="0">Revogar ligação</button></div>` : '<button class="btn" data-fact="fical" data-on="1">Criar a minha ligação de calendário</button>'}</div>`;
}
document.addEventListener('change', e => {
  const el = e.target; if (el.dataset?.fvis === undefined) return;
  act(() => api('PUT', `/api/projects/${el.dataset.pid}/files/${el.dataset.fvis}`, { visible_crew: el.checked }));
});
document.addEventListener('click', e => {
  const t = e.target.closest('[data-fact]'); if (!t) return;
  const a = t.dataset.fact, id = +t.dataset.id, pid = +t.dataset.pid;
  if (a === 'fadd') return act(async () => {
    const files = [...($('#pf-file')?.files || [])]; if (!files.length) throw new Error('Escolha um ou mais ficheiros.');
    const vis = $('#pf-vis').checked;
    for (const f of files) await api('POST', `/api/projects/${pid}/files`, { name: f.name, data: await readDataUrl(f), visible_crew: vis });
    toast(files.length > 1 ? 'Ficheiros anexados.' : 'Ficheiro anexado.');
  });
  if (a === 'fdel') { if (confirm('Apagar este ficheiro?')) act(() => api('DELETE', `/api/projects/${pid}/files/${id}`)); return; }
  if (a === 'fshare') return act(() => api('PUT', `/api/projects/${pid}/files/${id}`, { share: true }));
  if (a === 'funshare') { if (confirm('Revogar a ligação? Quem a tiver deixa de conseguir abrir o ficheiro.')) act(() => api('PUT', `/api/projects/${pid}/files/${id}`, { share: false })); return; }
  if (a === 'fcopy') { navigator.clipboard?.writeText(t.dataset.url).then(() => toast('Ligação copiada.'), () => prompt('Copie a ligação:', t.dataset.url)); return; }
  if (a === 'fopen') return act(async () => { S.myProjId = id; S.myProj = await api('GET', '/api/my-projects/' + id); });
  if (a === 'fack') return act(async () => { await api('POST', `/api/my-projects/${id}/ack`, {}); if (S.myProjId === id) S.myProj = await api('GET', '/api/my-projects/' + id); toast('Confirmado. Obrigado!'); });
  if (a === 'fical') return act(async () => { S.myIcal = (await api('POST', '/api/my-ical', { enable: t.dataset.on === '1' })).token; });
  if (a === 'fical-copy') { navigator.clipboard?.writeText(t.dataset.url).then(() => toast('Ligação copiada.'), () => prompt('Copie a ligação:', t.dataset.url)); return; }
  if (a === 'fback') { S.myProjId = null; S.myProj = null; render(); }
});

/* Ficheiros do artista (contratos, riders, fotos...) */
function artistFiles(a, admin) {
  const fs = a.files || [];
  return `<div class="card"><h2>Ficheiros do artista</h2><p class="note">Contratos, riders técnicos, fotos, press kits… PDF, imagens, Word, Excel, ZIP (máx. 8 MB cada).</p>
    ${fs.length ? `<div class="tablewrap"><table><thead><tr><th>Ficheiro</th><th>Tamanho</th><th>Enviado por</th>${admin ? '<th></th>' : ''}</tr></thead><tbody>${fs.map(f => `<tr>
      <td><a href="/api/artist-files/${f.id}" target="_blank" rel="noopener"><span class="pill muted">${fIcon(f.name)}</span> ${esc(f.name)}</a></td><td>${fSize(f.size)}</td><td>${esc(f.uploader)} <span class="note">${new Date(f.created_at).toLocaleDateString('pt-PT')}</span></td>
      ${admin ? `<td><button class="btn ghost small danger" data-afile="del" data-id="${f.id}" data-aid="${a.id}" aria-label="Apagar ${esc(f.name)}">×</button></td>` : ''}</tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há ficheiros.</p>'}
    ${admin ? `<div class="row" style="margin-top:10px"><input id="af-file" type="file" multiple aria-label="Escolher ficheiros"><button class="btn" data-afile="add" data-aid="${a.id}">Anexar</button></div>` : ''}</div>`;
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-afile]'); if (!t) return;
  const aid = +t.dataset.aid;
  if (t.dataset.afile === 'add') return act(async () => {
    const files = [...($('#af-file')?.files || [])]; if (!files.length) throw new Error('Escolha um ou mais ficheiros.');
    for (const f of files) await api('POST', `/api/artists/${aid}/files`, { name: f.name, data: await readDataUrl(f) });
    toast(files.length > 1 ? 'Ficheiros anexados.' : 'Ficheiro anexado.');
  });
  if (confirm('Apagar este ficheiro?')) act(() => api('DELETE', `/api/artists/${aid}/files/${t.dataset.id}`));
});
