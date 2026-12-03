'use strict';
/* Página pública de preços e registo. O pagamento é feito no Stripe; a conta é criada automaticamente quando o pagamento é confirmado. */
const $ = s => document.querySelector(s), root = $('#p-root');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = c => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR', minimumFractionDigits: c % 100 ? 2 : 0 });
const VIDEOS = [
  { id: 'orcamento', title: 'Do orçamento ao cliente', text: 'Abra um projeto, veja o orçamento com totais e IVA, a equipa, as deslocações e o resumo interno de lucro.' },
  { id: 'material-qr', title: 'Saída de uma caixa com um QR', text: 'Leia o QR da caixa com o telemóvel e dê saída a tudo o que está lá dentro, com o cliente indicado.', mobile: true },
  { id: 'app-equipa', title: 'App da equipa: o dia de cada colaborador', text: 'Escala de hoje, confirmação de presença, como chegar e folha de processo e carga, tudo no telemóvel.', mobile: true },
  { id: 'portal-cliente', title: 'Portal do cliente', text: 'O cliente vê o orçamento com as cores da sua empresa e aprova online, sem registo.', mobile: true },
  { id: 'importar-modelos', title: 'Importar dados e criar de modelos', text: 'Importe clientes de Excel/CSV com verificação prévia e crie projetos novos a partir de modelos.' },
  { id: 'financeiro', title: 'Calendário, inventário e financeiro', text: 'Disponibilidade de material, stock livre e reservado, faturação, custos e lucro num só sítio.' }];
const SHOTS = [
  { id: 'orcamento', title: 'Orçamento com totais', text: 'Equipamento, desconto do cliente, equipa, deslocações e IVA.' },
  { id: 'resumo', title: 'Resumo interno', text: 'Margem de cada parte do projeto. Só a sua empresa vê.' },
  { id: 'calendario', title: 'Calendário', text: 'Todos os projetos por mês ou semana.' },
  { id: 'inventario', title: 'Inventário', text: 'Artigos, caixas e kits com stock livre por data.' },
  { id: 'saidas', title: 'Saídas avulsas', text: 'Empréstimos e saídas com valor, sem projeto.' },
  { id: 'financeiro', title: 'Financeiro', text: 'Faturado, recebido, custos e lucro líquido.' },
  { id: 'documentos', title: 'Documentos com identidade', text: 'Orçamento do cliente com as cores da empresa; folha de processo interna, diferente à primeira vista.' },
  { id: 'equipa', title: 'App da equipa', text: 'Hoje, horários, confirmação de presença e avisos de alterações.' },
  { id: 'portal', title: 'Portal do cliente', text: 'Totais, estado, pagamento e orçamento em PDF, no telemóvel.' },
  { id: 'pesquisa', title: 'Pesquisa global', text: 'Ctrl+K encontra projetos, clientes e material.' },
  { id: 'importacao', title: 'Importação guiada', text: 'Associe colunas, veja o que entra antes de gravar.' },
  { id: 'modelos', title: 'Modelos de projeto', text: 'Duplique um evento tipo com novas datas.' },
  { id: 'rentabilidade', title: 'Rentabilidade por projeto', text: 'Receita, custos e margem de cada projeto.' },
  { id: 'avisos', title: 'Avisos à equipa', text: 'Mensagem pronta por WhatsApp ou SMS e quem já confirmou.' },
  { id: 'etiqueta', title: 'Etiqueta de caixa', text: 'QR com o conteúdo da caixa e o logo da empresa.' }];
