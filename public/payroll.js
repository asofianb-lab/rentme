/* Colaboradores a contrato: prémios por mês (com projeto opcional) e folha mensal no Financeiro. */
async function loadPayroll() {
  if (S.me?.role !== 'admin') { S.bonuses = []; S.payroll = null; return; }
  S.payMonth ||= todayIso().slice(0, 7);
  [S.bonuses, S.payroll] = await Promise.all([api('GET', '/api/bonuses'), api('GET', '/api/payroll?month=' + S.payMonth)]);
}
const monthLabel = m => new Date(m + '-01T00:00:00Z').toLocaleDateString('pt-PT', { month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(/^./, c => c.toUpperCase());

function bonusCard(e) {
  if (e.contract !== 'contrato') return '';
  const list = (S.bonuses || []).filter(b => b.employee_id === e.id);
  const projs = S.projects.filter(p => p.status !== 'Cancelado');
  return `<div class="card"><h2>Prémios</h2>
    <p class="note">Um prémio conta no custo do mês deste colaborador. Se o ligar a um projeto, entra também nos custos desse projeto.</p>
    ${list.length ? `<div class="scroll"><table><thead><tr><th>Mês</th><th class="n">Valor</th><th>Motivo</th><th>Projeto</th><th></th></tr></thead><tbody>
      ${list.map(b => `<tr><td>${monthLabel(b.month)}</td><td class="n">${eur(b.amount_cents)}</td><td>${esc(b.reason) || '<span class="note">—</span>'}</td><td>${esc(b.project) || '<span class="note">—</span>'}</td><td><button class="btn ghost small danger" data-bonus-del="${b.id}">Apagar</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há prémios.</p>'}
    <div class="tools" data-bonus-form="${e.id}"><input id="b-amount" class="num" type="number" min="0" step="0.01" placeholder="Valor (€)" aria-label="Valor do prémio">
      <input id="b-month" type="month" value="${todayIso().slice(0, 7)}" aria-label="Mês">
      <input id="b-reason" maxlength="200" placeholder="Motivo (opcional)" aria-label="Motivo">
      <select id="b-proj" aria-label="Projeto (opcional)"><option value="">Sem projeto</option>${projs.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
      <button class="btn" data-bonus-add="${e.id}">Adicionar prémio</button></div></div>`;
}

function payrollCard() {
  const P = S.payroll;
  if (S.me.role !== 'admin' || !P) return '';
  const T = P.totals;
  return `<div class="card"><div class="row" style="justify-content:space-between"><h2>Colaboradores a contrato</h2><input id="pay-month" type="month" value="${esc(P.month)}" aria-label="Mês"></div>
    ${P.rows.length ? `<div class="scroll"><table><thead><tr><th>Colaborador</th><th class="n">Salário</th><th class="n">Custo c/ encargos</th><th class="n">Prémios</th><th class="n">Alocado a projetos</th><th class="n">Sem projeto</th></tr></thead><tbody>
      ${P.rows.map(r => `<tr class="click" data-nav-emp="${r.id}" tabindex="0"><td><b>${esc(r.name)}</b><br><span class="note">${esc(r.role)}${r.days ? ` · ${r.days} dia(s) em projetos` : ''}</span></td><td class="n">${eur(r.salary_cents)}</td><td class="n">${eur(r.fixed_cents)}</td><td class="n">${eur(r.bonus_cents)}</td><td class="n">${eur(r.alloc_cents)}</td><td class="n">${eur(r.idle_cents)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><th>Total</th><th></th><th class="n">${eur(T.fixed_cents)}</th><th class="n">${eur(T.bonus_cents)}</th><th class="n">${eur(T.alloc_cents)}</th><th class="n">${eur(T.idle_cents)}</th></tr></tfoot></table></div>
      <p class="note">Folha do mês = custo com encargos + prémios (<b>${eur(T.fixed_cents + T.bonus_cents)}</b>). "Alocado" é o custo diário dos dias em projetos que começam nesse mês; "Sem projeto" é o custo fixo que não está coberto por projetos.</p>`
    : '<p class="note">Sem colaboradores a contrato. Na ficha de um colaborador, escolha o tipo de contrato "Contrato de trabalho".</p>'}</div>`;
}

document.addEventListener('change', e => {
  if (e.target.id === 'pay-month' && e.target.value) { S.payMonth = e.target.value; return act(() => Promise.resolve()); }
});
document.addEventListener('click', e => {
  const t = e.target;
  const row = t.closest?.('[data-nav-emp]');
  if (row && !t.closest('button,a,input,select')) { S.eSel = +row.dataset.navEmp; S.eEdit = false; S.view = 'funcionarios'; return render(); }
  const del = t.closest?.('[data-bonus-del]');
  if (del) { if (confirm('Apagar este prémio?')) act(() => api('DELETE', '/api/bonuses/' + del.dataset.bonusDel)); return; }
  const add = t.closest?.('[data-bonus-add]');
  if (add) {
    const box = add.closest('[data-bonus-form]'), g = id => box.querySelector('#' + id).value;
    const cents = euros(g('b-amount'));
    if (!(cents > 0)) return toast('Indique o valor do prémio.');
    return act(async () => { await api('POST', '/api/bonuses', { employee_id: +add.dataset.bonusAdd, amount_cents: cents, month: g('b-month'), reason: g('b-reason'), project_id: g('b-proj') ? +g('b-proj') : null }); toast('Prémio adicionado.'); });
  }
});
/* Ao mudar o tipo de pagamento na ficha (em edição), mostra já os campos do contrato, mantendo o que foi escrito. */
document.addEventListener('change', e => {
  const sel = e.target;
  if (!sel.matches?.('[data-e=contract]')) return;
  const box = sel.closest('[data-edetail]'), emp = S.employees.find(x => x.id === +box?.dataset.edetail);
  if (!emp) return;
  box.querySelectorAll('[data-e]').forEach(i => { const k = { name: 'name', role: 'role', phone: 'phone', email: 'email' }[i.dataset.e]; if (k) emp[k] = i.value; });
  const cat = box.querySelector('[data-e=cat]'); if (cat) emp.category_id = cat.value ? +cat.value : null;
  const rate = box.querySelector('[data-e=rate]'); if (rate) emp.rate_day_cents = euros(rate.value) || 0;
  emp.contract = sel.value; render();
});

/* Dispensar alertas (um ou todos). */
document.addEventListener('click', e => {
  const d = e.target.closest?.('[data-dismiss]');
  if (d) act(() => api('POST', '/api/alerts/dismiss', { keys: d.dataset.dismiss.split(',') }));
});

/* Menu do telemóvel: fecha sempre ao escolher um módulo (captura, antes de qualquer outro tratamento do clique). */
document.addEventListener('click', e => { if (S.menuOpen && e.target.closest?.('nav [data-nav]')) S.menuOpen = false; }, true);

/* Menu do telemóvel: tocar fora do menu fecha-o. */
document.addEventListener('click', e => { if (S.menuOpen && !e.target.closest?.('nav')) { S.menuOpen = false; render(); } }, true);

/* Planeamento da equipa: ausências e conflitos (mesmo colaborador em dois projetos ou ausente nas datas). */
async function loadAbsences() { S.absences = S.me?.role === 'funcionario' ? [] : await api('GET', '/api/absences').catch(() => []); }
function empClashes(eid, p) {
  const out = [];
  for (const o of S.projects) {
    if (o.id === p.id || o.status === 'Cancelado' || o.status === 'Rascunho' || p.status === 'Cancelado') continue;
    if (o.start <= p.end && o.end >= p.start && (o.crew || []).some(c => c.employee_id === eid)) out.push({ kind: 'projeto', name: o.name, start: o.start, end: o.end });
  }
  for (const a of S.absences || []) if (a.employee_id === eid && a.from_date <= p.end && a.to_date >= p.start) out.push({ kind: 'ausencia', reason: a.reason, start: a.from_date, end: a.to_date });
  return out;
}
const clashNote = (eid, p) => empClashes(eid, p).map(c => `<br><span class="note bad">⚠ ${c.kind === 'projeto' ? `Também em "${esc(c.name)}" (${fmt(c.start)} – ${fmt(c.end)})` : `Ausente ${fmt(c.start)} – ${fmt(c.end)}${c.reason ? ' · ' + esc(c.reason) : ''}`}</span>`).join('');
function absenceCard(e) {
  const list = (S.absences || []).filter(a => a.employee_id === e.id);
  return `<div class="card"><h2>Férias e ausências</h2><p class="note">Ao planear um projeto, a app avisa se o colaborador estiver ausente ou já noutro projeto nas mesmas datas.</p>
    ${list.length ? `<div class="scroll"><table><thead><tr><th>De</th><th>Até</th><th>Motivo</th><th></th></tr></thead><tbody>${list.map(a => `<tr><td>${fmt(a.from_date)}</td><td>${fmt(a.to_date)}</td><td>${esc(a.reason) || '<span class="note">—</span>'}</td><td><button class="btn ghost small danger" data-abs-del="${a.id}">Apagar</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem ausências registadas.</p>'}
    <div class="tools" data-abs-form="${e.id}"><input id="ab-from" type="date" value="${todayIso()}" aria-label="De"><input id="ab-to" type="date" value="${todayIso()}" aria-label="Até"><input id="ab-reason" maxlength="200" placeholder="Motivo (férias, baixa…)" aria-label="Motivo"><button class="btn" data-abs-add="${e.id}">Adicionar ausência</button></div></div>`;
}
document.addEventListener('click', e => {
  const d = e.target.closest?.('[data-abs-del]');
  if (d) { if (confirm('Apagar esta ausência?')) act(() => api('DELETE', '/api/absences/' + d.dataset.absDel)); return; }
  const add = e.target.closest?.('[data-abs-add]');
  if (add) { const box = add.closest('[data-abs-form]'), g = id => box.querySelector('#' + id).value; act(async () => { await api('POST', '/api/absences', { employee_id: +add.dataset.absAdd, from_date: g('ab-from'), to_date: g('ab-to'), reason: g('ab-reason') }); toast('Ausência registada.'); }); }
});

/* Contrato de aluguer: PDF gerado a partir do projeto; o cliente assina no portal ou no telemóvel da equipa. */
function contractBlock(p) {
  const c = p.contract;
  return `<div class="card"><h2>Contrato de aluguer</h2><p class="note">Gerado com os dados do projeto e as condições gerais da empresa (Administração). O cliente pode assinar no portal ou aqui, no telemóvel.</p>
    ${c ? `<div class="ok">✔ Assinado por ${esc(c.signed_by)} em ${fmt(c.signed_at.slice(0, 10))} (${c.via === 'portal' ? 'portal do cliente' : 'no telemóvel da equipa'})</div>` : ''}
    <div class="row" style="margin-top:8px"><a class="btn ${c ? '' : 'ghost'}" href="/api/projects/${p.id}/contract.pdf" target="_blank" rel="noopener">${c ? 'Contrato assinado (PDF)' : 'Ver contrato (PDF)'}</a>
    ${c ? (S.me.role === 'admin' ? `<button class="btn ghost small danger" data-ctr-revoke="${p.id}">Anular assinatura</button>` : '') : `<button class="btn" data-ctr-sign="${p.id}">Assinar agora (no telemóvel)</button>`}</div></div>`;
}
function signDialog(pid, client) {
  const ov = document.createElement('div'); ov.className = 'overlay'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
  ov.style.cssText = 'position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.6);display:grid;place-items:center;padding:14px';
  ov.innerHTML = `<div class="card" style="width:min(520px,100%);margin:0"><h2>Assinatura do cliente</h2><p class="note">Entregue o telemóvel ao cliente. Ao assinar, aceita as condições do contrato.</p>
    <label>Nome de quem assina<input id="sg-name" maxlength="100" value="${esc(client || '')}"></label>
    <canvas id="sg-pad" style="width:100%;height:180px;border:1px dashed #9aa5b5;border-radius:10px;background:#fff;display:block;margin:8px 0" aria-label="Quadro de assinatura"></canvas>
    <div class="row"><button class="btn ghost" data-sg="clear">Limpar</button><button class="btn" data-sg="ok">Assinar contrato</button><button class="btn ghost" data-sg="cancel">Cancelar</button></div></div>`;
  document.body.appendChild(ov);
  const pad = SignPad(ov.querySelector('#sg-pad'));
  ov.addEventListener('click', e => {
    const b = e.target.closest('[data-sg]'); if (!b) return;
    if (b.dataset.sg === 'clear') return pad.clear();
    if (b.dataset.sg === 'cancel') return ov.remove();
    const name = ov.querySelector('#sg-name').value.trim();
    if (name.length < 2) return toast('Indique o nome de quem assina.');
    if (pad.isEmpty()) return toast('O cliente tem de assinar no quadro.');
    const sig = pad.png(); ov.remove();
    act(async () => { await api('POST', `/api/projects/${pid}/contract-sign`, { name, signature: sig }); toast('Contrato assinado.'); });
  });
}
document.addEventListener('click', e => {
  const s = e.target.closest?.('[data-ctr-sign]');
  if (s) { const p = S.projects.find(x => x.id === +s.dataset.ctrSign); return signDialog(+s.dataset.ctrSign, p?.client); }
  const r = e.target.closest?.('[data-ctr-revoke]');
  if (r && confirm('Anular a assinatura deste contrato? O cliente poderá assinar de novo.')) act(() => api('DELETE', `/api/projects/${r.dataset.ctrRevoke}/contract-sign`));
});
