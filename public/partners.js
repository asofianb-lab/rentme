'use strict';
/* Rede de parceiros: empresas que usam a mesma app ligam-se por convite, trocam pedidos de material / ordens de serviço
   e partilham projetos. Usa os globais de app.js (S, api, act, render, esc, eur, euros, fmt, toast...). */
S.partners = { me: {}, links: [], incoming: [], outgoing: [], shares_in: [], shares_out: [], warehouses: [] };
async function loadPartners() { if (S.me.role === 'funcionario') return; S.partners = await api('GET', '/api/partners').catch(() => S.partners); }
const ptPending = () => (S.partners.incoming || []).filter(r => r.status === 'enviado').length + (S.partners.links || []).filter(l => l.incoming).length;
const ptPill = s => `<span class="pill ${{ enviado: 'warn', aceite: 'good', recusado: 'bad', cancelado: 'muted', ativa: 'good', pendente: 'warn' }[s] || 'muted'}">${{ enviado: 'Por responder', aceite: 'Aceite', recusado: 'Recusado', cancelado: 'Cancelado', ativa: 'Ativa', pendente: 'Pendente' }[s] || esc(s)}</span>`;
const ptKind = k => k === 'servico' ? 'Ordem de serviço' : 'Pedido de material';
const ptLines = ls => (ls || []).map(l => `${l.qty}× ${l.name}`).join(', ');

