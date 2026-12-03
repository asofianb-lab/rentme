'use strict';
/* Saída e devolução de material por projeto, com leitura de QR (o QR do artigo conta uma unidade no modo ativo). */
S.chk = null;   // { project, rows }
const CHK_KEY = 'rm-chk';
const chkState = () => { try { return JSON.parse(localStorage.getItem(CHK_KEY) || 'null'); } catch { return null; } };
const chkSave = v => { try { v ? localStorage.setItem(CHK_KEY, JSON.stringify(v)) : localStorage.removeItem(CHK_KEY); } catch {} };
const chkProjects = () => (S.me.role === 'funcionario' ? S.myProjects : S.projects.filter(p => p.status !== 'Cancelado')).filter(p => p.status !== 'Cancelado');

async function loadChecks() {
  const st = chkState();
  S.chk = st?.pid ? await api('GET', '/api/checks/' + st.pid).catch(() => { chkSave(null); return null; }) : null;
}
function viewChecks() {
  const st = chkState() || {}, mode = st.mode || 'out', list = chkProjects();
  const c = S.chk, rows = c?.rows || [];
  const done = rows.length && rows.every(r => mode === 'out' ? r.out_qty >= r.qty : r.in_qty >= r.out_qty && r.out_qty > 0);
  return `<div class="head"><div><h1>Saída e devolução</h1><p>Confirme o material que sai e que volta de cada projeto. Pode ler o QR das etiquetas com a câmara do telemóvel: cada leitura conta uma unidade.</p></div></div>
  <div class="card"><div class="tools"><select id="chk-proj" aria-label="Projeto"><option value="">Escolha o projeto…</option>${list.map(p => `<option value="${p.id}" ${+st.pid === p.id ? 'selected' : ''}>${esc(p.name)} · ${fmt(p.start)}</option>`).join('')}</select>
    <div class="seg" role="group" aria-label="Modo"><button class="${mode === 'out' ? 'on' : ''}" data-chk="mode" data-mode="out">Saída</button><button class="${mode === 'in' ? 'on' : ''}" data-chk="mode" data-mode="in">Devolução</button></div></div>
    ${c && rows.length ? `<p style="margin:10px 0 0"><a class="btn ghost small" href="/api/checks/${st.pid}/sheet.pdf" target="_blank" rel="noopener">Folha de processo e carga (PDF para imprimir)</a></p>` : ''}
    ${c ? `${rows.length ? `<div class="scroll"><table><thead><tr><th>Material</th><th class="n">Reservado</th><th class="n">Saiu</th><th class="n">Devolvido</th><th>${mode === 'out' ? 'Saída' : 'Devolução'}</th></tr></thead><tbody>
      ${rows.map(r => { const cur = mode === 'out' ? r.out_qty : r.in_qty, max = mode === 'out' ? r.qty : r.out_qty, miss = r.out_qty > r.in_qty && r.in_qty > 0;
        return `<tr><td><b>${esc(r.name)}</b>${miss ? `<br><span class="note bad">Em falta: ${r.out_qty - r.in_qty}</span>` : ''}</td><td class="n">${r.qty}</td><td class="n">${r.out_qty}</td><td class="n">${r.in_qty}</td>
        <td><div class="row"><button class="btn ghost small" data-chk="d" data-item="${r.item_id}" data-d="-1" ${cur <= 0 ? 'disabled' : ''} aria-label="Menos uma unidade de ${esc(r.name)}">−</button><b>${cur}/${max}</b><button class="btn ghost small" data-chk="d" data-item="${r.item_id}" data-d="1" ${cur >= max ? 'disabled' : ''} aria-label="Mais uma unidade de ${esc(r.name)}">+</button><button class="btn ghost small" data-chk="all" data-item="${r.item_id}" data-v="${max}">Tudo</button>${mode === 'in' ? `<button class="btn ghost small" data-chk="fault" data-item="${r.item_id}">Avaria</button>` : ''}</div></td></tr>`; }).join('')}</tbody></table></div>
      ${done ? `<div class="ok" style="margin-top:10px">✔ ${mode === 'out' ? 'Todo o material saiu.' : 'Todo o material voltou.'}</div>` : ''}` : '<p class="note">Este projeto não tem material do armazém.</p>'}
      <p class="note">Modo ativo: <b>${mode === 'out' ? 'Saída' : 'Devolução'}</b>. Ao ler um QR, o artigo conta +1 neste projeto.</p>` : '<p class="note">Escolha um projeto para começar.</p>'}</div>`;
}
document.addEventListener('change', async e => {
  if (e.target.id !== 'chk-proj') return;
  const st = chkState() || {}; chkSave(e.target.value ? { pid: +e.target.value, mode: st.mode || 'out' } : null);
  await act(loadChecks);
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-chk]'); if (!b) return;
  const st = chkState(); if (!st && b.dataset.chk !== 'mode') return;
  const a = b.dataset.chk;
  if (a === 'mode') { chkSave({ ...(st || {}), mode: b.dataset.mode }); return render(); }
  const item = +b.dataset.item;
  if (a === 'fault') { const d = prompt('Descreva a avaria:'); if (d) act(async () => { await api('POST', '/api/faults', { item_id: item, description: `${d} (detetada na devolução do projeto "${S.chk.project.name}")`, severity: 'media' }); toast('Avaria registada.'); }); return; }
  const body = a === 'd' ? { item_id: item, mode: st.mode, delta: +b.dataset.d } : { item_id: item, mode: st.mode, qty: +b.dataset.v };
  act(async () => { S.chk = await api('POST', '/api/checks/' + st.pid, body); });
});
/* Leitura de QR em modo de conferência: conta +1 do artigo no projeto ativo */
async function chkScan(itemId) {
  const st = chkState(); if (!st?.pid) return false;
  try { S.chk = await api('POST', '/api/checks/' + st.pid, { item_id: itemId, mode: st.mode || 'out', delta: 1 }); S.view = 'saidas'; const r = S.chk.rows.find(x => x.item_id === itemId); toast(`${r.name}: ${st.mode === 'in' ? r.in_qty : r.out_qty}/${st.mode === 'in' ? r.out_qty : r.qty}`); }
  catch (e) { S.view = 'saidas'; toast(e.message); }
  return true;
}