const P = { plans: [], payments: false, trial: 0, interval: 'month', plan: '', err: '', busy: false };
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 4000); };
async function j(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || 'Erro.'); return d;
}
function render() {
  const mo = P.interval === 'month';
  root.innerHTML = `<section class="phero"><h1>Gestão de aluguer de equipamento e eventos, numa só app</h1>
    <p>Orçamentos, inventário com QR, calendário, equipa, financeiro e pedidos entre empresas parceiras. Em português, no telemóvel e no computador.</p></section>
  <div class="pfeat"><div><b>Orçamentos em minutos</b>PDF com a sua marca e portal para o cliente aprovar online.</div><div><b>Material sob controlo</b>QR em cada peça e caixa, saídas, devoluções e conflitos de stock.</div><div><b>Equipa e financeiro</b>App da equipa com confirmação de presença, recibos, compras, rentabilidade por projeto.</div><div><b>Parceiros Rentcase</b>Troque pedidos de material com outras empresas, sem emails.</div></div>
  <section class="pmedia" aria-labelledby="pm-h"><h2 id="pm-h">Veja a app a funcionar</h2>
    <div class="pvids">${VIDEOS.map(v => `<figure class="pvid ${v.mobile ? 'mob' : ''}"><video controls preload="none" playsinline poster="/media/poster-${v.id}.jpg" aria-label="${esc(v.title)}"><source src="/media/${v.id}.mp4" type="video/mp4"></video><figcaption><b>${esc(v.title)}</b>${esc(v.text)}</figcaption></figure>`).join('')}</div>
    <div class="pshots">${SHOTS.map(s => `<figure><button type="button" data-shot="${s.id}" aria-label="Ampliar: ${esc(s.title)}"><img src="/media/shot-${s.id}.jpg" alt="${esc(s.title)}" loading="lazy"></button><figcaption><b>${esc(s.title)}</b>${esc(s.text)}</figcaption></figure>`).join('')}</div></section>
  <div class="ptoggle" role="group" aria-label="Periodicidade"><button data-iv="month" aria-pressed="${mo}">Mensal</button><button data-iv="year" aria-pressed="${!mo}">Anual (2 meses grátis)</button></div>
  <div class="pplans">${P.plans.map(p => `<div class="pplan ${p.popular ? 'pop' : ''}">${p.popular ? '<span class="pbadge">Mais escolhido</span>' : ''}<h2>${esc(p.name)}</h2>
    <div class="pprice">${eur(mo ? p.month : Math.round(p.year / 12))}<small> /mês + IVA</small></div>${mo ? '' : `<div class="pnote">${eur(p.year)} por ano + IVA</div>`}
    <ul>${p.features.map(f => `<li>${esc(f)}</li>`).join('')}</ul><button class="btn ${P.plan === p.id ? '' : 'ghost'}" data-plan="${esc(p.id)}">${P.plan === p.id ? 'Plano escolhido' : 'Escolher ' + esc(p.name)}</button></div>`).join('')}</div>
  <form class="pform" id="p-form" novalidate><h2>Criar a conta da sua empresa</h2>
    <p class="pnote">${P.trial ? `${P.trial} dias grátis, o primeiro pagamento só depois. ` : ''}Pague com cartão no Stripe. Quando o pagamento for confirmado a conta é criada automaticamente e recebe o acesso por email.</p>
    <label>Nome da empresa<input type="text" id="p-co" maxlength="100" autocomplete="organization" required></label>
    <label>O seu nome<input type="text" id="p-name" maxlength="100" autocomplete="name" required></label>
    <label>Email do administrador<input type="email" id="p-email" maxlength="200" autocomplete="email" required></label>
    <label class="chk"><input type="checkbox" id="p-terms"><span>Li e aceito os <a href="/termos.html" target="_blank" rel="noopener">termos de utilização</a> e a <a href="/privacidade.html" target="_blank" rel="noopener">política de privacidade</a>.</span></label>
    ${P.err ? `<div class="perr" role="alert">${esc(P.err)}</div>` : ''}
    ${P.payments ? '' : '<div class="perr">Os pagamentos ainda não estão ativos. Volte em breve.</div>'}
    <div class="row" style="margin-top:16px"><button class="btn" type="submit" ${P.payments && !P.busy ? '' : 'disabled'}>${P.busy ? 'A abrir o pagamento…' : 'Subscrever e pagar'}</button></div>
    <p class="pnote">Preços sem IVA. Pode cancelar a qualquer momento na sua conta.</p></form>`;
  const f = $('#p-form'); f.onsubmit = e => { e.preventDefault(); submit(); };
  for (const id of ['p-co', 'p-name', 'p-email']) $('#' + id).value = P[id] || '';
  $('#p-terms').checked = !!P.terms;
  for (const id of ['p-co', 'p-name', 'p-email']) $('#' + id).oninput = ev => { P[id] = ev.target.value; };
  $('#p-terms').onchange = ev => { P.terms = ev.target.checked; };
}
async function submit() {
  P.err = '';
  if (!P.plan) { P.err = 'Escolha um plano.'; return render(); }
  P.busy = true; render();
  try { const r = await j('POST', '/api/public/checkout', { plan: P.plan, interval: P.interval, company: P['p-co'] || '', name: P['p-name'] || '', email: P['p-email'] || '', terms: !!P.terms }); location.href = r.url; }
  catch (e) { P.err = e.message; P.busy = false; render(); }
}
function lightbox(id) {
  const o = document.createElement('div'); o.className = 'plight'; o.setAttribute('role', 'dialog'); o.setAttribute('aria-label', 'Imagem ampliada');
  o.innerHTML = `<img src="/media/shot-${id}.jpg" alt=""><button type="button" class="btn small" aria-label="Fechar">Fechar</button>`;
  const close = () => { o.remove(); document.removeEventListener('keydown', esc_); }, esc_ = ev => { if (ev.key === 'Escape') close(); };
  o.onclick = close; document.addEventListener('keydown', esc_); document.body.appendChild(o); o.querySelector('button').focus();
}
document.addEventListener('click', e => {
  const sh = e.target.closest('[data-shot]'); if (sh) return lightbox(sh.dataset.shot);
  const iv = e.target.closest('[data-iv]'), pl = e.target.closest('[data-plan]');
  if (iv) { P.interval = iv.dataset.iv; render(); }
  if (pl) { P.plan = pl.dataset.plan; render(); $('#p-form').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
});
/* Depois do pagamento: espera que o Stripe confirme (webhook) e mostra o acesso */
async function waitSignup(token) {
  root.innerHTML = `<div class="pdone"><h1>A criar a sua conta…</h1><p class="pnote">O pagamento foi recebido. Isto demora só alguns segundos.</p></div>`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await j('GET', '/api/public/signup?token=' + encodeURIComponent(token));
      if (r.status === 'ativa') {
        const addr = `${location.origin}/?c=${encodeURIComponent(r.slug)}`;
        root.innerHTML = `<div class="pdone"><h1>Conta criada</h1><p>A conta da <b>${esc(r.company)}</b> está pronta.</p>
          <p>Endereço: <a href="${esc(addr)}">${esc(addr)}</a><br>Email: <b>${esc(r.email)}</b>${r.password ? `<br>Palavra-passe temporária: <code>${esc(r.password)}</code>` : ''}</p>
          <p class="pnote">${r.password ? 'Guarde esta palavra-passe agora (só é mostrada uma vez; também enviámos por email) e altere-a depois de entrar.' : 'A palavra-passe já foi mostrada. Veja o seu email ou peça uma nova ao suporte.'}</p>
          <a class="btn" href="${esc(addr)}">Entrar na app</a></div>`;
        return;
      }
    } catch { /* tenta de novo */ }
    await new Promise(r => setTimeout(r, 2000));
  }
  root.innerHTML = `<div class="pdone"><h1>Pagamento recebido</h1><p>A conta ainda está a ser criada. Vai receber o acesso por email dentro de instantes.</p></div>`;
}
(async () => {
  if (matchMedia('(display-mode: standalone)').matches && !location.search) return location.replace('/entrar');
  const q = new URLSearchParams(location.search);
  if (q.get('ok') && q.get('s')) return waitSignup(q.get('s'));
  try { const d = await j('GET', '/api/public/plans'); P.plans = d.plans; P.payments = d.payments; P.trial = d.trial_days; P.plan = (d.plans.find(p => p.popular) || d.plans[0]).id; } catch { P.err = 'Não foi possível carregar os planos.'; }
  if (q.get('cancelado')) P.err = 'O pagamento foi cancelado. Pode tentar de novo quando quiser.';
  render();
})();