/* Bloco no projeto: enviar pedidos na app às empresas ligadas e partilhar o projeto */
function partnerBlock(p) {
  const P = S.partners; if (!P.links || !P.links.some(l => l.status === 'ativa')) return '';
  const sends = P.warehouses.filter(w => P.links.some(l => l.slug === w.partner_slug && l.status === 'ativa')).flatMap(w => {
    const out = [];
    if (p.lines.some(l => l.warehouse_id === w.id)) out.push({ w, kind: 'material' });
    if (p.sub_company_id === w.id) out.push({ w, kind: 'servico' });
    return out;
  });
  const reqs = P.outgoing.filter(r => r.from_project_id === p.id), shares = P.shares_out.filter(s => s.project_id === p.id);
  const free = P.links.filter(l => l.status === 'ativa' && !shares.some(s => s.to_slug === l.slug));
  return `<div class="card" style="margin-top:14px;background:var(--bg)"><h2 style="font-size:16px">Parceiros na Rentcase</h2>
    <p class="note">Empresas que também usam a app recebem o pedido diretamente, respondem aqui e, ao aceitar, o projeto é criado na empresa delas.</p>
    ${sends.length ? `<div class="row">${sends.map(x => `<button class="btn small" data-pt="send" data-wid="${x.w.id}" data-kind="${x.kind}">${x.kind === 'servico' ? 'Enviar ordem de serviço' : 'Enviar pedido de material'} a ${esc(x.w.name)}</button>`).join('')}</div>` : '<p class="note">Para enviar um pedido, passe material deste projeto para uma empresa ligada (em "Fornecedores") ou subcontrate o projeto a essa empresa.</p>'}
    ${reqs.length ? `<div class="scroll" style="margin-top:8px"><table><thead><tr><th>Pedido</th><th>Para</th><th>Estado</th></tr></thead><tbody>${reqs.map(r => `<tr><td>${ptKind(r.kind)}<br><span class="note">${esc(ptLines(r.lines))}</span></td><td>${esc(r.to_name)}</td><td>${ptPill(r.status)}${r.quoted_cents != null ? `<br><span class="note">Valor: ${eur(r.quoted_cents)}</span>` : ''}${r.reply_note ? `<br><span class="note">${esc(r.reply_note)}</span>` : ''}${r.status === 'enviado' ? ` <button class="btn ghost small danger" data-pt="cancelreq" data-id="${r.id}">Cancelar</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="row" style="margin-top:10px">${free.length ? `<select id="pt-share-sel" aria-label="Empresa parceira">${free.map(l => `<option value="${esc(l.slug)}">${esc(l.name)}</option>`).join('')}</select><button class="btn ghost small" data-pt="share" data-pid="${p.id}">Partilhar este projeto</button>` : ''}
      ${shares.map(s => `<span class="pill good">Partilhado com ${esc(s.to_name)} <button class="btn ghost small" data-pt="unshare" data-id="${s.id}" aria-label="Deixar de partilhar">×</button></span>`).join('')}</div>
    ${shares.length ? '<p class="note">A empresa parceira vê o nome, as datas, o local, o estado e o material que lhe pediu. Nunca vê preços nem o cliente.</p>' : ''}</div>`;
}

function viewPartners() {
  const P = S.partners, admin = S.me.role === 'admin', inv = P.links.filter(l => l.incoming), act_ = P.links.filter(l => l.status === 'ativa'), sent = P.links.filter(l => l.status === 'pendente' && !l.incoming);
  const incoming = P.incoming.map(r => `<tr><td><b>${esc(r.from_name)}</b><br><span class="note">${ptKind(r.kind)}</span></td>
    <td><b>${esc(r.project_name)}</b><br><span class="note">${fmt(r.start)} – ${fmt(r.end)}${r.location ? ' · ' + esc(r.location) : ''}</span><br><span class="note">${esc(ptLines(r.lines))}</span>${r.message ? `<br><span class="note">${esc(r.message)}</span>` : ''}</td>
    <td>${ptPill(r.status)}${r.status === 'aceite' ? `<br><button class="btn ghost small" data-pt="openproj" data-id="${r.to_project_id}">Abrir projeto</button>${r.unmatched.length ? `<br><span class="note">Sem correspondência no inventário: ${esc(r.unmatched.join(', '))}</span>` : ''}` : ''}${r.status !== 'enviado' && r.reply_note ? `<br><span class="note">${esc(r.reply_note)}</span>` : ''}</td>
    <td>${r.status === 'enviado' ? `<div class="row"><input id="pq-val-${r.id}" class="num" type="number" min="0" step="0.01" placeholder="Valor € (opcional)" aria-label="Valor a cobrar"><input id="pq-note-${r.id}" placeholder="Nota (opcional)" maxlength="500" aria-label="Nota"><button class="btn small" data-pt="accept" data-id="${r.id}">Aceitar</button><button class="btn ghost small danger" data-pt="refuse" data-id="${r.id}">Recusar</button></div>` : ''}</td></tr>`).join('');
  const outgoing = P.outgoing.map(r => `<tr><td><b>${esc(r.to_name)}</b><br><span class="note">${ptKind(r.kind)}</span></td><td><b>${esc(r.project_name)}</b><br><span class="note">${fmt(r.start)} – ${fmt(r.end)}</span><br><span class="note">${esc(ptLines(r.lines))}</span></td><td>${ptPill(r.status)}${r.quoted_cents != null ? `<br><span class="note">Valor: ${eur(r.quoted_cents)}</span>` : ''}${r.reply_note ? `<br><span class="note">${esc(r.reply_note)}</span>` : ''}</td><td>${r.status === 'enviado' ? `<button class="btn ghost small danger" data-pt="cancelreq" data-id="${r.id}">Cancelar</button>` : ''}</td></tr>`).join('');
  return `<div class="head"><div><h1>Parceiros Rentcase</h1><p>Empresas que também usam a app: trocam pedidos de material e ordens de serviço e partilham projetos, sem emails nem PDFs.</p></div></div>
  <div class="card"><h2>A sua empresa</h2><p>Código para as outras empresas o encontrarem: <code style="font-size:16px">${esc(P.me.slug || '')}</code></p>
    ${admin ? `<div class="row" style="margin-top:8px"><input id="pt-slug" placeholder="Código da empresa parceira" maxlength="30" aria-label="Código da empresa parceira"><button class="btn" data-pt="invite">Enviar convite</button></div><p class="note">Peça o código à empresa parceira. Quando ela aceitar, aparece aqui como ligada e passa a existir como fornecedor e cliente na sua conta.</p>` : '<p class="note">Só os administradores gerem as ligações.</p>'}
    ${inv.length ? `<h3 style="margin-top:14px">Convites recebidos</h3>${inv.map(l => `<div class="row" style="margin:6px 0"><b>${esc(l.name)}</b> <span class="note">(${esc(l.slug)})</span>${admin ? `<button class="btn small" data-pt="linkok" data-id="${l.id}">Aceitar</button><button class="btn ghost small danger" data-pt="linkdel" data-id="${l.id}">Recusar</button>` : ''}</div>`).join('')}` : ''}
    ${sent.length ? `<p class="note" style="margin-top:10px">Convites enviados, à espera de resposta: ${sent.map(l => esc(l.name)).join(', ')}. ${admin ? sent.map(l => `<button class="btn ghost small" data-pt="linkdel" data-id="${l.id}">Cancelar ${esc(l.name)}</button>`).join(' ') : ''}</p>` : ''}</div>
  <div class="card" style="margin-top:16px"><h2>Empresas ligadas</h2>${act_.length ? `<div class="scroll"><table><thead><tr><th>Empresa</th><th>Código</th><th></th></tr></thead><tbody>${act_.map(l => `<tr><td><b>${esc(l.name)}</b></td><td>${esc(l.slug)}</td><td>${admin ? `<button class="btn ghost small danger" data-pt="linkdel" data-id="${l.id}" data-end="1">Terminar ligação</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda não há empresas ligadas.</p>'}</div>
  <div class="card" style="margin-top:16px"><h2>Pedidos recebidos${ptPending() ? ` (${P.incoming.filter(r => r.status === 'enviado').length} por responder)` : ''}</h2>${P.incoming.length ? `<div class="scroll"><table><thead><tr><th>De</th><th>Pedido</th><th>Estado</th><th></th></tr></thead><tbody>${incoming}</tbody></table></div>
    <p class="note">Ao aceitar, é criado um projeto na sua empresa com o material pedido (o que existir no seu inventário com o mesmo nome) e o valor indicado passa para a empresa que pediu, como custo do fornecedor.</p>` : '<p class="note">Sem pedidos recebidos.</p>'}</div>
  <div class="card" style="margin-top:16px"><h2>Pedidos enviados</h2>${P.outgoing.length ? `<div class="scroll"><table><thead><tr><th>Para</th><th>Pedido</th><th>Estado</th><th></th></tr></thead><tbody>${outgoing}</tbody></table></div><p class="note">Os pedidos são enviados a partir do projeto (cartão "Parceiros na Rentcase").</p>` : '<p class="note">Ainda não enviou pedidos. Envie-os a partir de um projeto.</p>'}</div>
  <div class="card" style="margin-top:16px"><h2>Projetos partilhados consigo</h2>${P.shares_in.length ? `<div class="scroll"><table><thead><tr><th>Empresa</th><th>Projeto</th><th>Datas</th><th>Estado</th><th>O seu material</th></tr></thead><tbody>${P.shares_in.map(s => s.removed ? `<tr><td>${esc(s.from_name)}</td><td colspan="4" class="note">Projeto já não existe.</td></tr>` : `<tr><td>${esc(s.from_name)}</td><td><b>${esc(s.project)}</b>${s.location ? `<br><span class="note">${esc(s.location)}</span>` : ''}</td><td>${fmt(s.start)} – ${fmt(s.end)}</td><td><span class="pill muted">${esc(s.status)}</span></td><td>${s.lines.length ? esc(ptLines(s.lines)) : '<span class="note">—</span>'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Nenhuma empresa partilhou projetos consigo.</p>'}</div>`;
}

document.addEventListener('click', e => {
  const b = e.target.closest('[data-pt]'); if (!b) return;
  const a = b.dataset.pt, id = +b.dataset.id || 0, $v = sel => (document.querySelector(sel)?.value || '').trim();
  if (a === 'invite') return act(async () => { S.partners = await api('POST', '/api/partners/invite', { slug: $v('#pt-slug').toLowerCase() }); toast('Convite enviado. Se a outra empresa já o tinha enviado, a ligação ficou ativa.'); });
  if (a === 'linkok') return act(async () => { S.partners = await api('POST', `/api/partners/links/${id}`, {}); toast('Ligação ativa.'); });
  if (a === 'linkdel') { if (b.dataset.end && !confirm('Terminar a ligação? Os projetos partilhados deixam de ser visíveis e os pedidos por responder são cancelados.')) return; return act(async () => { S.partners = await api('DELETE', `/api/partners/links/${id}`); }); }
  if (a === 'accept') return act(async () => { const v = $v('#pq-val-' + id); S.partners = await api('PUT', `/api/partners/requests/${id}`, { action: 'aceitar', note: $v('#pq-note-' + id), quoted_cents: v === '' ? undefined : euros(v) }); toast('Pedido aceite. O projeto foi criado na sua empresa.'); });
  if (a === 'refuse') { const note = prompt('Motivo da recusa (opcional):'); if (note === null) return; return act(async () => { S.partners = await api('PUT', `/api/partners/requests/${id}`, { action: 'recusar', note }); }); }
  if (a === 'cancelreq') { if (!confirm('Cancelar este pedido?')) return; return act(async () => { S.partners = await api('PUT', `/api/partners/requests/${id}`, { action: 'cancelar' }); }); }
  if (a === 'send') return act(async () => { const msg = prompt('Mensagem para a empresa (opcional):', ''); if (msg === null) return; S.partners = await api('POST', '/api/partners/requests', { project_id: S.sel, warehouse_id: +b.dataset.wid, kind: b.dataset.kind, message: msg }); toast('Pedido enviado.'); });
  if (a === 'share') return act(async () => { S.partners = await api('POST', '/api/partners/shares', { project_id: +b.dataset.pid, slug: $v('#pt-share-sel') }); toast('Projeto partilhado.'); });
  if (a === 'unshare') return act(async () => { S.partners = await api('DELETE', `/api/partners/shares/${id}`); });
  if (a === 'openproj') { S.sel = id; S.view = 'projetos'; return render(); }
});
