'use strict';
/* Vistas de projetos: lista / quadro por estado / agenda mensal; ecrã "Hoje"; barra de progresso do projeto. Usa os globais de app.js. */
try { S.pv = localStorage.getItem('rc_pv') || 'lista'; } catch { S.pv = 'lista'; }
const _d = iso => new Date(iso + 'T00:00:00Z'), _iso = d => d.toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = _d(iso); d.setUTCDate(d.getUTCDate() + n); return _iso(d); };
const diffDays = (a, b) => Math.round((_d(b) - _d(a)) / 864e5);
const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const projColor = s => ({ 'Confirmado': 'good', 'Efetuado': 'good', 'Pendente': 'warn', 'Orçamento enviado': 'warn', 'Rascunho': 'muted', 'Cancelado': 'bad' }[s] || 'muted');

function projModal(p) {
  return p && S.pOpen ? `<div class="pmodal" data-pm="bg"><div class="pm-box" role="dialog" aria-modal="true" aria-label="Projeto"><button type="button" class="pm-x" data-act="pClose" aria-label="Fechar projeto">✕ Fechar</button>${projectDetail(p)}</div></div>` : '';
}
function viewSwitch() {
  const b = (v, l) => `<button type="button" class="${S.pv === v ? 'on' : ''}" data-act="pv" data-v="${v}" aria-pressed="${S.pv === v}">${l}</button>`;
  return `<div class="pvsw" role="group" aria-label="Forma de ver os projetos">${b('lista', 'Lista')}${b('quadro', 'Quadro por estado')}${b('agenda', 'Agenda')}</div>`;
}

/* ---------- Progresso do projeto ---------- */
function progBar(p) {
  if (p.status === 'Cancelado' || !p.progress) return '';
  const g = p.progress, steps = [['Orçamento enviado', g.quote], ['Aprovado', g.approved], ['Material saiu', g.out], ['Devolvido', g.back], ['Faturado', g.invoiced], ['Pago', g.paid]];
  const next = steps.findIndex(s => !s[1]);
  const hint = !g.has_lines ? 'Próximo passo: adicionar o material (botão «Adicionar material (modo caixa)»).'
    : [`Próximo passo: enviar o orçamento ao cliente e passar o estado a «Orçamento enviado».`, 'Próximo passo: esperar a aprovação do cliente e passar o estado a «Confirmado».', 'Próximo passo: dar saída ao material no menu «Saída e devolução».', 'Próximo passo: registar a devolução do material no menu «Saída e devolução».', 'Próximo passo: emitir a fatura.', 'Próximo passo: registar o pagamento do cliente.'][next] || 'Projeto concluído ✓';
  return `<div class="prog" role="list" aria-label="Progresso do projeto">${steps.map(([l, ok], i) => `<div class="pg ${ok ? 'done' : i === next ? 'cur' : ''}" role="listitem"><i>${ok ? '✓' : i + 1}</i><span>${l}</span></div>`).join('')}</div><p class="prog-hint">${hint}</p>`;
}
(function () { const pd = projectDetail; projectDetail = function (p) { const h = pd(p); const i = h.indexOf('<div class="grid2">'); return i < 0 ? h : h.slice(0, i) + progBar(p) + h.slice(i); }; })();

