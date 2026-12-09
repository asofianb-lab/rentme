'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = c => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
const fmt = s => new Date(s + 'T00:00:00Z').toLocaleDateString('pt-PT', { day: '2-digit', month: 'short', timeZone: 'UTC' });
const todayIso = () => new Date().toISOString().slice(0, 10);
const statuses = ['Rascunho', 'Orçamento enviado', 'Pendente', 'Confirmado', 'Efetuado', 'Cancelado'];
const statusCls = s => ({ 'Confirmado': 'good', 'Efetuado': 'good', 'Pendente': 'warn', 'Orçamento enviado': 'warn', 'Rascunho': 'muted', 'Cancelado': 'bad' }[s]);

const S = { eNew: false, eSel: null, eEdit: false, eCats: false, iExt: false, iCats: false, iNew: false, iEdit: false, sNew: false, sSel: null, sEdit: false, sSearch: '', sForm: { name: '', vat: '', address: '', contact: '', phone: '', email: '' }, aNew: false, aSel: null, aEdit: false, cNew: false, cSel: null, cEdit: false, me: null, categories: [], items: [], projects: [], users: [], employees: [], empCats: [], eCat: '', eSearch: '', eForm: { category_id: '', name: '', role: '', phone: '', email: '', cost: '', rate: '' }, clients: [], cSearch: '', cKind: '', cForm: { zip: '', city: '', discount: '', kind: 'final', name: '', vat: '', address: '', contact: '', email: '', phone: '', notes: '' }, artists: [], aSearch: '', aForm: { name: '', genre: '', contact: '', email: '', phone: '', fee: '', type: 'percent', value: '10' }, view: 'hoje', faults: [], fAll: false, fForm: { item_id: '', unit: '', description: '', severity: 'media' }, sel: null, search: '', cat: 'Todas', calItem: null, calFrom: todayIso(), cal: [], showErr: '' };
const item = id => S.items.find(i => i.id === id);

const kindLabel = { simple: 'Artigo', case: 'Caixa', kit: 'Kit' };
const ruleText = r => (r || '').split(';').filter(Boolean).map((x, i) => `${i + 1}d=${x.replace('.', ',')}×`).join(', ');
const num = v => { const n = parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const contentText = c => c.map(x => `${x.qty}× ${x.name}`).join(', ');
S.form = { name: '', category_id: '', kind: 'simple', stock: {}, price: '10', cost: '0', rule: '', extra: '1', content: [] };
const catOptions = (sel, skip) => S.categories.filter(c => !skip || (c.id !== skip.id && !c.path.startsWith(skip.path + ' > '))).map(c => `<option value="${c.id}" ${c.id === +sel ? 'selected' : ''}>${esc(c.path)}</option>`).join('');

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 4500);
}
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const data = await r.json().catch(() => ({}));
  S.stale = r.headers.get('x-offline') === '1';
  if (r.status === 401 && url !== '/api/login') { S.me = null; render(); throw new Error(data.error || 'Sessão expirada.'); }
  if (!r.ok) { const e = new Error(data.error || 'Erro.'); e.data = data; throw e; }
  return data;
}
/* Executa uma ação; mostra o erro do servidor em vez de falhar em silêncio */
async function act(fn) {
  try { await fn(); } catch (e) {
    let m = e.message;
    if (e.data?.conflicts?.length) m += ' Falta: ' + e.data.conflicts.map(c => `${c.item} (precisa ${c.need}, livres ${c.free})`).join('; ');
    toast(m);
  }
  await load(); render();
}
async function load() {
  if (!S.me) return;
  if (S.me.role === 'funcionario') {
    const [categories, items, warehouses, faults] = await Promise.all([api('GET', '/api/categories'), api('GET', '/api/items'), api('GET', '/api/warehouses'), api('GET', '/api/faults' + (S.fAll ? '?all=1' : ''))]);
    S.categories = categories; S.items = items; S.warehouses = warehouses; S.faults = faults; S.projects = []; S.clients = []; S.artists = []; S.employees = []; S.settings = {}; S.mail = {};
    await loadWork(); await loadChecks(); await loadLoans();
    S.myIcal = (await api('GET', '/api/my-ical').catch(() => ({ token: '' }))).token;
    if (!['projetos', 'inventario', 'avarias', 'despesas', 'recibos', 'saidas', 'emprestimos'].includes(S.view)) S.view = 'projetos';
    if (S.myProjId) S.myProj = await api('GET', '/api/my-projects/' + S.myProjId).catch(() => { S.myProjId = null; return null; });
    applyScan(); return;
  }
  await loadChecks(); await loadLoans(); await loadPartners(); S.billing = S.me.role === 'admin' ? await api('GET', '/api/billing').catch(() => null) : null; S.alerts = await api('GET', '/api/alerts').catch(() => []);
  S.faults = await api('GET', '/api/faults' + (S.fAll ? '?all=1' : ''));
  S.tpls = await api('GET', '/api/templates').catch(() => []);
  S.onb = S.me.role === 'admin' && !onbDismissed() ? { co: await api('GET', '/api/company').catch(() => ({})), users: (await api('GET', '/api/users').catch(() => [])).length } : null;
  S.maint = S.me.role === 'funcionario' ? [] : await api('GET', '/api/maintenance').catch(() => []);
  const [categories, items, projects, artists, employees, clients, empCats] = await Promise.all([api('GET', '/api/categories'), api('GET', '/api/items'), api('GET', '/api/projects'), api('GET', '/api/artists').catch(() => []), api('GET', '/api/employees'), api('GET', '/api/clients'), api('GET', '/api/employee-categories')]);
  S.settings = await api('GET', '/api/settings'); S.warehouses = await api('GET', '/api/warehouses'); S.mail = await api('GET', '/api/mail-status'); S.categories = categories; S.items = items; S.projects = projects; S.artists = artists; S.employees = employees; S.clients = clients; S.empCats = empCats;
  await loadWork(); await loadPayroll(); await loadAbsences();
  if (!S.sel || !projects.find(p => p.id === S.sel)) { S.sel = projects[0]?.id ?? null; S.pOpen = false; }
  if (!S.calItem || !item(S.calItem) || item(S.calItem).kind === 'kit') S.calItem = items.find(i => i.kind !== 'kit')?.id ?? null;
  if (S.view === 'utilizadores' && S.me.role === 'admin') { S.users = await api('GET', '/api/users'); S.co = await api('GET', '/api/company'); S.mo = await api('GET', '/api/moloni'); S.inv = await api('GET', '/api/invoicing'); if (S.me.plan !== 'essencial' && S.me.plan !== 'profissional') { S.wh = await api('GET', '/api/webhooks'); S.apk = await api('GET', '/api/apikey'); } S.ical = (await api('GET', '/api/ical')).token; S.support = await api('GET', '/api/support').catch(() => []); }
  applyScan();
}

