/* Importar dados de Excel (.xlsx), CSV ou exportações de outros programas (ex.: Rentman): escolhe-se o ficheiro, a app propõe a correspondência das colunas, mostra uma pré-visualização e só depois importa. */
const IMP_FIELDS = {
  clientes: [['nome', 'Nome', 1], ['nif', 'NIF'], ['morada', 'Morada'], ['contacto', 'Pessoa de contacto'], ['email', 'Email'], ['telefone', 'Telefone'], ['notas', 'Notas']],
  fornecedores: [['nome', 'Nome', 1], ['nif', 'NIF'], ['morada', 'Morada'], ['contacto', 'Pessoa de contacto'], ['email', 'Email'], ['telefone', 'Telefone'], ['notas', 'Notas']],
  inventario: [['nome', 'Nome do artigo', 1], ['categoria', 'Categoria (use "A > B" para níveis)'], ['preco', 'Preço por dia (€)'], ['custo', 'Custo por dia (€)'], ['quantidade', 'Quantidade em stock']],
  colaboradores: [['nome', 'Nome', 1], ['funcao', 'Função'], ['categoria', 'Categoria'], ['telefone', 'Telefone'], ['email', 'Email'], ['custo', 'Valor pago por dia (€)'], ['preco', 'Valor cobrado por dia (€)']],
};
const IMP_ALIAS = {
  nome: 'nome designacao artigo name item itemname equipamento produto product cliente customer company empresa fornecedor supplier razaosocial',
  categoria: 'categoria category grupo group folder pasta tipo familia subcategoria',
  preco: 'preco precodia precoaluguer price rentalprice dayprice priceperday tarifa valordia rate precocobrado',
  custo: 'custo cost purchaseprice precodecompra costprice custodia costperday pagopordia',
  quantidade: 'quantidade qtd stock quantity qty amount units existencias',
  nif: 'nif contribuinte vat vatnumber taxid vatid nifnipc',
  morada: 'morada address street endereco',
  contacto: 'contacto contact contactperson pessoadecontacto responsavel',
  email: 'email mail emailaddress correioeletronico',
  telefone: 'telefone telemovel phone mobile tel phonenumber contactotelefonico',
  notas: 'notas notes remarks comentarios observacoes',
  funcao: 'funcao role cargo jobtitle position',
};
const impNorm = s => String(s ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
S.imp = null; S.impCheck = null;

function csvRows(txt) {
  txt = txt.replace(/^﻿/, ''); const first = txt.split(/\r?\n/)[0] || '', sep = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : (first.includes('\t') ? '\t' : ',');
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < txt.length; i++) {
    const c = txt[i];
    if (q) { if (c === '"') { if (txt[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && txt[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some(x => x.trim())) rows.push(row);
  return rows;
}
/* Leitor mínimo de .xlsx (zip + XML), no browser */
async function inflateRaw(bytes) { const ds = new DecompressionStream('deflate-raw'), w = ds.writable.getWriter(); w.write(bytes); w.close(); return new Uint8Array(await new Response(ds.readable).arrayBuffer()); }
async function unzip(buf) {
  const v = new DataView(buf), u8 = new Uint8Array(buf), out = {};
  let e = -1; for (let i = u8.length - 22; i >= Math.max(0, u8.length - 70000); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('Ficheiro .xlsx inválido.');
  const n = v.getUint16(e + 10, true); let p = v.getUint32(e + 16, true); const dec = new TextDecoder();
  for (let k = 0; k < n; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nl)); p += 46 + nl + xl + cl;
    if (!/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(name)) continue;
    const lh = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true), data = u8.subarray(lh, lh + csize);
    out[name] = dec.decode(method === 0 ? data : await inflateRaw(data));
  }
  return out;
}
async function xlsxRows(buf) {
  const z = await unzip(buf), xml = s => new DOMParser().parseFromString(s, 'application/xml');
  const strings = z['xl/sharedStrings.xml'] ? [...xml(z['xl/sharedStrings.xml']).getElementsByTagName('si')].map(si => [...si.getElementsByTagName('t')].map(t => t.textContent).join('')) : [];
  let sheetPath = 'xl/worksheets/sheet1.xml';
  try {
    const wb = xml(z['xl/workbook.xml']), rid = wb.getElementsByTagName('sheet')[0].getAttribute('r:id'), rel = [...xml(z['xl/_rels/workbook.xml.rels']).getElementsByTagName('Relationship')].find(r => r.getAttribute('Id') === rid);
    if (rel) sheetPath = 'xl/' + rel.getAttribute('Target').replace(/^\/?(xl\/)?/, '');
  } catch { }
  if (!z[sheetPath]) sheetPath = Object.keys(z).find(k => k.startsWith('xl/worksheets/')); if (!sheetPath) throw new Error('Não encontrei folhas no ficheiro.');
  const rows = [];
  for (const r of xml(z[sheetPath]).getElementsByTagName('row')) {
    const row = [];
    for (const c of r.getElementsByTagName('c')) {
      const ref = c.getAttribute('r') || '', col = [...ref.replace(/\d+/g, '')].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1, t = c.getAttribute('t');
      let val = c.getElementsByTagName('v')[0]?.textContent ?? '';
      if (t === 's') val = strings[+val] ?? ''; else if (t === 'inlineStr') val = [...c.getElementsByTagName('t')].map(x => x.textContent).join('');
      if (col >= 0) row[col] = val;
    }
    if (row.some(x => String(x ?? '').trim())) rows.push(Array.from(row, x => x ?? ''));
  }
  return rows;
}
function impAutoMap(kind, headers) {
  const map = {}, used = new Set(), norm = headers.map(impNorm);
  for (const [key] of IMP_FIELDS[kind]) {
    const al = (IMP_ALIAS[key] || key).split(' '); let idx = -1;
    for (const a of al) { idx = norm.findIndex((h, i) => h === a && !used.has(i)); if (idx >= 0) break; }
    if (idx >= 0) { map[key] = idx; used.add(idx); }
  }
  return map;
}
function impObjects() {
  const I = S.imp, fields = IMP_FIELDS[I.kind];
  return I.rows.slice(1).map(r => Object.fromEntries(fields.filter(([k]) => I.map[k] !== undefined && I.map[k] !== '').map(([k]) => [k, String(r[I.map[k]] ?? '').trim()])));
}
function importCard() {
  const I = S.imp, kind = I?.kind || S.impKind || 'clientes', fields = IMP_FIELDS[kind];
  const prev = I ? impObjects().slice(0, 4) : [];
  const okMap = I && fields.filter(f => f[2]).every(f => I.map[f[0]] !== undefined && I.map[f[0]] !== '');
  return `<div class="card" style="margin-top:16px"><h2>Importar dados (Excel ou CSV)</h2>
    <p class="note">Traga os seus dados de outro programa (por exemplo Rentman) ou de uma folha de Excel: guarde ou exporte como <b>.xlsx</b> ou <b>.csv</b>, com os cabeçalhos na primeira linha. A app propõe que coluna corresponde a cada campo e mostra uma pré-visualização antes de importar. Registos com o mesmo nome que já existem são ignorados.</p>
    <div class="row"><select id="imp-kind" aria-label="O que importar"><option value="clientes" ${kind === 'clientes' ? 'selected' : ''}>Clientes</option><option value="fornecedores" ${kind === 'fornecedores' ? 'selected' : ''}>Fornecedores</option><option value="inventario" ${kind === 'inventario' ? 'selected' : ''}>Inventário</option><option value="colaboradores" ${kind === 'colaboradores' ? 'selected' : ''}>Colaboradores</option></select>
      <input id="imp-file" type="file" accept=".xlsx,.csv,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" aria-label="Ficheiro a importar"><button class="btn ghost small" data-imp="template">Descarregar modelo CSV</button></div>
    ${I ? `<p style="margin:12px 0 6px"><b>${esc(I.name)}</b>: ${I.rows.length - 1} linha(s). Confirme a correspondência das colunas:</p>
      <div class="grid2">${fields.map(([k, label, req]) => `<label>${esc(label)}${req ? ' *' : ''}<select data-imp-map="${k}"><option value="">— não importar —</option>${I.rows[0].map((h, i) => `<option value="${i}" ${String(I.map[k]) === String(i) ? 'selected' : ''}>${esc(String(h) || 'Coluna ' + (i + 1))}</option>`).join('')}</select></label>`).join('')}</div>
      ${prev.length ? `<div class="scroll" style="margin-top:10px"><table><thead><tr>${fields.filter(f => I.map[f[0]] !== undefined && I.map[f[0]] !== '').map(f => `<th>${esc(f[1].replace(/ \(.*/, ''))}</th>`).join('')}</tr></thead><tbody>${prev.map(o => `<tr>${fields.filter(f => I.map[f[0]] !== undefined && I.map[f[0]] !== '').map(([k]) => `<td>${esc(o[k] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div><p class="note">Pré-visualização das primeiras linhas.</p>` : ''}
      <label style="display:block;margin-top:10px"><input type="checkbox" id="imp-update" ${I.update ? 'checked' : ''}> Atualizar os que já existem (pelo nome; só preenche o que vier no ficheiro e não mexe no stock)</label>
      ${S.impCheck ? `<div class="${S.impCheck.skipped_total ? 'card' : 'ok'}" style="margin-top:10px"><b>Verificação (nada foi gravado ainda):</b> ${S.impCheck.created} novo(s)${S.impCheck.updated ? `, ${S.impCheck.updated} a atualizar` : ''}${S.impCheck.skipped_total ? `, ${S.impCheck.skipped_total} ignorado(s)` : ''}.${S.impCheck.skipped.length ? `<br><span class="note">${S.impCheck.skipped.slice(0, 10).map(esc).join('<br>')}${S.impCheck.skipped_total > 10 ? '<br>…' : ''}</span>` : ''}</div>` : ''}
      <div class="row" style="margin-top:10px"><button class="btn ghost" data-imp="check" ${okMap ? '' : 'disabled'}>Verificar antes de importar</button><button class="btn" data-imp="go" ${okMap ? '' : 'disabled'}>Importar ${I.rows.length - 1} linha(s)</button><button class="btn ghost" data-imp="cancel">Cancelar</button></div>${okMap ? '' : '<p class="note bad">Escolha a coluna do nome.</p>'}` : ''}
    ${S.impResult ? `<div class="ok" style="margin-top:10px">${S.impResult.created} importado(s)${S.impResult.updated ? `, ${S.impResult.updated} atualizado(s)` : ''}${S.impResult.skipped_total ? `, ${S.impResult.skipped_total} ignorado(s)` : ''}.${S.impResult.skipped.length ? `<br><span class="note">${S.impResult.skipped.map(esc).join('<br>')}</span>` : ''}</div>` : ''}</div>`;
}
document.addEventListener('change', async e => {
  const el = e.target;
  if (el.id === 'imp-update') { S.imp.update = el.checked; S.impCheck = null; return render(); }
  if (el.id === 'imp-kind') { S.impCheck = null; S.impKind = el.value; if (S.imp) { S.imp.kind = el.value; S.imp.map = impAutoMap(el.value, S.imp.rows[0]); } return render(); }
  if (el.dataset?.impMap) { S.impCheck = null; S.imp.map[el.dataset.impMap] = el.value === '' ? '' : +el.value; return render(); }
  if (el.id === 'imp-file' && el.files[0]) {
    const f = el.files[0];
    try {
      const rows = /\.xlsx$/i.test(f.name) ? await xlsxRows(await f.arrayBuffer()) : csvRows(await f.text());
      if (rows.length < 2) throw new Error('O ficheiro precisa de cabeçalho e pelo menos uma linha.');
      if (rows.length - 1 > 2000) throw new Error('Máximo de 2000 linhas por importação. Divida o ficheiro.');
      const kind = $('#imp-kind').value; S.impResult = null;
      S.impCheck = null; S.imp = { kind, name: f.name, rows, map: impAutoMap(kind, rows[0]), update: false }; render();
    } catch (err) { toast(err.message || 'Não foi possível ler o ficheiro.'); }
  }
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-imp]'); if (!b) return;
  if (b.dataset.imp === 'cancel') { S.imp = null; S.impCheck = null; return render(); }
  if (b.dataset.imp === 'check') return act(async () => { S.impCheck = await api('POST', '/api/import/' + S.imp.kind, { rows: impObjects(), update: !!S.imp.update, dry: true }); });
  if (b.dataset.imp === 'template') {
    const kind = $('#imp-kind').value, head = IMP_FIELDS[kind].map(f => f[1].replace(/ \(.*/, '')).join(';');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + head + '\n'], { type: 'text/csv' })); a.download = `modelo-${kind}.csv`; a.click(); return;
  }
  if (b.dataset.imp === 'go') act(async () => {
    const kind = S.imp.kind; S.impResult = await api('POST', '/api/import/' + kind, { rows: impObjects(), update: !!S.imp.update }); S.imp = null; S.impCheck = null; toast('Importação concluída.');
  });
});