/* ---------- Quadro por estado ---------- */
function kanbanView() {
  const cols = statuses.map(st => {
    const list = S.projects.filter(p => p.status === st).sort((a, b) => a.start.localeCompare(b.start));
    return `<section class="kb-col rs-${projColor(st)}" data-kbcol="${esc(st)}" aria-label="${esc(st)}"><h3><span class="pill ${projColor(st)}">${esc(st)}</span><b>${list.length}</b></h3>
      ${list.map(p => `<div class="kb-card ${p.id === S.sel && S.pOpen ? 'sel' : ''}" draggable="true" data-kbid="${p.id}">
        <div data-proj="${p.id}" tabindex="0" class="kb-main"><b>${esc(p.name)}</b><span class="note">${esc(p.client || 'Sem cliente')}</span><span class="note">${fmt(p.start)}${p.end !== p.start ? ' – ' + fmt(p.end) : ''}</span>
        <span class="kb-foot"><b>${eur(p.totals.total)}</b>${p.conflicts.length ? '<span class="pill bad">Conflito</span>' : ''}${p.progress?.out && !p.progress.back ? '<span class="pill warn">Fora</span>' : ''}</span></div>
        <select class="kb-mv" data-kbmv="${p.id}" aria-label="Mover ${esc(p.name)} para">${statuses.map(s => `<option ${s === st ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>`).join('') || '<p class="note kb-empty">Arraste projetos para aqui.</p>'}</section>`;
  }).join('');
  return `<div class="kb-hint note">Arraste um cartão para outra coluna para mudar o estado (no telemóvel use a caixa «Mover» de cada cartão).</div><div class="kb" role="region" aria-label="Quadro por estado">${cols}</div>`;
}

/* ---------- Agenda mensal ---------- */
S.agY = new Date().getFullYear(); S.agM = new Date().getMonth();
function agendaView() {
  const first = `${S.agY}-${String(S.agM + 1).padStart(2, '0')}-01`, wd = (_d(first).getUTCDay() + 6) % 7, start = addDays(first, -wd), today = todayIso();
  const projs = S.projects.filter(p => p.status !== 'Cancelado' || S.agCanc);
  const weeks = []; for (let w = 0; w < 6; w++) { const s = addDays(start, w * 7), days = [...Array(7)].map((_, i) => addDays(s, i)); if (w >= 4 && _d(days[0]).getUTCMonth() !== S.agM) break; weeks.push(days); }
  const rows = weeks.map(days => {
    const a = days[0], z = days[6];
    const segs = projs.filter(p => p.start <= z && p.end >= a).sort((x, y) => x.start.localeCompare(y.start) || y.end.localeCompare(x.end) || x.id - y.id).map(p => {
      const s = p.start > a ? p.start : a, e = p.end < z ? p.end : z; return { p, c0: diffDays(a, s) + 1, c1: diffDays(a, e) + 2, off: diffDays(p.start, s), cs: p.start < a, ce: p.end > z };
    });
    const lanes = []; segs.forEach(sg => { let l = lanes.findIndex(end => end < sg.c0); if (l < 0) { l = lanes.length; lanes.push(0); } lanes[l] = sg.c1 - 1; sg.lane = l + 1; });
    const L = Math.max(1, lanes.length);
    return `<div class="ag-week" data-wk="${a}"><div class="ag-days" style="height:${30 + L * 24}px">${days.map(d => `<div class="ag-day ${d === today ? 'today' : ''} ${_d(d).getUTCMonth() !== S.agM ? 'out' : ''}" data-day="${d}"><span>${+d.slice(8)}</span></div>`).join('')}</div>
      <div class="ag-bars">${segs.map(sg => `<div class="ag-bar ${projColor(sg.p.status)} ${sg.cs ? 'cs' : ''} ${sg.ce ? 'ce' : ''}" style="grid-column:${sg.c0}/${sg.c1};grid-row:${sg.lane}" draggable="true" data-agid="${sg.p.id}" data-off="${sg.off}" data-proj="${sg.p.id}" tabindex="0" title="${esc(sg.p.name)} · ${esc(sg.p.client || '')} · ${esc(sg.p.status)}">${sg.p.conflicts.length ? '⚠ ' : ''}${esc(sg.p.name)}</div>`).join('')}</div></div>`;
  }).join('');
  return `<div class="card"><div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px"><div class="row"><button class="btn ghost small" data-act="agNav" data-d="-1" aria-label="Mês anterior">‹</button><h2 style="margin:0;min-width:170px;text-align:center">${MESES[S.agM]} ${S.agY}</h2><button class="btn ghost small" data-act="agNav" data-d="1" aria-label="Mês seguinte">›</button><button class="btn ghost small" data-act="agNav" data-d="0">Hoje</button></div>
    <div class="row"><span class="pill good">Confirmado</span><span class="pill warn">Por confirmar</span><span class="pill muted">Rascunho</span><label class="chk"><input type="checkbox" data-agcanc ${S.agCanc ? 'checked' : ''}> Mostrar cancelados</label></div></div>
    <p class="note">Arraste uma barra para outro dia para mudar as datas do projeto. Toque numa barra para o abrir.</p>
    <div class="ag" role="region" aria-label="Agenda"><div class="ag-head">${['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'].map(d => `<div>${d}</div>`).join('')}</div>${rows}</div></div>`;
}

/* ---------- Hoje ---------- */
function viewToday() {
  const today = todayIso(), tom = addDays(today, 1), live = S.projects.filter(p => p.status !== 'Cancelado');
  const firm = live.filter(p => ['Confirmado', 'Pendente', 'Efetuado'].includes(p.status));
  const row = (p, tag, cls = '') => `<tr class="click rs-${cls || projColor(p.status)}" data-proj="${p.id}" tabindex="0"><td><b>${esc(p.name)}</b><br><span class="note">${esc(p.client || '')}</span></td><td>${fmt(p.start)}${p.end !== p.start ? ' – ' + fmt(p.end) : ''}</td><td><span class="pill ${cls || projColor(p.status)}">${esc(tag)}</span></td></tr>`;
  const card = (title, list, empty, cols) => `<div class="card hoje-card"><h2>${title} <span class="note">(${list.length})</span></h2>${list.length ? `<div class="scroll"><table><tbody>${list.map(cols).join('')}</tbody></table></div>` : `<p class="note">${empty}</p>`}</div>`;
  const outT = firm.filter(p => p.start === today || p.start === tom).sort((a, b) => a.start.localeCompare(b.start));
  const backT = live.filter(p => p.end <= tom && p.progress?.out && !p.progress.back).sort((a, b) => a.end.localeCompare(b.end));
  const ongoing = firm.filter(p => p.start <= today && p.end >= today);
  const conf = live.filter(p => p.conflicts.length);
  const quotes = live.filter(p => p.status === 'Orçamento enviado' || p.status === 'Rascunho');
  const pays = S.me.role === 'admin' ? live.flatMap(p => (p.payments || []).filter(x => !x.paid_at && x.due_on && x.due_on <= addDays(today, 7)).map(x => ({ p, x }))).sort((a, b) => a.x.due_on.localeCompare(b.x.due_on)) : [];
  const nf = S.items.reduce((s, i) => s + (i.open_faults || 0), 0);
  const tiles = `<div class="tiles"><div class="tile"><b>${outT.length}</b><span>Saídas hoje e amanhã</span></div><div class="tile"><b>${backT.length}</b><span>Devoluções a tratar</span></div><div class="tile"><b>${conf.length}</b><span>Com conflito de stock</span></div><div class="tile"><b>${nf}</b><span>Avarias abertas</span></div></div>`;
  const when = d => d < today ? 'Atrasado' : d === today ? 'Hoje' : d === tom ? 'Amanhã' : fmt(d);
  return `<div class="head"><div><h1>Hoje</h1><p>${new Date().toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' })}. O que precisa de atenção agora.</p></div><div class="row"><button class="btn" data-act="newProj">Novo projeto</button></div></div>
  ${tiles}
  <div class="hoje-grid">
  ${card('Saídas de material (hoje e amanhã)', outT, 'Nenhuma saída prevista para hoje ou amanhã.', p => row(p, (p.progress?.out ? 'Já saiu · ' : 'Por sair · ') + when(p.start), p.progress?.out ? 'good' : p.start === today ? 'bad' : 'warn'))}
  ${card('Devoluções (hoje, amanhã e em atraso)', backT, 'Sem devoluções pendentes.', p => row(p, 'Devolver · ' + when(p.end), p.end < today ? 'bad' : 'warn'))}
  ${card('Conflitos de stock', conf, 'Sem conflitos. Está tudo disponível.', p => row(p, 'Conflito', 'bad'))}
  ${card('Em curso agora', ongoing, 'Nenhum projeto em curso.', p => row(p, p.status))}
  ${card('Orçamentos por fechar', quotes, 'Sem orçamentos em aberto.', p => row(p, p.status))}
  ${S.me.role === 'admin' ? card('Pagamentos a receber (próximos 7 dias)', pays, 'Sem pagamentos a vencer.', ({ p, x }) => `<tr class="click" data-proj="${p.id}" tabindex="0"><td><b>${esc(p.name)}</b><br><span class="note">${esc(x.label || 'Pagamento')}</span></td><td>${when(x.due_on)}</td><td class="n"><span class="pill ${x.due_on < today ? 'bad' : 'warn'}">${eur(x.amount_cents)}</span></td></tr>`) : ''}
  </div>${alertsCard()}${onboardingCard()}${nf ? `<p><button class="btn ghost" data-nav="avarias">Ver avarias abertas (${nf})</button></p>` : ''}${projModal(S.projects.find(x => x.id === S.sel))}`;
}

/* ---------- Eventos ---------- */
document.addEventListener('click', e => {
  const pv = e.target.closest('[data-act="pv"]'); if (pv) { S.pv = pv.dataset.v; try { localStorage.setItem('rc_pv', S.pv); } catch { } return render(); }
  const nv = e.target.closest('[data-act="agNav"]'); if (nv) { const d = +nv.dataset.d; if (!d) { S.agY = new Date().getFullYear(); S.agM = new Date().getMonth(); } else { S.agM += d; if (S.agM < 0) { S.agM = 11; S.agY--; } if (S.agM > 11) { S.agM = 0; S.agY++; } } return render(); }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset?.agcanc !== undefined) { S.agCanc = t.checked; return render(); }
  if (t.dataset?.kbmv) { const id = +t.dataset.kbmv; return act(() => api('PUT', `/api/projects/${id}`, { status: t.value })); }
});
let dragP = null;
document.addEventListener('dragstart', e => {
  const b = e.target.closest?.('[data-agid]'), c = e.target.closest?.('[data-kbid]');
  if (b) dragP = { kind: 'ag', id: +b.dataset.agid, off: +b.dataset.off }; else if (c) dragP = { kind: 'kb', id: +c.dataset.kbid }; else return;
  e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(dragP.id));
});
document.addEventListener('dragover', e => { if (dragP && e.target.closest?.(dragP.kind === 'ag' ? '.ag-week' : '.kb-col')) { e.preventDefault(); e.target.closest('.kb-col')?.classList.add('over'); } });
document.addEventListener('dragleave', e => e.target.closest?.('.kb-col')?.classList.remove('over'));
document.addEventListener('dragend', () => { dragP = null; document.querySelectorAll('.kb-col.over').forEach(x => x.classList.remove('over')); });
document.addEventListener('drop', e => {
  if (!dragP) return; const d = dragP; dragP = null;
  const p = S.projects.find(x => x.id === d.id); if (!p) return;
  if (d.kind === 'kb') { const col = e.target.closest('.kb-col'); if (!col) return; e.preventDefault(); col.classList.remove('over'); const st = col.dataset.kbcol; if (st === p.status) return; return act(() => api('PUT', `/api/projects/${p.id}`, { status: st })); }
  const wk = e.target.closest('.ag-week'); if (!wk) return; e.preventDefault();
  const r = wk.getBoundingClientRect(), idx = Math.max(0, Math.min(6, Math.floor((e.clientX - r.left) / r.width * 7))), day = addDays(wk.dataset.wk, idx), ns = addDays(day, -d.off), delta = diffDays(p.start, ns);
  if (!delta) return;
  return act(async () => { await api('PUT', `/api/projects/${p.id}`, delta > 0 ? { end: addDays(p.end, delta) } : { start: ns }); await api('PUT', `/api/projects/${p.id}`, delta > 0 ? { start: ns } : { end: addDays(p.end, delta) }); toast(`Projeto movido para ${fmt(ns)}.`); });
});
