'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let me = null, list = [], created = null, err = '', bks = [];
let timer;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(timer); timer = setTimeout(() => t.classList.remove('show'), 4500); }
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || 'Erro.'); e.status = r.status; throw e; }
  return d;
}
async function reload() { list = await api('GET', '/api/super/companies'); bks = await api('GET', '/api/super/backups').catch(() => []); }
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
    <div class="card"><h2>Nova empresa</h2><form id="nf" class="grid2">
      <label>Nome da empresa<input id="n" required maxlength="100"></label>
      <label>Código (opcional)<input id="s" maxlength="30" placeholder="gerado a partir do nome"></label>
      <label>Email do administrador<input id="a" type="email" required></label>
      <label>Nome do administrador (opcional)<input id="an" maxlength="100"></label>
      <label>Plano<select id="pl"><option value="essencial">Essencial (1 utilizador)</option><option value="profissional">Profissional (10 utilizadores)</option><option value="empresa">Empresa (50 utilizadores)</option><option value="">Oferta · sem plano (todos os módulos, sem subscrição)</option></select></label>
      <div class="span2"><button class="btn" type="submit">Criar empresa</button></div></form></div>
    <div class="card"><h2>Empresa de demonstração</h2><p class="note">Cria a empresa "demo" com artigos, clientes, projetos, equipa, despesas e avarias de exemplo, para mostrar a app a clientes. Entra-se com demo@rentme.pt (administrador), comercial@demo.rentme.pt ou colaborador@demo.rentme.pt.</p>
      <button class="btn ghost" id="mkdemo" ${list.some(c => c.slug === 'demo') ? 'disabled title="Já existe"' : ''}>Criar empresa de demonstração</button></div>
    <div class="card"><h2>Empresas existentes</h2><div class="scroll"><table><thead><tr><th>Empresa</th><th>Código</th><th>Plano</th><th class="n">Utilizadores / limite</th><th class="n">Projetos (30 d)</th><th>Subscrição</th><th>Último acesso</th><th class="n">Dados</th><th>Estado</th><th></th></tr></thead><tbody>
    ${list.map(c => `<tr><td><b>${esc(c.name)}</b><div class="note">desde ${esc(c.created)}</div></td><td>${esc(c.slug)}</td><td><select data-plan="${c.id}" aria-label="Plano"><option value="" ${c.plan ? '' : 'selected'}>Oferta · sem plano</option>${[['essencial', 'Essencial'], ['profissional', 'Profissional'], ['empresa', 'Empresa']].map(([k, n]) => `<option value="${k}" ${c.plan === k ? 'selected' : ''}>${n}</option>`).join('')}</select></td><td class="n">${c.users} / <input data-mu="${c.id}" type="number" min="0" step="1" value="${c.max_users}" style="width:72px" title="0 = sem limite" aria-label="Limite de utilizadores (0 = sem limite)"></td><td class="n">${c.projects} <span class="note">(${c.recent_projects})</span></td><td>${subPill(c)}</td><td>${c.last_login ? esc(c.last_login) + (daysAgo(c.last_login) > 30 ? ' <span class="pill bad">inativa</span>' : '') : '<span class="note">—</span>'}</td><td class="n">${mb(c.size)}</td>
      <td><span class="pill ${c.active ? 'good' : 'muted'}">${c.active ? 'Ativa' : 'Suspensa'}</span></td>
      <td><div class="row"><button class="btn ghost small" data-ren="${c.id}">Mudar nome</button><button class="btn ghost small" data-pw="${c.id}">Nova palavra-passe</button><a class="btn ghost small" href="/api/super/companies/${c.id}/backup" download>Cópia (.db)</a><a class="btn ghost small" href="/api/super/companies/${c.id}/export.zip" download>Exportar (ZIP)</a>
      <button class="btn ghost small ${c.active ? 'danger' : ''}" data-act="${c.id}" data-on="${c.active ? 0 : 1}">${c.active ? 'Suspender' : 'Reativar'}</button></div></td></tr>`).join('')}
    </tbody></table></div></div>
    <div class="card"><h2>Cópias de segurança no servidor</h2><p class="note">Feitas automaticamente todos os dias para todas as empresas e guardadas 14 dias. Deve guardar também uma cópia fora do servidor (descarregue as de cada empresa acima).</p>
      ${bks.length ? `<div class="scroll"><table><thead><tr><th>Dia</th><th class="n">Ficheiros</th><th class="n">Tamanho</th></tr></thead><tbody>${bks.map(b => `<tr><td>${esc(b.day)}</td><td class="n">${b.files}</td><td class="n">${mb(b.size)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há cópias no servidor.</p>'}
      <div class="row" style="margin-top:10px"><button class="btn ghost" id="bknow">Fazer cópia agora</button></div></div>
    </main>`;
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
  const b = ev.target.closest('[data-ren],[data-pw],[data-act]'); if (!b || !me) return;
  try {
    if (b.dataset.act) { if (b.dataset.on === '0' && !confirm('Suspender esta empresa? Os utilizadores deixam de poder entrar (os dados ficam guardados).')) return; await api('PUT', `/api/super/companies/${b.dataset.act}/active`, { active: b.dataset.on === '1' }); }
    else if (b.dataset.ren) { const n = prompt('Novo nome da empresa:'); if (!n) return; await api('PUT', `/api/super/companies/${b.dataset.ren}/rename`, { name: n }); }
    else if (b.dataset.pw) { const e = prompt('Email do administrador da empresa:'); if (!e) return; const r = await api('POST', `/api/super/companies/${b.dataset.pw}/reset-admin`, { email: e }); created = null; alert('Nova palavra-passe (guarde agora): ' + r.password); }
    await reload(); render();
  } catch (x) { toast(x.message); }
});
(async () => { try { me = await api('GET', '/api/super/me'); await reload(); } catch { me = null; } render(); })();