/* ---------- Vistas ---------- */
const ICONS = {
  hoje: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  projetos: '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/>',
  fornecedores: '<path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.8"/><circle cx="17" cy="18" r="1.8"/>',
  compras: '<path d="M6 6h15l-2 9H8zM6 6L5 3H2M9 20h.01M18 20h.01"/>',
  saidas: '<path d="M4 7h16M4 12h10M4 17h7M17 14l3 3-3 3"/>',
  relatorios: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  emprestimos: '<path d="M7 7h13l-3-3M17 17H4l3 3"/>',
  transferencias: '<path d="M3 7h13M13 3l4 4-4 4M21 17H8M11 13l-4 4 4 4"/>',
  financeiro: '<path d="M3 20h18M6 16v-5M11 16V6M16 16v-8M21 16v-3"/>',
  clientes: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5c2 .8 3.5 2.7 3.5 5.5"/>',
  inventario: '<path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
  disponibilidade: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  avarias: '<path d="M12 3l10 18H2L12 3z"/><path d="M12 10v5M12 18v.5"/>',
  artistas: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  funcionarios: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2"/><path d="M6 16c.5-1.7 1.8-2.5 3-2.5s2.5.8 3 2.5M14 10h4M14 14h3"/>',
  despesas: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3z"/><path d="M9 8h6M9 12h6"/>',
  recibos: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6.5 9.5v.01M17.5 14.5v.01"/>',
  parceiros: '<circle cx="7" cy="12" r="3.5"/><circle cx="17" cy="12" r="3.5"/><path d="M10.5 12h3"/>',
  utilizadores: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
};
let THEME = 'dark';
try { THEME = localStorage.getItem('rm-theme') === 'light' ? 'light' : 'dark'; } catch {}
function applyTheme() { document.documentElement.dataset.theme = THEME; const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = THEME === 'light' ? '#14213d' : '#090c10'; }
applyTheme();
const pendingBy = k => k === 'despesas' ? S.expenses.filter(x => x.status === 'pendente').length : S.receipts.filter(r => r.status === 'enviado').length;
/* Google Maps: ligações e mapa incorporado funcionam sem chave; com GOOGLE_MAPS_KEY há também pesquisa com sugestões (Places). */
const mapQ = s => encodeURIComponent(String(s).replace(/\s+/g, ' ').trim().slice(0, 250));
const mapsSearch = s => `https://www.google.com/maps/search/?api=1&query=${mapQ(s)}`;
const mapsDir = s => `https://www.google.com/maps/dir/?api=1&destination=${mapQ(s)}`;
const mapsEmbed = s => `https://www.google.com/maps?q=${mapQ(s)}&output=embed`;
let placesLoading = null;
function loadPlaces(key) {
  if (window.google?.maps?.places) return Promise.resolve();
  return placesLoading ||= new Promise((res, rej) => { window.__rmPlaces = res; const s = document.createElement('script'); s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&libraries=places&language=pt-PT&callback=__rmPlaces`; s.async = true; s.onerror = () => { placesLoading = null; rej(new Error('maps')); }; document.head.appendChild(s); });
}
function initPlaces() {
  const inp = document.getElementById('f-place'); if (!inp || inp.dataset.ac || !S.settings?.maps_key) return;
  inp.dataset.ac = '1';
  loadPlaces(S.settings.maps_key).then(() => {
    const ac = new google.maps.places.Autocomplete(inp, { fields: ['name', 'formatted_address'] });
    ac.addListener('place_changed', () => {
      const pl = ac.getPlace(); if (!pl?.formatted_address && !pl?.name) return;
      const txt = [pl.name && !String(pl.formatted_address || '').startsWith(pl.name) ? pl.name : '', pl.formatted_address].filter(Boolean).join(', ');
      act(() => api('PUT', `/api/projects/${S.sel}`, { location: txt }));
    });
  }).catch(() => { inp.placeholder = 'Não foi possível carregar o Google Maps (verifique a chave)'; });
}
function render() {
  if (!S.me) return renderLogin();
  document.body.classList.remove('loginmode');
  const nc = S.projects.reduce((s, p) => s + p.conflicts.length, 0);
  const nf = S.items.reduce((s, i) => s + (i.open_faults || 0), 0);
  let groups = S.me.role === 'funcionario' ? [['Material', [['projetos', 'Hoje'], ['inventario', 'Material'], ['saidas', 'Saída e devolução'], ['emprestimos', 'Saídas avulsas'], ['avarias', 'Avarias']]], ['O meu trabalho', [['despesas', 'Despesas'], ['recibos', 'Recibos']]]]
    : [['Operações', [['hoje', 'Hoje'], ['projetos', 'Projetos'], ['clientes', 'Clientes'], ['fornecedores', 'Fornecedores'], ['parceiros', 'Parceiros Rentcase'], ['disponibilidade', 'Calendário']]], ['Material', [['inventario', 'Inventário'], ['saidas', 'Saída e devolução'], ['emprestimos', 'Saídas avulsas'], ['transferencias', 'Transferências'], ['avarias', 'Avarias']]], ['Equipa', [['artistas', 'Artistas'], ['funcionarios', 'Colaboradores']].concat(S.me.role === 'admin' ? [['despesas', 'Despesas'], ['recibos', 'Recibos']] : [])]].concat(S.me.role === 'admin' ? [['Gestão', [['financeiro', 'Financeiro'], ['compras', 'Compras'], ['relatorios', 'Relatórios']]]] : []);
  if (S.me.role === 'funcionario' && S.view === 'hoje') S.view = 'projetos';
  if (S.me.role === 'admin') groups.push(['Sistema', [['utilizadores', 'Administração']]]);
  /* Planos Essencial e Profissional: menus limitados (ver a API); clientes e colaboradores ficam porque os projetos precisam deles. */
  if (S.me.plan === 'essencial' || S.me.plan === 'profissional') {
    const ok = ['hoje', 'projetos', 'clientes', 'funcionarios', 'inventario', 'saidas', 'avarias', 'utilizadores'].concat(S.me.plan === 'profissional' ? ['despesas', 'recibos', 'transferencias'] : []);
    for (const g of groups) g[1] = g[1].filter(([k]) => ok.includes(k));
    for (let k = groups.length - 1; k >= 0; k--) if (!groups[k][1].length) groups.splice(k, 1);
    if (!ok.includes(S.view)) S.view = 'projetos';
  }
  if (S.me.role !== 'funcionario') groups = navBlocks(groups);
  const view = { hoje: viewToday, projetos: S.me.role === 'funcionario' ? viewMyProjects : viewProjects, clientes: viewClients, fornecedores: viewSuppliers, parceiros: viewPartners, financeiro: viewFinance, emprestimos: viewLoans, relatorios: viewReports, saidas: viewChecks, compras: viewPurchases, inventario: viewInventory, disponibilidade: viewCalendar, artistas: viewArtists, funcionarios: viewEmployees, utilizadores: viewUsers, avarias: viewFaults, transferencias: viewTransfers, despesas: viewExpenses, recibos: viewPayments }[S.view]();
  $('#root').innerHTML = `<div class="app"><nav aria-label="Navegação principal" class="${S.menuOpen ? 'open' : ''}">
    <div class="mbar"><span>Rentcase<small>${esc(S.me.company || '')}</small></span><span class="mact"><button data-act="scan" aria-label="Ler QR code" title="Ler QR code"><svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 11h3V8H8zM13 8h3v3h-3zM8 13h3v3H8zM13 13h1.5M16 13v3M13 16h1"/></svg></button><button data-act="menu" aria-label="${S.menuOpen ? 'Fechar menu' : 'Abrir menu'}" aria-expanded="${!!S.menuOpen}">${S.menuOpen ? '✕' : '☰'}</button></span></div>
    <div class="brand"><img class="logo" src="/icon.svg" alt="" width="34" height="34"><span>Rentcase<small>${esc(S.me.company || '')} · ${esc(S.me.name)}</small></span></div>
    ${S.me.role !== 'funcionario' ? `<div class="gsearch" style="padding:0 12px 8px"><input id="gsearch" type="search" placeholder="Pesquisar (Ctrl+K)" autocomplete="off" aria-label="Pesquisa global" value="${esc(S.gq)}" style="width:100%"><div id="gres" style="max-height:50vh;overflow:auto">${gResults()}</div></div>` : ''}
    ${groups.map(([g, list]) => navHead(g, list) + (navIsOpen(g, list) ? list : []).map(([k, l]) => `<button data-nav="${k}" ${k === S.view ? 'aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k === 'inventario' && S.me.role === 'funcionario' ? 'inventario' : k]}</svg><span>${l}</span>${k === 'projetos' && nc ? `<span class="badge" title="Conflitos de stock">${nc}</span>` : ''}${k === 'projetos' && S.me.role === 'funcionario' && myAgendaTodo() ? `<span class="badge" title="Escalas por confirmar ou alteradas">${myAgendaTodo()}</span>` : ''}${k === 'parceiros' && ptPending() ? `<span class="badge" title="Por responder">${ptPending()}</span>` : ''}${k === 'avarias' && nf ? `<span class="badge" title="Avarias por resolver">${nf}</span>` : ''}${(k === 'despesas' || k === 'recibos') && S.me.role === 'admin' && pendingBy(k) ? `<span class="badge" title="Por tratar">${pendingBy(k)}</span>` : ''}</button>`).join('')).join('')}
    <div class="who"><button data-act="theme" class="btn ghost small">${THEME === 'dark' ? 'Tema claro' : 'Tema escuro'}</button><button data-ex="report" class="btn ghost small">Reportar problema</button><button data-act="changePw" class="btn ghost small">Alterar palavra-passe</button><button data-act="logout" class="btn ghost small">Terminar sessão</button></div></nav>
    <main>${view}</main></div>`;
}

/* CSV simples (aspas, ; ou , como separador); cabeçalhos em minúsculas e sem acentos */
function parseCsv(txt) {
  txt = txt.replace(/^\ufeff/, ''); const first = txt.split(/\r?\n/)[0] || '', sep = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < txt.length; i++) {
    const c = txt[i];
    if (q) { if (c === '"') { if (txt[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && txt[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some(x => x.trim())) rows.push(row);
  if (rows.length < 2) throw new Error('O ficheiro precisa de cabeçalho e pelo menos uma linha.');
  const norm = s => s.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, ''), head = rows[0].map(norm);
  const alias = { preco: 'preco', precodia: 'preco', precoaluguer: 'preco', quantidade: 'quantidade', qtd: 'quantidade', stock: 'quantidade', nif: 'nif', contribuinte: 'nif', nome: 'nome', designacao: 'nome', artigo: 'nome', categoria: 'categoria', morada: 'morada', contacto: 'contacto', email: 'email', telefone: 'telefone', telemovel: 'telefone', custo: 'custo', notas: 'notas' };
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [alias[h] || h, r[i] ?? ''])));
}
function alertsCard() {
  const al = S.alerts || [];
  if (!al.length) return '';
  return `<div class="card" style="margin-bottom:16px"><div class="row" style="justify-content:space-between"><h2>Alertas (${al.length})</h2><button class="btn ghost small" data-dismiss="${al.map(a => a.key).join(',')}">Dispensar todos</button></div><ul class="alerts" style="list-style:none;margin:0;padding:0">${al.slice(0, 12).map(a => `<li class="row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--line)"><span>${a.level === 'warn' ? '⚠️' : 'ℹ️'} ${esc(a.text)}</span><span class="row" style="gap:6px;flex-wrap:nowrap">${a.view === 'projetos' ? `<button class="btn ghost small" data-proj="${a.pid}">Ver</button>` : `<button class="btn ghost small" data-nav="${a.view}">Abrir</button>`}<button class="btn ghost small" data-dismiss="${a.key}" title="Esconder este alerta" aria-label="Dispensar alerta">Dispensar</button></span></li>`).join('')}</ul>${al.length > 12 ? `<p class="note">E mais ${al.length - 12}…</p>` : ''}</div>`;
}
S.tpls = []; S.tplOpen = null;
function tplCard() {
  if (!S.tplOpen) return '';
  const pre = S.tplOpen.src || '', projs = [...S.projects].sort((x, y) => y.start.localeCompare(x.start));
  return `<div class="card" style="margin-bottom:16px"><div class="tools"><h2 style="margin:0;flex:1">Novo projeto a partir de modelo ou cópia</h2><button class="btn ghost small" data-act="tplClose">Fechar</button></div>
    <p class="note">Copia o material, a equipa, os artistas, as deslocações, o local e os horários, nas novas datas. Não leva despesas, pagamentos, contrato nem aprovação. Fica em Rascunho.</p>
    <div class="grid2"><label class="span2">Copiar de<select id="tp-src"><option value="">Escolha…</option>${S.tpls.length ? `<optgroup label="Modelos guardados">${S.tpls.map(t => `<option value="t:${t.id}" ${pre === 't:' + t.id ? 'selected' : ''}>${esc(t.name)} (${t.items} artigos, ${t.crew} pessoas, ${t.days} dia${t.days > 1 ? 's' : ''})</option>`).join('')}</optgroup>` : ''}
      <optgroup label="Projetos anteriores">${projs.map(p => `<option value="p:${p.id}" ${pre === 'p:' + p.id ? 'selected' : ''}>${esc(p.name)} (${p.start})</option>`).join('')}</optgroup></select></label>
      <label>Nome do novo projeto<input id="tp-name" maxlength="120" placeholder="(igual ao original)"></label><label>Data de início<input id="tp-start" type="date" value="${todayIso()}"></label></div>
    <div class="row" style="margin-top:10px"><button class="btn" data-act="tplGo">Criar projeto</button></div>
    ${S.tpls.length ? `<h2 style="margin:16px 0 6px;font-size:14px">Modelos guardados</h2>${S.tpls.map(t => `<div class="row" style="justify-content:space-between;padding:4px 0"><span>${esc(t.name)} <span class="note">· ${t.items} artigos · ${t.crew} pessoas · ${t.days} dia${t.days > 1 ? 's' : ''}</span></span><button class="btn ghost small danger" data-act="tplDel" data-id="${t.id}">Apagar</button></div>`).join('')}` : ''}</div>`;
}
/* Avisos à equipa por WhatsApp ou SMS: a mensagem vai escrita; quem envia só carrega num botão (abre a app do telemóvel). O WhatsApp automático exigiria a API paga da Meta. */
const waPhone = ph => { let d = String(ph || '').replace(/[^\d+]/g, ''); if (d.startsWith('+')) return d.slice(1); if (d.startsWith('00')) return d.slice(2); return /^[29]\d{8}$/.test(d) ? '351' + d : d; };
function crewMsg(p, c) {
  const first = String(c.name).split(' ')[0], dt = p.start === p.end ? fmt(p.start) : fmt(p.start) + " a " + fmt(p.end);
  return `Olá ${first}! ${c.changed ? 'ALTERAÇÃO na escala' : 'Escala'}: ${p.name}, ${dt}${c.call_time ? ', chamada às ' + c.call_time : ''}${p.location ? ', local: ' + String(p.location).split(/\r?\n/)[0] : ''}${c.vehicle ? ', viatura ' + c.vehicle : ''}. Confirma na app: ${location.origin}`;
}
function crewNoticeCard(p) {
  if (!p.crew.length) return '';
  return `<div class="card" style="margin-top:16px"><h2>Avisar a equipa</h2><p class="note">A mensagem já vai escrita com a data, a chamada e o local. Carregue em WhatsApp ou SMS e envie no telemóvel. Quem ainda não confirmou fica assinalado. Quem instalou a app recebe também notificação.</p>
    <div class="row" style="margin:8px 0"><button class="btn small" data-ex="push" data-pid="${p.id}">Notificar equipa na app</button><button class="btn ghost small" data-ex="push" data-pid="${p.id}" data-unack="1">Só quem não confirmou</button></div>
    <div class="scroll"><table><thead><tr><th>Colaborador</th><th>Estado</th><th></th></tr></thead><tbody>${p.crew.map(c => { const m = crewMsg(p, c), ph = waPhone(c.phone); return `<tr><td>${esc(c.name)}<div class="note">${esc(c.phone || 'sem telefone')}</div></td>
      <td>${c.changed ? '<span class="pill warn">Alterado</span>' : c.acked_at ? '<span class="pill good">Viu ✓</span>' : '<span class="pill muted">Por confirmar</span>'}</td>
      <td class="row">${ph ? `<a class="btn small" href="https://wa.me/${ph}?text=${encodeURIComponent(m)}" target="_blank" rel="noopener">WhatsApp</a><a class="btn ghost small" href="sms:+${ph}?&body=${encodeURIComponent(m)}">SMS</a>` : '<span class="note">Falta o telefone na ficha</span>'}<button class="btn ghost small" data-act="copyMsg" data-eid="${c.employee_id}">Copiar</button></td></tr>`; }).join('')}</tbody></table></div></div>`;
}
/* Pesquisa global (Ctrl+K): projetos, clientes, artigos, colaboradores, artistas e fornecedores já carregados. */
S.gq = '';
const gNorm = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function gResults() {
  const q = gNorm(S.gq).trim(); if (q.length < 2) return '';
  const hit = (...f) => gNorm(f.join(' ')).includes(q), top = (arr, n = 5) => arr.slice(0, n);
  const groups = [
    ['Projetos', 'p', top(S.projects.filter(p => hit(p.name, p.client, p.location)).map(p => [p.id, p.name, `${p.start} · ${p.status}`]))],
    ['Clientes', 'c', top(S.clients.filter(c => hit(c.name, c.vat, c.contact, c.email, c.phone)).map(c => [c.id, c.name, c.vat || c.email || '']))],
    ['Material', 'i', top(S.items.filter(i => hit(i.name, i.cat)).map(i => [i.id, i.name, i.cat]))],
    ['Colaboradores', 'e', top(S.employees.filter(e => hit(e.name, e.role, e.phone)).map(e => [e.id, e.name, e.role || '']))],
    ['Artistas', 'a', top(S.artists.filter(x => hit(x.name, x.genre)).map(x => [x.id, x.name, x.genre || '']))],
    ['Fornecedores', 's', top(extWh().filter(w => hit(w.name, w.vat, w.contact)).map(w => [w.id, w.name, w.contact || '']))],
  ].filter(g => g[2].length);
  if (!groups.length) return '<p class="note" style="padding:6px 12px">Sem resultados.</p>';
  return groups.map(([t, k, rows]) => `<div class="navgrp">${t}</div>${rows.map(([id, n, sub]) => `<button data-gs="${k}:${id}"><span>${esc(n)}<small style="display:block;opacity:.65">${esc(sub)}</small></span></button>`).join('')}`).join('');
}
function gGo(k, id) {
  const m = { p: ['projetos', 'sel'], c: ['clientes', 'cSel'], i: ['inventario', 'invSel'], e: ['funcionarios', 'eSel'], a: ['artistas', 'aSel'], s: ['fornecedores', 'sSel'] }[k];
  if (!m) return; S.view = m[0]; S[m[1]] = id; S.gq = ''; S.menuOpen = false; render(); window.scrollTo(0, 0);
}
document.addEventListener('input', e => { if (e.target.id === 'gsearch') { S.gq = e.target.value; const r = $('#gres'); if (r) r.innerHTML = gResults(); } });
document.addEventListener('click', e => { const b = e.target.closest?.('[data-gs]'); if (b) { const [k, id] = b.dataset.gs.split(':'); gGo(k, +id); } });
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && S.me && S.me.role !== 'funcionario') { e.preventDefault(); S.menuOpen = true; render(); $('#gsearch')?.focus(); }
  if (e.key === 'Escape' && e.target.id === 'gsearch') { S.gq = ''; e.target.value = ''; const r = $('#gres'); if (r) r.innerHTML = ''; }
});
const onbKey = () => 'onb_' + (S.me?.slug || '');
function onbDismissed() { try { return localStorage.getItem(onbKey()) === '1'; } catch { return false; } }
function onboardingCard() {   // primeiros passos para administradores: some sozinho quando tudo estiver feito, ou ao dispensar
  if (!S.onb || S.me.role !== 'admin') return '';
  const c = S.onb.co || {}, steps = [
    ['Dados da empresa (nome, NIF, morada, IBAN)', !!(c.vat && c.address && c.iban), 'utilizadores', 'Preencher'],
    ['Logótipo da empresa (sai nos orçamentos)', !!c.has_logo, 'utilizadores', 'Carregar'],
    ['Material no inventário (adicione ou importe de Excel/CSV)', S.items.length > 0, 'inventario', 'Abrir'],
    ['Primeiro cliente', S.clients.length > 0, 'clientes', 'Adicionar'],
    ['Primeiro projeto e orçamento', S.projects.length > 0, 'projetos', 'Criar'],
    ['Convidar um colega para a equipa', S.onb.users > 1, 'utilizadores', 'Convidar']];
  const done = steps.filter(x => x[1]).length; if (done === steps.length) return '';
  return `<div class="card" style="margin-bottom:16px"><div class="tools"><h2 style="margin:0;flex:1">Primeiros passos (${done} de ${steps.length})</h2><button class="btn ghost small" data-act="onbHide">Dispensar</button></div>
    <div style="height:8px;background:var(--line,#e5e8ee);border-radius:99px;margin:10px 0"><div style="height:8px;width:${Math.round(done / steps.length * 100)}%;background:var(--accent,#e8590c);border-radius:99px"></div></div>
    ${steps.map(([t, ok, v, b]) => `<div class="row" style="justify-content:space-between;padding:6px 0">${ok ? '✔' : '○'} <span style="flex:1;${ok ? 'text-decoration:line-through;opacity:.6' : ''}">${esc(t)}</span>${ok ? '' : `<button class="btn ghost small" data-act="onbGo" data-v="${v}">${b}</button>`}</div>`).join('')}</div>`;
}
function viewProjects() {
  const p = S.projects.find(x => x.id === S.sel);
  const live = S.projects.filter(x => x.status !== 'Cancelado');
  const sum = list => list.reduce((s, x) => s + x.totals.total, 0);
  const head = `<div class="head"><div><h1>Projetos</h1><p>Eventos, material reservado e orçamentos.</p></div><div class="row"><button class="btn ghost" data-act="tplOpen" data-src="">A partir de modelo ou cópia</button><button class="btn" data-act="newProj">Novo projeto</button></div></div>
  ${tplCard()}
  <div class="tiles">
    <div class="tile"><b>${live.length}</b><span>Projetos ativos</span></div>
    <div class="tile"><b>${S.projects.reduce((s, x) => s + x.conflicts.length, 0)}</b><span>Conflitos de stock</span></div></div>`;
  const shown = S.projects.filter(x => !S.stFilter || x.status === S.stFilter);
  const list = `<div class="card"><h2>Lista</h2><div class="tools"><select id="st-filter" aria-label="Filtrar por estado"><option value="">Todos os estados</option>${statuses.map(s => `<option ${s === S.stFilter ? 'selected' : ''}>${s}</option>`).join('')}</select></div><div class="scroll"><table><thead><tr><th>Projeto</th><th>Datas</th><th>Estado</th><th class="n">Total</th></tr></thead><tbody>
    ${shown.map(x => `<tr class="click rs-${statusCls(x.status)} ${x.id === S.sel ? 'sel' : ''}" data-proj="${x.id}" tabindex="0"><td><b>${esc(x.name)}</b><br><span class="note">${esc(x.client)}</span>${x.sub_company_id ? `<br><span class="pill warn">Subcontratado: ${esc(x.sub_company_name)}</span>` : ''}</td>
      <td>${fmt(x.start)} – ${fmt(x.end)}</td><td><span class="pill ${statusCls(x.status)}">${esc(x.status)}</span>${x.conflicts.length ? ' <span class="pill bad">Conflito</span>' : ''}</td>
      <td class="n">${eur(x.totals.total)}</td></tr>`).join('') || '<tr><td colspan="4">Ainda não há projetos.</td></tr>'}</tbody></table></div></div>`;
  return head + onboardingCard() + alertsCard() + viewSwitch() + (S.pv === 'quadro' ? kanbanView() : S.pv === 'agenda' ? agendaView() : list) + projModal(p);
}

/* Opções de material a adicionar. Se o armazém escolhido é uma empresa externa com inventário, o material dela vem primeiro (com o que tem). */
function addOptions(items) {
  const opt = (i, extra = '') => `<option value="${i.id}">${esc(i.name)}${extra}${i.kind === 'kit' ? ' (kit: adiciona o conteúdo)' : i.kind === 'case' ? ' (caixa)' : ''}</option>`;
  const w = S.addWh ?? intWh()[0]?.id, here = items.filter(i => i.ext_stock?.[w]);
  if (!here.length) return items.map(i => opt(i)).join('');
  return `<optgroup label="No inventário da empresa">${here.map(i => opt(i, ` (tem ${i.ext_stock[w].qty})`)).join('')}</optgroup><optgroup label="Outro material">${items.filter(i => !i.ext_stock?.[w]).map(i => opt(i)).join('')}</optgroup>`;
}

function projectDetail(p) {
  const t = p.totals;
  const addable = S.items;
  return `<div class="card" data-pid="${p.id}">
    <div class="grid2">
      <label>Nome<input id="f-name" value="${esc(p.name)}" maxlength="200"></label>
      <label>Cliente<select id="f-clientsel" aria-label="Cliente registado"><option value="">Outro (escrever o nome)</option>${S.clients.map(c => `<option value="${c.id}" ${p.client_id === c.id ? 'selected' : ''}>${esc(c.name)}${c.kind === 'parceira' ? ' (parceira)' : ''}</option>`).join('')}</select>
        ${p.client_id ? `<span class="note">${esc([p.client_info?.vat && 'NIF ' + p.client_info.vat, p.client_info?.discount && 'Desconto do cliente ' + p.client_info.discount + '%', p.client_info?.address].filter(Boolean).join(' · '))}</span>`
          : `<input id="f-client" value="${esc(p.client)}" maxlength="200" placeholder="Nome do cliente" aria-label="Nome do cliente" style="margin-top:6px">`}</label>
      <label>Início<input type="date" id="f-start" value="${p.start}"></label>
      <label>Fim<input type="date" id="f-end" value="${p.end}"></label>
      ${S.settings.maps_key ? '<label class="span2">Procurar no Google Maps<input id="f-place" placeholder="Escreva o nome do local ou a morada e escolha uma sugestão" autocomplete="off"></label>' : ''}
      <label class="span2">Local do serviço<textarea id="f-location" rows="3" maxlength="1000" placeholder="Morada e pontos de encontro">${esc(p.location)}</textarea></label>
      ${p.location.trim() ? `<div class="span2 mapbox"><div class="row"><a class="btn ghost small" href="${mapsSearch(p.location)}" target="_blank" rel="noopener">Abrir no Google Maps</a><a class="btn ghost small" href="${mapsDir(p.location)}" target="_blank" rel="noopener">Como chegar</a></div>
        <iframe title="Mapa do local" src="${mapsEmbed(p.location)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe></div>` : ''}
      <label class="span2">Dormidas<textarea id="f-lodging" rows="3" maxlength="1000" placeholder="Hotel, morada, noites e quartos">${esc(p.lodging)}</textarea></label>
      <label class="span2">Refeições<textarea id="f-meals" rows="2" maxlength="1000" placeholder="Almoço e jantar: onde, a que horas, quem trata">${esc(p.meals)}</textarea></label>
      <label>Estado<select id="f-status">${statuses.map(s => `<option ${s === p.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <label>Desconto (%)<input type="number" id="f-discount" class="num" min="0" max="100" value="${p.discount}"></label></div>
    ${p.conflicts.length ? p.conflicts.map(c => `<div class="conflict">Falta stock: ${esc(c.item)} em ${esc(c.warehouse)}. Precisa de ${c.need}, disponíveis ${c.free} nestas datas.</div>`).join('') + (extWh().length
      ? `<div class="tools" style="margin:8px 0"><select id="req-wh" aria-label="Empresa a quem pedir">${extWh().map(w => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select><button class="btn" data-act="requestMissing">Pedir o que falta a esta empresa</button></div>`
      : '<p class="note">Para pedir o que falta a outra empresa, crie-a em Administração, em Armazéns, como armazém externo.</p>') : '<div class="ok">Todo o material está disponível nestas datas.</div>'}
    ${p.crew_conflicts.map(c => `<div class="conflict">${esc(c.employee)} também está em "${esc(c.project)}" nestas datas.</div>`).join('')}
    <div class="scroll"><table><thead><tr><th>Material</th><th>Armazém</th><th class="n">Quantidade</th><th class="n">€/dia</th><th class="n">Subtotal</th><th></th></tr></thead><tbody>
    ${p.lines.map(l => `<tr><td>${catDot(l.cat)}${esc(l.name)}${l.kind === 'case' ? `<br><span class="note">Caixa fechada. Contém ${esc(contentText(l.content))}</span>` : ''}</td>
      <td><select data-linewh="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Armazém de ${esc(l.name)}">${whOpts(l.warehouse_id)}</select>${l.external ? `${S.items.some(i => i.ext_stock?.[l.warehouse_id]) ? (l.ext_listed == null ? '<br><span class="err">Não consta do inventário da empresa</span>' : l.qty > l.ext_listed ? `<br><span class="err">A empresa tem ${l.ext_listed} listados</span>` : '') : ''}` : ''}</td>
      <td class="n"><input type="number" class="num" min="1" value="${l.qty}" data-line="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Quantidade de ${esc(l.name)}"></td>
      <td class="n">${eur(l.price_cents)}</td><td class="n">${eur(l.line_total)}${l.rule_applied ? `<br><span class="note">Tarifa ${t.days}d: ${(Math.round(l.factor * 100) / 100).toLocaleString('pt-PT')}×</span>` : ''}</td>
      <td><button class="btn ghost small danger" data-rm="${l.item_id}" data-wh="${l.warehouse_id}" aria-label="Remover ${esc(l.name)}">Remover</button></td></tr>`).join('') || '<tr><td colspan="6">Sem material. Adicione abaixo.</td></tr>'}
    </tbody></table></div>
    <div class="tools" style="margin-top:12px"><button class="btn" data-act="posOpen" style="font-size:16px;padding:12px 22px">Adicionar material (modo caixa)</button><span class="note">Mosaicos grandes: toque para somar.</span></div>
    <details style="margin-top:8px"><summary class="note" style="cursor:pointer">Adicionar por lista (modo clássico)</summary>
    <div class="tools" style="margin-top:8px"><select id="add-item" aria-label="Material a adicionar">${addOptions(addable)}</select>
      <select id="add-wh" aria-label="Armazém de origem">${whOpts(S.addWh ?? intWh()[0]?.id)}</select>
      <input type="number" id="add-qty" class="num" min="1" value="1" aria-label="Quantidade a adicionar">
      <button class="btn ghost" data-act="addLine" ${addable.length ? '' : 'disabled'}>Adicionar</button></div></details>
    ${extWh().filter(w => w.id !== p.sub_company_id && p.lines.some(l => l.warehouse_id === w.id)).map(w => `<div class="tools" style="margin-top:12px"><label>Valor final a pagar a ${esc(w.name)} pelo material (sem IVA, €)
      <input type="number" class="num" min="0" step="0.01" value="${((p.company_costs.find(c => c.warehouse_id === w.id)?.cost_cents || 0) / 100).toFixed(2)}" data-cc="${w.id}" aria-label="Valor final a pagar a ${esc(w.name)}"></label></div>`).join('')}
    <h2 style="margin:18px 0 8px;font-size:16px">Artistas</h2>
    <div class="scroll"><table><thead><tr><th>Artista</th><th class="n">Valor ao cliente (€)</th><th class="n">Comissão da empresa</th><th></th></tr></thead><tbody>
    ${p.artists.map(a => `<tr><td>${esc(a.name)}<br><span class="note">${esc(a.genre)}</span></td>
      <td class="n"><input type="number" class="num" min="0" step="0.01" value="${(a.fee_cents / 100).toFixed(2)}" data-artfee="${a.artist_id}" aria-label="Valor ao cliente de ${esc(a.name)}"></td>
      <td class="n">${eur(a.commission_cents)}</td>
      <td><button class="btn ghost small danger" data-rmart="${a.artist_id}" aria-label="Retirar ${esc(a.name)}">Retirar</button></td></tr>`).join('') || '<tr><td colspan="4">Sem artistas neste projeto.</td></tr>'}</tbody></table></div>
    <div class="tools" style="margin-top:12px"><button class="btn" data-act="aposOpen" ${S.artists.length ? '' : 'disabled'} style="font-size:16px;padding:12px 22px">Adicionar artistas (modo caixa)</button></div>
    <details style="margin-top:10px"><summary class="note" style="cursor:pointer">Adicionar por lista (modo clássico)</summary><div class="tools" style="margin-top:8px"><select id="add-artist" aria-label="Artista a adicionar">${S.artists.filter(a => !p.artists.some(x => x.artist_id === a.id)).map(a => `<option value="${a.id}">${esc(a.name)} (${eur(a.fee_cents)})</option>`).join('')}</select>
      <button class="btn ghost" data-act="addProjArtist" ${S.artists.length > p.artists.length ? '' : 'disabled'}>Adicionar artista</button></div></div></details>
    <h2 style="margin:18px 0 8px;font-size:16px">Equipa</h2>
    <div class="scroll"><table><thead><tr><th>Colaborador</th><th class="n">Dias</th><th class="n">Cobrado/dia</th><th class="n">Pago/dia</th><th class="n">Ao cliente</th><th class="n">Ganho</th><th></th></tr></thead><tbody>
    ${p.crew.map(c => `<tr><td>${esc(c.name)}${clashNote(c.employee_id, p)} ${c.changed ? '<span class="pill warn" title="A escala mudou depois de confirmada">Alterado, a reconfirmar</span>' : c.acked_at ? `<span class="pill good" title="Confirmou em ${esc(new Date(c.acked_at).toLocaleString('pt-PT'))}">Viu a escala ✓</span>` : '<span class="pill muted">Ainda não confirmou</span>'}
        <input class="wide" value="${esc(c.role)}" data-crew="role" data-eid="${c.employee_id}" placeholder="Função no projeto" aria-label="Função de ${esc(c.name)} neste projeto">
        <input class="wide" value="${esc(c.vehicle)}" data-crew="vehicle" data-eid="${c.employee_id}" placeholder="Viatura" aria-label="Viatura de ${esc(c.name)}">
        <span class="note">Chamada</span> <input type="time" value="${esc(c.call_time || '')}" data-crew="call_time" data-eid="${c.employee_id}" aria-label="Hora de chamada de ${esc(c.name)}"> <span class="note">até</span> <input type="time" value="${esc(c.end_time || '')}" data-crew="end_time" data-eid="${c.employee_id}" aria-label="Hora de fim de ${esc(c.name)}"></td>
      <td class="n"><input type="number" class="num" min="1" value="${c.days}" data-crew="days" data-eid="${c.employee_id}" aria-label="Dias de ${esc(c.name)}"></td>
      <td class="n"><input type="number" class="num" min="0" step="0.01" value="${(c.rate_cents / 100).toFixed(2)}" data-crew="rate_cents" data-eid="${c.employee_id}" aria-label="Valor cobrado por dia a ${esc(c.name)}"></td>
      <td class="n"><input type="number" class="num" min="0" step="0.01" value="${(c.cost_cents / 100).toFixed(2)}" data-crew="cost_cents" data-eid="${c.employee_id}" aria-label="Valor pago por dia a ${esc(c.name)}"></td>
      <td class="n">${eur(c.days * c.rate_cents)}</td><td class="n">${eur(c.days * (c.rate_cents - c.cost_cents))}</td>
      <td><button class="btn ghost small danger" data-rmcrew="${c.employee_id}" aria-label="Retirar ${esc(c.name)}">Retirar</button></td></tr>`).join('') || '<tr><td colspan="7">Sem equipa neste projeto.</td></tr>'}</tbody></table></div>
    <div class="tools" style="margin-top:12px"><select id="add-crew" aria-label="Colaborador a adicionar">${crewOptions(p)}</select>
      <button class="btn ghost" data-act="addCrew" ${S.employees.length > p.crew.length ? '' : 'disabled'}>Adicionar à equipa</button>
      <label class="note" style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-ex="crewall" ${S.crewAll ? 'checked' : ''}> Mostrar também ocupados e ausentes</label></div>
    ${scheduleBlock(p)}
    <h2 style="margin:18px 0 8px;font-size:16px">Deslocações</h2>
    <div class="scroll"><table><thead><tr><th>Deslocação</th><th class="n">Km</th><th class="n">Cobrado €/km</th><th class="n">Custo €/km</th><th class="n">Ao cliente</th><th class="n">Custo</th><th></th></tr></thead><tbody>
    ${p.trips.map(x => `<tr><td><input class="wide" value="${esc(x.description)}" data-trip="description" data-tid="${x.id}" placeholder="Ex.: Carrinha, Lisboa a Porto" aria-label="Descrição da deslocação">
        <label class="note"><input type="checkbox" ${x.round_trip ? 'checked' : ''} data-trip="round_trip" data-tid="${x.id}"> Ida e volta${x.round_trip ? ` (${x.km_total.toLocaleString('pt-PT')} km no total)` : ''}</label></td>
      <td class="n"><input type="number" class="num" min="0" step="1" value="${x.km}" data-trip="km" data-tid="${x.id}" aria-label="Quilómetros (só ida)"></td>
      <td class="n"><input type="number" class="num" min="0" step="0.001" value="${kmFmt(x.rate_cents)}" data-trip="rate_cents" data-tid="${x.id}" aria-label="Valor cobrado por km"></td>
      <td class="n"><input type="number" class="num" min="0" step="0.001" value="${kmFmt(x.cost_cents)}" data-trip="cost_cents" data-tid="${x.id}" aria-label="Custo por km"></td>
      <td class="n">${x.rev ? eur(x.rev) : '<span class="note">interno</span>'}</td><td class="n">${eur(x.cost)}</td>
      <td><button class="btn ghost small danger" data-rmtrip="${x.id}" aria-label="Remover deslocação">Remover</button></td></tr>`).join('') || '<tr><td colspan="7">Sem deslocações neste projeto.</td></tr>'}</tbody></table></div>
    <p class="note">Os km são os de ida; com "ida e volta" contam a dobrar. Preço por km por defeito: cobrado ${kmFmt(S.settings.km_rate_cents)} €, custo ${kmFmt(S.settings.km_cost_cents)} € (definido na Administração). Com cobrado a 0 a deslocação fica só como custo interno.</p>
    <div class="tools" style="margin-top:12px"><button class="btn ghost" data-act="addTrip">Adicionar deslocação</button></div>
    <div class="card" style="margin:14px 0;background:var(--bg)"><h2 style="font-size:16px">Subcontratação</h2>
      <p class="note">Se outra empresa executa este projeto em nome da nossa, associe-a aqui. O orçamento ao cliente fica igual e a empresa não o vê: recebe só uma ordem de serviço (com o material e o valor que lhe pagamos) e o convite de agenda. Sem os valores do cliente.</p>
      <div class="grid2">
        <label>Executado por<select id="sub-company"><option value="">Nós (sem subcontratação)</option>${extWh().map(w => `<option value="${w.id}" ${w.id === p.sub_company_id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>
        ${p.sub_company_id ? `<label>Valor a pagar à empresa, sem IVA (€)<input id="sub-cost" type="number" class="num" min="0" step="0.01" value="${(p.sub_cost_cents / 100).toFixed(2)}"></label>
        <label class="span2">Descrição do serviço (aparece na ordem de serviço)<textarea id="sub-scope" rows="3" maxlength="2000" placeholder="O que a empresa tem de fazer">${esc(p.sub_scope)}</textarea></label>
        <label class="span2"><span><input type="checkbox" id="sub-showclient" ${p.sub_show_client ? 'checked' : ''}> Mostrar o nome do cliente à empresa</span></label>` : ''}</div>
      ${extWh().length ? '' : '<p class="note">Crie primeiro a empresa em Administração, em Armazéns, como armazém externo.</p>'}</div>
    <div class="sum"><span>Equipamento (${t.days} dia/s)</span><span>${eur(t.sub)}</span>
      <span>Desconto ${p.discount}%</span><span>− ${eur(t.disc)}</span>
      ${t.art_fee ? `<span>Artistas</span><span>${eur(t.art_fee)}</span>` : ''}
      ${t.crew_rev ? `<span>Equipa</span><span>${eur(t.crew_rev)}</span>` : ''}
      ${t.trip_rev ? `<span>Deslocações</span><span>${eur(t.trip_rev)}</span>` : ''}
      ${t.exp_rev ? `<span>Despesas</span><span>${eur(t.exp_rev)}</span>` : ''}
      <span>Base tributável</span><span>${eur(t.base)}</span><span>IVA 23%</span><span>${eur(t.vat)}</span>
      <span class="tot">Total ao cliente</span><span class="tot">${eur(t.total)}</span></div>
    <div class="internal"><h2>Resumo interno</h2><p class="note">Só para a empresa. Não aparece no PDF do cliente.</p>
      <div class="sum" style="max-width:none;margin:0">
        ${t.subcontracted ? `<span>Cobrado ao cliente (sem IVA)</span><span>${eur(t.base)}</span>
        <span>Pago a ${esc(p.sub_company_name)}</span><span>− ${eur(t.sub_cost)}</span>` : `        <span>Equipamento, após desconto</span><span>${eur(t.eq_base)}</span>
        <span>Custo interno do equipamento</span><span>− ${eur(t.eq_cost)}</span>
        ${t.ext_cost ? `<span>Material de empresas externas (valor pago)</span><span>− ${eur(t.ext_cost)}</span>` : ''}
        <span>Margem do equipamento</span><span>${eur(t.eq_profit)}</span>
        <span>Comissões dos artistas</span><span>${eur(t.commission)}</span>
        <span>Equipa: cobrado ao cliente</span><span>${eur(t.crew_rev)}</span>
        <span>Equipa: pago aos colaboradores</span><span>− ${eur(t.crew_cost)}</span>
        <span>Margem da equipa</span><span>${eur(t.crew_profit)}</span>
        ${p.trips.length ? `<span>Deslocações: cobrado ao cliente</span><span>${eur(t.trip_rev)}</span>
        <span>Deslocações: custo</span><span>− ${eur(t.trip_cost)}</span>
        <span>Margem das deslocações</span><span>${eur(t.trip_profit)}</span>` : ''}`}
        ${t.bonus_cost ? `<span>Prémios da equipa</span><span>− ${eur(t.bonus_cost)}</span>` : ''}
        ${t.exp_cost - (t.bonus_cost || 0) || t.exp_rev ? `<span>Despesas aprovadas: custo</span><span>− ${eur(t.exp_cost - (t.bonus_cost || 0))}</span>${t.exp_rev ? `<span>Despesas: faturado ao cliente</span><span>${eur(t.exp_rev)}</span>` : ''}` : ''}
        ${t.profit !== t.profit_est ? `<span>Ganho previsto no orçamento</span><span>${eur(t.profit_est)} (${(t.base_est ? Math.round(t.profit_est / t.base_est * 1000) / 10 : 0).toLocaleString('pt-PT')} %)</span>
        <span class="tot">Ganho real (com despesas e prémios)</span><span class="tot">${eur(t.profit)} (${t.margin_pct.toLocaleString('pt-PT')} %)</span>
        <span>Desvio</span><span class="${t.profit - t.profit_est < 0 ? 'bad' : ''}">${t.profit - t.profit_est > 0 ? '+' : ''}${eur(t.profit - t.profit_est)}</span>` : `<span class="tot">Ganho estimado</span><span class="tot">${eur(t.profit)} (${t.margin_pct.toLocaleString('pt-PT')} %)</span>`}</div>
      <p class="note">Percentagem sobre a base tributável, sem IVA. O custo vem do campo "Custo/dia" de cada artigo no inventário.</p></div>
    ${filesBlock(p)}
    ${inviteBlock(p)}
    ${portalBlock(p)}
    ${contractBlock(p)}
    ${S.me.role === 'admin' ? paymentsBlock(p) : ''}
    ${crewNoticeCard(p)}
    ${partnerBlock(p)}
    <div class="row" style="margin-top:14px"><a class="btn" href="/api/projects/${p.id}/quote.pdf" target="_blank" rel="noopener">Orçamento em PDF</a>
      <a class="btn ghost" href="/api/projects/${p.id}/processo.pdf" target="_blank" rel="noopener">Folha de processo e carga (PDF)</a>
      <button class="btn ghost" data-act="tplOpen" data-src="p:${p.id}">Duplicar projeto</button><button class="btn ghost" data-act="tplSave">Guardar como modelo</button>
      <a class="btn ghost" href="/api/projects/${p.id}/export.csv" title="Linhas do orçamento para importar noutro programa de faturação">Orçamento em CSV</a>
      <button class="btn ghost" data-act="exportMoloni" ${S.settings.inv_connected ? '' : `disabled title="Ligue o programa de faturação em Administração"`}>${p.moloni_export ? 'Exportar de novo para o ' : 'Exportar para o '}${esc(S.settings.inv_name || 'Moloni')}</button>
      ${p.sub_company_id ? `<a class="btn ghost" href="/api/projects/${p.id}/ordem-servico.pdf" target="_blank" rel="noopener">Ordem de serviço: ${esc(p.sub_company_name)} (PDF)</a>` : ''}
      ${extWh().filter(w => p.lines.some(l => l.warehouse_id === w.id)).map(w => `<a class="btn ghost" href="/api/projects/${p.id}/pedido.pdf?warehouse=${w.id}" target="_blank" rel="noopener">Pedido de material: ${esc(w.name)} (PDF)</a>`).join('')}
      <button class="btn ghost danger" data-act="delProj">Apagar projeto</button></div>
    ${p.moloni_export ? `<p class="note" style="margin-top:8px">Exportado para o ${esc({ moloni: 'Moloni', invoicexpress: 'InvoiceXpress', vendus: 'Vendus' }[p.moloni_export.provider] || 'programa de faturação')} em ${new Date(p.moloni_export.at).toLocaleString('pt-PT')} (orçamento ${esc(p.moloni_export.number || p.moloni_export.doc_id)}, ${eur(p.moloni_export.total_cents)} com IVA). Verifique-o no programa antes de o enviar ao cliente.</p>` : ''}</div>`;
}

/* Convites de agenda por email (colaboradores e empresas externas do projeto) */
function inviteBlock(p) {
  const firm = ['Confirmado', 'Efetuado'].includes(p.status);
  if (!firm && !p.invites.length) return '';
  const missing = [...p.crew.map(c => [c.name, S.employees.find(x => x.id === c.employee_id)?.email]), ...extWh().filter(w => p.lines.some(l => l.warehouse_id === w.id) || w.id === p.sub_company_id).map(w => [w.name, w.email])].filter(([, e]) => !e).map(([n]) => n);
  const st = i => i.status === 'enviado' ? `Enviado ${new Date(i.sent_at).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' })}${i.seq ? ' (atualização)' : ''}` : i.status === 'cancelado' ? 'Cancelado' : `<span class="err">Erro: ${esc(i.error)}</span>`;
  return `<div class="card" style="margin-top:14px;background:var(--bg)"><h2 style="font-size:16px">Convites de agenda por email</h2>
    <p class="note">Ao confirmar o projeto, cada colaborador e empresa externa com email recebe um convite de calendário (no Gmail aparece com Sim/Não e entra no Google Agenda). Se o projeto deixar de estar confirmado, recebem o cancelamento. Depois de alterar datas, local ou equipa, use o botão para enviar a atualização.</p>
    ${S.mail.configured ? '' : '<p class="err">O envio de email ainda não está configurado no servidor (ver README, "Email").</p>'}
    ${missing.length ? `<p class="note">Sem email (não recebem convite): ${esc(missing.join(', '))}. Junte o email na ficha.</p>` : ''}
    ${p.invites.length ? `<div class="scroll"><table><thead><tr><th>Para</th><th>Email</th><th>Estado</th></tr></thead><tbody>${p.invites.map(i => `<tr><td>${esc(i.name)} <span class="note">${i.kind === 'company' ? 'empresa' : 'colaborador'}</span></td><td>${esc(i.email)}</td><td>${st(i)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${firm && S.mail.configured ? '<div class="tools" style="margin-top:10px"><button class="btn ghost" data-act="sendInvites">Enviar ou atualizar convites</button></div>' : ''}</div>`;
}

/* ----- Imagem do artigo: sugestões pesquisadas na internet pelo nome ----- */
const proxied = u => '/api/image-proxy?u=' + encodeURIComponent(u);
async function searchImg(q) { return api('GET', '/api/image-search?q=' + encodeURIComponent(q)); }
function thumbStrip(list, chosen, attr) {
  return list.map((r, k) => `<button type="button" class="sug ${chosen === r.url ? 'on' : ''}" ${attr}="${k}" title="${esc(r.title)}"><img src="${proxied(r.url)}" alt="${esc(r.title)}" loading="lazy"></button>`).join('');
}
function openImagePicker(name, onPick, onRemove) {
  const ov = document.createElement('div'); ov.className = 'overlay';
  ov.innerHTML = `<div class="card pick" role="dialog" aria-label="Escolher imagem"><h2>Imagem do artigo</h2>
    <div class="tools"><input id="pk-q" value="${esc(name)}" aria-label="Pesquisar imagem"><button class="btn" id="pk-go">Procurar</button></div>
    <div id="pk-res" class="sugs"><p class="note">A procurar…</p></div>
    <p class="note">As imagens vêm de bancos de imagens livres (Openverse e Wikimedia Commons). A fonte fica guardada no artigo; confirme a licença se for publicar o orçamento com imagens.</p>
    <div class="row">${onRemove ? '<button class="btn ghost danger" id="pk-rm">Remover imagem</button>' : ''}<button class="btn ghost" id="pk-x">Fechar</button></div></div>`;
  document.body.appendChild(ov);
  let results = [];
  const close = () => ov.remove();
  const run = async () => {
    const box = ov.querySelector('#pk-res'); box.innerHTML = '<p class="note">A procurar…</p>';
    try { results = await searchImg(ov.querySelector('#pk-q').value); box.innerHTML = results.length ? thumbStrip(results, '', 'data-pk') : '<p class="note">Sem resultados. Tente outro nome (por exemplo, em inglês).</p>'; }
    catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
  };
  ov.addEventListener('click', ev => {
    if (ev.target === ov || ev.target.id === 'pk-x') return close();
    if (ev.target.id === 'pk-go') return run();
    if (ev.target.id === 'pk-rm') { close(); return onRemove(); }
    const b = ev.target.closest('[data-pk]'); if (b) { close(); onPick(results[+b.dataset.pk]); }
  });
  ov.querySelector('#pk-q').addEventListener('keydown', ev => { if (ev.key === 'Enter') run(); });
  run();
}

/* ----- Etiquetas com QR code ----- */
function openLabelDialog(ids, title) {
  const ov = document.createElement('div'); ov.className = 'overlay';
  ov.innerHTML = `<div class="card pick" role="dialog" aria-label="Etiquetas QR"><h2>Etiquetas QR</h2><p class="note">${esc(title)}</p>
    <div class="grid2"><label>Formato<select id="lb-layout"><option value="a4">Folha A4 (21 etiquetas, 63,5 × 38,1 mm)</option><option value="small">Etiqueta individual (62 × 29 mm, impressora de etiquetas)</option><option value="caixa">Etiqueta de caixa com o conteúdo (A6, 148 × 105 mm)</option></select></label>
    <label class="span2 chk"><input type="checkbox" id="lb-units"> Uma etiqueta por unidade (numeradas 1/10, 2/10…) para marcar cada peça</label></div>
    <p class="note">Ao ler o QR com o telemóvel, a app abre o artigo (é preciso ter sessão iniciada). Máximo de 600 etiquetas de cada vez.</p>
    <div class="row"><button class="btn" id="lb-go">Abrir PDF</button><button class="btn ghost" id="lb-x">Fechar</button></div></div>`;
  document.body.appendChild(ov);
  if (ids.some(id => S.items.find(x => x.id === id)?.kind === 'case')) { ov.querySelector('#lb-layout').value = 'caixa'; ov.querySelector('#lb-units').checked = true; }
  ov.addEventListener('click', ev => {
    if (ev.target === ov || ev.target.id === 'lb-x') return ov.remove();
    if (ev.target.id === 'lb-go') {
      window.open(`/api/items/labels.pdf?ids=${ids.join(',')}&layout=${ov.querySelector('#lb-layout').value}&units=${ov.querySelector('#lb-units').checked ? 1 : 0}`, '_blank');
      ov.remove();
    }
  });
}
/* Ao abrir o endereço de um QR (?c=empresa&i=artigo&u=unidade) mostra o artigo no inventário */
let SCAN = (() => { const q = new URLSearchParams(location.search); return q.get('i') ? { c: q.get('c') || '', i: +q.get('i'), u: +q.get('u') || 0 } : null; })();
let scanPending = !!SCAN;
function applyScan() {
  if (!scanPending || !S.me) return;
  scanPending = false; history.replaceState(null, '', '/');
  if (SCAN.c && S.me.slug && SCAN.c !== S.me.slug) { toast('Este QR pertence a outra empresa.'); return; }
  const it = S.items.find(x => x.id === SCAN.i);
  if (!it) { toast('Artigo não encontrado.'); return; }
  if (chkState()?.pid) { chkScan(it.id).then(() => render()); return; }
  if (it.kind !== 'kit') { S.view = 'emprestimos'; S.lNew = true; S.lForm = { ...S.lForm, item: it.name, item_id: it.id, unit: SCAN.u ? 'unidade ' + SCAN.u : '', qty: '1' }; toast(`${it.name}${SCAN.u ? ' · unidade ' + SCAN.u : ''}: diga com que cliente fica`); return; }
  S.view = 'inventario'; S.search = it.name; S.cat = 'Todas'; S.scanned = { id: it.id, u: SCAN.u }; S.invSel = it.id;
  toast(`${it.name}${SCAN.u ? ' · unidade ' + SCAN.u : ''}`);
}

/* Disponibilidade de material numa data (ou intervalo): total alugável menos o reservado por projetos não cancelados que se sobrepõem. */
function invAvail(i, from, to) {
  const total = i.kind === 'simple' ? i.usable : Object.values(i.stock || {}).reduce((s, n) => s + n, 0);
  const uses = S.projects.filter(p => p.status !== 'Cancelado' && p.start <= to && p.end >= from)
    .map(p => ({ p, qty: p.lines.filter(l => l.item_id === i.id && !l.external).reduce((a, l) => a + l.qty, 0) })).filter(u => u.qty > 0);
  const used = uses.reduce((s, u) => s + u.qty, 0);
  return { total, used, free: total - used, uses };
}
function invDetail(i) {
  const from = S.invFrom || todayIso(), to = S.invTo && S.invTo >= from ? S.invTo : from, a = invAvail(i, from, to);
  const anchor = S.invCalDate || from, evs = a.uses.length || true ? S.projects.filter(p => p.status !== 'Cancelado').map(p => ({ p, q: p.lines.filter(l => l.item_id === i.id && !l.external).reduce((s, l) => s + l.qty, 0) })).filter(x => x.q > 0).map(x => ({ ...x.p, _q: x.q })) : [];
  const g = calGrid('mes', anchor, evs, d => { const x = invAvail(i, d, d), cls = x.free < 0 ? 'bad' : x.used === 0 ? 'good' : x.used / Math.max(x.total, 1) >= .7 ? 'warn' : 'good'; return `<em class="cfree ${cls}" title="Livres neste dia">${x.free}</em>`; });
  return `<div class="card" id="inv-detail"><h2>Disponibilidade por datas</h2>
    <div class="row" style="margin:8px 0 14px"><label>De <input type="date" id="inv-from" value="${from}"></label><label>Até <input type="date" id="inv-to" value="${to}" min="${from}"></label></div>
    <div class="tiles"><div class="tile"><b>${a.total}</b><span>Total alugável${i.kind === 'simple' ? ' (solto)' : ''}</span></div><div class="tile"><b>${a.used}</b><span>Reservado no período</span></div><div class="tile"><b class="${a.free < 0 ? 'bad' : ''}">${a.free}</b><span>Livre no período</span></div></div>
    ${a.uses.length ? `<div class="scroll"><table><thead><tr><th>Projeto</th><th>Datas</th><th>Estado</th><th class="n">Quantidade</th></tr></thead><tbody>${a.uses.map(u => `<tr class="click" data-cproj="${u.p.id}" tabindex="0"><td><b>${esc(u.p.name)}</b><br><span class="note">${esc(u.p.client)}</span></td><td>${fmt(u.p.start)} – ${fmt(u.p.end)}</td><td><span class="pill muted">${esc(u.p.status)}</span></td><td class="n">${u.qty}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Nenhum projeto usa este material no período.</p>'}
    <div class="ctool" style="margin-top:16px"><div class="row"><button class="btn ghost small" data-invcal="today">Hoje</button><button class="btn ghost small" data-invcal="prev" aria-label="Mês anterior">‹</button><button class="btn ghost small" data-invcal="next" aria-label="Mês seguinte">›</button><h2 class="ctitle">${esc(g.title)}</h2></div></div>
    ${g.html}
    <p class="note">O número em cada dia são as unidades livres. Vermelho: reservas acima do stock. Amarelo: mais de 70% ocupado. As barras são os projetos que usam este material (quantidade a seguir ao nome).${i.kind === 'simple' ? ' Conta só as unidades soltas, fora das caixas.' : ''}</p></div>`;
}
function viewItemDetail(i, { admin, money, avail, iFrom, iTo, reserved }) {
  const multi = intWh().length > 1, ed = S.iEdit && admin;
  const total = i.kind === 'kit' ? null : Object.values(i.stock).reduce((s, n) => s + n, 0);
  const row = (label, view, editor) => `<tr><th>${label}</th><td>${ed && editor !== undefined ? editor : (view || '<span class="note">—</span>')}</td></tr>`;
  const a = avail && i.kind !== 'kit' ? invAvail(i, iFrom, iTo) : null;
  const img = i.has_image ? `<img class="thumb" style="width:72px;height:72px" src="/api/items/${i.id}/image?v=${encodeURIComponent(i.image_credit || '')}${S.iiv || ''}" alt="">` : '';
  return `<div class="head"><div><p><button class="btn ghost small" data-invact="close">← Inventário</button></p><h1>${esc(i.name)}</h1><p class="note">${esc(i.cat)} · ${kindLabel[i.kind]}${i.open_faults ? ` · <span class="pill bad">${i.open_faults} avaria${i.open_faults > 1 ? 's' : ''}</span>` : ''}</p></div>
    <div class="row"><button class="btn ghost" data-fault="${i.id}">Reportar avaria</button>${admin ? `<button class="btn ghost" data-qr="${i.id}">Etiqueta QR</button><button class="btn ghost danger" data-delitem="${i.id}">Apagar</button>` : ''}</div></div>
  <div class="tiles">${total === null ? '' : `<div class="tile"><b>${total}</b><span>Em stock</span></div>`}${i.kind === 'simple' ? `<div class="tile"><b>${i.usable}</b><span>Alugável solto</span></div>` : ''}
    ${money && i.kind !== 'kit' ? `<div class="tile"><b>${reserved(i.id)}</b><span>Reservado (todos os projetos)</span></div>` : ''}${money ? `<div class="tile"><b>${eur(i.price_cents)}</b><span>Preço por dia</span></div>` : ''}</div>
  ${a ? invDetail(i) : ''}
  ${histBlock(i)}
  <div class="card"><div class="row" style="justify-content:space-between"><h2>Ficha do material</h2>${admin ? (S.iEdit ? '<div class="row"><button class="btn" data-iact="save">Guardar</button><button class="btn ghost" data-iact="cancel">Cancelar</button></div>' : '<button class="btn" data-iact="edit">Editar</button>') : ''}</div>
    <table class="kv" data-idetail="${i.id}"><tbody>
    ${row('Nome', esc(i.name), `<input data-f="name" value="${esc(i.name)}" maxlength="200">`)}
    ${row('Categoria', esc(i.cat), `<select data-f="category_id">${catOptions(i.category_id)}</select>`)}
    ${row('Tipo', kindLabel[i.kind])}
    ${i.kind === 'kit' ? '' : row('Stock', intWh().map(w => (multi ? esc(w.name) + ': ' : '') + (i.stock[w.id] || 0)).join('<br>'), intWh().map(w => `<label style="display:inline-flex;gap:6px;align-items:center;margin-right:12px">${multi ? esc(w.name) : ''}<input data-f="stock" data-wid="${w.id}" class="num" type="number" min="0" value="${i.stock[w.id] || 0}"></label>`).join(''))}
    ${i.kind === 'simple' ? '' : row(i.kind === 'case' ? 'Conteúdo de cada caixa' : 'Conteúdo do kit', esc(contentText(i.content)))}
    ${money ? row('Preço por dia', eur(i.price_cents), `<input data-f="price" class="num" type="number" min="0" step="0.01" value="${(i.price_cents / 100).toFixed(2)}"> €`) : ''}
    ${money ? row('Custo interno por dia', eur(i.cost_cents), `<input data-f="cost" class="num" type="number" min="0" step="0.01" value="${(i.cost_cents / 100).toFixed(2)}"> €`) : ''}
    ${money ? row('Regra de dias', i.day_rule ? esc(ruleText(i.day_rule)) + ` · dia extra ${String(i.day_extra).replace('.', ',')}×` : '', `<input data-f="day_rule" value="${esc((i.day_rule || '').replace(/\./g, ',').replace(/;/g, '; '))}" placeholder="ex.: 1; 1,7; 2,2"> <span class="note">Dia extra</span> <input data-f="day_extra" class="num" type="number" min="0" step="0.01" value="${i.day_extra}">`) : ''}
    ${admin || img ? `<tr><th>Imagem</th><td>${img}${admin ? `<button type="button" class="btn ghost small" data-img="${i.id}">${i.has_image ? 'Mudar imagem' : 'Adicionar imagem'}</button>` : ''}</td></tr>` : ''}
    </tbody></table></div>`;
}
function viewInventory() {
  const admin = S.me.role === 'admin', F = S.form, money = S.me.role !== 'funcionario';
  const cats = ['Todas', ...S.categories.map(c => c.path)];
  const list = S.items.filter(i => (S.cat === 'Todas' || i.cat === S.cat || i.cat.startsWith(S.cat + ' > ')) && i.name.toLowerCase().includes(S.search.toLowerCase()));
  const reserved = id => S.projects.filter(p => p.status !== 'Cancelado').reduce((s, p) => s + p.lines.filter(l => l.item_id === id && !l.external).reduce((a, l) => a + l.qty, 0), 0);
  const simples = S.items.filter(i => i.kind === 'simple');
  const avail = S.me.role !== 'funcionario', selItem = avail && S.invSel && S.items.find(i => i.id === S.invSel && i.kind !== 'kit');
  const iFrom = S.invFrom || todayIso(), iTo = S.invTo && S.invTo >= iFrom ? S.invTo : iFrom;
  if (S.invSel) { const si = S.items.find(i => i.id === S.invSel); if (si) return viewItemDetail(si, { admin, money, avail, iFrom, iTo, reserved }); }
  return `<div class="head"><div><h1>Inventário</h1><p>Artigos soltos, caixas que saem inteiras e kits de montagem rápida.</p></div><div class="row">${admin ? '<button class="btn ghost" data-act="goImport" data-kind="inventario">Importar de Excel/CSV</button>' : ''}${money ? `<button class="btn ghost" data-iact="ext">${S.iExt ? 'Esconder' : 'Ver'} empresas externas</button>` : ''}${admin ? `<button class="btn ghost" data-iact="cats">Categorias</button><button class="btn" data-iact="new">Novo material</button>` : ''}</div></div>
  <div class="tiles"><div class="tile"><b>${S.items.length}</b><span>Referências</span></div><div class="tile"><b>${S.items.filter(i => i.kind === 'case').length}</b><span>Caixas</span></div>
    <div class="tile"><b>${S.items.filter(i => i.kind === 'kit').length}</b><span>Kits</span></div></div>
  <div class="card"><div class="tools"><input type="search" id="search" placeholder="Pesquisar material" value="${esc(S.search)}" aria-label="Pesquisar material">
    <select id="cat" aria-label="Categoria">${cats.map(c => `<option ${c === S.cat ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
    ${avail ? `<label class="note">Datas: <input type="date" id="inv-from2" value="${iFrom}" aria-label="Data inicial"> a <input type="date" id="inv-to2" value="${iTo}" min="${iFrom}" aria-label="Data final"></label>` : ''}
    ${S.me.role !== 'funcionario' ? '<button class="btn ghost" data-act="labelsList">Etiquetas QR da lista</button>' : ''}</div>
    <div class="scroll"><table><thead><tr><th>Material</th><th>Tipo</th><th class="n">Stock</th><th class="n">Alugável solto</th>${avail ? `<th class="n">Livre ${iFrom === iTo ? fmt(iFrom) : fmt(iFrom) + '–' + fmt(iTo)}</th>` : ''}${money ? '<th class="n">Reservado</th><th class="n">€/dia</th>' : ''}</tr></thead><tbody>
    ${list.map(i => {
      const img = i.has_image ? `<img class="thumb" src="/api/items/${i.id}/image?v=${encodeURIComponent(i.image_credit || '')}${S.iiv || ''}" alt="">` : '<span class="thumb ph"></span>';
      const total = i.kind === 'kit' ? '—' : Object.values(i.stock).reduce((s, n) => s + n, 0);
      return `<tr class="click ${S.scanned?.id === i.id ? 'sel' : ''}" data-item="${i.id}" tabindex="0"><td><div class="namecell">${img}<div><b>${esc(i.name)}</b><br><span class="note">${catDot(i.cat)}${esc(i.cat)}</span>${i.open_faults ? ` <span class="pill bad" title="Avarias por resolver">${i.open_faults} avaria${i.open_faults > 1 ? 's' : ''}</span>` : ''}</div></div></td>
      <td><span class="pill ${i.kind === 'simple' ? 'muted' : i.kind === 'case' ? 'warn' : 'good'}">${kindLabel[i.kind]}</span></td>
      <td class="n">${total}</td><td class="n">${i.kind !== 'simple' ? '—' : i.usable}</td>${avail ? `<td class="n">${i.kind === 'kit' ? '—' : (f => `<b class="${f < 0 ? 'bad' : ''}">${f}</b>`)(invAvail(i, iFrom, iTo).free)}</td>` : ''}${money ? `<td class="n">${i.kind === 'kit' ? '—' : reserved(i.id)}</td><td class="n">${eur(i.price_cents)}</td>` : ''}</tr>`;
    }).join('') || '<tr><td colspan="7">Nenhum material encontrado.</td></tr>'}</tbody></table></div>
    <p class="note">Caixa: as unidades que lá vivem deixam de estar disponíveis soltas, e a caixa reserva-se como um só artigo. Kit: não tem stock próprio; ao adicioná-lo a um projeto entra o conteúdo, que pode ser ajustado.</p>
    ${money && S.iExt ? extInventoryCard(admin) : ''}
    ${admin ? (S.iCats ? categoriesCard() : '') + (S.iNew ? `<div class="card" style="margin-top:16px;background:var(--bg)" id="new-item"><h2>Novo material</h2>${S.categories.length ? '' : '<p class="err">Crie primeiro uma categoria. Os artigos têm de ficar dentro de uma categoria.</p>'}<div class="grid2">
      <label>Nome<input id="n-name" value="${esc(F.name)}"></label>
<label>Categoria<select id="n-cat" ${S.categories.length ? '' : 'disabled'}>${catOptions(F.category_id || S.categories[0]?.id)}</select></label>
      <div class="span2 sugrow">${F.sugg?.length ? `<span class="note">Imagem (opcional): escolha uma sugestão</span><div class="sugs">${thumbStrip(F.sugg, F.image?.url, 'data-ns')}</div>` : (F.name && F.sugg ? '<span class="note">Sem imagens encontradas para este nome.</span>' : '')}</div>
      <label>Tipo<select id="n-kind"><option value="simple" ${F.kind === 'simple' ? 'selected' : ''}>Artigo (stock em quantidade)</option><option value="case" ${F.kind === 'case' ? 'selected' : ''}>Caixa (sai inteira, conteúdo fixo)</option><option value="kit" ${F.kind === 'kit' ? 'selected' : ''}>Kit (conjunto flexível)</option></select></label>
      ${F.kind === 'kit' ? '' : intWh().map((w, k) => `<label>${F.kind === 'case' ? 'Nº de caixas' : 'Stock'}${intWh().length > 1 ? ' em ' + esc(w.name) : ' (unidades)'}<input data-nstock="${w.id}" type="number" min="0" value="${(F.stock || {})[w.id] ?? (k === 0 ? 1 : 0)}"></label>`).join('')}
      <label>Preço por dia ao cliente (€)<input id="n-price" type="number" min="0" step="0.01" value="${esc(F.price)}"></label>
      <label>Custo interno por dia (€)<input id="n-cost" type="number" min="0" step="0.01" value="${esc(F.cost)}"></label>
      <label class="span2">Regra de dias (opcional)<input id="n-rule" value="${esc(F.rule)}" placeholder="1; 1,7; 2,2"></label>
      <label>Dia extra (além da regra)<input id="n-extra" type="number" min="0" step="0.01" value="${esc(F.extra)}"></label></div>
      <p class="note">A regra é o multiplicador do preço diário para 1 dia, 2 dias, 3 dias, separados por ponto e vírgula. Exemplo: 1; 1,7; 2,2 cobra 1 dia a 1×, 2 dias a 1,7× e 3 dias a 2,2×. Cada dia para além da lista soma o valor do dia extra. Sem regra, o preço é dias × preço diário. O custo interno conta sempre os dias reais.</p>
      ${F.kind === 'simple' ? '' : `<div class="card"><b>Conteúdo${F.kind === 'case' ? ' de cada caixa' : ' do kit'}</b>
        <ul>${F.content.map((c, k) => `<li>${c.qty}× ${esc(item(c.child_id)?.name)} <button class="btn ghost small danger" data-rmcontent="${k}">Retirar</button></li>`).join('') || '<li class="note">Ainda vazio.</li>'}</ul>
        <div class="tools"><select id="c-item" aria-label="Artigo do conteúdo">${simples.map(i => `<option value="${i.id}">${esc(i.name)}</option>`).join('')}</select>
          <input id="c-qty" type="number" class="num" min="1" value="1" aria-label="Quantidade no conteúdo"><button class="btn ghost" data-act="addContent">Juntar ao conteúdo</button></div></div>`}
      <div class="row" style="margin-top:12px"><button class="btn" data-act="addItem" ${S.categories.length ? '' : 'disabled'}>Adicionar</button><button class="btn ghost" data-iact="newcancel">Cancelar</button></div></div>` : '') : ''}</div>`;
}

/* Inventário de cada empresa externa: o que tem e quanto nos cobra por dia (informativo, não bloqueia) */
function extInventoryCard(admin) {
  const cos = extWh();
  if (!cos.length) return admin ? '<div class="card" style="margin-top:16px"><h2>Inventário das empresas externas</h2><p class="note">Crie primeiro a empresa em Administração, em Armazéns, como armazém externo.</p></div>' : '';
  const co = cos.find(w => w.id === S.extCo) || cos[0];
  const listed = S.items.filter(i => i.ext_stock?.[co.id]);
  const free = S.items.filter(i => i.kind !== 'kit' && !i.ext_stock?.[co.id]);
  const row = i => { const x = i.ext_stock[co.id]; return `<tr data-xitem="${i.id}"><td>${esc(i.name)}<br><span class="note">${esc(i.cat)}</span></td>
    <td class="n">${admin ? `<input data-xq class="num" type="number" min="0" value="${x.qty}" aria-label="Quantidade de ${esc(i.name)} na empresa">` : x.qty}</td>
    ${admin ? `<td><button class="btn ghost small danger" data-xrm="${i.id}">Retirar</button></td>` : ''}</tr>`; };
  return `<div class="card" style="margin-top:16px"><h2>Inventário das empresas externas</h2>
    <p class="note">O material que cada empresa tem. É informativo (a empresa pode ter outros clientes): a app avisa quando um projeto pede mais do que a empresa tem listado, mas não bloqueia. O valor a pagar à empresa indica-se no projeto, só o valor final. Para material que só ela tem, crie primeiro o artigo acima, com stock 0 nos nossos armazéns.</p>
    <div class="tools"><select id="ext-co" aria-label="Empresa">${cos.map(w => `<option value="${w.id}" ${w.id === co.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></div>
    <div class="scroll"><table><thead><tr><th>Material</th><th class="n">Tem</th>${admin ? '<th></th>' : ''}</tr></thead><tbody>
      ${listed.map(row).join('') || `<tr><td colspan="3">${esc(co.name)} ainda não tem material listado.</td></tr>`}</tbody></table></div>
    ${admin && free.length ? `<div class="tools" style="margin-top:12px"><select id="x-item" aria-label="Material a juntar">${free.map(i => `<option value="${i.id}">${esc(i.name)}</option>`).join('')}</select>
      <input id="x-qty" class="num" type="number" min="1" value="1" aria-label="Quantidade">
      <button class="btn ghost" data-act="addExtItem">Juntar ao inventário da empresa</button></div>` : ''}</div>`;
}

/* Árvore de categorias (admin): criar, renomear, mover, apagar e criar artigos dentro de cada uma. */
function categoriesCard() {
  const rows = S.categories.map(c => `<tr data-cat="${c.id}"><td style="padding-left:${10 + (c.depth - 1) * 20}px"><input data-cname value="${esc(c.name)}" aria-label="Nome da categoria ${esc(c.path)}"></td>
    <td><select data-cparent aria-label="Dentro de"><option value="" ${c.parent_id === null ? 'selected' : ''}>Raiz (nível 1)</option>${catOptions(c.parent_id, c)}</select></td>
    <td class="n">${c.items}</td>
    <td><div class="row"><button class="btn ghost small" data-catadd="${c.id}">Subcategoria</button><button class="btn ghost small" data-catitem="${c.id}">Novo artigo aqui</button><button class="btn ghost small danger" data-catdel="${c.id}">Apagar</button></div></td></tr>`).join('');
  return `<div class="card" style="margin-top:16px;background:var(--bg)"><h2>Categorias</h2>
    <p class="note">Crie as categorias e subcategorias primeiro, até 6 níveis (por exemplo Som, Colunas, Ativas). Depois crie os artigos dentro delas.</p>
    <div class="scroll"><table><thead><tr><th>Categoria</th><th>Dentro de</th><th class="n">Artigos</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="4">Ainda não há categorias.</td></tr>'}</tbody></table></div>
    <div class="tools" style="margin-top:12px"><button class="btn" data-catadd="">Nova categoria de nível 1</button></div></div>`;
}

/* Calendário de projetos (estilo Google Calendar): vista mensal ou semanal, projetos como barras ao longo dos dias. */
const CAL_COLORS = { 'Rascunho': '#7c8799', 'Orçamento enviado': '#d99a1f', 'Pendente': '#e8742a', 'Confirmado': '#2fa96b', 'Efetuado': '#3b82d6' };
const isoAdd = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = iso => { const d = new Date(iso + 'T00:00:00Z'); return isoAdd(iso, -((d.getUTCDay() + 6) % 7)); };
function calGrid(mode, anchor, evs, badge) {
  const today = todayIso();
  const a = new Date(anchor + 'T00:00:00Z');
  let start, weeks, title;
  if (mode === 'mes') {
    const first = isoAdd(anchor, 1 - a.getUTCDate()), last = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    start = mondayOf(first); weeks = Math.ceil((Math.round((Date.parse(last) - Date.parse(start)) / 864e5) + 1) / 7);
    title = a.toLocaleDateString('pt-PT', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  } else {
    start = mondayOf(anchor); weeks = 1;
    title = `${fmt(start)} – ${fmt(isoAdd(start, 6))} ${new Date(isoAdd(start, 6) + 'T00:00:00Z').getUTCFullYear()}`;
  }
  const dow = ['seg', 'ter', 'qua', 'qui', 'sex', 'sáb', 'dom'];
  let rows = '';
  for (let w = 0; w < weeks; w++) {
    const ws = isoAdd(start, w * 7), we = isoAdd(ws, 6);
    const inWeek = evs.filter(p => p.start <= we && p.end >= ws).sort((x, y) => x.start.localeCompare(y.start) || y.end.localeCompare(x.end));
    const lanes = [], placed = inWeek.map(p => {
      const c0 = Math.max(0, Math.round((Date.parse(p.start) - Date.parse(ws)) / 864e5)), c1 = Math.min(6, Math.round((Date.parse(p.end) - Date.parse(ws)) / 864e5));
      let l = lanes.findIndex(end => end < c0); if (l < 0) { l = lanes.length; lanes.push(-1); } lanes[l] = c1;
      return { p, c0, c1, l, cl: p.start < ws, cr: p.end > we };
    });
    const nl = Math.max(lanes.length, 1);
    const cells = Array.from({ length: 7 }, (_, i) => {
      const d = isoAdd(ws, i), dd = new Date(d + 'T00:00:00Z'), out = mode === 'mes' && dd.getUTCMonth() !== a.getUTCMonth();
      return `<div class="ccell ${out ? 'out' : ''} ${d === today ? 'today' : ''} ${i > 4 ? 'wknd' : ''}" style="grid-column:${i + 1};grid-row:1 / span ${nl + 2}"></div>
        <div class="cnum ${d === today ? 'today' : ''} ${out ? 'out' : ''}" style="grid-column:${i + 1};grid-row:1">${w === 0 || mode === 'semana' ? `<small>${dow[i]}</small> ` : ''}<span>${dd.getUTCDate() === 1 && mode === 'mes' ? dd.toLocaleDateString('pt-PT', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : dd.getUTCDate()}</span>${badge ? badge(d) : ''}</div>`;
    }).join('');
    const bars = placed.map(({ p, c0, c1, l, cl, cr }) => `<button class="cev ${cl ? 'cl' : ''} ${cr ? 'cr' : ''}" data-cproj="${p.id}" style="grid-column:${c0 + 1} / ${c1 + 2};grid-row:${l + 2};--c:${CAL_COLORS[p.status] || '#7c8799'}" title="${esc(p.name)} · ${esc(p.client)} · ${esc(p.status)} · ${fmt(p.start)} – ${fmt(p.end)}"><b>${esc(p.name)}${p._q ? ' · ' + p._q + '×' : ''}</b>${p.client ? ` <i>${esc(p.client)}</i>` : ''}</button>`).join('');
    rows += `<div class="cwk ${mode === 'semana' ? 'tall' : ''}" style="grid-template-rows:auto repeat(${nl}, 24px) 1fr">${cells}${bars}</div>`;
  }
  const dow2 = dow;
  return { title, start, weeks, html: `<div class="chead">${dow.map(d => `<div>${d}</div>`).join('')}</div>${rows}` };
}
function viewCalendar() {
  const mode = S.calMode || 'mes', anchor = S.calDate || todayIso();
  const evs = S.projects.filter(p => p.status !== 'Cancelado'), g = calGrid(mode, anchor, evs);
  const count = evs.filter(p => p.start <= isoAdd(g.start, g.weeks * 7 - 1) && p.end >= g.start).length;
  return `<div class="head"><div><h1>Calendário</h1><p>Projetos por data. Clique num projeto para o abrir.</p></div></div>
  <div class="card"><div class="ctool"><div class="row"><button class="btn ghost small" data-calact="today">Hoje</button><button class="btn ghost small" data-calact="prev" aria-label="Anterior">‹</button><button class="btn ghost small" data-calact="next" aria-label="Seguinte">›</button><h2 class="ctitle">${esc(g.title)}</h2></div>
    <div class="row"><span class="note">${count} projeto${count === 1 ? '' : 's'}</span><div class="seg"><button class="${mode === 'mes' ? 'on' : ''}" data-calact="mes">Mês</button><button class="${mode === 'semana' ? 'on' : ''}" data-calact="semana">Semana</button></div></div></div>
    ${g.html}
    <div class="clegend">${Object.entries(CAL_COLORS).map(([k, c]) => `<span><i style="background:${c}"></i>${k}</span>`).join('')}</div></div>`;
}

/* Comissão: percentagem (ex.: 12,5) ou valor fixo em euros; a API guarda pontos base ou cêntimos */
const commText = a => a.commission_type === 'percent' ? `${(a.commission_value / 100).toLocaleString('pt-PT')} %` : eur(a.commission_value);
const commInput = a => a.commission_type === 'percent' ? (a.commission_value / 100) : (a.commission_value / 100).toFixed(2);
const commPayload = (type, v) => Math.round(parseFloat(String(v).replace(',', '.')) * 100) || 0;

function viewClientDetail(c) {
  const ps = S.projects.filter(p => p.client_id === c.id), live = ps.filter(p => p.status !== 'Cancelado');
  const total = live.reduce((s, p) => s + p.totals.total, 0), done = live.filter(p => p.status === 'Efetuado').reduce((s, p) => s + p.totals.total, 0);
  return `<div class="head"><div><p><button class="btn ghost small" data-cback="1">← Clientes</button></p><h1>${esc(c.name)}</h1></div><button class="btn ghost danger" data-delclient="${c.id}">Apagar cliente</button></div>
  <div class="tiles"><div class="tile"><b>${ps.length}</b><span>Projetos</span></div><div class="tile"><b>${eur(total)}</b><span>Valor total (c/ IVA, sem cancelados)</span></div><div class="tile"><b>${eur(done)}</b><span>Já efetuado (c/ IVA)</span></div></div>
  <div class="card"><div class="row" style="justify-content:space-between"><h2>Ficha do cliente</h2>${S.cEdit ? '<div class="row"><button class="btn" data-cact="save">Guardar</button><button class="btn ghost" data-cact="cancel">Cancelar</button></div>' : '<button class="btn" data-cact="edit">Editar</button>'}</div>
    <table class="kv" data-cdetail="${c.id}"><tbody>${[
      ['Nome', 'name', esc(c.name)], ['NIF', 'vat', esc(c.vat)], ['Desconto direto', 'discount', c.discount ? c.discount + ' %' : ''],
      ['Morada', 'address', esc(c.address)], ['Código postal', 'zip', esc(c.zip || '')], ['Localidade', 'city', esc(c.city || '')],
      ['Pessoa de contacto', 'contact', esc(c.contact)], ['Email', 'email', esc(c.email)], ['Telefone', 'phone', esc(c.phone)], ['Notas', 'notes', esc(c.notes || '')]]
      .map(([label, k, view]) => `<tr><th>${label}</th><td>${S.cEdit ? ({
        discount: `<input data-c="discount" class="num" type="number" min="0" max="100" step="1" value="${c.discount || 0}"> %`,
        notes: `<textarea data-c="notes" rows="4" maxlength="1000">${esc(c.notes || '')}</textarea>`,
        email: `<input data-c="email" type="email" value="${esc(c.email)}" maxlength="200">`
      }[k] || `<input data-c="${k}" value="${view}" maxlength="200">`) : (view || '<span class="note">—</span>')}</td></tr>`).join('')}</tbody></table></div>
  ${clientPortalBlock(c)}
  <div class="card"><h2>Projetos com este cliente</h2>${ps.length ? `<div class="scroll"><table><thead><tr><th>Projeto</th><th>Datas</th><th>Estado</th><th class="n">Total (c/ IVA)</th></tr></thead><tbody>
    ${ps.map(p => `<tr class="click" data-cproj="${p.id}" tabindex="0"><td><b>${esc(p.name)}</b></td><td>${fmt(p.start)} – ${fmt(p.end)}</td><td><span class="pill muted">${esc(p.status)}</span></td><td class="n">${eur(p.totals.total)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há projetos com este cliente. Escolha-o num projeto, no campo "Cliente".</p>'}</div>`;
}
function clientPortalBlock(c) {
  if (S.me.plan === 'essencial' || S.me.plan === 'profissional') return '';
  const url = c.portal_token ? `${location.origin}/p/${S.me.slug}/${c.portal_token}` : '';
  return `<div class="card"><h2>Portal do cliente</h2><p class="note">Uma só ligação onde o cliente vê todos os seus orçamentos, aprova e assina os contratos, sem iniciar sessão. Só aparecem projetos já enviados (não os rascunhos). O pagamento continua por transferência bancária (o IBAN aparece em cada orçamento).</p>
    ${url ? `<div class="row"><input readonly value="${esc(url)}" aria-label="Ligação do portal do cliente" style="flex:1"><button class="btn ghost small" data-act="copyPortal" data-url="${esc(url)}">Copiar</button><a class="btn ghost small" href="${esc(url)}" target="_blank" rel="noopener">Abrir</a><button class="btn ghost small danger" data-act="cPortal" data-on="0">Revogar</button></div>
      <div class="grid2" style="margin-top:10px"><label>Email<input id="cp-email" type="email" value="${esc(S.cpEmail ?? c.email ?? '')}" maxlength="200"></label><label>Telemóvel / WhatsApp<input id="cp-phone" type="tel" value="${esc(S.cpPhone ?? c.phone ?? '')}" maxlength="40" placeholder="912 345 678"></label></div>
      <div class="row" style="margin-top:8px"><button class="btn small" data-act="cPortalMail" ${S.mail.configured ? '' : 'disabled title="O envio de email não está configurado no servidor"'}>Enviar por email</button><button class="btn ghost small" data-act="cPortalWa">Enviar por WhatsApp</button></div>` : '<button class="btn" data-act="cPortal" data-on="1">Criar portal do cliente</button>'}</div>`;
}
function viewClients() {
  const sel = S.cSel && S.clients.find(c => c.id === S.cSel); if (sel) return viewClientDetail(sel);
  const F = S.cForm, q = S.cSearch.toLowerCase();
  const list = S.clients.filter(c => (!S.cKind || c.kind === S.cKind)).filter(c => [c.name, c.vat, c.contact, c.email, c.phone, c.address].join(' ').toLowerCase().includes(q));
  return `<div class="head"><div><h1>Clientes</h1><p>Morada, NIF e contactos. Escolha o cliente em cada projeto: os dados saem no orçamento.</p></div><div class="row">${S.me.role === 'admin' ? '<button class="btn ghost" data-act="goImport" data-kind="clientes">Importar de Excel/CSV</button>' : ''}<button class="btn" data-cact="new">Novo cliente</button></div></div>
  <div class="card"><div class="tools"><input type="search" id="c-search" placeholder="Pesquisar por nome, NIF, contacto ou email" value="${esc(S.cSearch)}" aria-label="Pesquisar cliente"></div>
  <div class="scroll"><table><thead><tr><th>Cliente</th><th>NIF</th><th>Contacto</th><th>Email</th><th>Telefone</th><th class="n">Desconto</th><th class="n">Projetos</th></tr></thead><tbody>
  ${list.map(c => `<tr class="click" data-cshow="${c.id}" tabindex="0"><td><b>${esc(c.name)}</b><br><span class="note">${esc([c.zip, c.city].filter(Boolean).join(' '))}</span></td>
    <td>${esc(c.vat) || '—'}</td><td>${esc(c.contact) || '—'}</td><td>${esc(c.email) || '—'}</td><td>${esc(c.phone) || '—'}</td>
    <td class="n">${c.discount ? c.discount + ' %' : '—'}</td><td class="n">${c.projects}</td></tr>`).join('') || '<tr><td colspan="7">Nenhum cliente.</td></tr>'}</tbody></table></div>
  ${S.cNew ? `<div class="card" style="margin-top:16px;background:var(--bg)"><h2>Novo cliente</h2><div class="grid2">
    <label>Nome<input id="c-name" value="${esc(F.name)}" maxlength="200"></label><label>NIF<input id="c-vat" value="${esc(F.vat)}" maxlength="30"></label>
    <label class="span2">Morada<input id="c-address" value="${esc(F.address)}" maxlength="200"></label>
    <label>Código postal<input id="c-zip" value="${esc(F.zip)}" maxlength="20" placeholder="0000-000"></label><label>Localidade<input id="c-city" value="${esc(F.city)}" maxlength="100"></label>
    <label>Desconto direto (%)<input id="c-discount" type="number" min="0" max="100" step="1" value="${esc(F.discount)}" placeholder="0"></label><span></span>
    <label>Pessoa de contacto<input id="c-contact" value="${esc(F.contact)}" maxlength="200"></label><label>Telefone<input id="c-phone" value="${esc(F.phone)}" maxlength="40"></label>
    <label class="span2">Email<input id="c-email" type="email" value="${esc(F.email)}" maxlength="200"></label>
    <label class="span2">Notas<textarea id="c-notes" rows="2" maxlength="1000">${esc(F.notes)}</textarea></label></div>
    <div class="row"><button class="btn" data-act="addClient">Adicionar cliente</button><button class="btn ghost" data-cact="newcancel">Cancelar</button></div></div>` : ''}</div>`;
}

function viewSupplierDetail(w, admin) {
  const ps = S.projects.filter(p => p.sub_company_id === w.id || (p.lines || []).some(l => l.warehouse_id === w.id));
  const stock = S.items.filter(i => i.ext_stock && i.ext_stock[w.id]);
  const row = (label, view, editor) => `<tr><th>${label}</th><td>${S.sEdit && admin ? editor : (view || '<span class="note">—</span>')}</td></tr>`;
  const inp = (k, v, type = 'text') => `<input data-s="${k}" type="${type}" value="${esc(v || '')}" maxlength="${k === 'address' ? 500 : 200}">`;
  return `<div class="head"><div><p><button class="btn ghost small" data-sact="back">← Fornecedores</button></p><h1>${esc(w.name)}</h1></div>${admin ? `<button class="btn ghost danger" data-sact="del" data-id="${w.id}">Apagar fornecedor</button>` : ''}</div>
  <div class="tiles"><div class="tile"><b>${ps.length}</b><span>Projetos</span></div><div class="tile"><b>${stock.length}</b><span>Artigos em stock no fornecedor</span></div></div>
  <div class="card"><div class="row" style="justify-content:space-between"><h2>Ficha do fornecedor</h2>${admin ? (S.sEdit ? '<div class="row"><button class="btn" data-sact="save">Guardar</button><button class="btn ghost" data-sact="cancel">Cancelar</button></div>' : '<button class="btn" data-sact="edit">Editar</button>') : ''}</div>
    <table class="kv" data-sdetail="${w.id}"><tbody>
    ${row('Nome', esc(w.name), inp('name', w.name))}${row('NIF', esc(w.vat), inp('vat', w.vat))}${row('Morada', esc(w.address), inp('address', w.address))}
    ${row('Pessoa de contacto', esc(w.contact), inp('contact', w.contact))}${row('Email', esc(w.email), inp('email', w.email, 'email'))}${row('Telefone', esc(w.phone), inp('phone', w.phone))}
    ${row('Notas', esc(w.notes), `<textarea data-s="notes" rows="4" maxlength="1000">${esc(w.notes || '')}</textarea>`)}</tbody></table></div>
  <div class="card"><h2>Projetos com este fornecedor</h2>${ps.length ? `<div class="scroll"><table><thead><tr><th>Projeto</th><th>Cliente</th><th>Datas</th><th>Estado</th></tr></thead><tbody>
    ${ps.map(p => `<tr class="click" data-sproj="${p.id}" tabindex="0"><td><b>${esc(p.name)}</b></td><td>${esc(p.client)}</td><td>${fmt(p.start)} – ${fmt(p.end)}</td><td><span class="pill muted">${esc(p.status)}</span></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há projetos com este fornecedor.</p>'}</div>
  <div class="card"><h2>Material disponível neste fornecedor</h2>${stock.length ? `<div class="scroll"><table><thead><tr><th>Artigo</th><th class="n">Quantidade</th></tr></thead><tbody>${stock.map(i => `<tr><td>${esc(i.name)}</td><td class="n">${i.ext_stock[w.id].qty}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sem artigos registados. Em Inventário, indique o material que este fornecedor tem para subaluguer.</p>'}</div>`;
}
function viewSuppliers() {
  const admin = S.me.role === 'admin', q = (S.sSearch || '').toLowerCase(), F = S.sForm;
  const sel = S.sSel && extWh().find(w => w.id === S.sSel); if (sel) return viewSupplierDetail(sel, admin);
  const list = extWh().filter(w => [w.name, w.vat, w.contact, w.email, w.phone].join(' ').toLowerCase().includes(q));
  const nproj = w => S.projects.filter(p => p.sub_company_id === w.id || (p.lines || []).some(l => l.warehouse_id === w.id)).length;
  return `<div class="head"><div><h1>Fornecedores</h1><p>Empresas a quem subalugamos material ou subcontratamos serviços.</p></div>${admin ? '<button class="btn" data-sact="new">Novo fornecedor</button>' : ''}</div>
  <div class="card"><div class="tools"><input type="search" id="s-search" placeholder="Pesquisar por nome, NIF, contacto ou email" value="${esc(S.sSearch || '')}" aria-label="Pesquisar fornecedor"></div>
  <div class="scroll"><table><thead><tr><th>Fornecedor</th><th>NIF</th><th>Contacto</th><th>Email</th><th>Telefone</th><th class="n">Projetos</th></tr></thead><tbody>
  ${list.map(w => `<tr class="click" data-sshow="${w.id}" tabindex="0"><td><b>${esc(w.name)}</b><br><span class="note">${esc(w.address)}</span></td><td>${esc(w.vat) || '—'}</td><td>${esc(w.contact) || '—'}</td><td>${esc(w.email) || '—'}</td><td>${esc(w.phone) || '—'}</td><td class="n">${nproj(w)}</td></tr>`).join('') || '<tr><td colspan="6">Nenhum fornecedor.</td></tr>'}</tbody></table></div>
  ${admin && S.sNew ? `<div class="card" style="margin-top:16px;background:var(--bg)"><h2>Novo fornecedor</h2><div class="grid2">
    <label>Nome<input id="s-name" value="${esc(F.name)}" maxlength="80"></label><label>NIF<input id="s-vat" value="${esc(F.vat)}" maxlength="30"></label>
    <label class="span2">Morada<input id="s-address" value="${esc(F.address)}" maxlength="500"></label>
    <label>Pessoa de contacto<input id="s-contact" value="${esc(F.contact)}" maxlength="200"></label><label>Telefone<input id="s-phone" value="${esc(F.phone)}" maxlength="40"></label>
    <label class="span2">Email<input id="s-email" type="email" value="${esc(F.email)}" maxlength="200"></label></div>
    <div class="row"><button class="btn" data-sact="add">Adicionar fornecedor</button><button class="btn ghost" data-sact="newcancel">Cancelar</button></div></div>` : ''}</div>`;
}

function viewArtistDetail(a, admin) {
  const ps = S.projects.filter(p => (p.artists || []).some(x => x.artist_id === a.id)), live = ps.filter(p => p.status !== 'Cancelado');
  const row = (label, view, editor) => `<tr><th>${label}</th><td>${S.aEdit && admin ? editor : (view || '<span class="note">—</span>')}</td></tr>`;
  const inp = (k, v, type = 'text') => `<input data-a="${k}" type="${type}" value="${esc(v || '')}" maxlength="200">`;
  return `<div class="head"><div><p><button class="btn ghost small" data-aact="back">← Artistas</button></p><h1>${esc(a.name)}</h1></div>${admin ? `<button class="btn ghost danger" data-delartist="${a.id}">Apagar artista</button>` : ''}</div>
  <div class="tiles"><div class="tile"><b>${ps.length}</b><span>Projetos</span></div><div class="tile"><b>${eur(a.fee_cents)}</b><span>Valor ao cliente</span></div><div class="tile"><b>${eur(a.commission_cents)}</b><span>Comissão da empresa</span></div><div class="tile"><b>${eur(a.net_cents)}</b><span>Líquido do artista</span></div></div>
  <div class="card"><div class="row" style="gap:14px;align-items:center;margin-bottom:10px">${a.has_image ? `<img src="/api/artists/${a.id}/image?v=${S.aiv || 0}" alt="Foto de ${esc(a.name)}" style="width:96px;height:96px;object-fit:cover;border-radius:12px">` : '<span class="pos-ph" style="width:96px;height:96px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:28px;background:var(--surface2)">' + esc(a.name.trim().slice(0, 2).toUpperCase()) + '</span>'}${admin ? `<button class="btn ghost" data-act="artPhoto" data-id="${a.id}">${a.has_image ? 'Mudar foto' : 'Adicionar foto'}</button>` : ''}</div><div class="row" style="justify-content:space-between"><h2>Ficha do artista</h2>${admin ? (S.aEdit ? '<div class="row"><button class="btn" data-aact="save">Guardar</button><button class="btn ghost" data-aact="cancel">Cancelar</button></div>' : '<button class="btn" data-aact="edit">Editar</button>') : ''}</div>
    <table class="kv" data-adetail="${a.id}"><tbody>
    ${row('Nome', esc(a.name), inp('name', a.name))}${row('Género', esc(a.genre), inp('genre', a.genre))}${row('Contacto (agência ou manager)', esc(a.contact), inp('contact', a.contact))}
    ${row('Email', esc(a.email), inp('email', a.email, 'email'))}${row('Telefone', esc(a.phone), inp('phone', a.phone))}
    ${row('Valor ao cliente', eur(a.fee_cents), `<input data-a="fee" class="num" type="number" min="0" step="0.01" value="${(a.fee_cents / 100).toFixed(2)}"> €`)}
    ${row('Comissão da empresa', commText(a), `<select data-a="type"><option value="percent" ${a.commission_type === 'percent' ? 'selected' : ''}>Percentagem do valor</option><option value="fixed" ${a.commission_type === 'fixed' ? 'selected' : ''}>Valor fixo (€)</option></select> <input data-a="value" class="num" type="number" min="0" step="0.01" value="${commInput(a)}">`)}
    ${row('Notas', esc(a.notes || ''), `<textarea data-a="notes" rows="4" maxlength="1000">${esc(a.notes || '')}</textarea>`)}</tbody></table></div>
  ${artistFiles(a, admin)}
  <div class="card"><h2>Projetos com este artista</h2>${ps.length ? `<div class="scroll"><table><thead><tr><th>Projeto</th><th>Cliente</th><th>Datas</th><th>Estado</th><th class="n">Valor do artista</th></tr></thead><tbody>
    ${ps.map(p => `<tr class="click" data-aproj="${p.id}" tabindex="0"><td><b>${esc(p.name)}</b></td><td>${esc(p.client)}</td><td>${fmt(p.start)} – ${fmt(p.end)}</td><td><span class="pill muted">${esc(p.status)}</span></td><td class="n">${eur(p.artists.find(x => x.artist_id === a.id).fee_cents)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há projetos com este artista. Adicione-o num projeto, na secção de artistas.</p>'}</div>`;
}
function viewArtists() {
  const admin = S.me.role === 'admin', F = S.aForm, q = S.aSearch.toLowerCase();
  const sel = S.aSel && S.artists.find(a => a.id === S.aSel); if (sel) return viewArtistDetail(sel, admin);
  const list = S.artists.filter(a => (a.name + ' ' + a.genre).toLowerCase().includes(q));
  const sum = k => list.reduce((s, a) => s + a[k], 0);
  const nproj = a => S.projects.filter(p => (p.artists || []).some(x => x.artist_id === a.id)).length;
  return `<div class="head"><div><h1>Artistas</h1><p>Artistas nacionais, valor para o cliente e comissão para a empresa.</p></div>${admin ? '<button class="btn" data-aact="new">Novo artista</button>' : ''}</div>
  <div class="tiles"><div class="tile"><b>${list.length}</b><span>Artistas</span></div>
    <div class="tile"><b>${eur(sum('fee_cents'))}</b><span>Soma dos valores ao cliente</span></div>
    <div class="tile"><b>${eur(sum('commission_cents'))}</b><span>Comissões se todos atuarem</span></div></div>
  <div class="card"><div class="tools"><input type="search" id="a-search" placeholder="Pesquisar artista ou género" value="${esc(S.aSearch)}" aria-label="Pesquisar artista"></div>
  <div class="scroll"><table><thead><tr><th>Artista</th><th>Contacto</th><th>Email</th><th>Telefone</th><th class="n">Valor ao cliente</th><th class="n">Comissão</th><th class="n">Líquido artista</th><th class="n">Projetos</th></tr></thead><tbody>
  ${list.map(a => `<tr class="click" data-ashow="${a.id}" tabindex="0"><td>${a.has_image ? `<img src="/api/artists/${a.id}/image?v=${S.aiv || 0}" alt="" loading="lazy" style="width:36px;height:36px;object-fit:cover;border-radius:8px;float:left;margin-right:10px">` : ''}<b>${esc(a.name)}</b><br><span class="note">${esc(a.genre)}</span></td><td>${esc(a.contact) || '—'}</td><td>${esc(a.email) || '—'}</td><td>${esc(a.phone) || '—'}</td>
    <td class="n">${eur(a.fee_cents)}</td><td class="n">${commText(a)}<br><span class="note">${eur(a.commission_cents)}</span></td><td class="n">${eur(a.net_cents)}</td><td class="n">${nproj(a)}</td></tr>`).join('') || '<tr><td colspan="8">Nenhum artista.</td></tr>'}</tbody></table></div>
  ${admin && S.aNew ? `<div class="card" style="margin-top:16px;background:var(--bg)"><h2>Novo artista</h2><div class="grid2">
    <label>Nome<input id="a-name" value="${esc(F.name)}"></label><label>Género<input id="a-genre" value="${esc(F.genre)}"></label>
    <label>Contacto (agência ou manager)<input id="a-contact" value="${esc(F.contact)}"></label><label>Email<input id="a-email" type="email" value="${esc(F.email)}"></label>
    <label>Telefone<input id="a-phone" value="${esc(F.phone)}"></label><label>Valor ao cliente (€)<input id="a-fee" type="number" min="0" step="0.01" value="${esc(F.fee)}"></label>
    <label>Tipo de comissão<select id="a-type"><option value="percent" ${F.type === 'percent' ? 'selected' : ''}>Percentagem do valor</option><option value="fixed" ${F.type === 'fixed' ? 'selected' : ''}>Valor fixo (€)</option></select></label>
    <label>Comissão (${F.type === 'percent' ? '%' : '€'})<input id="a-value" type="number" min="0" step="0.01" value="${esc(F.value)}"></label></div>
    <div class="row"><button class="btn" data-act="addArtist">Adicionar artista</button><button class="btn ghost" data-aact="newcancel">Cancelar</button></div></div>` : ''}</div>`;
}

function crewOptions(p) {
  const all = S.employees.filter(e => !p.crew.some(c => c.employee_id === e.id));
  const free = S.crewAll ? all : all.filter(e => !empClashes(e.id, p).length);
  const opt = e => { const cl = empClashes(e.id, p); return `<option value="${e.id}">${esc(e.name)}${e.role ? ' (' + esc(e.role) + ')' : ''}${cl.length ? (cl.some(x => x.kind === 'ausencia') ? ' ⚠ ausente' : ' ⚠ ocupado') : ''}</option>`; };
  const groups = S.empCats.map(c => [c.name, free.filter(e => e.category_id === c.id)]).filter(([, l]) => l.length);
  const none = free.filter(e => !S.empCats.some(c => c.id === e.category_id));
  return groups.map(([n, l]) => `<optgroup label="${esc(n)}">${l.map(opt).join('')}</optgroup>`).join('') + (groups.length && none.length ? `<optgroup label="Sem categoria">${none.map(opt).join('')}</optgroup>` : none.map(opt).join(''));
}
const catSelect = (cur, attr) => `<select ${attr} aria-label="Categoria"><option value="">Sem categoria</option>${S.empCats.map(c => `<option value="${c.id}" ${String(cur ?? '') === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`;

S.photoV = 0;
const empAvatar = (e, size = 36) => e.has_photo ? `<img src="/api/employees/${e.id}/photo?v=${S.photoV}" alt="" width="${size}" height="${size}" style="border-radius:50%;object-fit:cover;flex:none">` : `<span aria-hidden="true" style="width:${size}px;height:${size}px;border-radius:50%;background:var(--line,#334);display:inline-grid;place-items:center;font-weight:600;flex:none">${esc((e.name || '?').trim().charAt(0).toUpperCase())}</span>`;
/* Ficha para imprimir: foto, dados e credenciais de acesso */
function printEmployee(e) {
  let sh = document.getElementById('printsheet'); if (!sh) { sh = document.createElement('div'); sh.id = 'printsheet'; document.body.appendChild(sh); }
  const cat = S.empCats.find(c => c.id === e.category_id)?.name;
  sh.innerHTML = `<div class="ps"><div class="ps-h"><div><div class="ps-co">${esc(S.me.company || 'Rentcase')}</div><h1>${esc(e.name)}</h1><div>${esc([...new Set([cat, e.role].filter(Boolean))].join(' · '))}</div></div>${e.has_photo ? `<img src="/api/employees/${e.id}/photo?v=${S.photoV}" alt="" class="ps-ph">` : ''}</div>
    <table><tr><th>Telefone</th><td>${esc(e.phone) || '—'}</td></tr><tr><th>Email</th><td>${esc(e.email) || '—'}</td></tr></table>
    ${e.access_email ? `<h2>Acesso à aplicação</h2><table><tr><th>Endereço</th><td>${esc(location.origin)}</td></tr><tr><th>Email</th><td>${esc(e.access_email)}</td></tr><tr><th>Palavra-passe</th><td><b>${esc(e.access_pw) || '(pedir nova ao administrador)'}</b></td></tr></table><p class="ps-n">Guarde estes dados em segurança e não os partilhe.</p>` : ''}</div>`;
  const img = sh.querySelector('img'); const go = () => setTimeout(() => window.print(), 50);
  if (img && !img.complete) { img.onload = img.onerror = go; } else go();
}
/* Foto redimensionada (quadrada, 400 px, JPG) */
function photoData(file) {
  return new Promise((res, rej) => {
    if (!/^image\//.test(file.type)) return rej(new Error('Use uma foto JPG ou PNG.'));
    const fr = new FileReader(); fr.onerror = () => rej(new Error('Não foi possível ler a foto.'));
    fr.onload = () => { const im = new Image(); im.onerror = () => rej(new Error('Imagem inválida.'));
      im.onload = () => { const s = Math.min(im.width, im.height), c = document.createElement('canvas'); c.width = c.height = 400; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 400); g.drawImage(im, (im.width - s) / 2, (im.height - s) / 2, s, s, 0, 0, 400, 400); res(c.toDataURL('image/jpeg', .85)); };
      im.src = fr.result; };
    fr.readAsDataURL(file);
  });
}
document.addEventListener('change', async ev => {
  if (ev.target.id !== 'emp-photo' || !ev.target.files[0]) return;
  const id = ev.target.dataset.eid, f = ev.target.files[0];
  act(async () => { await api('PUT', `/api/employees/${id}/photo`, { data: await photoData(f) }); S.photoV++; toast('Foto guardada.'); });
});
function empReceipts(e) {
  const rs = (S.receipts || []).filter(r => r.employee_id === e.id), pend = rs.filter(r => r.status === 'enviado'), paid = rs.filter(r => r.status === 'pago');
  const rows = rs.map(r => `<tr><td><b>${esc(r.project)}</b><br><span class="note">${dmy(r.created_at)}</span></td><td class="n">${r.days}</td><td class="n">${eur(r.due_cents)}</td>
    <td class="n">${eur(r.declared_cents)}${r.declared_cents !== r.due_cents ? '<br><span class="pill warn">difere</span>' : ''}</td>
    <td><a href="/api/receipts/${r.id}/file" target="_blank" rel="noopener">Ver recibo</a></td>
    <td>${xPill(r.status)}${r.status === 'pago' ? `<br><span class="note">${dmy(r.paid_at)}</span>` : ''}${r.note ? `<br><span class="note">${esc(r.note)}</span>` : ''}</td>
    <td><div class="row">${r.status === 'enviado' ? `<button class="btn small" data-xact="rpay" data-id="${r.id}">Marcar como pago</button><button class="btn ghost small danger" data-xact="rno" data-id="${r.id}">Recusar</button>` : `<button class="btn ghost small" data-xact="rreopen" data-id="${r.id}">Reabrir</button>`}</div></td></tr>`).join('');
  return `<div class="card"><h2>Recibos</h2><p class="note">Recibos que ${esc(e.name)} enviou para receber os dias de trabalho nos projetos. ${pend.length} por pagar (${eur(pend.reduce((s, r) => s + r.declared_cents, 0))}) · ${paid.length} pagos (${eur(paid.reduce((s, r) => s + r.declared_cents, 0))}).</p>
    ${rs.length ? `<div class="scroll"><table><thead><tr><th>Projeto</th><th class="n">Dias</th><th class="n">Acordado</th><th class="n">Recibo</th><th>Ficheiro</th><th>Estado</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="note">Ainda não enviou recibos.</p>'}</div>`;
}
function viewEmployeeDetail(e, admin) {
  const ps = S.projects.filter(p => (p.crew || []).some(c => c.employee_id === e.id)), cat = S.empCats.find(c => c.id === e.category_id);
  const row = (label, view, editor) => `<tr><th>${label}</th><td>${S.eEdit && admin ? editor : (view || '<span class="note">—</span>')}</td></tr>`;
  const inp = (k, v, type = 'text') => `<input data-e="${k}" type="${type}" value="${esc(v || '')}" maxlength="200">`;
  const money = k => `<input data-e="${k}" class="num" type="number" min="0" step="0.01" value="${(e[k + '_day_cents'] / 100).toFixed(2)}"> €`;
  return `<div class="head"><div><p><button class="btn ghost small" data-eact="back">← Colaboradores</button></p><h1>${esc(e.name)}</h1></div>${admin ? `<button class="btn ghost danger" data-delemp="${e.id}">Apagar colaborador</button>` : ''}</div>
  <div class="tiles"><div class="tile"><b>${ps.length}</b><span>Projetos</span></div><div class="tile"><b>${eur(e.cost_day_cents)}</b><span>Pago por dia</span></div><div class="tile"><b>${eur(e.rate_day_cents)}</b><span>Cobrado por dia</span></div><div class="tile"><b>${eur(e.rate_day_cents - e.cost_day_cents)}</b><span>Margem por dia</span></div></div>
  <div class="card"><div class="row">${empAvatar(e, 96)}<div><h2 style="margin:0">Foto</h2>${admin ? `<div class="row" style="margin-top:8px"><label class="btn ghost small" style="cursor:pointer">${e.has_photo ? 'Trocar foto' : 'Carregar foto'}<input id="emp-photo" type="file" accept="image/*" hidden data-eid="${e.id}"></label>${e.has_photo ? `<button class="btn ghost small danger" data-eact="rmphoto">Remover</button>` : ''}</div>` : ''}</div></div></div>
  <div class="card"><div class="row" style="justify-content:space-between"><h2>Ficha do colaborador</h2>${admin ? (S.eEdit ? '<div class="row"><button class="btn" data-eact="save">Guardar</button><button class="btn ghost" data-eact="cancel">Cancelar</button></div>' : '<button class="btn" data-eact="edit">Editar</button>') : ''}</div>
    <table class="kv" data-edetail="${e.id}"><tbody>
    ${row('Nome', esc(e.name), inp('name', e.name))}${row('Categoria', esc(cat?.name), catSelect(e.category_id, 'data-e="cat"'))}${row('Função (aparece no orçamento)', esc(e.role), inp('role', e.role))}
    ${row('Telefone', esc(e.phone), inp('phone', e.phone))}${row('Email', esc(e.email), inp('email', e.email, 'email'))}
    ${admin ? row('Tipo de pagamento', e.contract === 'contrato' ? 'Contrato de trabalho' : 'Recibo verde / prestação de serviços', `<select data-e="contract"><option value="recibo" ${e.contract !== 'contrato' ? 'selected' : ''}>Recibo verde / prestação de serviços</option><option value="contrato" ${e.contract === 'contrato' ? 'selected' : ''}>Contrato de trabalho (salário fixo)</option></select>`) : ''}
    ${admin && e.contract === 'contrato' ? row('Salário mensal bruto', eur(e.salary_cents), `<input data-e="salary" class="num" type="number" min="0" step="0.01" value="${(e.salary_cents / 100).toFixed(2)}"> €`) + row('Encargos da empresa (%)', `${(e.charges_bp / 100).toLocaleString('pt-PT')} %`, `<input data-e="charges" class="num" type="number" min="0" max="100" step="0.01" value="${e.charges_bp / 100}"> %`) + row('Dias úteis por mês', e.work_days, `<input data-e="wd" class="num" type="number" min="1" max="31" step="1" value="${e.work_days}">`) + `<tr><th>Custo mensal total</th><td><b>${eur(Math.round(e.salary_cents * (1 + e.charges_bp / 10000)))}</b> <span class="note">= salário + encargos; dividido por ${e.work_days} dias dá ${eur(e.cost_day_cents)} por dia, usado nos projetos.</span></td></tr>` : ''}
    ${admin ? (e.contract === 'contrato' ? '' : row('Valor pago por dia', eur(e.cost_day_cents), money('cost'))) + row('Valor cobrado ao cliente por dia', eur(e.rate_day_cents), money('rate')) : ''}</tbody></table></div>
  ${admin ? bonusCard(e) : ''}
  ${admin ? `<div class="card"><h2>Acesso à app</h2>${e.access_email ? `<p>Tem acesso com o email <b>${esc(e.access_email)}</b> (perfil colaborador: vê os projetos em que está, material, despesas e recibos).</p>
    ${e.access_pw ? `<div class="ok"><b>Credenciais</b><br>Endereço: ${esc(location.origin)}<br>Email: ${esc(e.access_email)}<br>Palavra-passe: <code>${esc(e.access_pw)}</code></div>` : '<p class="note">A palavra-passe não está guardada. Use "Repor palavra-passe" para gerar uma nova.</p>'}
    <div class="row" style="margin-top:10px"><button class="btn" data-eact="printsheet">Imprimir ficha com credenciais</button><button class="btn ghost" data-eact="reset">Repor palavra-passe</button><button class="btn ghost danger" data-eact="revoke">Retirar acesso</button></div>`
    : `<p class="note">Cria um acesso para este colaborador entrar na app, com perfil de colaborador (sem valores nem preços).</p><div class="row"><input id="acc-email" type="email" value="${esc(e.email)}" placeholder="Email de acesso" aria-label="Email de acesso"><button class="btn" data-eact="access">Criar acesso</button></div>`}
    <p class="note">A palavra-passe fica guardada na ficha (visível só a administradores) para poder ser impressa; é apagada ao retirar o acesso ou substituída ao repor.</p></div>` : ''}
  ${admin ? empReceipts(e) : ''}
  ${admin ? absenceCard(e) : ''}
  <div class="card"><h2>Projetos com este colaborador</h2>${ps.length ? `<div class="scroll"><table><thead><tr><th>Projeto</th><th>Cliente</th><th>Datas</th><th>Estado</th></tr></thead><tbody>
    ${ps.map(p => `<tr class="click" data-eproj="${p.id}" tabindex="0"><td><b>${esc(p.name)}</b></td><td>${esc(p.client)}</td><td>${fmt(p.start)} – ${fmt(p.end)}</td><td><span class="pill muted">${esc(p.status)}</span></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não está em nenhum projeto.</p>'}</div>`;
}
function viewEmployees() {
  const admin = S.me.role === 'admin', F = S.eForm, q = S.eSearch.toLowerCase();
  const sel = S.eSel && S.employees.find(e => e.id === S.eSel); if (sel) return viewEmployeeDetail(sel, admin);
  const list = S.employees.filter(e => (!S.eCat || (S.eCat === '0' ? !e.category_id : String(e.category_id) === S.eCat))).filter(e => (e.name + ' ' + e.role + ' ' + (S.empCats.find(c => c.id === e.category_id)?.name || '')).toLowerCase().includes(q));
  const avg = list.length ? Math.round(list.reduce((s, e) => s + (e.rate_day_cents - e.cost_day_cents), 0) / list.length) : 0;
  const nproj = e => S.projects.filter(p => (p.crew || []).some(c => c.employee_id === e.id)).length;
  return `<div class="head"><div><h1>Colaboradores</h1><p>Valor pago pela empresa e valor cobrado ao cliente, por dia.</p></div>${admin ? '<div class="row"><button class="btn ghost" data-eact="cats">Categorias</button><button class="btn" data-eact="new">Novo colaborador</button></div>' : ''}</div>
  <div class="tiles"><div class="tile"><b>${list.length}</b><span>Colaboradores</span></div><div class="tile"><b>${eur(avg)}</b><span>Margem média por dia</span></div></div>
  <div class="card"><div class="tools"><input type="search" id="e-search" placeholder="Pesquisar nome, função ou categoria" value="${esc(S.eSearch)}" aria-label="Pesquisar colaborador">
    <select id="e-catf" aria-label="Filtrar por categoria"><option value="">Todas as categorias</option>${S.empCats.map(c => `<option value="${c.id}" ${S.eCat === String(c.id) ? 'selected' : ''}>${esc(c.name)} (${c.employees})</option>`).join('')}<option value="0" ${S.eCat === '0' ? 'selected' : ''}>Sem categoria</option></select></div>
  <div class="scroll"><table><thead><tr><th>Colaborador</th><th>Categoria</th><th>Telefone</th><th>Email</th>${admin ? '<th class="n">Pago/dia</th><th class="n">Cobrado/dia</th><th class="n">Margem/dia</th>' : ''}<th class="n">Projetos</th></tr></thead><tbody>
  ${list.map(e => `<tr class="click" data-eshow="${e.id}" tabindex="0"><td><div class="row" style="flex-wrap:nowrap">${empAvatar(e)}<div><b>${esc(e.name)}</b>${e.contract === 'contrato' ? ' <span class="pill muted">Contrato</span>' : ''}<br><span class="note">${esc(e.role)}</span></div></div></td><td>${esc(S.empCats.find(c => c.id === e.category_id)?.name) || '—'}</td><td>${esc(e.phone) || '—'}</td><td>${esc(e.email) || '—'}</td>
    ${admin ? `<td class="n">${eur(e.cost_day_cents)}</td><td class="n">${eur(e.rate_day_cents)}</td><td class="n">${eur(e.rate_day_cents - e.cost_day_cents)}</td>` : ''}<td class="n">${nproj(e)}</td></tr>`).join('') || `<tr><td colspan="${admin ? 8 : 5}">Nenhum colaborador.</td></tr>`}</tbody></table></div>
  ${admin && S.eCats ? `<div class="card" style="margin-top:16px"><h2>Categorias</h2><p class="note">Agrupe a equipa por tipo de trabalho (técnico de som, luz, vídeo, motorista, produção…). A categoria aparece ao escolher a equipa de um projeto.</p>
    <div class="scroll"><table><thead><tr><th>Categoria</th><th class="n">Colaboradores</th><th>Pagamos por dia (€)</th><th>Cobramos por dia (€)</th><th></th></tr></thead><tbody>
    ${S.empCats.map(c => `<tr data-ecat="${c.id}"><td><input data-ec="name" value="${esc(c.name)}" size="18" maxlength="60" aria-label="Nome da categoria"></td><td class="n">${c.employees}</td>
      <td><input data-ec="cost" class="num" type="number" min="0" step="0.01" value="${(c.cost_day_cents / 100).toFixed(2)}" aria-label="Valor pago por dia"></td><td><input data-ec="rate" class="num" type="number" min="0" step="0.01" value="${(c.rate_day_cents / 100).toFixed(2)}" aria-label="Valor cobrado por dia"></td>
      <td><button class="btn ghost small danger" data-delecat="${c.id}" aria-label="Apagar ${esc(c.name)}">×</button></td></tr>`).join('') || '<tr><td colspan="5" class="note">Ainda não há categorias.</td></tr>'}</tbody></table></div>
    <p class="note">Os valores da categoria aplicam-se a todos os colaboradores dela (exceto o custo dos que têm contrato de trabalho) e servem de valor por omissão para os novos. Pode sempre ajustar um colaborador à parte na sua ficha.</p>
    <div class="row" style="margin-top:12px"><input id="ec-new" placeholder="Nova categoria" maxlength="60" aria-label="Nova categoria"><button class="btn" data-act="addECat">Adicionar categoria</button></div></div>` : ''}
  ${admin && S.eNew ? `<div class="card" style="margin-top:16px;background:var(--bg)"><h2>Novo colaborador</h2><div class="grid2">
    <label class="span2">Categoria${catSelect(F.category_id, 'id="e-cat"')}</label>
    <label>Nome<input id="e-name" value="${esc(F.name)}"></label><label>Função (aparece no orçamento)<input id="e-role" value="${esc(F.role)}"></label>
    <label>Telefone<input id="e-phone" value="${esc(F.phone)}"></label><label>Email<input id="e-email" type="email" value="${esc(F.email)}"></label>
    <label>Valor pago por dia (€)<input id="e-cost" type="number" min="0" step="0.01" value="${esc(F.cost)}"></label>
    <label>Valor cobrado ao cliente por dia (€)<input id="e-rate" type="number" min="0" step="0.01" value="${esc(F.rate)}"></label></div>
    <div class="row"><button class="btn" data-act="addEmployee">Adicionar colaborador</button><button class="btn ghost" data-eact="newcancel">Cancelar</button></div></div>` : ''}
  ${admin ? '' : '<p class="note">Só os administradores podem editar colaboradores e valores.</p>'}</div>`;
}

function integrationsCard() {
  if (S.me.plan === 'essencial' || S.me.plan === 'profissional' || !S.wh) return '';
  const W = S.wh, K = S.apk || {}, base = location.origin;
  return `<div class="card" style="margin-top:16px"><h2>Integrações: chave de API e webhooks</h2>
    <p class="note">Para ligar a Rentcase a outros programas (Zapier, Make, folhas de cálculo, o seu programa de faturação). A API é só de leitura; os webhooks avisam um endereço seu quando algo acontece.</p>
    <h3>Chave de API</h3>
    ${S.newKey ? `<div class="ok"><b>Copie já a chave: não volta a ser mostrada.</b><br><input readonly value="${esc(S.newKey)}" style="width:100%"><button class="btn ghost small" data-act="whClose">Já guardei</button></div>` : ''}
    ${K.has_key ? `<p>Chave ativa: <code>${esc(K.hint)}</code></p><div class="row"><button class="btn ghost small" data-act="keyGen">Gerar nova (a atual deixa de funcionar)</button><button class="btn ghost small danger" data-act="keyRevoke">Revogar</button></div>` : '<button class="btn" data-act="keyGen">Gerar chave de API</button>'}
    <p class="note">Use o cabeçalho <code>Authorization: Bearer &lt;chave&gt;</code>. Endereços: <code>${esc(base)}/api/v1/projects</code> (filtros <code>status</code>, <code>from</code>, <code>to</code>), <code>/api/v1/projects/&lt;id&gt;</code>, <code>/api/v1/clients</code>, <code>/api/v1/ping</code>. Limite: 120 pedidos por minuto.</p>
    <h3 style="margin-top:16px">Webhooks</h3>
    ${S.newSecret ? `<div class="ok"><b>Segredo do webhook (copie já, não volta a ser mostrado):</b><br><input readonly value="${esc(S.newSecret)}" style="width:100%"><button class="btn ghost small" data-act="whClose">Já guardei</button></div>` : ''}
    ${W.hooks.length ? `<div class="scroll"><table><thead><tr><th>Endereço</th><th>Eventos</th><th>Último envio</th><th></th></tr></thead><tbody>${W.hooks.map(h => `<tr><td><code>${esc(h.url)}</code>${h.active ? '' : ' <span class="pill muted">pausado</span>'}</td><td>${h.events.map(e => esc(W.events[e] || e)).join(', ')}</td>
      <td>${h.last_at ? esc(h.last_status) + '<br><span class="note">' + new Date(h.last_at).toLocaleString('pt-PT') + '</span>' : '<span class="note">nunca</span>'}</td>
      <td><div class="row"><button class="btn ghost small" data-act="whTest" data-id="${h.id}">Testar</button><button class="btn ghost small" data-act="whToggle" data-id="${h.id}" data-on="${h.active ? 0 : 1}">${h.active ? 'Pausar' : 'Ativar'}</button><button class="btn ghost small" data-act="whRotate" data-id="${h.id}">Novo segredo</button><button class="btn ghost small danger" data-act="whDel" data-id="${h.id}">Apagar</button></div></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há webhooks.</p>'}
    <div class="grid2" style="margin-top:10px"><label class="span2">Endereço (https://…)<input id="wh-url" placeholder="https://hooks.zapier.com/…" autocomplete="off"></label>
    <div class="span2">${Object.entries(W.events).map(([k, v]) => `<label style="display:block"><input type="checkbox" data-whev="${k}" checked> ${esc(v)}</label>`).join('')}</div></div>
    <button class="btn" data-act="whAdd">Adicionar webhook</button>
    <p class="note">Cada envio é um POST JSON com os cabeçalhos <code>X-Rentcase-Event</code> e <code>X-Rentcase-Signature</code> (<code>t=&lt;hora&gt;,v1=&lt;HMAC-SHA256 de "hora.corpo" com o segredo&gt;</code>). Se o seu servidor não responder com 2xx, tentamos de novo passados 30 segundos e 5 minutos.</p></div>`;
}
function invoicingCard() {
  const I = S.inv || { provider: 'moloni', providers: [], invoicexpress: {}, vendus: {} }, cur = I.provider;
  const head = `<div class="card" style="margin-top:16px"><h2>Programa de faturação</h2><p class="note">Escolha o programa que a sua empresa usa. Em cada projeto, o botão de exportar cria o orçamento nesse programa (como rascunho).</p>
    <label>Programa<select id="inv-provider">${I.providers.map(p => `<option value="${p.id}" ${p.id === cur ? 'selected' : ''}>${esc(p.name)}${p.connected ? ' (ligado)' : ''}</option>`).join('')}</select></label></div>`;
  if (cur === 'moloni') return head + moloniCard();
  if (cur === 'invoicexpress') {
    const X = I.invoicexpress || {};
    return head + (X.connected ? `<div class="card" style="margin-top:16px"><h2>Faturação: InvoiceXpress</h2><p class="ok">Ligado ao InvoiceXpress: <b>${esc(X.account)}</b> · IVA ${esc(X.tax || 'IVA23')}.</p>
      <p class="note">O botão "Exportar para o InvoiceXpress" cria um orçamento em rascunho, com o cliente (criado pelo nome e NIF se ainda não existir) e as linhas do projeto.</p><button class="btn ghost danger" data-act="invDisconnect" data-p="invoicexpress">Desligar do InvoiceXpress</button></div>`
      : `<div class="card" style="margin-top:16px"><h2>Faturação: InvoiceXpress</h2><p class="note">No InvoiceXpress, vá a Conta → Integrações → API e copie o <b>nome da conta</b> e a <b>chave de API</b>. A chave fica guardada só nesta empresa.</p>
      <div class="grid2"><label>Nome da conta<input id="ix-account" autocomplete="off" placeholder="minhaempresa"></label><label>Chave de API<input id="ix-key" type="password" autocomplete="off"></label></div><button class="btn" data-act="ixConnect">Ligar ao InvoiceXpress</button></div>`);
  }
  const V = I.vendus || {};
  return head + (V.connected ? `<div class="card" style="margin-top:16px"><h2>Faturação: Vendus</h2><p class="ok">Ligado ao Vendus${V.register_name ? ': caixa <b>' + esc(V.register_name) + '</b>' : ' (caixa ' + esc(V.register) + ')'}.</p>
    <p class="note">O botão "Exportar para o Vendus" cria um orçamento no Vendus com o cliente e as linhas do projeto. Os preços seguem o IVA normal de 23%.</p><button class="btn ghost danger" data-act="invDisconnect" data-p="vendus">Desligar do Vendus</button></div>`
    : `<div class="card" style="margin-top:16px"><h2>Faturação: Vendus</h2><p class="note">No Vendus, vá a Apps → API e copie a <b>chave de API</b>. Se tiver várias caixas, indique o ID da caixa que deve emitir os orçamentos (senão usamos a primeira).</p>
    <div class="grid2"><label>Chave de API<input id="vd-key" type="password" autocomplete="off"></label><label>ID da caixa (opcional)<input id="vd-reg" inputmode="numeric" autocomplete="off"></label></div><button class="btn" data-act="vdConnect">Ligar ao Vendus</button></div>`);
}
function moloniCard() {
  const M = S.mo || {};
  if (M.connected) return `<div class="card" style="margin-top:16px"><h2>Faturação: Moloni</h2>
    <p class="ok">Ligado ao Moloni: <b>${esc(M.company_name)}</b>${M.set_name ? ` · série ${esc(M.set_name)}` : ''}${M.tax_value ? ` · IVA ${M.tax_value}%` : ''}.</p>
    <p class="note">Em cada projeto, o botão "Exportar para o Moloni" cria um orçamento em rascunho no Moloni, com o cliente (criado pelo NIF se ainda não existir) e as linhas do orçamento. A palavra-passe do Moloni não fica guardada; se a ligação expirar, basta voltar a ligar.</p>
    <button class="btn ghost danger" data-act="moDisconnect">Desligar do Moloni</button></div>`;
  const pick = S.moCompanies;
  return `<div class="card" style="margin-top:16px"><h2>Faturação: Moloni</h2>
    <p class="note">Ligue a Rentcase ao Moloni para exportar orçamentos. Em <b>moloni.pt/dev</b> (Moloni → Programadores) obtenha o <b>Developer ID</b> (Client ID) e o <b>Client Secret</b>. O utilizador e a palavra-passe são os do seu acesso ao Moloni e só são usados para esta ligação.</p>
    ${pick ? `<div class="grid2"><label class="span2">Empresa do Moloni<select id="mo-company">${pick.map(c => `<option value="${c.company_id}">${esc(c.name)}</option>`).join('')}</select></label></div>
      <button class="btn" data-act="moPick">Usar esta empresa</button>`
    : `<div class="grid2"><label>Client ID<input id="mo-id" value="${esc(M.client_id || '')}" autocomplete="off"></label>
      <label>Client Secret<input id="mo-secret" type="password" autocomplete="off" placeholder="${M.has_secret ? 'Guardado (deixe vazio para manter)' : ''}"></label>
      <label>Utilizador (email do Moloni)<input id="mo-user" autocomplete="off"></label>
      <label>Palavra-passe do Moloni<input id="mo-pass" type="password" autocomplete="new-password"></label></div>
      <button class="btn" data-act="moConnect">Ligar ao Moloni</button>`}</div>`;
}

const AUD = { projects: 'projeto', items: 'artigo', clients: 'cliente', artists: 'artista', employees: 'colaborador', warehouses: 'fornecedor/armazém', categories: 'categoria', users: 'utilizador', expenses: 'despesa', receipts: 'recibo', faults: 'avaria', purchases: 'compra', finance: 'pagamento de projeto', settings: 'definições', company: 'dados da empresa', files: 'ficheiro', checkout: 'saída de material' };
const auditText = r => { const p = r.path.split('/').filter(Boolean), v = { POST: 'Criou/executou', PUT: 'Alterou', DELETE: 'Apagou', PATCH: 'Alterou' }[r.method] || r.method; return `${v} ${esc(AUD[p[0]] || p[0])}${p[1] && /^\d+$/.test(p[1]) ? ' #' + p[1] : ''}${p[2] ? ` <span class="note">(${esc(p.slice(2).join('/'))})</span>` : ''}`; };
function portalBlock(p) {
  if (S.me.plan === 'essencial' || S.me.plan === 'profissional') return '';
  const url = p.portal_token ? `${location.origin}/c/${S.me.slug}/${p.portal_token}` : '';
  return `<div class="card"><h2>Portal do cliente</h2><p class="note">Ligação para o cliente ver o orçamento, aprovar online e acompanhar o estado do pagamento, sem iniciar sessão.</p>
    ${p.approved_at ? `<div class="ok">✔ Aprovado online por ${esc(p.approved_by)} em ${fmt(p.approved_at.slice(0, 10))}</div>` : ''}
    ${url ? `<div class="row"><input readonly value="${esc(url)}" aria-label="Ligação do portal" style="flex:1"><button class="btn ghost small" data-act="copyPortal" data-url="${esc(url)}">Copiar</button><a class="btn ghost small" href="${esc(url)}" target="_blank" rel="noopener">Abrir</a><button class="btn ghost small danger" data-act="portal" data-on="0">Revogar</button></div>
      <div class="grid2" style="margin-top:10px"><label>Email do cliente<input id="pt-email" type="email" value="${esc(S.ptEmail ?? p.client_info?.email ?? '')}" maxlength="200" placeholder="cliente@empresa.pt"></label>
      <label>Telemóvel / WhatsApp<input id="pt-phone" type="tel" value="${esc(S.ptPhone ?? p.client_info?.phone ?? '')}" maxlength="40" placeholder="912 345 678"></label></div>
      <div class="row" style="margin-top:8px"><button class="btn small" data-act="portalMail" ${S.mail.configured ? '' : 'disabled title="O envio de email não está configurado no servidor"'}>Enviar por email</button><button class="btn ghost small" data-act="portalWa">Enviar por WhatsApp</button></div>
      <p class="note">O email sai do servidor com a ligação. O WhatsApp abre a conversa com a mensagem pronta; basta carregar em enviar.</p>` : '<button class="btn" data-act="portal" data-on="1">Criar ligação do portal</button>'}</div>`;
}
function scheduleBlock(p) {
  const days = []; for (let d = new Date(p.start + 'T00:00:00Z'), e = new Date(p.end + 'T00:00:00Z'); d <= e && days.length < 62; d = new Date(d.getTime() + 864e5)) days.push(d.toISOString().slice(0, 10));
  const F = S.schF || {};
  return `<h2 style="margin:18px 0 8px;font-size:16px">Horários</h2><p class="note">Montagem, ensaio, evento, desmontagem... aparecem na folha de processo da equipa, com a hora de chamada de cada colaborador.</p>
    <div class="scroll"><table><thead><tr><th>Dia</th><th>Início</th><th>Fim</th><th>Atividade</th><th></th></tr></thead><tbody>
    ${(p.schedule || []).map(h => `<tr><td>${fmt(h.day)}</td><td><input type="time" value="${esc(h.start_time)}" data-sch="start_time" data-sid="${h.id}" aria-label="Início"></td><td><input type="time" value="${esc(h.end_time)}" data-sch="end_time" data-sid="${h.id}" aria-label="Fim"></td>
      <td><input class="wide" value="${esc(h.label)}" maxlength="120" data-sch="label" data-sid="${h.id}" aria-label="Atividade"></td><td><button class="btn ghost small danger" data-act="delSched" data-sid="${h.id}">Retirar</button></td></tr>`).join('') || '<tr><td colspan="5">Ainda não há horários.</td></tr>'}</tbody></table></div>
    <div class="tools" style="margin-top:12px"><select id="sc-day" aria-label="Dia">${days.map(d => `<option value="${d}" ${F.day === d ? 'selected' : ''}>${fmt(d)}</option>`).join('')}</select>
      <input type="time" id="sc-start" value="${esc(F.start || '')}" aria-label="Hora de início"><input type="time" id="sc-end" value="${esc(F.end || '')}" aria-label="Hora de fim"><input id="sc-label" placeholder="Ex.: Montagem de som e luz" maxlength="120" style="min-width:220px" aria-label="Atividade">
      <button class="btn ghost" data-act="addSched">Adicionar horário</button></div>`;
}
function viewUsers() {
  const C = S.co || {};
  return `<div class="head"><div><h1>Administração</h1><p>Dados da empresa, armazéns, preços das deslocações e utilizadores.</p></div></div>
  ${S.billing && S.billing.plan ? `<div class="card"><h2>Subscrição</h2><p>Plano <b>${esc(S.billing.plan)}</b> · ${({ active: 'ativa', trialing: 'em período de teste', past_due: 'pagamento em atraso', canceled: 'cancelada' })[S.billing.status] || esc(S.billing.status)}${S.billing.period_end ? ` · renova ou termina em ${fmt(S.billing.period_end)}` : ''}</p>
    <p class="note">${S.billing.users} de ${S.billing.max_users || 'ilimitados'} utilizadores.</p>${S.billing.extra ? `<div class="card" style="margin:12px 0;background:var(--bg)"><b>Utilizadores extra</b><p class="note">O plano inclui ${S.billing.extra.base} utilizadores. Cada utilizador extra custa ${eur(S.billing.extra.price_cents)} por mês (sem IVA), cobrado na subscrição.</p>${S.billing.extra.can_buy ? `<div class="row"><label>Extra<input id="ex-qty" type="number" min="0" step="1" value="${S.billing.extra.users}" style="width:90px"></label><button class="btn" data-act="extraUsers">Atualizar</button></div><p class="note">Com este valor: ${S.billing.extra.base + S.billing.extra.users} utilizadores no total.</p>` : '<p class="note">Disponível quando a subscrição estiver ativa.</p>'}</div>` : ''}${S.billing.manage ? '<button class="btn ghost" data-act="billing">Gerir subscrição e faturas</button>' : ''}</div>` : ''}
  <div class="card"><h2>A minha empresa</h2><p class="note">O nome, o logótipo e os dados aparecem no topo dos orçamentos e das folhas de processo.</p>
    <div class="grid2"><label class="span2">Nome da empresa<input id="co-name" value="${esc(C.name || '')}" maxlength="100"></label>
    <label class="span2">Morada<input id="co-address" value="${esc(C.address || '')}" maxlength="200"></label>
    <label>NIF<input id="co-vat" value="${esc(C.vat || '')}" maxlength="30"></label><label>Telefone<input id="co-phone" value="${esc(C.phone || '')}" maxlength="40"></label>
    <label class="span2">Email<input id="co-email" type="email" value="${esc(C.email || '')}" maxlength="200"></label>
    <label>Cor principal (orçamentos e portal)<input id="co-color" type="color" value="${esc(C.color || '#6b7280')}"></label><label>Cor do cabeçalho<input id="co-color-dark" type="color" value="${esc(C.color_dark || '#2b2f36')}"></label>
    <label class="span2">IBAN (aparece nos orçamentos)<input id="co-iban" value="${esc(C.iban || '')}" maxlength="40"></label>
    <label class="span2">Condições do orçamento<textarea id="co-terms" rows="3" maxlength="1000" placeholder="Ex.: Validade 30 dias. 50% na adjudicação, 50% após o evento.">${esc(C.terms || '')}</textarea></label>
    <label>Sinal por omissão (%)<input id="co-dep" type="number" min="1" max="100" value="${C.deposit_pct ?? 30}"></label><label>Prazo do restante (dias após o evento)<input id="co-bal" type="number" min="0" max="365" value="${C.balance_days ?? 30}"></label>
    <label class="span2"><span><input id="co-rem" type="checkbox" ${C.reminders === false ? '' : 'checked'}> Enviar lembretes de pagamento aos clientes por email (3 dias antes e em atraso, 1 por semana)</span></label>
    <label class="span2">Condições gerais do contrato de aluguer <button type="button" class="btn ghost small" data-act="contractDefault">Usar texto-modelo completo</button><textarea id="co-contract" rows="8" maxlength="8000" placeholder="Vazio = a app usa um texto-modelo que se adapta ao projeto (aluguer, serviços, artistas). Reveja-o com um advogado.">${esc(C.contract || '')}</textarea></label></div>
    <div class="row" style="margin:6px 0 12px">${C.has_logo ? `<img class="colo" src="/api/company/logo?v=${S.logoV || 0}" alt="Logótipo da empresa">` : '<span class="note">Sem logótipo.</span>'}
      <label class="btn ghost small" style="cursor:pointer">${C.has_logo ? 'Trocar logótipo' : 'Carregar logótipo'}<input id="co-logo" type="file" accept="image/png,image/jpeg" hidden></label>
      ${C.has_logo ? '<button class="btn ghost small danger" data-act="rmLogo">Remover logótipo</button>' : ''}</div>
    <p class="note">Logótipo em PNG ou JPG; é reduzido automaticamente. Fundo transparente fica melhor (PNG).</p>
    <button class="btn" data-act="saveCompany">Guardar dados da empresa</button></div>
  <div class="card" style="margin-top:16px"><h2>Suporte</h2><p class="note">Precisa de ajuda ou quer pedir uma alteração à sua conta? Escreva-nos e respondemos por email e aqui.</p>
    <div class="grid2"><label class="span2">Assunto<input id="sp-s" maxlength="120"></label><label class="span2">Mensagem<textarea id="sp-m" rows="4" maxlength="4000"></textarea></label></div>
    <button class="btn" data-act="sendSupport">Enviar pedido</button>
    ${(S.support || []).length ? `<h3 style="margin-top:14px">Os seus pedidos</h3>${S.support.map(x => `<div class="card" style="margin:8px 0;background:var(--bg)"><b>${esc(x.subject)}</b> <span class="pill ${x.status === 'aberto' ? 'warn' : x.status === 'fechado' ? 'muted' : 'good'}">${esc(x.status)}</span><div class="note">${esc(String(x.created).slice(0, 10))}</div><p style="white-space:pre-wrap">${esc(x.message)}</p>${x.reply ? `<p style="white-space:pre-wrap"><b>Resposta:</b> ${esc(x.reply)}</p>` : ''}</div>`).join('')}` : ''}</div>
  <div class="card" style="margin-top:16px"><h2>Deslocações: preço por km</h2><p class="note">Valores por defeito ao adicionar uma deslocação a um projeto. Cada deslocação pode depois ser ajustada.</p>
    <div class="grid2"><label>Cobrado ao cliente (€/km)<input type="number" min="0" step="0.001" id="s-rate" value="${kmFmt(S.settings.km_rate_cents)}"></label>
    <label>Custo para a empresa (€/km)<input type="number" min="0" step="0.001" id="s-cost" value="${kmFmt(S.settings.km_cost_cents)}"></label></div>
    <button class="btn" data-act="saveSettings">Guardar preços por km</button></div>${bgCard()}
  ${invoicingCard()}
  ${integrationsCard()}
  <div class="card" style="margin-top:16px"><h2>Calendário no telemóvel (iCal)</h2><p class="note">Subscreva esta ligação no Google Calendar, Apple Calendar ou Outlook para ver os projetos no seu calendário. Quem tiver a ligação vê os projetos, por isso trate-a como uma palavra-passe.</p>
    ${S.ical ? `<div class="row"><input readonly value="${esc(location.origin + '/ical/' + S.me.slug + '/' + S.ical + '.ics')}" aria-label="Ligação iCal" style="flex:1"><button class="btn ghost small" data-act="copyPortal" data-url="${esc(location.origin + '/ical/' + S.me.slug + '/' + S.ical + '.ics')}">Copiar</button><button class="btn ghost small" data-act="ical" data-on="1">Renovar</button><button class="btn ghost small danger" data-act="ical" data-on="0">Revogar</button></div>` : '<button class="btn" data-act="ical" data-on="1">Criar ligação do calendário</button>'}</div>
  ${importCard()}
  <div class="card" style="margin-top:16px"><h2>Cópia de segurança</h2><p class="note">Fazemos uma cópia automática todos os dias (guardada 14 dias no servidor). Pode também descarregar já uma cópia completa dos dados da empresa.</p>
    <div class="row"><a class="btn ghost" href="/api/backup" download>Descarregar cópia agora</a><a class="btn ghost" href="/api/export-all.zip" download>Exportar todos os meus dados (Excel/CSV)</a></div>
    <p class="note">A cópia completa serve para restaurar. A exportação em Excel/CSV serve para levar os seus dados para outro programa ou guardá-los: os dados são seus.</p></div>
  <div class="card" style="margin-top:16px"><h2>Registo de alterações</h2><p class="note">Quem alterou o quê (últimas 100 ações).</p>
    <button class="btn ghost small" data-act="loadAudit">${S.audit ? 'Atualizar' : 'Mostrar registo'}</button>
    ${S.audit ? `<div class="scroll" style="margin-top:10px"><table><thead><tr><th>Quando</th><th>Quem</th><th>Ação</th></tr></thead><tbody>${S.audit.slice(0, 100).map(r => `<tr><td>${new Date(r.at).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' })}</td><td>${esc(r.user_name)} <span class="note">${esc(r.role)}</span></td><td>${auditText(r)}</td></tr>`).join('') || '<tr><td colspan="3">Sem registos.</td></tr>'}</tbody></table></div>` : ''}</div>
  <div class="card" style="margin-top:16px"><h2>Email de convites</h2>
    <p class="note">${S.mail.configured ? `Envio configurado. Os convites saem de ${esc(S.mail.from)}.` : 'Ainda não configurado: o servidor precisa das variáveis SMTP_HOST, SMTP_USER, SMTP_PASS e MAIL_FROM (ver README, "Email").'}</p>
    ${S.mail.configured ? `<div class="tools"><input id="m-to" type="email" value="${esc(S.me.email)}" aria-label="Enviar teste para"><button class="btn ghost" data-act="testMail">Enviar email de teste</button></div>` : ''}</div>
  <div class="card" style="margin-top:16px"><h2>Armazéns</h2>
    <p class="note">Armazéns internos têm stock próprio. Um armazém externo é outra empresa a quem pede material em falta: não tem stock nem conflitos, e dá origem ao pedido de material em PDF.</p>
    <div class="scroll"><table><thead><tr><th>Nome</th><th>Tipo</th><th>Contacto</th><th>Email</th><th>Telefone</th><th></th></tr></thead><tbody>
    ${S.warehouses.map(w => `<tr data-whrow="${w.id}"><td><input data-w="name" value="${esc(w.name)}" aria-label="Nome do armazém"></td><td><span class="pill ${w.external ? 'warn' : 'muted'}">${w.external ? 'Externo' : 'Interno'}</span></td>
      <td><input data-w="contact" value="${esc(w.contact)}" aria-label="Contacto"></td><td><input data-w="email" value="${esc(w.email)}" aria-label="Email"></td><td><input data-w="phone" value="${esc(w.phone)}" aria-label="Telefone"></td>
      <td><button class="btn ghost small danger" data-delwh="${w.id}">Apagar</button></td></tr>`).join('')}</tbody></table></div>
    <div class="grid2" style="margin-top:12px"><label>Nome<input id="w-name"></label><label>Tipo<select id="w-ext"><option value="0">Interno (tem stock próprio)</option><option value="1">Externo (outra empresa)</option></select></label>
      <label>Contacto<input id="w-contact"></label><label>Email<input id="w-email" type="email"></label><label>Telefone<input id="w-phone"></label></div>
    <button class="btn" data-act="addWh">Criar armazém</button></div>
  <div class="head" style="margin-top:20px"><div><h2>Utilizadores</h2><p>Administradores gerem tudo. Comerciais gerem projetos e orçamentos. Colaboradores só veem o material (sem preços) e reportam avarias.</p></div></div>
  <div class="card"><div class="scroll"><table><thead><tr><th>Nome</th><th>Email</th><th>Perfil</th><th>Ficha de colaborador</th><th></th></tr></thead><tbody>
    ${S.users.map(u => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td><span class="pill muted">${esc(u.role)}</span></td>
      <td>${u.role === 'funcionario' ? `<select data-ulink="${u.id}" aria-label="Ficha de colaborador de ${esc(u.name)}"><option value="">Sem ligação</option>${S.employees.map(e => `<option value="${e.id}" ${u.employee_id === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>` : ''}</td>
      <td>${u.id === S.me.id ? '' : `<button class="btn ghost small danger" data-deluser="${u.id}">Apagar</button>`}</td></tr>`).join('')}</tbody></table></div>
    <div class="card" style="margin-top:16px;background:var(--bg)"><h2>Novo utilizador</h2><div class="grid2">
      <label>Nome<input id="u-name"></label><label>Email<input id="u-email" type="email"></label>
      <label>Perfil<select id="u-role"><option value="comercial">comercial</option><option value="funcionario">colaborador</option><option value="admin">admin</option></select></label>
      <label>Palavra-passe (mín. 8)<input id="u-pw" type="password" autocomplete="new-password"></label>
      <label class="span2">Ficha de colaborador (só para o perfil colaborador: permite ver os seus projetos e enviar recibos)<select id="u-emp"><option value="">Sem ligação</option>${S.employees.map(e => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select></label></div>
      <button class="btn" data-act="addUser">Criar utilizador</button></div></div>`;
}

/* Fundo interativo da página de entrada: focos de luz de palco que seguem o rato (ou o dedo) */
function startLoginBg() {
  const cv = $('#loginbg'); if (!cv) return;
  const ctx = cv.getContext('2d'), still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let W = 0, H = 0, dpr = 1, ptr = null, t0 = performance.now();
  const beams = [[.14, '255,140,26', 0], [.38, '120,170,255', 1.7], [.62, '255,255,255', 3.1], [.86, '255,140,26', 4.6]].map(([x, c, ph]) => ({ x, c, ph, ang: 0 }));
  const dust = Array.from({ length: 70 }, () => ({ x: Math.random(), y: Math.random(), r: .6 + Math.random() * 1.6, s: .02 + Math.random() * .05, p: Math.random() * 6.28 }));
  const size = () => { dpr = Math.min(devicePixelRatio || 1, 2); W = innerWidth; H = innerHeight; cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
  size();
  const move = e => { const p = e.touches ? e.touches[0] : e; ptr = { x: p.clientX, y: p.clientY, at: performance.now() }; };
  const click = e => { const p = e.touches ? e.touches[0] : e; flashes.push({ x: p.clientX, y: p.clientY, at: performance.now() }); };
  const flashes = [];
  addEventListener('resize', size); addEventListener('mousemove', move); addEventListener('touchmove', move, { passive: true }); addEventListener('pointerdown', click);
  const stop = () => { removeEventListener('resize', size); removeEventListener('mousemove', move); removeEventListener('touchmove', move); removeEventListener('pointerdown', click); };
  function frame(now) {
    if (!cv.isConnected) return stop();
    const t = (now - t0) / 1000;
    ctx.clearRect(0, 0, W, H);
    const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0b1226'); g.addColorStop(1, '#1b2b52'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';
    const live = ptr && now - ptr.at < 4000;
    for (const b of beams) {
      const sx = b.x * W, sway = Math.sin(t * .5 + b.ph) * .32;
      const want = live ? Math.atan2(ptr.x - sx, Math.max(ptr.y, 80)) : sway;
      b.ang += (want - b.ang) * (live ? .06 : .02);
      const len = H * 1.15, spread = .09 + .03 * Math.sin(t + b.ph);
      const ex = sx + Math.sin(b.ang) * len, ey = Math.cos(b.ang) * len;
      const nx = Math.cos(b.ang), ny = -Math.sin(b.ang), half = len * spread;
      const gr = ctx.createLinearGradient(sx, 0, ex, ey); gr.addColorStop(0, `rgba(${b.c},.30)`); gr.addColorStop(1, `rgba(${b.c},0)`);
      ctx.fillStyle = gr; ctx.beginPath(); ctx.moveTo(sx - 6, -10); ctx.lineTo(sx + 6, -10); ctx.lineTo(ex + nx * half, ey + ny * half); ctx.lineTo(ex - nx * half, ey - ny * half); ctx.closePath(); ctx.fill();
      ctx.fillStyle = `rgba(${b.c},.9)`; ctx.beginPath(); ctx.arc(sx, 4, 4, 0, 6.28); ctx.fill();
    }
    for (const d of dust) {
      const x = ((d.x + Math.sin(t * d.s + d.p) * .03) % 1) * W, y = ((d.y - t * d.s * .15) % 1 + 1) % 1 * H;
      ctx.fillStyle = `rgba(255,255,255,${.12 + .12 * Math.sin(t * 1.3 + d.p)})`; ctx.beginPath(); ctx.arc(x, y, d.r, 0, 6.28); ctx.fill();
    }
    for (let i = flashes.length - 1; i >= 0; i--) {
      const f = flashes[i], a = (now - f.at) / 900; if (a >= 1) { flashes.splice(i, 1); continue; }
      ctx.strokeStyle = `rgba(255,140,26,${.55 * (1 - a)})`; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(f.x, f.y, 10 + a * 120, 0, 6.28); ctx.stroke();
    }
    if (live) { const r = ctx.createRadialGradient(ptr.x, ptr.y, 0, ptr.x, ptr.y, 140); r.addColorStop(0, 'rgba(255,140,26,.22)'); r.addColorStop(1, 'rgba(255,140,26,0)'); ctx.fillStyle = r; ctx.fillRect(ptr.x - 140, ptr.y - 140, 280, 280); }
    ctx.globalCompositeOperation = 'source-over';
    if (!still) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

const render0 = render; render = function () { render0(); initPlaces(); };
function renderLogin() {
  document.body.classList.add('loginmode');
  $('#root').innerHTML = `<canvas id="loginbg" aria-hidden="true"></canvas><div class="login"><img class="loginlogo" src="/logo.svg" alt="Rentcase" width="230"><p class="note">Entre com a sua conta.</p><form id="login"><label>Email<input id="l-email" type="email" autocomplete="username" required></label>
    <label>Palavra-passe<input id="l-pw" type="password" autocomplete="current-password" required></label>
    <label id="l-co-wrap" ${S.needCo ? '' : 'hidden'}>Código da empresa<input id="l-co" autocomplete="organization" autocapitalize="none" value="${esc(S.coCode || '')}"></label>
    <div class="err" id="l-err" role="alert">${esc(S.showErr)}</div><button class="btn" type="submit">Entrar</button></form><p class="note" style="margin-top:14px"><a href="/precos.html">Ainda não tem conta? Ver preços e registar a empresa</a></p></div>`;
  $('#login').onsubmit = async e => {
    e.preventDefault();
    try { S.me = await api('POST', '/api/login', { email: $('#l-email').value, password: $('#l-pw').value, company: $('#l-co').value }); S.me = await api('GET', '/api/me'); S.showErr = ''; S.needCo = false; await load(); render(); }
    catch (err) { S.showErr = err.message; $('#l-err').textContent = err.message; if (err.data?.need_company) { S.needCo = true; $('#l-co-wrap').hidden = false; $('#l-co').focus(); } }
  };
  if (!S.coCode) fetch('/api/public/host-company').then(r => r.json()).then(d => { if (d.slug && $('#l-co')) $('#l-co').value = d.slug; }).catch(() => { });
  startLoginBg();
}

/* ----- Avarias ----- */
const sevLabel = { baixa: 'Baixa', media: 'Média', alta: 'Alta (parado)' }, sevCls = { baixa: 'muted', media: 'warn', alta: 'bad' };
const mDue = d => !d ? '' : d < todayIso() ? 'bad' : d <= new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10) ? 'warn' : 'muted';
function histBlock(i) {
  const H = S.hist && S.hist[i.id]; if (!H || (!H.logs.length && !H.faults.length)) return '';
  const day = d => new Date(d).toLocaleDateString('pt-PT');
  const rows = [...H.logs.map(l => ({ at: l.done_on, html: `<b>Manutenção:</b> ${esc(l.title)}${l.unit ? ' (peça ' + esc(l.unit) + ')' : ''}${l.notes ? '<br><span class="note">' + esc(l.notes) + '</span>' : ''}<br><span class="note">${esc(l.done_by)}${l.cost_cents ? ' · ' + eur(l.cost_cents) : ''}</span>` })),
    ...H.faults.map(f => ({ at: f.reported_at.slice(0, 10), html: `<b>Avaria (${esc(f.status)}):</b> ${esc(f.description)}${f.unit ? ' (peça ' + esc(f.unit) + ')' : ''}${f.resolution ? '<br><span class="note">Resolução: ' + esc(f.resolution) + '</span>' : ''}` }))].sort((a, b) => b.at.localeCompare(a.at));
  return `<div class="card"><h2>Histórico de manutenção e avarias</h2><div class="scroll"><table><tbody>${rows.map(r => `<tr><td style="white-space:nowrap">${day(r.at)}</td><td>${r.html}</td></tr>`).join('')}</tbody></table></div></div>`;
}
function maintBlock() {
  const admin = S.me.role === 'admin', M = S.maint || [], F = S.mForm || {}, items = S.items.filter(i => i.kind !== 'kit');
  const over = M.filter(m => m.active && m.next_due && m.next_due < todayIso()).length;
  return `<div class="card" style="margin-top:16px"><h2>Manutenção programada${over ? ` <span class="pill bad">${over} em atraso</span>` : ''}</h2><p class="note">Revisões, testes e limpezas com data prevista. Ao marcar como feita fica no histórico do material e a próxima data é calculada pela periodicidade.</p>
    <div class="scroll"><table><thead><tr><th>Material</th><th>Tarefa</th><th>Periodicidade</th><th>Próxima</th><th></th></tr></thead><tbody>
    ${M.map(m => `<tr><td><b>${esc(m.item_name)}</b>${m.unit ? `<br><span class="note">Peça ${esc(m.unit)}</span>` : ''}</td><td>${esc(m.title)}${m.notes ? `<br><span class="note">${esc(m.notes)}</span>` : ''}${m.last_done ? `<br><span class="note">Última: ${new Date(m.last_done + 'T00:00:00Z').toLocaleDateString('pt-PT', { timeZone: 'UTC' })}</span>` : ''}</td>
      <td>${m.every_days ? 'cada ' + m.every_days + ' dias' : 'uma vez'}</td><td>${m.active && m.next_due ? `<span class="pill ${mDue(m.next_due)}">${new Date(m.next_due + 'T00:00:00Z').toLocaleDateString('pt-PT', { timeZone: 'UTC' })}</span>` : '<span class="note">—</span>'}</td>
      <td><div class="row">${m.active ? `<button class="btn ghost small" data-act="mDone" data-mid="${m.id}">Marcar como feita</button>` : ''}${admin ? `<button class="btn ghost small danger" data-act="mDel" data-mid="${m.id}">Apagar</button>` : ''}</div></td></tr>`).join('') || '<tr><td colspan="5">Ainda não há tarefas de manutenção.</td></tr>'}</tbody></table></div>
    ${admin ? `<div class="grid2" style="margin-top:12px"><label class="span2">Material<select id="m-item"><option value="">Escolha o material…</option>${items.map(i => `<option value="${i.id}" ${String(F.item_id) === String(i.id) ? 'selected' : ''}>${esc(i.name)} (${esc(i.cat)})</option>`).join('')}</select></label>
      <label>Tarefa<input id="m-title" maxlength="120" placeholder="Ex.: Revisão geral, teste de cabos" value="${esc(F.title || '')}"></label><label>Peça (opcional)<input id="m-unit" maxlength="40" value="${esc(F.unit || '')}"></label>
      <label>Repetir a cada (dias, 0 = uma vez)<input id="m-every" type="number" min="0" max="3650" value="${esc(F.every ?? 180)}"></label><label>Próxima data<input id="m-next" type="date" value="${esc(F.next || '')}"></label></div>
      <button class="btn" data-act="mAdd">Agendar manutenção</button>` : ''}</div>`;
}
function viewFaults() {
  const F = S.fForm, staff = S.me.role !== 'funcionario', admin = S.me.role === 'admin';
  const open = S.faults.filter(f => f.status !== 'resolvida');
  const items = S.items.filter(i => i.kind !== 'kit');
  return `<div class="head"><div><h1>Avarias e manutenção</h1><p>Reporte material avariado e acompanhe as revisões programadas. Ao ler o QR do artigo, a avaria já fica ligada à peça certa.</p></div></div>
  <div class="tiles"><div class="tile"><b>${open.length}</b><span>Por resolver</span></div><div class="tile"><b>${open.filter(f => f.severity === 'alta').length}</b><span>Graves (parado)</span></div></div>
  ${staff ? maintBlock() : ''}
  <div class="card"><h2>Reportar avaria</h2><div class="grid2">
    <label class="span2">Material<select id="f-item"><option value="">Escolha o material…</option>${items.map(i => `<option value="${i.id}" ${String(F.item_id) === String(i.id) ? 'selected' : ''}>${esc(i.name)} (${esc(i.cat)})</option>`).join('')}</select></label>
    <label>Unidade / nº da peça (opcional)<input id="f-unit" value="${esc(F.unit)}" maxlength="40" placeholder="ex.: 3 ou número de série"></label>
    <label>Gravidade<select id="f-sev">${Object.entries(sevLabel).map(([k, l]) => `<option value="${k}" ${F.severity === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label class="span2">O que se passa?<textarea id="f-desc" rows="3" maxlength="1000" placeholder="Descreva a avaria: sintoma, onde e quando aconteceu">${esc(F.description)}</textarea></label></div>
    <button class="btn" data-act="addFault">Enviar avaria</button></div>
  <div class="card" style="margin-top:16px"><div class="tools"><h2 style="margin:0;flex:1">${S.fAll ? 'Todas as avarias' : 'Avarias por resolver'}</h2><button class="btn ghost" data-fall="1">${S.fAll ? 'Só por resolver' : 'Ver também resolvidas'}</button></div>
    <div class="scroll"><table><thead><tr><th>Material</th><th>Avaria</th><th>Gravidade</th><th>Estado</th>${admin ? '<th></th>' : ''}</tr></thead><tbody>
    ${S.faults.map(f => `<tr><td><b>${esc(f.item_name)}</b>${f.unit ? `<br><span class="note">Peça ${esc(f.unit)}</span>` : ''}</td>
      <td>${esc(f.description)}<br><span class="note">${esc(f.reporter || '—')} · ${new Date(f.reported_at).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' })}</span>
        ${f.resolution ? `<br><span class="note">Resolução: ${esc(f.resolution)}</span>` : ''}</td>
      <td><span class="pill ${sevCls[f.severity]}">${sevLabel[f.severity]}</span></td>
      <td>${staff ? `<select data-fstatus="${f.id}" aria-label="Estado"><option ${f.status === 'aberta' ? 'selected' : ''}>aberta</option><option ${f.status === 'em reparação' ? 'selected' : ''}>em reparação</option><option ${f.status === 'resolvida' ? 'selected' : ''}>resolvida</option></select>` : `<span class="pill ${f.status === 'resolvida' ? 'good' : 'muted'}">${esc(f.status)}</span>`}</td>
      ${admin ? `<td><button class="btn ghost small danger" data-fdel="${f.id}">Apagar</button></td>` : ''}</tr>`).join('') || `<tr><td colspan="5">Sem avarias${S.fAll ? '' : ' por resolver'}.</td></tr>`}</tbody></table></div></div>`;
}

/* ---------- Eventos ---------- */
const euros = v => Math.round(parseFloat(String(v).replace(',', '.')) * 100);
/* €/km: aceita até 3 casas decimais (0,6 € = 60 cêntimos; guarda cêntimos com décimas) */
const perKm = v => { const x = parseFloat(String(v).replace(',', '.')); return Number.isFinite(x) && x >= 0 ? Math.round(x * 1000) / 10 : 0; };
const whOpts = sel => S.warehouses.map(w => `<option value="${w.id}" ${w.id === sel ? 'selected' : ''}>${esc(w.name)}${w.external ? ' (externa)' : ''}</option>`).join('');
const intWh = () => S.warehouses.filter(w => !w.external), extWh = () => S.warehouses.filter(w => w.external);
const kmFmt = c => (c / 100).toFixed(3).replace(/0$/, '');
document.addEventListener('click', e => {
  const t = e.target.closest('[data-invcal],[data-iact],[data-invact],[data-calact],[data-sact],[data-sshow],[data-sproj],[data-aact],[data-ashow],[data-aproj],[data-eact],[data-eshow],[data-eproj],[data-cact],[data-cshow],[data-cback],[data-cproj],[data-nav],[data-proj],[data-act],[data-rm],[data-delitem],[data-deluser],[data-rmcontent],[data-delartist],[data-delclient],[data-delecat],[data-rmart],[data-delemp],[data-rmcrew],[data-rmtrip],[data-delwh],[data-xrm],[data-catadd],[data-catitem],[data-catdel],[data-img],[data-ns],[data-qr],[data-fault],[data-fstatus],[data-fdel],[data-fall]');
  if (!t) return;
  const pid = S.sel;
  if (t.dataset.invcal) {
    const A = t.dataset.invcal, cur = S.invCalDate || S.invFrom || todayIso();
    if (A === 'today') S.invCalDate = todayIso();
    else { const d = new Date(cur + 'T00:00:00Z'); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + (A === 'next' ? 1 : -1)); S.invCalDate = d.toISOString().slice(0, 10); }
    return render();
  }
  if (t.dataset.iact) {
    const A = t.dataset.iact;
    if (A === 'new') { S.iNew = true; render(); const n = $('#n-name'); n?.scrollIntoView({ block: 'center' }); n?.focus(); return; }
    if (A === 'newcancel') { S.iNew = false; return render(); }
    if (A === 'ext') { S.iExt = !S.iExt; return render(); }
    if (A === 'cats') { S.iCats = !S.iCats; return render(); }
    if (A === 'edit') { S.iEdit = true; return render(); }
    if (A === 'cancel') { S.iEdit = false; return render(); }
    const box = document.querySelector('[data-idetail]'), it = item(+box.dataset.idetail), g = f => box.querySelector(`[data-f=${f}]`)?.value;
    return act(async () => {
      await api('PUT', `/api/items/${it.id}`, { name: g('name'), category_id: +g('category_id') || it.category_id, kind: it.kind, stock: it.kind === 'kit' ? undefined : Object.fromEntries([...box.querySelectorAll('[data-f=stock]')].map(x => [x.dataset.wid, parseInt(x.value) || 0])), price_cents: euros(g('price')) || 0, cost_cents: euros(g('cost')) || 0, day_rule: g('day_rule') ?? it.day_rule, day_extra: num(g('day_extra')) ?? it.day_extra });
      S.iEdit = false; toast('Material guardado.');
    });
  }
  if (t.dataset.invact) { S.invSel = null; S.invCalDate = null; S.iEdit = false; return render(); }
  if (t.dataset.calact) {
    const A = t.dataset.calact, m = S.calMode || 'mes', cur = S.calDate || todayIso();
    if (A === 'mes' || A === 'semana') S.calMode = A;
    else if (A === 'today') S.calDate = todayIso();
    else { const d = new Date(cur + 'T00:00:00Z'); if (m === 'mes') { d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + (A === 'next' ? 1 : -1)); S.calDate = d.toISOString().slice(0, 10); } else S.calDate = isoAdd(cur, A === 'next' ? 7 : -7); }
    return render();
  }
  if (t.dataset.sact) {
    const A = t.dataset.sact;
    if (A === 'new') { S.sNew = true; return render(); }
    if (A === 'newcancel') { S.sNew = false; return render(); }
    if (A === 'edit') { S.sEdit = true; return render(); }
    if (A === 'cancel') { S.sEdit = false; return render(); }
    if (A === 'back') { S.sSel = null; S.sEdit = false; return render(); }
    if (A === 'del') { if (confirm('Apagar este fornecedor?')) act(async () => { await api('DELETE', `/api/warehouses/${t.dataset.id}`); S.sSel = null; }); return; }
    if (A === 'add') return act(async () => {
      const F = S.sForm, n = $('#s-name') ? { name: $('#s-name').value, vat: $('#s-vat').value, address: $('#s-address').value, contact: $('#s-contact').value, phone: $('#s-phone').value, email: $('#s-email').value } : F;
      await api('POST', '/api/warehouses', { ...n, external: true });
      S.sNew = false; S.sForm = { name: '', vat: '', address: '', contact: '', phone: '', email: '' };
    });
    const box = document.querySelector('[data-sdetail]'), g = k => box.querySelector(`[data-s=${k}]`).value;
    return act(async () => {
      await api('PUT', `/api/warehouses/${box.dataset.sdetail}`, { name: g('name'), vat: g('vat'), address: g('address'), contact: g('contact'), email: g('email'), phone: g('phone'), notes: g('notes') });
      S.sEdit = false; toast('Fornecedor guardado.');
    });
  }
  if (t.dataset.sshow) { S.sSel = +t.dataset.sshow; S.sEdit = false; return render(); }
  if (t.dataset.sproj) { S.sel = +t.dataset.sproj; S.view = 'projetos'; S.pOpen = true; return render(); }
  if (t.dataset.eact) {
    const A = t.dataset.eact;
    if (A === 'copycred') { const c = S.eCred; navigator.clipboard?.writeText(`Rentcase: ${location.origin}\nEmail: ${c.email}\nPalavra-passe: ${c.password}`).then(() => toast('Credenciais copiadas.'), () => prompt('Copie:', c.password)); return; }
    if (A === 'access' || A === 'reset') return act(async () => { await api('POST', `/api/employees/${S.eSel}/access`, { email: $('#acc-email')?.value }); toast('Credenciais criadas e guardadas na ficha.'); });
    if (A === 'revoke') { if (confirm('Retirar o acesso a este colaborador?')) act(async () => { await api('DELETE', `/api/employees/${S.eSel}/access`); S.eCred = null; }); return; }
    if (A === 'printsheet') { printEmployee(S.employees.find(x => x.id === S.eSel)); return; }
    if (A === 'rmphoto') return act(async () => { await api('DELETE', `/api/employees/${S.eSel}/photo`); S.photoV++; });
    if (A === 'new') { S.eNew = true; return render(); }
    if (A === 'newcancel') { S.eNew = false; return render(); }
    if (A === 'cats') { S.eCats = !S.eCats; return render(); }
    if (A === 'edit') { S.eEdit = true; return render(); }
    if (A === 'cancel') { S.eEdit = false; return render(); }
    if (A === 'back') { S.eSel = null; S.eEdit = false; S.eCred = null; return render(); }
    const box = document.querySelector('[data-edetail]'), g = k => box.querySelector(`[data-e=${k}]`).value;
    return act(async () => {
      await api('PUT', `/api/employees/${box.dataset.edetail}`, { category_id: g('cat') ? +g('cat') : null, name: g('name'), role: g('role'), phone: g('phone'), email: g('email'), cost_day_cents: box.querySelector('[data-e=cost]') ? euros(g('cost')) || 0 : undefined, rate_day_cents: euros(g('rate')) || 0, contract: g('contract'), ...(g('contract') === 'contrato' ? { salary_cents: euros(g('salary')) || 0, charges_bp: Math.round(parseFloat(g('charges').replace(',', '.')) * 100) || 0, work_days: +g('wd') || 22 } : {}) });
      S.eEdit = false; toast('Colaborador guardado.');
    });
  }
  if (t.dataset.eshow) { S.eSel = +t.dataset.eshow; S.eEdit = false; S.eCred = null; return render(); }
  if (t.dataset.eproj) { S.sel = +t.dataset.eproj; S.view = 'projetos'; S.pOpen = true; return render(); }
  if (t.dataset.aact) {
    const A = t.dataset.aact;
    if (A === 'new') { S.aNew = true; return render(); }
    if (A === 'newcancel') { S.aNew = false; return render(); }
    if (A === 'edit') { S.aEdit = true; return render(); }
    if (A === 'cancel') { S.aEdit = false; return render(); }
    if (A === 'back') { S.aSel = null; S.aEdit = false; return render(); }
    const box = document.querySelector('[data-adetail]'), g = k => box.querySelector(`[data-a=${k}]`).value, type = g('type');
    return act(async () => {
      await api('PUT', `/api/artists/${box.dataset.adetail}`, { name: g('name'), genre: g('genre'), contact: g('contact'), email: g('email'), phone: g('phone'), notes: g('notes'), fee_cents: euros(g('fee')) || 0, commission_type: type, commission_value: commPayload(type, g('value')) });
      S.aEdit = false; toast('Artista guardado.');
    });
  }
  if (t.dataset.ashow) { S.aSel = +t.dataset.ashow; S.aEdit = false; return render(); }
  if (t.dataset.aproj) { S.sel = +t.dataset.aproj; S.view = 'projetos'; S.pOpen = true; return render(); }
  if (t.dataset.cact) {
    if (t.dataset.cact === 'new') { S.cNew = true; return render(); }
    if (t.dataset.cact === 'newcancel') { S.cNew = false; return render(); }
    if (t.dataset.cact === 'edit') { S.cEdit = true; return render(); }
    if (t.dataset.cact === 'cancel') { S.cEdit = false; return render(); }
    const box = document.querySelector('[data-cdetail]'), g = k => box.querySelector(`[data-c=${k}]`).value;
    return act(async () => {
      await api('PUT', `/api/clients/${box.dataset.cdetail}`, { name: g('name'), vat: g('vat'), address: g('address'), contact: g('contact'), email: g('email'), phone: g('phone'), notes: g('notes'), zip: g('zip'), city: g('city'), discount: Math.min(100, Math.max(0, parseInt(g('discount')) || 0)) });
      S.cEdit = false; toast('Cliente guardado.');
    });
  }
  if (t.dataset.cshow) { S.cSel = +t.dataset.cshow; S.cEdit = false; return render(); }
  if (t.dataset.cback) { S.cSel = null; S.cEdit = false; return render(); }
  if (t.dataset.cproj) { S.sel = +t.dataset.cproj; S.view = 'projetos'; S.pOpen = true; return render(); }
  if (t.dataset.nav) { S.pOpen = false; S.invSel = null; S.iEdit = false; S.sSel = null; S.sEdit = false; S.aSel = null; S.aEdit = false; S.cSel = null; S.menuOpen = false; S.view = t.dataset.nav; return act(async () => { }); }
  if (t.dataset.proj) { S.sel = +t.dataset.proj; S.pOpen = true; return render(); }
  if (t.dataset.rmart) return act(() => api('DELETE', `/api/projects/${pid}/artists/${t.dataset.rmart}`));
  if (t.dataset.catadd !== undefined) {
    const name = prompt(t.dataset.catadd === '' ? 'Nome da nova categoria:' : 'Nome da subcategoria:');
    if (name && name.trim()) act(() => api('POST', '/api/categories', { name: name.trim(), parent_id: t.dataset.catadd === '' ? null : +t.dataset.catadd }));
    return;
  }
  if (t.dataset.fault) { S.fForm = { item_id: t.dataset.fault, unit: S.scanned?.id === +t.dataset.fault && S.scanned.u ? String(S.scanned.u) : '', description: '', severity: 'media' }; S.view = 'avarias'; return render(); }
  if (t.dataset.fall) { S.fAll = !S.fAll; return act(async () => { }); }
  if (t.dataset.fdel) { if (!confirm('Apagar esta avaria?')) return; return act(() => api('DELETE', `/api/faults/${t.dataset.fdel}`)); }
  if (t.dataset.qr) { const it = S.items.find(x => x.id === +t.dataset.qr); return openLabelDialog([it.id], it.name); }
  if (t.dataset.img) {
    const it = S.items.find(x => x.id === +t.dataset.img);
    return openImagePicker(it.name, r => act(async () => { await api('PUT', `/api/items/${it.id}/image`, { url: r.url, credit: r.credit }); }),
      it.has_image ? () => act(async () => { await api('DELETE', `/api/items/${it.id}/image`); }) : null);
  }
  if (t.dataset.ns) { const r = S.form.sugg[+t.dataset.ns]; S.form.image = S.form.image?.url === r.url ? null : r; return render(); }
  if (t.dataset.catitem) { S.form.category_id = t.dataset.catitem; S.iNew = true; render(); const n = $('#n-name'); n.scrollIntoView({ block: 'center' }); n.focus(); return; }
  if (t.dataset.catdel) { if (confirm('Apagar esta categoria?')) act(() => api('DELETE', `/api/categories/${t.dataset.catdel}`)); return; }
  if (t.dataset.rmtrip) return act(() => api('DELETE', `/api/projects/${pid}/trips/${t.dataset.rmtrip}`));
  if (t.dataset.rmcrew) return act(() => api('DELETE', `/api/projects/${pid}/employees/${t.dataset.rmcrew}`));
  if (t.dataset.delecat) { if (confirm('Apagar esta categoria? Os colaboradores ficam sem categoria.')) act(() => api('DELETE', `/api/employee-categories/${t.dataset.delecat}`)); return; }
  if (t.dataset.delemp) { if (confirm('Apagar este colaborador?')) act(async () => { await api('DELETE', `/api/employees/${t.dataset.delemp}`); S.eSel = null; S.eEdit = false; }); return; }
  if (t.dataset.delclient) { if (confirm('Apagar este cliente? Os projetos mantêm o nome como texto.')) act(() => { S.cSel = null; return api('DELETE', `/api/clients/${t.dataset.delclient}`); }); return; }
  if (t.dataset.delartist) { if (confirm('Apagar este artista?')) act(() => { S.aSel = null; return api('DELETE', `/api/artists/${t.dataset.delartist}`); }); return; }
  if (t.dataset.rmcontent) { S.form.content.splice(+t.dataset.rmcontent, 1); return render(); }
  if (t.dataset.rm) return act(() => api('PUT', `/api/projects/${pid}/lines/${t.dataset.rm}`, { qty: 0, warehouse_id: +t.dataset.wh }));
  if (t.dataset.xrm) return act(() => api('PUT', `/api/warehouses/${S.extCo || extWh()[0].id}/stock/${t.dataset.xrm}`, { qty: 0 }));
  if (t.dataset.delwh) { if (confirm('Apagar este armazém?')) act(() => api('DELETE', `/api/warehouses/${t.dataset.delwh}`)); return; }
  if (t.dataset.delitem) { if (confirm('Apagar este artigo?')) act(() => api('DELETE', `/api/items/${t.dataset.delitem}`)); return; }
  if (t.dataset.deluser) { if (confirm('Apagar este utilizador?')) act(() => api('DELETE', `/api/users/${t.dataset.deluser}`)); return; }
  ({
    portal: () => act(async () => { await api('POST', `/api/projects/${S.sel}/portal`, { enable: t.dataset.on === '1' }); }),
    portalMail: () => { const to = (document.getElementById('pt-email')?.value || '').trim(); S.ptEmail = to; return act(async () => { await api('POST', `/api/projects/${S.sel}/portal-send`, { to, origin: location.origin }); toast('Ligação enviada para ' + to + '.'); }); },
    cPortal: () => act(async () => { await api('POST', `/api/clients/${S.cSel}/portal`, { enable: t.dataset.on === '1' }); S.clients = await api('GET', '/api/clients'); }),
    cPortalMail: () => { const to = (document.getElementById('cp-email')?.value || '').trim(); S.cpEmail = to; return act(async () => { await api('POST', `/api/clients/${S.cSel}/portal-send`, { to, origin: location.origin }); toast('Ligação enviada para ' + to + '.'); }); },
    cPortalWa: () => {
      const c = S.clients.find(x => x.id === S.cSel) || {}, raw = (document.getElementById('cp-phone')?.value || '').trim(); S.cpPhone = raw;
      let d = raw.replace(/[^\d+]/g, ''); if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (d.length === 9) d = '351' + d;
      if (d.length < 10) return toast('Indique um número de telemóvel válido (ex.: 912 345 678).');
      window.open(`https://wa.me/${d}?text=${encodeURIComponent(`Olá! Pode ver os seus orçamentos, aprová-los e assinar os contratos aqui: ${location.origin}/p/${S.me.slug}/${c.portal_token}`)}`, '_blank', 'noopener');
    },
    portalWa: () => {
      const p = S.projects.find(x => x.id === S.sel) || {}, raw = (document.getElementById('pt-phone')?.value || '').trim(); S.ptPhone = raw;
      let d = raw.replace(/[^\d+]/g, ''); if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (d.length === 9) d = '351' + d;
      if (d.length < 10) return toast('Indique um número de telemóvel válido (ex.: 912 345 678).');
      const url = `${location.origin}/c/${S.me.slug}/${p.portal_token}`;
      window.open(`https://wa.me/${d}?text=${encodeURIComponent(`Olá! Pode ver o orçamento "${p.name}" e aprová-lo online aqui: ${url}`)}`, '_blank', 'noopener');
    },
    extraUsers: () => act(async () => { const n = parseInt($('#ex-qty').value, 10); if (!(n >= 0)) throw new Error('Indique um número de utilizadores extra.'); const r = await api('POST', '/api/billing/extra-users', { qty: n }); toast(`Utilizadores extra: ${r.extra}. Total permitido: ${r.max_users}.`); }),
    billing: () => act(async () => { const r = await api('POST', '/api/billing/portal'); location.href = r.url; }),
    copyPortal: () => { navigator.clipboard?.writeText(t.dataset.url).then(() => toast('Ligação copiada.'), () => prompt('Copie a ligação:', t.dataset.url)); },
    ical: () => act(async () => { S.ical = (await api('POST', '/api/ical', { enable: t.dataset.on === '1' })).token; }),
    importCsv: () => act(async () => {
      const f = $('#imp-file').files[0]; if (!f) throw new Error('Escolha um ficheiro CSV.');
      const rows = parseCsv(await f.text());
      S.impResult = await api('POST', '/api/import/' + $('#imp-kind').value, { rows });
      await load();
    }),
    loadAudit: () => act(async () => { S.audit = await api('GET', '/api/audit'); }),
    changePw: () => {
      const ov = document.createElement('div'); ov.className = 'overlay'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'Alterar palavra-passe');
      ov.innerHTML = `<div class="card" style="max-width:420px;margin:10vh auto"><h2>Alterar palavra-passe</h2>
        <label>Palavra-passe atual<input id="pw-cur" type="password" autocomplete="current-password"></label>
        <label>Nova palavra-passe (mín. 8 caracteres)<input id="pw-new" type="password" autocomplete="new-password" minlength="8"></label>
        <label>Repetir a nova palavra-passe<input id="pw-rep" type="password" autocomplete="new-password"></label>
        <p class="note" id="pw-err" style="color:var(--bad,#ff6b6b)" role="alert"></p>
        <div class="row"><button class="btn" id="pw-ok">Guardar</button><button class="btn ghost" id="pw-cancel">Cancelar</button></div></div>`;
      document.body.appendChild(ov); ov.querySelector('#pw-cur').focus();
      ov.querySelector('#pw-cancel').onclick = () => ov.remove();
      ov.querySelector('#pw-ok').onclick = async () => {
        const g = id => ov.querySelector(id).value, err = m => { ov.querySelector('#pw-err').textContent = m; };
        if (g('#pw-new') !== g('#pw-rep')) return err('As palavras-passe novas não coincidem.');
        try { await api('POST', '/api/password', { current: g('#pw-cur'), password: g('#pw-new') }); ov.remove(); toast('Palavra-passe alterada.'); await load(); render(); }
        catch (e) { err(e.message); }
      };
    },
    logout: () => act(async () => { await api('POST', '/api/logout'); S.me = null; S.projects = []; S.items = []; }),
    newProj: () => act(async () => { const p = await api('POST', '/api/projects', { name: 'Novo projeto', client: '', start: todayIso(), end: todayIso() }); S.sel = p.id; S.pOpen = true; }),
    delProj: () => { if (confirm('Apagar este projeto e as suas reservas?')) act(() => api('DELETE', `/api/projects/${pid}`)); },
    addLine: () => act(() => {
      const id = +$('#add-item').value, n = Math.max(1, parseInt($('#add-qty').value) || 1);
      if (item(id).kind === 'kit') return api('POST', `/api/projects/${pid}/add-kit`, { item_id: id, n, warehouse_id: +$('#add-wh').value });
      const wid = +$('#add-wh').value, have = S.projects.find(x => x.id === pid).lines.find(l => l.item_id === id && l.warehouse_id === wid)?.qty || 0;
      return api('PUT', `/api/projects/${pid}/lines/${id}`, { qty: have + n, warehouse_id: wid });
    }),
    scan: () => { S.menuOpen = false; openScanner(); },
    contractDefault: () => { const t = $('#co-contract'); if (t && S.co?.contract_default) t.value = S.co.contract_default; },
    menu: () => { S.menuOpen = !S.menuOpen; render(); },
    theme: () => { THEME = THEME === 'dark' ? 'light' : 'dark'; try { localStorage.setItem('rm-theme', THEME); } catch {} applyTheme(); render(); },
    addClient: () => act(async () => {
      await api('POST', '/api/clients', { ...S.cForm, discount: Math.min(100, Math.max(0, parseInt(S.cForm.discount) || 0)) });
      S.cNew = false; S.cForm = { zip: '', city: '', discount: '', kind: 'final', name: '', vat: '', address: '', contact: '', email: '', phone: '', notes: '' };
    }),
    addArtist: () => act(async () => {
      const F = S.aForm;
      await api('POST', '/api/artists', { name: F.name, genre: F.genre, contact: F.contact, email: F.email, phone: F.phone, fee_cents: euros(F.fee) || 0, commission_type: F.type, commission_value: commPayload(F.type, F.value) });
      S.aNew = false; S.aForm = { name: '', genre: '', contact: '', email: '', phone: '', fee: '', type: 'percent', value: '10' };
    }),
    addProjArtist: () => act(() => api('PUT', `/api/projects/${pid}/artists/${$('#add-artist').value}`, {})),
    addCrew: () => act(() => api('PUT', `/api/projects/${pid}/employees/${$('#add-crew').value}`, {})),
    addECat: () => act(async () => { const el = $('#ec-new'); await api('POST', '/api/employee-categories', { name: el.value }); }),
    addEmployee: () => act(async () => {
      const F = S.eForm;
      await api('POST', '/api/employees', { category_id: F.category_id ? +F.category_id : null, name: F.name, role: F.role, phone: F.phone, email: F.email, cost_day_cents: euros(F.cost) || 0, rate_day_cents: euros(F.rate) || 0 });
      S.eForm = { category_id: '', name: '', role: '', phone: '', email: '', cost: '', rate: '' }; S.eNew = false;
    }),
    addContent: () => { S.form.content.push({ child_id: +$('#c-item').value, qty: Math.max(1, parseInt($('#c-qty').value) || 1) }); render(); },
    addItem: () => act(async () => {
      const F = S.form;
      const created = await api('POST', '/api/items', { name: F.name, category_id: +(F.category_id || S.categories[0]?.id) || 0, kind: F.kind, stock: Object.fromEntries(intWh().map((w, k) => [w.id, parseInt((F.stock || {})[w.id] ?? (k === 0 ? 1 : 0)) || 0])), price_cents: euros(F.price) || 0, cost_cents: euros(F.cost) || 0, day_rule: F.rule, day_extra: num(F.extra) ?? 1, content: F.content });
      if (F.image) { try { await api('PUT', `/api/items/${created.id}/image`, { url: F.image.url, credit: F.image.credit }); } catch (e) { toast('Artigo criado, mas a imagem falhou: ' + e.message); } }
      S.iNew = false; S.form = { name: '', category_id: F.category_id, kind: 'simple', stock: {}, price: '10', cost: '0', rule: '', extra: '1', content: [] };
    }),
    labelsList: () => { const q = S.search.toLowerCase(); const l = S.items.filter(i => (S.cat === 'Todas' || i.cat === S.cat || i.cat.startsWith(S.cat + ' > ')) && i.name.toLowerCase().includes(q)); if (!l.length) return toast('Não há artigos na lista.'); openLabelDialog(l.map(i => i.id), `${l.length} artigo(s) da lista atual`); },
    addFault: () => act(async () => {
      const F = S.fForm;
      await api('POST', '/api/faults', { item_id: +F.item_id || 0, unit: F.unit, description: F.description, severity: F.severity });
      S.fForm = { item_id: '', unit: '', description: '', severity: 'media' }; toast('Avaria enviada.');
    }),
    sendSupport: () => act(async () => { await api('POST', '/api/support', { subject: $('#sp-s').value, message: $('#sp-m').value }); S.support = await api('GET', '/api/support'); toast('Pedido enviado. Obrigado!'); }),
    saveCompany: () => act(async () => {
      await api('PUT', '/api/company', { name: $('#co-name').value, address: $('#co-address').value, vat: $('#co-vat').value, phone: $('#co-phone').value, email: $('#co-email').value, iban: $('#co-iban').value, color: $('#co-color').value, color_dark: $('#co-color-dark').value, terms: $('#co-terms').value, contract: $('#co-contract').value, deposit_pct: +$('#co-dep').value || 30, balance_days: $('#co-bal').value === '' ? 30 : +$('#co-bal').value, reminders: $('#co-rem').checked });
      S.me = await api('GET', '/api/me'); toast('Dados da empresa guardados.');
    }),
    rmLogo: () => act(async () => { await api('DELETE', '/api/company/logo'); S.logoV = (S.logoV || 0) + 1; }),
    sendInvites: () => act(async () => {
      const r = (await api('POST', `/api/projects/${pid}/send-invites`)).summary;
      alert([`Convites enviados: ${r.sent}`, r.cancelled ? `Cancelamentos enviados: ${r.cancelled}` : '', r.no_email.length ? `Sem email: ${r.no_email.join(', ')}` : '', ...r.failed.map(f => `Falhou (${f.name}): ${f.error}`)].filter(Boolean).join('\n'));
    }),
    testMail: () => act(async () => { await api('POST', '/api/mail-test', { to: $('#m-to').value }); alert('Email de teste enviado.'); }),
    addExtItem: () => act(() => api('PUT', `/api/warehouses/${S.extCo || extWh()[0].id}/stock/${$('#x-item').value}`, { qty: Math.max(1, parseInt($('#x-qty').value) || 1) })),
    requestMissing: () => act(() => api('POST', `/api/projects/${pid}/request-missing`, { warehouse_id: +$('#req-wh').value })),
    addWh: () => act(() => api('POST', '/api/warehouses', { name: $('#w-name').value, external: $('#w-ext').value === '1', contact: $('#w-contact').value, email: $('#w-email').value, phone: $('#w-phone').value })),
    addTrip: () => act(() => api('POST', `/api/projects/${pid}/trips`, { km: 0, round_trip: true })),
    addSched: () => act(async () => { const b = { day: $('#sc-day').value, start_time: $('#sc-start').value, end_time: $('#sc-end').value, label: $('#sc-label').value }; S.schF = { day: b.day, start: b.start_time, end: b.end_time }; await api('POST', `/api/projects/${pid}/schedule`, b); }),
    delSched: () => act(() => api('DELETE', `/api/projects/${pid}/schedule/${t.dataset.sid}`)),
    mAdd: () => act(async () => { const b = { item_id: +$('#m-item').value || 0, title: $('#m-title').value, unit: $('#m-unit').value, every_days: parseInt($('#m-every').value, 10) || 0, next_due: $('#m-next').value || null }; S.mForm = { item_id: b.item_id, every: b.every_days }; await api('POST', '/api/maintenance', b); S.mForm = { every: b.every_days }; }),
    mDone: () => { const n = prompt('Notas (opcional): o que foi feito?', ''); if (n === null) return; const c = prompt('Custo em € (opcional):', ''); if (c === null) return; act(() => api('POST', `/api/maintenance/${t.dataset.mid}/done`, { notes: n, cost_cents: Math.round((parseFloat(String(c).replace(',', '.')) || 0) * 100) })); },
    mDel: () => { if (confirm('Apagar esta tarefa? O histórico já registado mantém-se.')) act(() => api('DELETE', `/api/maintenance/${t.dataset.mid}`)); },
    onbHide: () => { try { localStorage.setItem(onbKey(), '1'); } catch {} S.onb = null; render(); },
    pClose: () => { S.pOpen = false; render(); },
    tplOpen: () => { S.tplOpen = { src: t.dataset.src || '' }; S.sel = null; S.view = 'projetos'; render(); window.scrollTo(0, 0); },
    tplClose: () => { S.tplOpen = null; render(); },
    tplGo: () => act(async () => {
      const src = $('#tp-src').value; if (!src) throw new Error('Escolha o modelo ou o projeto a copiar.');
      const start = $('#tp-start').value; if (!start) throw new Error('Indique a data de início.');
      const name = $('#tp-name').value.trim(), [k, id] = src.split(':');
      const p = k === 't' ? await api('POST', `/api/templates/${id}/use`, { name, start }) : await api('POST', `/api/projects/${id}/duplicate`, { name, start });
      S.tplOpen = null; S.sel = p.id; S.pOpen = true; S.view = 'projetos'; toast(p.skipped ? `Projeto criado. ${p.skipped} linha(s) ignorada(s) porque já não existem.` : 'Projeto criado.');
    }),
    tplDel: () => { if (confirm('Apagar este modelo?')) act(() => api('DELETE', '/api/templates/' + t.dataset.id)); },
    tplSave: () => { const n = prompt('Nome do modelo:', S.projects.find(x => x.id === S.sel)?.name || ''); if (n) act(async () => { await api('POST', '/api/templates', { project_id: S.sel, name: n }); toast('Modelo guardado.'); }); },
    copyMsg: () => { const p = S.projects.find(x => x.id === S.sel), c = p?.crew.find(x => x.employee_id === +t.dataset.eid); if (!c) return; const m = crewMsg(p, c); navigator.clipboard?.writeText(m).then(() => toast('Mensagem copiada.'), () => prompt('Copie a mensagem:', m)); },
    goImport: () => { S.impKind = t.dataset.kind; S.imp = null; S.impCheck = null; S.impResult = null; S.view = 'utilizadores'; S.sel = null; render(); setTimeout(() => document.getElementById('imp-kind')?.scrollIntoView({ block: 'center' }), 50); },
    onbGo: () => { S.view = t.dataset.v; S.sel = null; render(); window.scrollTo(0, 0); },
    whClose: () => { S.newKey = ''; S.newSecret = ''; render(); },
    keyGen: () => { if (S.apk?.has_key && !confirm('Gerar uma nova chave? A atual deixa de funcionar.')) return; return act(async () => { const r = await api('POST', '/api/apikey'); S.newKey = r.key; }); },
    keyRevoke: () => { if (confirm('Revogar a chave de API? As integrações que a usam deixam de funcionar.')) act(async () => { await api('DELETE', '/api/apikey'); S.newKey = ''; }); },
    whAdd: () => act(async () => { const r = await api('POST', '/api/webhooks', { url: $('#wh-url').value, events: [...document.querySelectorAll('[data-whev]:checked')].map(x => x.dataset.whev) }); S.newSecret = r.created.secret; }),
    whTest: () => act(async () => { const r = await api('POST', `/api/webhooks/${t.dataset.id}/test`); toast('Teste: ' + r.status); }),
    whToggle: () => act(() => api('PUT', `/api/webhooks/${t.dataset.id}`, { active: t.dataset.on === '1' })),
    whRotate: () => { if (confirm('Gerar um novo segredo? O atual deixa de ser válido.')) act(async () => { const r = await api('POST', `/api/webhooks/${t.dataset.id}/rotate`); S.newSecret = r.created.secret; }); },
    whDel: () => { if (confirm('Apagar este webhook?')) act(() => api('DELETE', `/api/webhooks/${t.dataset.id}`)); },
    ixConnect: () => act(async () => { S.inv = await api('POST', '/api/invoicing/invoicexpress', { account: $('#ix-account').value, api_key: $('#ix-key').value }); toast('Ligado ao InvoiceXpress.'); }),
    vdConnect: () => act(async () => { S.inv = await api('POST', '/api/invoicing/vendus', { api_key: $('#vd-key').value, register_id: $('#vd-reg').value }); toast('Ligado ao Vendus.'); }),
    invDisconnect: () => { const n = t.dataset.p === 'vendus' ? 'Vendus' : 'InvoiceXpress'; if (confirm(`Desligar do ${n}? Os orçamentos já criados mantêm-se.`)) act(() => api('DELETE', '/api/invoicing/' + t.dataset.p)); },
    moConnect: () => act(async () => {
      const r = await api('POST', '/api/moloni/connect', { client_id: $('#mo-id').value, client_secret: $('#mo-secret').value, username: $('#mo-user').value, password: $('#mo-pass').value });
      if (r.need_company) { S.moCompanies = r.need_company; return; }
      S.moCompanies = null; toast('Ligado ao Moloni.');
    }),
    moPick: () => act(async () => {
      const sel = $('#mo-company'); await api('POST', '/api/moloni/connect', { company_id: +sel.value, company_name: sel.options[sel.selectedIndex].text });
      S.moCompanies = null; toast('Ligado ao Moloni.');
    }),
    moDisconnect: () => { if (confirm('Desligar do Moloni? Os orçamentos já criados no Moloni mantêm-se.')) act(() => api('DELETE', '/api/moloni')); },
    exportMoloni: () => act(async () => {
      const go = async force => {
        try { return await api('POST', `/api/projects/${pid}/invoicing`, force ? { force: true } : {}); }
        catch (e) { if (/já foi exportado/.test(e.message) && confirm(e.message + '\n\nCriar um orçamento novo?')) return go(true); throw e; }
      };
      if (!confirm(`Criar este orçamento no ${S.settings.inv_name || 'Moloni'}?`)) return;
      const r = await go(false);
      if (r) toast(r.warning || `Orçamento criado no ${S.settings.inv_name || 'Moloni'} (nº ${r.number || r.doc_id}).`);
    }),
    saveSettings: () => act(() => api('PUT', '/api/settings', { km_rate_cents: perKm($('#s-rate').value), km_cost_cents: perKm($('#s-cost').value) })),
    addUser: () => act(() => api('POST', '/api/users', { name: $('#u-name').value, email: $('#u-email').value, role: $('#u-role').value, password: $('#u-pw').value, employee_id: $('#u-emp').value ? +$('#u-emp').value : null })),
  })[t.dataset.act]?.();
});
document.addEventListener('click', e => {
  const r = e.target.closest?.('tr[data-item]'); if (!r || S.view !== 'inventario' || S.invSel) return;
  if (e.target.closest('input,select,textarea,button,a,label')) return;
  S.invSel = +r.dataset.item; S.iEdit = false; render(); window.scrollTo(0, 0);
  if (S.me.role !== 'funcionario') api('GET', `/api/maintenance/history?item=${S.invSel}`).then(h => { (S.hist = S.hist || {})[S.invSel] = h; render(); }).catch(() => {});
});
document.addEventListener('keydown', e => {
  const cr = e.target.closest?.('[data-cshow],[data-cproj],[data-ashow],[data-aproj],[data-sshow],[data-sproj]');
  if (cr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); cr.click(); return; }
  const r = e.target.closest?.('[data-proj]');
  if (r && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); S.sel = +r.dataset.proj; S.pOpen = true; render(); }
});
document.addEventListener('click', e => { if (e.target.matches?.('input[readonly]')) e.target.select(); });
document.addEventListener('change', e => {
  const el = e.target, pid = S.sel;
  if (el.dataset?.sch) return act(() => api('PUT', `/api/projects/${pid}/schedule/${el.dataset.sid}`, { [el.dataset.sch]: el.value }));
  if (el.id === 'inv-provider') return act(async () => { S.inv = await api('PUT', '/api/invoicing', { provider: el.value }); });
  if (el.closest('[data-pid]')) {
    if (el.dataset.crew) {
      const k = el.dataset.crew, v = (k === 'role' || k === 'vehicle') ? el.value : k === 'days' ? Math.max(1, parseInt(el.value) || 1) : euros(el.value) || 0;
      return act(() => api('PUT', `/api/projects/${pid}/employees/${el.dataset.eid}`, { [k]: v }));
    }
    if (el.dataset.trip) {
      const k = el.dataset.trip, v = k === 'description' ? el.value : k === 'round_trip' ? el.checked : k === 'km' ? Math.max(0, parseInt(el.value) || 0) : perKm(el.value);
      return act(() => api('PUT', `/api/projects/${pid}/trips/${el.dataset.tid}`, { [k]: v }));
    }
    if (el.dataset.artfee) return act(() => api('PUT', `/api/projects/${pid}/artists/${el.dataset.artfee}`, { fee_cents: euros(el.value) || 0 }));
    if (el.dataset.line) { const id = +el.dataset.line, n = Math.max(0, parseInt(el.value) || 0); return act(() => api('PUT', `/api/projects/${pid}/lines/${id}`, { qty: n, warehouse_id: +el.dataset.wh })); }
    if (el.dataset.cc) return act(() => api('PUT', `/api/projects/${pid}/company-costs/${el.dataset.cc}`, { cost_cents: euros(el.value) || 0 }));
    if (el.dataset.linewh) return act(() => api('PUT', `/api/projects/${pid}/lines/${el.dataset.linewh}`, { warehouse_id: +el.dataset.wh, move_to: +el.value }));
    if (el.id === 'f-clientsel') return act(() => api('PUT', `/api/projects/${pid}`, el.value ? { client_id: +el.value } : { client_id: null }));
    if (el.id === 'f-client') return act(() => api('PUT', `/api/projects/${pid}`, { client: el.value, client_id: null }));
    if (el.id === 'sub-company') return act(() => api('PUT', `/api/projects/${pid}`, { sub_company_id: el.value ? +el.value : null }));
    if (el.id === 'sub-cost') return act(() => api('PUT', `/api/projects/${pid}`, { sub_cost_cents: euros(el.value) || 0 }));
    if (el.id === 'sub-scope') return act(() => api('PUT', `/api/projects/${pid}`, { sub_scope: el.value }));
    if (el.id === 'sub-showclient') return act(() => api('PUT', `/api/projects/${pid}`, { sub_show_client: el.checked }));
    const map = { 'f-location': 'location', 'f-lodging': 'lodging', 'f-meals': 'meals', 'f-name': 'name', 'f-client': 'client', 'f-start': 'start', 'f-end': 'end', 'f-status': 'status' };
    if (map[el.id]) return act(() => api('PUT', `/api/projects/${pid}`, { [map[el.id]]: el.value }));
    if (el.id === 'f-discount') return act(() => api('PUT', `/api/projects/${pid}`, { discount: Math.min(100, Math.max(0, parseInt(el.value) || 0)) }));
  }
  if (el.id === 'cat') { S.cat = el.value; return render(); }
  const crow = el.closest('tr[data-cat]');
  if (crow && el.dataset.cname !== undefined) return act(() => api('PUT', `/api/categories/${crow.dataset.cat}`, { name: el.value }));
  if (crow && el.dataset.cparent !== undefined) return act(() => api('PUT', `/api/categories/${crow.dataset.cat}`, { parent_id: el.value === '' ? null : +el.value }));
  if (el.id === 'c-kindf') { S.cKind = el.value; return render(); }
  if (el.id === 'c-kind') { S.cForm.kind = el.value; return; }
  if (el.id === 'a-type') { S.aForm.type = el.value; return render(); }
  if (el.id === 'e-catf') { S.eCat = el.value; return render(); }
  if (el.id === 'e-cat') { S.eForm.category_id = el.value; return; }
  const ecrow = el.closest('[data-ecat]');
  if (ecrow) {
    const k = el.dataset.ec, c = S.empCats.find(x => x.id === +ecrow.dataset.ecat);
    if (k === 'name') return act(() => api('PUT', `/api/employee-categories/${c.id}`, { name: el.value }));
    if (c.employees && !confirm(`Aplicar este valor aos ${c.employees} colaboradores desta categoria?`)) return render();
    return act(async () => { const r = await api('PUT', `/api/employee-categories/${c.id}`, { [k === 'cost' ? 'cost_day_cents' : 'rate_day_cents']: euros(el.value) || 0 }); toast(r.applied ? `Valor aplicado a ${r.applied} colaborador(es).` : 'Valor da categoria guardado.'); });
  }
  const erow = el.closest('tr[data-emp]');
  if (erow) {
    const g = k => erow.querySelector(`[data-e=${k}]`).value;
    return act(() => api('PUT', `/api/employees/${erow.dataset.emp}`, { category_id: g('cat') ? +g('cat') : null, name: g('name'), role: g('role'), phone: g('phone'), email: g('email'), cost_day_cents: euros(g('cost')) || 0, rate_day_cents: euros(g('rate')) || 0 }));
  }
  const clrow = el.closest('[data-client]');
  if (clrow) {
    const g = k => clrow.querySelector(`[data-c=${k}]`).value;
    return act(() => api('PUT', `/api/clients/${clrow.dataset.client}`, { name: g('name'), vat: g('vat'), address: g('address'), contact: g('contact'), email: g('email'), phone: g('phone'), notes: g('notes'), zip: g('zip'), city: g('city'), discount: Math.min(100, Math.max(0, parseInt(g('discount')) || 0)) }));
  }
  const arow = el.closest('tr[data-artist]');
  if (arow) {
    const g = k => arow.querySelector(`[data-a=${k}]`).value, type = g('type');
    return act(() => api('PUT', `/api/artists/${arow.dataset.artist}`, { name: g('name'), genre: g('genre'), contact: g('contact'), email: g('email'), phone: g('phone'), fee_cents: euros(g('fee')) || 0, commission_type: type, commission_value: commPayload(type, g('value')) }));
  }
  if (el.id === 'n-kind') { S.form.kind = el.value; S.form.content = []; return render(); }
  if (el.id === 'st-filter') { S.stFilter = el.value; return render(); }
  if (el.id === 'add-wh') { S.addWh = +el.value; return render(); }
  if (el.id === 'ext-co') { S.extCo = +el.value; return render(); }
  const xr = el.closest('tr[data-xitem]');
  if (xr) { const co = S.extCo || extWh()[0].id; return act(() => api('PUT', `/api/warehouses/${co}/stock/${xr.dataset.xitem}`, { qty: Math.max(0, parseInt(xr.querySelector('[data-xq]').value) || 0) })); }
  if (el.id === 'inv-from' || el.id === 'inv-from2') { S.invFrom = el.value || todayIso(); if (S.invTo && S.invTo < S.invFrom) S.invTo = S.invFrom; return render(); }
  if (el.id === 'inv-to' || el.id === 'inv-to2') { S.invTo = el.value || ''; return render(); }
  if (el.id === 'cal-wh') { S.calWh = el.value; return act(async () => { }); }
  const whr = el.closest('tr[data-whrow]');
  if (whr) { const g = k => whr.querySelector(`[data-w=${k}]`).value; return act(() => api('PUT', `/api/warehouses/${whr.dataset.whrow}`, { name: g('name'), contact: g('contact'), email: g('email'), phone: g('phone') })); }
  if (el.id === 'cal-item') { S.calItem = +el.value; return act(async () => { }); }
  if (el.id === 'cal-from' && el.value) { S.calFrom = el.value; return act(async () => { }); }
  const row = el.closest('tr[data-item]');
  if (row) {
    const g = f => row.querySelector(`[data-f=${f}]`)?.value;
    const it = item(+row.dataset.item);
    return act(() => api('PUT', `/api/items/${it.id}`, { name: g('name'), category_id: +g('category_id') || it.category_id, kind: it.kind, stock: it.kind === 'kit' ? undefined : Object.fromEntries([...row.querySelectorAll('[data-f=stock]')].map(x => [x.dataset.wid, parseInt(x.value) || 0])), price_cents: euros(g('price')) || 0, cost_cents: euros(g('cost')) || 0, day_rule: g('day_rule') ?? it.day_rule, day_extra: num(g('day_extra')) ?? it.day_extra }));
  }
});
document.addEventListener('input', e => {
  const ef = { 'e-name': 'name', 'e-role': 'role', 'e-phone': 'phone', 'e-email': 'email', 'e-cost': 'cost', 'e-rate': 'rate' }[e.target.id];
  if (ef) { S.eForm[ef] = e.target.value; return; }
  if (e.target.id === 'e-search') { S.eSearch = e.target.value; const p = e.target.selectionStart; render(); const x = $('#e-search'); x.focus(); x.setSelectionRange(p, p); return; }
  if (e.target.id === 'c-kind') { S.cForm.kind = e.target.value; return; }
  const cf = { 'c-name': 'name', 'c-vat': 'vat', 'c-address': 'address', 'c-contact': 'contact', 'c-email': 'email', 'c-phone': 'phone', 'c-notes': 'notes', 'c-discount': 'discount', 'c-zip': 'zip', 'c-city': 'city' }[e.target.id];
  if (cf) { S.cForm[cf] = e.target.value; return; }
  if (e.target.id === 'c-search') { S.cSearch = e.target.value; const p = e.target.selectionStart; render(); const x = $('#c-search'); x.focus(); x.setSelectionRange(p, p); return; }
  const af = { 'a-name': 'name', 'a-genre': 'genre', 'a-contact': 'contact', 'a-email': 'email', 'a-phone': 'phone', 'a-fee': 'fee', 'a-value': 'value' }[e.target.id];
  if (af) { S.aForm[af] = e.target.value; return; }
  if (e.target.id === 's-search') { S.sSearch = e.target.value; const p = e.target.selectionStart; render(); const x = $('#s-search'); x.focus(); x.setSelectionRange(p, p); return; }
  if (e.target.id === 'a-search') { S.aSearch = e.target.value; const p = e.target.selectionStart; render(); const x = $('#a-search'); x.focus(); x.setSelectionRange(p, p); return; }
  const ff = { 'f-item': 'item_id', 'f-unit': 'unit', 'f-sev': 'severity', 'f-desc': 'description' }[e.target.id];
  if (ff) { S.fForm[ff] = e.target.value; return; }
  const f = { 'n-name': 'name', 'n-cat': 'category_id', 'n-price': 'price', 'n-cost': 'cost', 'n-rule': 'rule', 'n-extra': 'extra' }[e.target.id];
  if (f) { S.form[f] = e.target.value; return; }
  if (e.target.dataset.nstock) { (S.form.stock ||= {})[e.target.dataset.nstock] = e.target.value; return; }
  if (e.target.id !== 'search') return;
  S.search = e.target.value; const pos = e.target.selectionStart; render();
  const s = $('#search'); s.focus(); s.setSelectionRange(pos, pos);
});

function shrinkLogo(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onerror = () => rej(new Error('Não foi possível ler a imagem.'));
    fr.onload = () => {
      const im = new Image();
      im.onerror = () => rej(new Error('Imagem inválida.'));
      im.onload = () => {
        const k = Math.min(1, 700 / im.width, 300 / im.height), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(im.width * k)); c.height = Math.max(1, Math.round(im.height * k));
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        let d = c.toDataURL('image/png');
        if (d.length > 1.1e6) d = c.toDataURL('image/jpeg', .88);
        res(d);
      };
      im.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
document.addEventListener('change', async e => {
  if (e.target.id === 'co-logo' && e.target.files[0]) {
    const f = e.target.files[0];
    return act(async () => { await api('POST', '/api/company/logo', { data: await shrinkLogo(f) }); S.logoV = (S.logoV || 0) + 1; toast('Logótipo guardado.'); });
  }
  if (e.target.dataset.fstatus) {
    const f = S.faults.find(x => x.id === +e.target.dataset.fstatus); let resolution = f.resolution;
    if (e.target.value === 'resolvida') { const r = prompt('Como foi resolvida? (opcional)', f.resolution || ''); if (r !== null) resolution = r; }
    return act(() => api('PUT', `/api/faults/${f.id}`, { status: e.target.value, resolution }));
  }
  if (e.target.id !== 'n-name') return;
  const name = e.target.value.trim(), F = S.form;
  if (name.length < 2) { F.sugg = null; F.image = null; F.suggFor = ''; return render(); }
  if (F.suggFor === name) return;
  F.suggFor = name; F.image = null;
  try { F.sugg = await searchImg(name); } catch { F.sugg = null; }
  if (S.form === F && F.suggFor === name) render();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => { });
/* Barra do sistema: sessão de suporte (superutilizador) e avisos da plataforma */
const impName = () => { const m = /(?:^|; )imp=([^;]*)/.exec(document.cookie); return m ? decodeURIComponent(m[1]) : ''; };
async function sysBar() {
  let bar = document.getElementById('sysbar');
  if (!S.me) { bar?.remove(); return; }
  if (S.ann === undefined) { S.ann = []; api('GET', '/api/announcements').then(a => { S.ann = a; sysBar(); }).catch(() => { }); }
  let seen = []; try { seen = JSON.parse(localStorage.getItem('annSeen') || '[]'); } catch { }
  const parts = [];
  if (typeof offlineBar === 'function') { const ob = offlineBar(); if (ob) parts.push(ob); }
  if (impName()) parts.push(`<div class="sysb" style="background:#b45309;color:#fff"><span><b>Sessão de suporte</b>: está a ver ${esc(impName())} como superutilizador. As suas ações ficam registadas.</span><button class="btn small" data-sys="endimp">Terminar</button></div>`);
  for (const a of S.ann || []) if (!seen.includes(a.id)) parts.push(`<div class="sysb" style="background:${a.level === 'warn' ? '#92400e' : '#1e3a5f'};color:#fff"><span>${esc(a.text)}</span><button class="btn ghost small" data-sys="ann" data-id="${a.id}" style="color:#fff">Fechar</button></div>`);
  if (!parts.length) { bar?.remove(); return; }
  if (!bar) { bar = document.createElement('div'); bar.id = 'sysbar'; bar.style.cssText = 'position:sticky;top:0;z-index:60'; document.body.prepend(bar); }
  bar.innerHTML = parts.join('');
}
document.addEventListener('click', async ev => {
  const b = ev.target.closest('[data-sys]'); if (!b) return;
  if (b.dataset.sys === 'ann') { let seen = []; try { seen = JSON.parse(localStorage.getItem('annSeen') || '[]'); } catch { } seen.push(+b.dataset.id); try { localStorage.setItem('annSeen', JSON.stringify(seen.slice(-50))); } catch { } sysBar(); }
  if (b.dataset.sys === 'endimp') { try { await api('POST', '/api/logout'); } catch { } document.cookie = 'imp=; Path=/; Max-Age=0'; window.close(); location.href = '/super'; }
});
const render1 = render; render = function () { render1(); sysBar(); };
(async () => {
  try { S.me = await api('GET', '/api/me'); await load(); } catch { S.me = null; }
  render();
})();
