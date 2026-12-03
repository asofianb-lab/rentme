'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let me = null, list = [], created = null, err = '', bks = [], met = null, hl = null, aud = [], sup = [], ann = [], sel = null, inv = null;
const FL = [['financeiro', 'Financeiro e previsões'], ['artistas', 'Artistas'], ['compras', 'Compras'], ['parceiros', 'Parceiros Rentcase'], ['importacao', 'Importação'], ['faturacao', 'Faturação (InvoiceXpress/Vendus/Moloni)'], ['api', 'API e webhooks'], ['despesas', 'Despesas e recibos']];
let timer;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(timer); timer = setTimeout(() => t.classList.remove('show'), 4500); }
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || 'Erro.'); e.status = r.status; throw e; }
  return d;
}
async function reload() {
  list = await api('GET', '/api/super/companies');
  const g = u => api('GET', u).catch(() => null);
  [bks, met, hl, aud, sup, ann] = await Promise.all([g('/api/super/backups'), g('/api/super/metrics'), g('/api/super/health'), g('/api/super/audit'), g('/api/super/support'), g('/api/super/announcements')]);
  bks = bks || []; aud = aud || []; sup = sup || []; ann = ann || [];
}
const dt = v => esc(String(v || '').replace('T', ' ').slice(0, 16));
const dur = s => s >= 86400 ? Math.floor(s / 86400) + ' d ' + Math.floor(s % 86400 / 3600) + ' h' : s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' min' : Math.floor(s / 60) + ' min';
function manageCard() {
  const c = list.find(x => x.id === sel); if (!c) return '';
  let off = []; try { off = JSON.parse(c.flags || '[]'); } catch { }
  return `<div class="card" id="mg"><div class="head"><h2>Gerir: ${esc(c.name)} <span class="note">(${esc(c.slug)})</span></h2><button class="btn ghost small" data-close>Fechar</button></div>
  <div class="grid2">
   <div><h3>Suporte</h3><p class="note">Entra na app como administrador desta empresa, 2 horas, com aviso visível e registo. Abre num novo separador.</p>
     <div class="row"><input id="imp-mail" placeholder="email (opcional; por omissão o administrador)" style="flex:1"><button class="btn small" data-imp="${c.id}">Entrar como a empresa</button></div></div>
   <div><h3>Teste e subscrição</h3><p class="note">${subPill(c)}</p>
     <div class="row"><input id="tr-days" type="number" min="1" max="365" value="14" style="width:80px"><button class="btn ghost small" data-trial="${c.id}">Prolongar teste (dias)</button></div>
     <div id="inv" style="margin-top:8px">${inv && inv.id === c.id ? (inv.rows.length ? `<table><thead><tr><th>Fatura</th><th>Data</th><th>Estado</th><th class="n">Valor</th></tr></thead><tbody>${inv.rows.map(i => `<tr><td>${i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.number)}</a>` : esc(i.number)}</td><td>${esc(i.date)}</td><td><span class="pill ${i.paid ? 'good' : 'bad'}">${esc(i.status)}</span></td><td class="n">${(i.amount_cents / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' })}</td></tr>`).join('')}</tbody></table>` : '<span class="note">Sem faturas no Stripe.</span>') : `<button class="btn ghost small" data-inv="${c.id}">Ver faturas (Stripe)</button>`}</div></div>
   <div class="span2"><h3>Controlo da empresa</h3>
     <div class="row" style="flex-wrap:wrap;gap:14px">${FL.map(([k, n]) => `<label class="row" style="gap:6px"><input type="checkbox" data-off="${k}" ${off.includes(k) ? '' : 'checked'}> ${esc(n)}</label>`).join('')}</div>
     <div class="grid2" style="margin-top:8px"><label>Limite de projetos (0 = sem limite)<input id="fl-mp" type="number" min="0" value="${c.max_projects || 0}"></label>
     <label>Domínio próprio (ex.: app.cliente.pt)<input id="fl-dom" value="${esc(c.domain || '')}" placeholder="opcional"></label></div>
     <p class="note">O domínio tem de apontar para este servidor (CNAME) e estar configurado na hospedagem. Quando está atribuído, o login já sabe a empresa.</p>
     <button class="btn small" data-flags="${c.id}">Guardar controlo</button></div>
   <div><h3>Restaurar cópia</h3><p class="note">Repõe esta empresa a partir de uma cópia diária (guarda antes uma cópia do estado atual).</p>
     <div class="row"><select id="rs-day">${bks.map(b => `<option>${esc(b.day)}</option>`).join('') || '<option value="">sem cópias</option>'}</select><input id="rs-c" placeholder="escreva ${esc(c.slug)}" style="width:150px"><button class="btn ghost small danger" data-restore="${c.id}">Restaurar</button></div></div>
   <div><h3>RGPD: apagar dados</h3><p class="note">Exporte primeiro (botão "Exportar (ZIP)" na tabela). Apaga a empresa; o ficheiro fica 30 dias em quarentena no servidor.</p>
     <div class="row"><input id="dl-c" placeholder="escreva ${esc(c.slug)}" style="width:150px"><button class="btn ghost small danger" data-del="${c.id}">Apagar empresa</button></div></div>
  </div></div>`;
}
const mb = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const subPill = c => !c.stripe_sub_dummy && c.sub_status ? `<span class="pill ${c.sub_status === 'active' ? 'good' : c.sub_status === 'trialing' ? 'warn' : 'bad'}">${esc({ active: 'Ativa', trialing: 'Em teste', past_due: 'Pagamento em atraso', canceled: 'Cancelada' }[c.sub_status] || c.sub_status)}</span>${c.period_end ? `<div class="note">até ${esc(c.period_end)}</div>` : ''}` : '<span class="note">Sem subscrição</span>';
const daysAgo = d => d ? Math.round((Date.now() - Date.parse(d)) / 864e5) : null;
function render() {
  if (!me) {
    $('#root').innerHTML = `<div class="login"><h1>Gestão de empresas</h1><p class="note">Acesso do super-administrador.</p>
    <form id="f"><label>Email<input id="e" type="email" required autocomplete="username"></label>
    <label>Palavra-passe<input id="p" type="password" required autocomplete="current-password"></label>
    <div class="err" role="alert">${esc(err)}</div><button class="btn" type="submit">Entrar</button></form></div>`;
    $('#f').onsubmit = async ev => { ev.preventDefault(); try { me = await api('POST', '/api/super/login', { email: $('#e').value, password: $('#p').value }); err = ''; await reload(); } catch (x) { err = x.message; } render(); };
    return;
  }
  $('#root').innerHTML = `<main style="max-width:980px;margin:0 auto"><div class="head"><div><h1>Empresas</h1><p>Cada empresa tem dados e utilizadores totalmente separados.</p></div>
    <button class="btn ghost" id="out">Terminar sessão</button></div>
    ${created ? `<div class="ok"><b>Empresa criada: ${esc(created.name)}</b><br>Código: <b>${esc(created.slug)}</b> · Administrador: <b>${esc(created.admin_email)}</b> · Palavra-passe: <b>${esc(created.password)}</b><br>
      <span class="note">Guarde estes dados agora: a palavra-passe não volta a ser mostrada. O administrador deve alterá-la depois de entrar.</span></div>` : ''}
    ${(() => { const act = list.filter(c => c.active), idle = act.filter(c => { const d = daysAgo(c.last_login); return d === null || d > 30; }).length; return `<div class="tiles"><div class="tile"><b>${act.length}</b><span>Empresas ativas${list.length - act.length ? ` (${list.length - act.length} suspensas)` : ''}</span></div>
      <div class="tile"><b>${list.reduce((s, c) => s + c.users, 0)}</b><span>Utilizadores</span></div>
      <div class="tile"><b>${((list.filter(c => c.sub_status === 'active').reduce((s, c) => s + c.month_cents, 0)) / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' })}</b><span>Receita mensal estimada (subscrições ativas)</span></div>
      <div class="tile"><b>${list.filter(c => c.sub_status === 'trialing').length}</b><span>Em período de teste</span></div>
      <div class="tile"><b>${list.filter(c => c.sub_status === 'past_due').length}</b><span>Pagamentos em atraso</span></div>
      <div class="tile"><b>${idle}</b><span>Sem acesso há mais de 30 dias</span></div></div>`; })()}
    ${met ? `<div class="card"><h2>Utilização e conversão</h2><div class="tiles"><div class="tile"><b>${met.active_users_30d}</b><span>Utilizadores ativos (30 d)</span></div><div class="tile"><b>${met.projects_total}</b><span>Projetos no total</span></div>
      <div class="tile"><b>${met.conversion_pct === null ? '—' : met.conversion_pct + '%'}</b><span>Teste para pago</span></div><div class="tile"><b>${met.funnel.activated}/${met.funnel.signups}</b><span>Registos ativados</span></div></div>
      <div class="scroll"><table><thead><tr><th></th>${met.months.map(m => `<th class="n">${esc(m)}</th>`).join('')}</tr></thead><tbody><tr><td>Projetos (por mês de início)</td>${met.projects.map(n => `<td class="n">${n}</td>`).join('')}</tr><tr><td>Empresas novas</td>${met.new_companies.map(n => `<td class="n">${n}</td>`).join('')}</tr></tbody></table></div>
      <h3 style="margin-top:12px">Em risco de cancelar</h3>${met.risk.length ? `<div class="scroll"><table><tbody>${met.risk.map(r => `<tr><td><b>${esc(r.name)}</b> <span class="note">${esc(r.slug)}</span></td><td>${esc(r.why)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Nenhuma empresa em risco.</p>'}</div>` : ''}
    <div class="card"><h2>Nova empresa</h2><form id="nf" class="grid2">
      <label>Nome da empresa<input id="n" required maxlength="100"></label>
      <label>Código (opcional)<input id="s" maxlength="30" placeholder="gerado a partir do nome"></label>
      <label>Email do administrador<input id="a" type="email" required></label>
      <label>Nome do administrador (opcional)<input id="an" maxlength="100"></label>
      <label>Plano<select id="pl"><option value="essencial">Essencial (1 utilizador)</option><option value="profissional">Profissional (10 utilizadores)</option><option value="empresa">Empresa (50 utilizadores)</option><option value="">Oferta · sem plano (todos os módulos, sem subscrição)</option></select></label>
      <div class="span2"><button class="btn" type="submit">Criar empresa</button></div></form></div>
    <div class="card"><h2>Empresa de demonstração</h2><p class="note">Cria a empresa "demo" com artigos, clientes, projetos, equipa, despesas e avarias de exemplo, para mostrar a app a clientes. Entra-se com demo@rentme.pt (administrador), comercial@demo.rentme.pt ou colaborador@demo.rentme.pt.</p>
      <button class="btn ghost" id="mkdemo" ${list.some(c => c.slug === 'demo') ? 'disabled title="Já existe"' : ''}>Criar empresa de demonstração</button></div>
    ${manageCard()}
    <div class="card"><h2>Empresas existentes</h2><div class="scroll"><table><thead><tr><th>Empresa</th><th>Código</th><th>Plano</th><th class="n">Utilizadores / limite</th><th class="n">Projetos (30 d)</th><th>Subscrição</th><th>Último acesso</th><th class="n">Dados</th><th>Estado</th><th></th></tr></thead><tbody>
    ${list.map(c => `<tr><td><b>${esc(c.name)}</b><div class="note">desde ${esc(c.created)}</div></td><td>${esc(c.slug)}</td><td><select data-plan="${c.id}" aria-label="Plano"><option value="" ${c.plan ? '' : 'selected'}>Oferta · sem plano</option>${[['essencial', 'Essencial'], ['profissional', 'Profissional'], ['empresa', 'Empresa']].map(([k, n]) => `<option value="${k}" ${c.plan === k ? 'selected' : ''}>${n}</option>`).join('')}</select></td><td class="n">${c.users} / <input data-mu="${c.id}" type="number" min="0" step="1" value="${c.max_users}" style="width:72px" title="0 = sem limite" aria-label="Limite de utilizadores (0 = sem limite)"></td><td class="n">${c.projects} <span class="note">(${c.recent_projects})</span></td><td>${subPill(c)}</td><td>${c.last_login ? esc(c.last_login) + (daysAgo(c.last_login) > 30 ? ' <span class="pill bad">inativa</span>' : '') : '<span class="note">—</span>'}</td><td class="n">${mb(c.size)}</td>
      <td><span class="pill ${c.active ? 'good' : 'muted'}">${c.active ? 'Ativa' : 'Suspensa'}</span></td>
      <td><div class="row"><button class="btn small" data-mg="${c.id}">Gerir</button><button class="btn ghost small" data-ren="${c.id}">Mudar nome</button><button class="btn ghost small" data-pw="${c.id}">Nova palavra-passe</button><a class="btn ghost small" href="/api/super/companies/${c.id}/backup" download>Cópia (.db)</a><a class="btn ghost small" href="/api/super/companies/${c.id}/export.zip" download>Exportar (ZIP)</a>
      <button class="btn ghost small ${c.active ? 'danger' : ''}" data-act="${c.id}" data-on="${c.active ? 0 : 1}">${c.active ? 'Suspender' : 'Reativar'}</button></div></td></tr>`).join('')}
    </tbody></table></div></div>
    <div class="card"><h2>Cópias de segurança no servidor</h2><p class="note">Feitas automaticamente todos os dias para todas as empresas e guardadas 14 dias. Deve guardar também uma cópia fora do servidor (descarregue as de cada empresa acima).</p>
      ${bks.length ? `<div class="scroll"><table><thead><tr><th>Dia</th><th class="n">Ficheiros</th><th class="n">Tamanho</th></tr></thead><tbody>${bks.map(b => `<tr><td>${esc(b.day)}</td><td class="n">${b.files}</td><td class="n">${mb(b.size)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há cópias no servidor.</p>'}
      <div class="row" style="margin-top:10px"><button class="btn ghost" id="bknow">Fazer cópia agora</button></div></div>
    ${hl ? `<div class="card"><h2>Saúde do sistema</h2><div class="tiles"><div class="tile"><b>${dur(hl.uptime)}</b><span>Ligado há</span></div><div class="tile"><b>${mb(hl.rss)}</b><span>Memória</span></div>
      <div class="tile"><b>${hl.disk ? mb(hl.disk.free) : '—'}</b><span>Disco livre${hl.disk ? ' de ' + mb(hl.disk.total) : ''}</span></div><div class="tile"><b>${hl.last_backup ? esc(hl.last_backup.day) : 'nunca'}</b><span>Última cópia</span></div></div>
      <p class="note">Node ${esc(hl.node)} · Stripe ${hl.stripe ? 'configurado' : '<b>não configurado</b>'} · Email ${hl.mail ? 'configurado' : '<b>não configurado</b>'} · Base mestra ${mb(hl.master_size)}</p>
      <h3>Erros recentes</h3>${hl.errors.length ? `<div class="scroll"><table><tbody>${hl.errors.slice(0, 15).map(e => `<tr><td class="note">${dt(e.at)}</td><td>${esc(e.where)}</td><td>${esc(e.msg)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem erros desde o último arranque.</p>'}</div>` : ''}
    <div class="card"><h2>Mensagens para as empresas</h2>
      <h3>Aviso dentro da app</h3><form id="af" class="grid2"><label class="span2">Mensagem<input id="a-t" maxlength="500" placeholder="Ex.: Manutenção programada sábado às 02:00 (15 min)." required></label>
      <label>Tipo<select id="a-l"><option value="info">Informação</option><option value="warn">Aviso</option></select></label><label>Até (opcional)<input id="a-u" type="date"></label>
      <div class="span2"><button class="btn small" type="submit">Publicar aviso</button></div></form>
      ${ann.length ? `<div class="scroll"><table><tbody>${ann.map(a => `<tr><td>${esc(a.created)}</td><td>${esc(a.text)}</td><td>${a.until ? 'até ' + esc(a.until) : ''}</td><td><button class="btn ghost small" data-anndel="${a.id}">Remover</button></td></tr>`).join('')}</tbody></table></div>` : ''}
      <h3 style="margin-top:14px">Email aos administradores</h3><form id="bf" class="grid2"><label>Assunto<input id="b-s" maxlength="150" required></label><label>Plano (opcional)<select id="b-p"><option value="">Todos</option><option value="essencial">Essencial</option><option value="profissional">Profissional</option><option value="empresa">Empresa</option></select></label>
      <label class="span2">Texto<textarea id="b-t" rows="5" maxlength="6000" required></textarea></label><div class="span2"><button class="btn small" type="submit">Enviar email</button></div></form></div>
    <div class="card"><h2>Pedidos de suporte ${sup.filter(x => x.status !== 'fechado').length ? `<span class="pill warn">${sup.filter(x => x.status !== 'fechado').length} abertos</span>` : ''}</h2>
      ${sup.length ? sup.map(x => `<div class="card" style="margin:8px 0"><b>${esc(x.subject)}</b> <span class="pill ${x.status === 'aberto' ? 'warn' : x.status === 'fechado' ? 'muted' : 'good'}">${esc(x.status)}</span><div class="note">${esc(x.company || x.slug)} · ${esc(x.user_name)} &lt;${esc(x.email)}&gt; · ${dt(x.created)}</div><p style="white-space:pre-wrap">${esc(x.message)}</p>
        ${x.has_shot ? `<p><a href="/api/super/support/${x.id}/shot" target="_blank" rel="noopener"><img src="/api/super/support/${x.id}/shot" alt="Captura enviada" style="max-width:320px;max-height:220px;border-radius:8px;border:1px solid var(--line)"></a></p>` : ''}
        ${x.meta ? (() => { let m = {}; try { m = JSON.parse(x.meta); } catch { } return `<details><summary class="note">Informação técnica</summary><div class="note" style="word-break:break-word">${Object.entries(m).map(([k, v]) => `<b>${esc(k)}:</b> ${esc(typeof v === 'object' ? JSON.stringify(v) : v)}`).join('<br>')}</div></details>`; })() : ''}
        ${x.reply ? `<p class="note" style="white-space:pre-wrap"><b>Resposta (${dt(x.replied)}):</b> ${esc(x.reply)}</p>` : ''}
        ${x.status !== 'fechado' ? `<div class="row"><input data-rtext="${x.id}" placeholder="Responder..." style="flex:1"><button class="btn small" data-reply="${x.id}">Responder</button><button class="btn ghost small" data-reply="${x.id}" data-close="1">Responder e fechar</button><button class="btn ghost small" data-sclose="${x.id}">Fechar</button></div>` : ''}</div>`).join('') : '<p class="note">Ainda não há pedidos.</p>'}</div>
    <div class="card"><h2>Registo de ações do superutilizador</h2>${aud.length ? `<div class="scroll" style="max-height:340px;overflow:auto"><table><thead><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Empresa</th><th>Detalhe</th></tr></thead><tbody>${aud.map(a => `<tr><td class="note">${dt(a.at)}</td><td>${esc(a.who)}</td><td>${esc(a.action)}</td><td>${esc(a.slug)}</td><td class="note">${esc(a.detail)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem registos.</p>'}</div>
    </main>`;
  $('#af').onsubmit = async ev => { ev.preventDefault(); try { await api('POST', '/api/super/announcements', { text: $('#a-t').value, level: $('#a-l').value, until: $('#a-u').value }); toast('Aviso publicado.'); await reload(); render(); } catch (x) { toast(x.message); } };
  $('#bf').onsubmit = async ev => { ev.preventDefault(); try { const q = { subject: $('#b-s').value, text: $('#b-t').value, plan: $('#b-p').value }; const d = await api('POST', '/api/super/broadcast', { ...q, dry: true }); if (!confirm('Enviar este email a ' + d.recipients + ' administrador(es)?')) return; const r = await api('POST', '/api/super/broadcast', q); toast(r.sent + ' enviados' + (r.failed ? ', ' + r.failed + ' falharam' : '') + '.'); await reload(); render(); } catch (x) { toast(x.message); } };
  $('#bknow').onclick = async () => { try { await api('POST', '/api/super/backups'); toast('Cópia feita.'); await reload(); render(); } catch (x) { toast(x.message); } };
  $('#out').onclick = async () => { await api('POST', '/api/super/logout'); me = null; created = null; render(); };
  $('#mkdemo').onclick = async () => { try { const r = await api('POST', '/api/super/demo'); created = { name: 'Som & Luz Eventos (demo)', slug: r.slug, admin_email: r.admin_email, password: r.password }; await reload(); render(); } catch (x) { toast(x.message); } };
  $('#nf').onsubmit = async ev => {
    ev.preventDefault();
    try { created = await api('POST', '/api/super/companies', { name: $('#n').value, slug: $('#s').value || undefined, admin_email: $('#a').value, admin_name: $('#an').value || undefined, plan: $('#pl').value }); await reload(); render(); window.scrollTo(0, 0); }
    catch (x) { toast(x.message); }
  };
}
document.addEventListener('change', async ev => {
  const m = ev.target.closest('[data-mu]');
  if (m && me) { try { await api('PUT', `/api/super/companies/${m.dataset.mu}/max-users`, { max_users: parseInt(m.value, 10) }); toast('Limite de utilizadores atualizado.'); await reload(); render(); } catch (x) { toast(x.message); } return; }
  const s = ev.target.closest('[data-plan]'); if (!s || !me) return;
  try { await api('PUT', `/api/super/companies/${s.dataset.plan}/plan`, { plan: s.value }); toast('Plano atualizado.'); await reload(); render(); } catch (x) { toast(x.message); }
});
document.addEventListener('click', async ev => {
  const t = ev.target; if (!me) return;
  const run = async fn => { try { await fn(); } catch (x) { toast(x.message); } };
  let e;
  if (t.closest('[data-mg]')) { sel = +t.closest('[data-mg]').dataset.mg; inv = null; render(); document.getElementById('mg')?.scrollIntoView({ block: 'start' }); return; }
  if (t.closest('[data-close]') && !t.closest('[data-reply]')) { sel = null; render(); return; }
  if ((e = t.closest('[data-imp]'))) return run(async () => { const r = await api('POST', `/api/super/companies/${e.dataset.imp}/impersonate`, { email: $('#imp-mail').value.trim() || undefined }); window.open('/', '_blank'); toast('Sessão de suporte aberta como ' + r.email + '.'); await reload(); render(); });
  if ((e = t.closest('[data-trial]'))) return run(async () => { const r = await api('POST', `/api/super/companies/${e.dataset.trial}/trial`, { days: parseInt($('#tr-days').value, 10) }); toast('Teste prolongado até ' + r.period_end + '.'); await reload(); render(); });
  if ((e = t.closest('[data-inv]'))) return run(async () => { inv = { id: +e.dataset.inv, rows: await api('GET', `/api/super/companies/${e.dataset.inv}/invoices`) }; render(); });
  if ((e = t.closest('[data-flags]'))) return run(async () => { await api('PUT', `/api/super/companies/${e.dataset.flags}/flags`, { off: [...document.querySelectorAll('[data-off]')].filter(i => !i.checked).map(i => i.dataset.off), max_projects: parseInt($('#fl-mp').value, 10) || 0, domain: $('#fl-dom').value }); toast('Guardado.'); await reload(); render(); });
  if ((e = t.closest('[data-restore]'))) return run(async () => { if (!confirm('Repor a empresa a partir da cópia de ' + $('#rs-day').value + '? Os dados posteriores a essa cópia serão substituídos.')) return; await api('POST', `/api/super/companies/${e.dataset.restore}/restore`, { day: $('#rs-day').value, confirm: $('#rs-c').value.trim() }); toast('Empresa restaurada.'); await reload(); render(); });
  if ((e = t.closest('[data-del]'))) return run(async () => { if (!confirm('Apagar TODOS os dados desta empresa? O ficheiro fica 30 dias em quarentena.')) return; await api('POST', `/api/super/companies/${e.dataset.del}/delete`, { confirm: $('#dl-c').value.trim() }); sel = null; toast('Empresa apagada.'); await reload(); render(); });
  if ((e = t.closest('[data-anndel]'))) return run(async () => { await api('DELETE', `/api/super/announcements/${e.dataset.anndel}`); await reload(); render(); });
  if ((e = t.closest('[data-reply]'))) return run(async () => { await api('POST', `/api/super/support/${e.dataset.reply}/reply`, { reply: document.querySelector(`[data-rtext="${e.dataset.reply}"]`).value, close: !!e.dataset.close }); await reload(); render(); });
  if ((e = t.closest('[data-sclose]'))) return run(async () => { await api('POST', `/api/super/support/${e.dataset.sclose}/close`, {}); await reload(); render(); });
  const b = ev.target.closest('[data-ren],[data-pw],[data-act]'); if (!b) return;
  try {
    if (b.dataset.act) { if (b.dataset.on === '0' && !confirm('Suspender esta empresa? Os utilizadores deixam de poder entrar (os dados ficam guardados).')) return; await api('PUT', `/api/super/companies/${b.dataset.act}/active`, { active: b.dataset.on === '1' }); }
    else if (b.dataset.ren) { const n = prompt('Novo nome da empresa:'); if (!n) return; await api('PUT', `/api/super/companies/${b.dataset.ren}/rename`, { name: n }); }
    else if (b.dataset.pw) { const e = prompt('Email do administrador da empresa:'); if (!e) return; const r = await api('POST', `/api/super/companies/${b.dataset.pw}/reset-admin`, { email: e }); created = null; alert('Nova palavra-passe (guarde agora): ' + r.password); }
    await reload(); render();
  } catch (x) { toast(x.message); }
});
(async () => { try { me = await api('GET', '/api/super/me'); await reload(); } catch { me = null; } render(); })();
