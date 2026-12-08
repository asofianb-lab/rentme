'use strict';
/*
 * Rentcase – servidor web.
 * Node >= 22.13 (SQLite incluído). Única dependência: pdf-lib (orçamentos em PDF).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const qr = require('./qr');
const { moloni, MoloniError } = require('./moloni');
const { invoicexpress, vendus, InvoicingError } = require('./invoicing');

const PORT = +process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'app.db');
const LEGACY_NAME = process.env.COMPANY_NAME || 'A sua empresa';
const VAT_RATE = 0.23;
const SESSION_DAYS = 30;
const SEP = ' > ', MAX_DEPTH = 6;   // separador e níveis máximos das categorias

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const { AsyncLocalStorage } = require("node:async_hooks");
const als = new AsyncLocalStorage();
/* Multi-empresa: cada empresa tem a sua base de dados; o pedido corre no contexto da empresa (db aponta para ela). */
const db = new Proxy({}, { get(_, k) { const d = als.getStore()?.db; if (!d) throw new Error("Sem empresa no contexto."); const v = d[k]; return typeof v === "function" ? v.bind(d) : v; } });
const companyName = () => als.getStore()?.name || "";
function initSchema() {
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('admin','comercial')), pw TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent_id INTEGER REFERENCES categories(id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, name TEXT NOT NULL, cat TEXT NOT NULL, qty INTEGER NOT NULL CHECK(qty>=0), price_cents INTEGER NOT NULL CHECK(price_cents>=0), kind TEXT NOT NULL DEFAULT 'simple' CHECK(kind IN('simple','case','kit')), cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(cost_cents>=0));
CREATE TABLE IF NOT EXISTS item_content(parent_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, child_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT, qty INTEGER NOT NULL CHECK(qty>0), PRIMARY KEY(parent_id,child_id));
CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY, name TEXT NOT NULL, client TEXT NOT NULL DEFAULT '', start TEXT NOT NULL, end TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Rascunho', discount INTEGER NOT NULL DEFAULT 0, created_by INTEGER REFERENCES users(id));
CREATE TABLE IF NOT EXISTS lines(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT, qty INTEGER NOT NULL CHECK(qty>0), UNIQUE(project_id,item_id));
`);
/* Artistas nacionais. Comissão paga pelo artista à empresa: 'percent' guarda pontos base (1250 = 12,5 %), 'fixed' guarda cêntimos. */
db.exec(`CREATE TABLE IF NOT EXISTS artists(id INTEGER PRIMARY KEY, name TEXT NOT NULL, genre TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
  fee_cents INTEGER NOT NULL CHECK(fee_cents>=0), commission_type TEXT NOT NULL CHECK(commission_type IN('percent','fixed')), commission_value INTEGER NOT NULL CHECK(commission_value>=0), notes TEXT NOT NULL DEFAULT '')`);
if (!db.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'cost_cents'))
  db.exec('ALTER TABLE items ADD COLUMN cost_cents INTEGER NOT NULL DEFAULT 0');
/* Artista num projeto: valor para o cliente (pode diferir do habitual) e comissão da empresa, calculada com as regras do artista. */
db.exec(`CREATE TABLE IF NOT EXISTS project_artists(project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE RESTRICT,
  fee_cents INTEGER NOT NULL CHECK(fee_cents>=0), commission_cents INTEGER NOT NULL CHECK(commission_cents>=0), PRIMARY KEY(project_id,artist_id))`);
/* Colaboradores: custo/dia = o que a empresa lhes paga; rate/dia = o que cobra ao cliente. Em cada projeto os valores podem ser ajustados. */
db.exec(`CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  cost_day_cents INTEGER NOT NULL CHECK(cost_day_cents>=0), rate_day_cents INTEGER NOT NULL CHECK(rate_day_cents>=0), notes TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS project_employees(project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  days INTEGER NOT NULL CHECK(days>0), rate_cents INTEGER NOT NULL CHECK(rate_cents>=0), cost_cents INTEGER NOT NULL CHECK(cost_cents>=0), PRIMARY KEY(project_id,employee_id));`);
/* Processo: local e dormidas no projeto; função e viatura de cada colaborador nesse projeto. */
for (const [t, c] of [['projects', 'location'], ['projects', 'lodging'], ['projects', 'meals'], ['project_employees', 'role'], ['project_employees', 'vehicle'], ['project_employees', 'call_time'], ['project_employees', 'end_time'], ['project_employees', 'ack_at'], ['project_employees', 'ack_sig']])
  if (!db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
/* Regra de dias por artigo: multiplicadores do preço diário para 1, 2, 3... dias (ex.: "1;1.7;2.2"). Vazio = linear (dias x preço).
   Para dias além da lista: último valor + day_extra por cada dia a mais. */
for (const [c, d] of [['image', 'BLOB'], ['image_type', 'TEXT'], ['image_credit', "TEXT NOT NULL DEFAULT ''"]])
  if (!db.prepare('PRAGMA table_info(items)').all().some(x => x.name === c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} ${d}`);
for (const [c, d] of [['image', 'BLOB'], ['image_type', 'TEXT']])
  if (!db.prepare('PRAGMA table_info(artists)').all().some(x => x.name === c)) db.exec(`ALTER TABLE artists ADD COLUMN ${c} ${d}`);
if (!db.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'day_rule')) db.exec("ALTER TABLE items ADD COLUMN day_rule TEXT NOT NULL DEFAULT ''");
if (!db.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'day_extra')) db.exec('ALTER TABLE items ADD COLUMN day_extra REAL NOT NULL DEFAULT 1');
/* Categorias em árvore (qualquer nível, até MAX_DEPTH). Cada artigo pertence a uma categoria que já tem de existir.
   Bases antigas (categoria em texto) são convertidas aqui: "Som > Colunas" cria os dois níveis. */
if (!db.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'category_id')) db.exec('ALTER TABLE items ADD COLUMN category_id INTEGER REFERENCES categories(id)');
for (const it of db.prepare('SELECT id,cat FROM items WHERE category_id IS NULL').all())
  db.prepare('UPDATE items SET category_id=? WHERE id=?').run(ensureCategoryPath(String(it.cat || 'Geral').split('>').map(x => x.trim()).filter(Boolean)), it.id);
/* Armazéns. Internos têm stock próprio (item_stock); "externos" representam outra empresa a quem se pede material (stock ilimitado, sem conflitos).
   items.qty continua a ser o total em armazéns internos. Cada linha de projeto sai de um armazém. */
db.exec(`CREATE TABLE IF NOT EXISTS warehouses(id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, external INTEGER NOT NULL DEFAULT 0, contact TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS item_stock(item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT, qty INTEGER NOT NULL CHECK(qty>0), PRIMARY KEY(item_id,warehouse_id));`);
/* Em armazéns externos item_stock é o inventário da empresa: o que tem (informativo, nunca bloqueia) e quanto nos cobra por dia (cost_cents). */
if (!db.prepare('PRAGMA table_info(item_stock)').all().some(c => c.name === 'cost_cents')) db.exec('ALTER TABLE item_stock ADD COLUMN cost_cents INTEGER CHECK(cost_cents>=0)');
if (!db.prepare('SELECT 1 FROM warehouses WHERE external=0').get()) db.prepare("INSERT INTO warehouses(name) VALUES('Armazém principal')").run();
db.prepare("INSERT INTO item_stock(item_id,warehouse_id,qty) SELECT id, ?, qty FROM items WHERE kind<>'kit' AND qty>0 AND id NOT IN (SELECT item_id FROM item_stock)").run(internalIds()[0]);
if (!db.prepare('PRAGMA table_info(lines)').all().some(c => c.name === 'warehouse_id')) {
  db.exec(`BEGIN; CREATE TABLE lines_new(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT, qty INTEGER NOT NULL CHECK(qty>0), cost_override INTEGER CHECK(cost_override>=0), UNIQUE(project_id,item_id,warehouse_id));
    INSERT INTO lines_new(id,project_id,item_id,warehouse_id,qty) SELECT id,project_id,item_id,${internalIds()[0]},qty FROM lines;
    DROP TABLE lines; ALTER TABLE lines_new RENAME TO lines; COMMIT;`);
}
/* Material de empresas externas: sem custo por dia; em cada projeto indica-se só o valor final pago a cada empresa (sem IVA). */
db.exec(`CREATE TABLE IF NOT EXISTS project_templates(id INTEGER PRIMARY KEY, name TEXT NOT NULL, data TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`);
db.exec(`CREATE TABLE IF NOT EXISTS project_company_costs(project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  cost_cents INTEGER NOT NULL CHECK(cost_cents>=0), PRIMARY KEY(project_id,warehouse_id));`);
/* Clientes: ficha com dados fiscais e de contacto. O projeto guarda client_id e o nome em projects.client (compatível com projetos antigos de texto livre). */
db.exec(`CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY, name TEXT NOT NULL, vat TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');`);
/* Tipo: 'final' (cliente final) ou 'parceira' (empresa parceira que nos aluga material). */
if (!db.prepare('PRAGMA table_info(clients)').all().some(x => x.name === 'kind')) db.exec("ALTER TABLE clients ADD COLUMN kind TEXT NOT NULL DEFAULT 'final'");
/* Despesas lançadas pelos colaboradores num projeto (com foto do talão). O administrador aprova; aprovadas entram no custo do projeto
   e, se tiverem valor a faturar (bill_cents), seguem para o orçamento do cliente. */
db.exec(`CREATE TABLE IF NOT EXISTS expenses(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reporter TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', amount_cents INTEGER NOT NULL CHECK(amount_cents>0), spent_on TEXT NOT NULL,
  receipt BLOB, receipt_type TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pendente', decided_by TEXT NOT NULL DEFAULT '', decided_at TEXT, note TEXT NOT NULL DEFAULT '',
  bill_cents INTEGER NOT NULL DEFAULT 0, reimbursed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS expenses_project ON expenses(project_id);`);
/* Categorias de colaboradores (ex.: Técnico de som, Motorista). */
db.exec("CREATE TABLE IF NOT EXISTS employee_categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE)");
for (const c of ['cost_day_cents', 'rate_day_cents']) if (!db.prepare('PRAGMA table_info(employee_categories)').all().some(x => x.name === c)) db.exec(`ALTER TABLE employee_categories ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
if (!db.prepare('PRAGMA table_info(employees)').all().some(x => x.name === 'category_id')) db.exec('ALTER TABLE employees ADD COLUMN category_id INTEGER');
/* Código postal e localidade (necessários para faturação) e id do cliente no Moloni. */
for (const [c, d] of [['zip', "TEXT NOT NULL DEFAULT ''"], ['city', "TEXT NOT NULL DEFAULT ''"], ['moloni_id', 'INTEGER']])
  if (!db.prepare('PRAGMA table_info(clients)').all().some(x => x.name === c)) db.exec(`ALTER TABLE clients ADD COLUMN ${c} ${d}`);
/* Orçamentos exportados para o programa de faturação. */
db.exec(`CREATE TABLE IF NOT EXISTS project_exports(project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, provider TEXT NOT NULL DEFAULT 'moloni',
  doc_id INTEGER NOT NULL, number TEXT NOT NULL DEFAULT '', total_cents INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL);`);
/* Desconto direto (%) do cliente: aplicado por defeito aos projetos a que o cliente é associado (continua editável em cada projeto). */
if (!db.prepare('PRAGMA table_info(clients)').all().some(x => x.name === 'portal_token')) db.exec("ALTER TABLE clients ADD COLUMN portal_token TEXT NOT NULL DEFAULT ''");
if (!db.prepare('PRAGMA table_info(clients)').all().some(x => x.name === 'discount')) db.exec('ALTER TABLE clients ADD COLUMN discount INTEGER NOT NULL DEFAULT 0');
/* Subcontratação: projeto executado por outra empresa (um armazém externo) em nome da nossa. O orçamento do cliente não muda nem é mostrado à empresa;
   internamente o lucro é o que cobramos ao cliente (sem IVA) menos o que pagamos à empresa. */
for (const [c, d] of [['sub_company_id', 'INTEGER'], ['sub_cost_cents', 'INTEGER NOT NULL DEFAULT 0'], ['sub_scope', "TEXT NOT NULL DEFAULT ''"], ['sub_show_client', 'INTEGER NOT NULL DEFAULT 0'], ['client_id', 'INTEGER']])
  if (!db.prepare('PRAGMA table_info(projects)').all().some(x => x.name === c)) db.exec(`ALTER TABLE projects ADD COLUMN ${c} ${d}`);
/* Convites de agenda por email. Quando um projeto fica Confirmado, cada colaborador e empresa externa com email recebe um convite de calendário
   (o Gmail mostra os botões Sim/Não e o evento entra no Google Agenda). Se o projeto deixa de estar confirmado, recebem o cancelamento.
   Envio por SMTP (sem dependências), configurado por variáveis de ambiente: SMTP_HOST, SMTP_PORT, SMTP_TLS (starttls|ssl|none), SMTP_USER, SMTP_PASS, MAIL_FROM, MAIL_FROM_NAME. Nunca inclui valores. */
db.exec(`CREATE TABLE IF NOT EXISTS project_invites(project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL, ref_id INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', sent_at TEXT NOT NULL DEFAULT '', PRIMARY KEY(project_id,kind,ref_id));`);
}
/* Fornecedores = empresas externas (subaluguer): NIF e notas além do contacto. */
const internalIds = () => db.prepare('SELECT id FROM warehouses WHERE external=0 ORDER BY id').all().map(r => r.id);
const net = require('node:net'), tlsMod = require('node:tls'), dnsP = require('node:dns').promises;
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
function mailConfig() {
  const e = process.env, mode = (e.SMTP_TLS || 'starttls').toLowerCase();
  const from = e.MAIL_FROM || e.SMTP_USER || '';
  return { host: e.SMTP_HOST || '', port: +e.SMTP_PORT || (mode === 'ssl' ? 465 : 587), mode, user: e.SMTP_USER || '', pass: e.SMTP_PASS || '', from, fromName: e.MAIL_FROM_NAME || companyName(),
    configured: !!(e.SMTP_HOST && EMAIL_RE.test(from)) };
}
/* Cliente SMTP mínimo: STARTTLS ou TLS direto, AUTH PLAIN, uma mensagem por ligação. */
async function smtpSend(cfg, to, raw) {
  let sock = await new Promise((res, rej) => {
    const s = cfg.mode === 'ssl' ? tlsMod.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }, () => res(s)) : net.connect({ host: cfg.host, port: cfg.port }, () => res(s));
    s.once('error', rej); s.setTimeout(20000, () => s.destroy(new Error('Tempo esgotado a ligar ao servidor de email.')));
  });
  let buf = '', cur = [], pending = null, err = null; const replies = [];
  const fail = e => { err = e; if (pending) { const p = pending; pending = null; p.rej(e); } };
  const onData = d => {
    buf += d;
    for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2); cur.push(line);
      if (/^\d{3}( |$)/.test(line)) { const r = { code: +line.slice(0, 3), text: cur.join('\n') }; cur = []; if (pending) { const p = pending; pending = null; p.res(r); } else replies.push(r); }
    }
  };
  const attach = x => { x.setEncoding('utf8'); x.on('data', onData); x.on('error', fail); x.on('close', () => fail(err || new Error('Ligação ao servidor de email fechada.'))); x.setTimeout(20000, () => x.destroy(new Error('Tempo esgotado a falar com o servidor de email.'))); };
  const read = () => err ? Promise.reject(err) : replies.length ? Promise.resolve(replies.shift()) : new Promise((res, rej) => { pending = { res, rej }; });
  const cmd = async (line, ok) => { sock.write(line + '\r\n'); const r = await read(); if (!ok.includes(r.code)) throw new Error(`Servidor de email: ${r.text.replace(/\n/g, ' ')}`); return r; };
  attach(sock);
  try {
    const g = await read(); if (g.code !== 220) throw new Error('Servidor de email: ' + g.text);
    let caps = (await cmd('EHLO gestao-aluguer', [250])).text;
    if (cfgNeedsStartTls(cfg)) {
      if (!/STARTTLS/i.test(caps)) throw new Error('O servidor de email não oferece STARTTLS.');
      await cmd('STARTTLS', [220]);
      sock.removeAllListeners('data'); sock.removeAllListeners('close'); sock.removeAllListeners('error');
      buf = ''; cur = [];
      sock = tlsMod.connect({ socket: sock, servername: cfg.host });
      attach(sock); await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
      caps = (await cmd('EHLO gestao-aluguer', [250])).text;
    }
    if (cfg.user) await cmd('AUTH PLAIN ' + Buffer.from(`\0${cfg.user}\0${cfg.pass}`).toString('base64'), [235]);
    await cmd(`MAIL FROM:<${cfg.from}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd('DATA', [354]);
    await cmd(raw.replace(/\r?\n/g, '\r\n').replace(/\r\n\./g, '\r\n..').replace(/\r\n$/, '') + '\r\n.', [250]);
    sock.write('QUIT\r\n');
  } finally { sock.destroy(); }
}
const cfgNeedsStartTls = cfg => cfg.mode === 'starttls';
const hdr = v => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
const encWord = v => /^[\x20-\x7e]*$/.test(v) ? v.replace(/["\\]/g, '') : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
const b64lines = v => (Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8')).toString('base64').replace(/.{76}/g, '$&\r\n');
function buildMail(cfg, { to, toName, subject, text, ics, method }) {
  const id = crypto.randomBytes(12).toString('hex'), bm = '=_mix_' + id, ba = '=_alt_' + id;
  return [`From: "${encWord(hdr(cfg.fromName))}" <${cfg.from}>`, `To: "${encWord(hdr(toName))}" <${to}>`, `Subject: ${encWord(hdr(subject))}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${id}@gestao-aluguer>`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${bm}"`, '',
    `--${bm}`, `Content-Type: multipart/alternative; boundary="${ba}"`, '',
    `--${ba}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text),
    `--${ba}`, `Content-Type: text/calendar; charset=utf-8; method=${method}`, 'Content-Transfer-Encoding: base64', '', b64lines(ics),
    `--${ba}--`, '',
    `--${bm}`, 'Content-Type: application/ics; name="convite.ics"', 'Content-Disposition: attachment; filename="convite.ics"', 'Content-Transfer-Encoding: base64', '', b64lines(ics),
    `--${bm}--`, ''].join('\r\n');
}
const icsEsc = v => String(v ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function icsFold(line) {   // linhas até 75 octetos (UTF-8), continuação com espaço
  const out = []; let cur = '', n = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; }
    cur += ch; n += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}
const fmtPt = d => d.split('-').reverse().join('/');
/* Convite (REQUEST) ou cancelamento (CANCEL) de um projeto para um colaborador ("employee") ou empresa externa ("company"). */
function inviteContent(cfg, kind, ent, p, seq, cancel) {
  const D = x => x.replace(/-/g, ''), next = x => new Date(Date.parse(x + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const desc = [];
  if (!cancel) {
    if (kind === 'employee') {
      const x = db.prepare("SELECT COALESCE(NULLIF(pe.role,''), e.role) AS role, pe.vehicle FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=? AND pe.employee_id=?").get(p.id, ent.id);
      if (x?.role) desc.push('Função: ' + x.role); if (x?.vehicle) desc.push('Viatura: ' + x.vehicle);
    }
    const isSub = kind === 'company' && p.sub_company_id === ent.id;
    if (p.client && (kind === 'employee' || (isSub && p.sub_show_client))) desc.push('Cliente: ' + p.client);
    if (p.location) desc.push('Local: ' + p.location);
    if (kind === 'employee' && p.lodging) desc.push('Dormidas: ' + p.lodging);
    if (kind === 'employee' && p.meals) desc.push('Refeições: ' + p.meals);
    if (isSub && p.sub_scope) desc.push('Serviço: ' + p.sub_scope);
    if (kind === 'company') {   // sem valores: o material que a empresa deve usar (do seu inventário) e, se executa o serviço, o que lhe fornecemos
      const q = (own) => db.prepare(`SELECT l.qty, i.name FROM lines l JOIN items i ON i.id=l.item_id WHERE l.project_id=? AND l.warehouse_id ${own ? '=' : '<>'} ? ORDER BY i.name`).all(p.id, ent.id);
      desc.push(isSub ? 'Material a utilizar (da vossa empresa):' : 'Material pedido:');
      for (const l of q(true)) desc.push(`- ${l.qty}x ${l.name}`);
      if (isSub && q(false).length) { desc.push('Material fornecido por nós:'); for (const l of q(false)) desc.push(`- ${l.qty}x ${l.name}`); }
    }
  }
  const method = cancel ? 'CANCEL' : 'REQUEST';
  const ev = ['BEGIN:VEVENT', `UID:p${p.id}-${kind}${ent.id}@gestao-aluguer`, `DTSTAMP:${stamp}`, `SEQUENCE:${seq}`, `DTSTART;VALUE=DATE:${D(p.start)}`, `DTEND;VALUE=DATE:${next(p.end)}`,
    `SUMMARY:${icsEsc(p.name)}`, ...(p.location && !cancel ? [`LOCATION:${icsEsc(p.location.split(/\r?\n/)[0])}`] : []), ...(desc.length ? [`DESCRIPTION:${icsEsc(desc.join('\n'))}`] : []),
    `ORGANIZER;CN=${icsEsc(cfg.fromName)}:mailto:${cfg.from}`, `ATTENDEE;CN=${icsEsc(ent.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=${cancel ? 'FALSE' : 'TRUE'}:mailto:${ent.email}`,
    `STATUS:${cancel ? 'CANCELLED' : 'CONFIRMED'}`, 'TRANSP:OPAQUE', 'END:VEVENT'];
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Rentcase//PT', 'CALSCALE:GREGORIAN', `METHOD:${method}`, ...ev, 'END:VCALENDAR'].map(icsFold).join('\r\n') + '\r\n';
  const when = `${fmtPt(p.start)} a ${fmtPt(p.end)}`;
  const text = cancel ? `Olá ${ent.name},\n\nO projeto "${p.name}" (${when}) foi cancelado ou deixou de estar confirmado. O evento foi removido da sua agenda.\n\n${cfg.fromName}`
    : `Olá ${ent.name},\n\nO projeto "${p.name}" está confirmado para ${when}.\n\n${desc.join('\n')}\n\nAceite o convite em anexo para o juntar à sua agenda.${seq ? ' (Atualização: substitui o convite anterior.)' : ''}\n\n${cfg.fromName}`;
  return { ics, text, method, subject: cancel ? `Cancelado: ${p.name} (${when})` : `${seq ? 'Atualizado' : 'Convite'}: ${p.name} (${when})` };
}
/* Quem deve ter o evento: colaboradores da equipa e empresas externas com material, com email válido, se o projeto estiver confirmado/efetuado. */
function recipientsOf(p) {
  if (!FIRM.includes(p.status)) return [];
  const emp = db.prepare('SELECT e.id, e.name, e.email FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=? ORDER BY e.name').all(p.id).map(r => ({ kind: 'employee', ...r }));
  const comp = db.prepare('SELECT DISTINCT w.id, w.name, w.email FROM lines l JOIN warehouses w ON w.id=l.warehouse_id WHERE l.project_id=? AND w.external=1 ORDER BY w.name').all(p.id).map(r => ({ kind: 'company', ...r }));
  const sub = p.sub_company_id ? db.prepare('SELECT id, name, email FROM warehouses WHERE id=?').all(p.sub_company_id).map(r => ({ kind: 'company', ...r })) : [];
  const seen = new Set(), all = [];
  for (const r of [...emp, ...comp, ...sub]) { const k = r.kind + r.id; if (!seen.has(k)) { seen.add(k); all.push(r); } }
  return all.map(r => ({ ...r, ref: r.id }));
}
async function syncInvites(projectId, { resend = false } = {}) {
  const cfg = mailConfig();
  if (!cfg.configured) throw new HttpError(409, 'O envio de email não está configurado no servidor (SMTP_HOST e MAIL_FROM).');
  const p = getProject(projectId);
  const out = { sent: 0, cancelled: 0, failed: [], no_email: [] };
  const want = recipientsOf(p), key = r => `${r.kind}:${r.ref}`;
  const have = new Map(db.prepare("SELECT * FROM project_invites WHERE project_id=?").all(projectId).map(r => [`${r.kind}:${r.ref_id}`, { ...r }]));
  const save = (r, email, seq, status, error) => db.prepare(`INSERT INTO project_invites(project_id,kind,ref_id,name,email,seq,status,error,sent_at) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id,kind,ref_id) DO UPDATE SET name=excluded.name,email=excluded.email,seq=excluded.seq,status=excluded.status,error=excluded.error,sent_at=excluded.sent_at`)
    .run(projectId, r.kind, r.ref, r.name, email, seq, status, error, new Date().toISOString());
  const send = async (r, email, seq, cancel) => {
    const c = inviteContent(cfg, r.kind, { id: r.ref, name: r.name, email }, p, seq, cancel);
    await smtpSend(cfg, email, buildMail(cfg, { to: email, toName: r.name, subject: c.subject, text: c.text, ics: c.ics, method: c.method }));
  };
  for (const r of want) {
    const old = have.get(key(r));
    if (!EMAIL_RE.test(r.email)) { out.no_email.push(r.name); continue; }
    if (old && old.status === 'enviado' && old.email !== r.email) {   // o email mudou: cancela no antigo
      try { await send(r, old.email, old.seq + 1, true); } catch { /* o endereço antigo pode já não existir */ }
      old.status = 'cancelado'; old.seq += 1;
    }
    if (old && old.status === 'enviado' && !resend) continue;
    const seq = old ? old.seq + 1 : 0;
    try { await send(r, r.email, seq, false); save(r, r.email, seq, 'enviado', ''); out.sent++; }
    catch (e) { save(r, r.email, seq, 'erro', String(e.message).slice(0, 300)); out.failed.push({ name: r.name, error: e.message }); }
  }
  const wanted = new Set(want.map(key));
  for (const [k, old] of have) {
    if (wanted.has(k) || old.status !== 'enviado') continue;
    const r = { kind: old.kind, ref: old.ref_id, name: old.name };
    try { await send(r, old.email, old.seq + 1, true); save(r, old.email, old.seq + 1, 'cancelado', ''); out.cancelled++; }
    catch (e) { out.failed.push({ name: old.name, error: e.message }); }
  }
  return out;
}
/* Deslocações: preço por km cobrado ao cliente (rate) e custo por km para a empresa (cost), em cêntimos (admite decimais).
   Valores por defeito em settings; cada deslocação pode ajustá-los. Com cobrado = 0 a deslocação é só custo interno. */
function initSchema2() {
  /* perfil "funcionario" (só vê material e reporta avarias): reconstrói a tabela de utilizadores se ainda não o permite */
  if (!db.prepare("SELECT sql FROM sqlite_master WHERE name='users'").get().sql.includes('funcionario')) {
    db.exec(`PRAGMA foreign_keys=OFF; BEGIN;
      CREATE TABLE users_new(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('admin','comercial','funcionario')), pw TEXT NOT NULL);
      INSERT INTO users_new SELECT id,email,name,role,pw FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users; COMMIT; PRAGMA foreign_keys=ON;`);
  }
  /* ligação do utilizador colaborador à sua ficha de colaborador (para ver os seus projetos e dias, e enviar recibos) */
  if (!db.prepare('PRAGMA table_info(users)').all().some(x => x.name === 'employee_id')) db.exec('ALTER TABLE users ADD COLUMN employee_id INTEGER');
  /* Recibos enviados pelos colaboradores para receberem os dias de trabalho de um projeto. */
  db.exec(`CREATE TABLE IF NOT EXISTS payment_receipts(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, reporter TEXT NOT NULL DEFAULT '', days INTEGER NOT NULL, due_cents INTEGER NOT NULL, declared_cents INTEGER NOT NULL CHECK(declared_cents>0),
    file BLOB NOT NULL, file_type TEXT NOT NULL, file_name TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'enviado', note TEXT NOT NULL DEFAULT '',
    decided_by TEXT NOT NULL DEFAULT '', paid_at TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS payment_receipts_pe ON payment_receipts(project_id, employee_id);`);
  /* Ficheiros anexados aos projetos (PDF, imagens, documentos). A equipa do projeto vê os marcados como visíveis; o link de partilha (token) serve quem não tem conta. */
  for (const c of ['vat', 'notes']) if (!db.prepare('PRAGMA table_info(warehouses)').all().some(x => x.name === c)) db.exec(`ALTER TABLE warehouses ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  /* As antigas "empresas parceiras" (clientes que nos alugam material/fazem trabalhos por nós) passam a Fornecedores. Se já tiverem projetos mantêm-se também como clientes. Corre uma só vez. */
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  if (!db.prepare("SELECT 1 FROM settings WHERE key='partners_to_suppliers'").get()) {
    for (const c of db.prepare("SELECT * FROM clients WHERE kind='parceira'").all()) {
      if (!db.prepare('SELECT 1 FROM warehouses WHERE name=?').get(c.name))
        db.prepare("INSERT INTO warehouses(name,external,contact,email,phone,address,vat,notes) VALUES(?,1,?,?,?,?,?,?)")
          .run(c.name, c.contact, c.email, c.phone, [c.address, c.zip, c.city].filter(Boolean).join(', '), c.vat, c.notes);
      if (db.prepare('SELECT 1 FROM projects WHERE client_id=?').get(c.id)) db.prepare("UPDATE clients SET kind='final' WHERE id=?").run(c.id);
      else db.prepare('DELETE FROM clients WHERE id=?').run(c.id);
    }
    db.prepare("INSERT INTO settings(key,value) VALUES('partners_to_suppliers','1')").run();
  }
  if (!db.prepare('PRAGMA table_info(warehouses)').all().some(x => x.name === 'partner_slug')) db.exec("ALTER TABLE warehouses ADD COLUMN partner_slug TEXT NOT NULL DEFAULT ''");
  /* Financeiro: estado do pagamento do cliente (por faturar, faturado, pago), referência da fatura e data de pagamento. */
  for (const [c, d] of [['portal_token', "TEXT NOT NULL DEFAULT ''"], ['approved_at', 'TEXT'], ['approved_by', "TEXT NOT NULL DEFAULT ''"], ['portal_sent_at', 'TEXT'], ['portal_reminded_at', 'TEXT'], ['portal_reminders', 'INTEGER NOT NULL DEFAULT 0']])
    if (!db.prepare('PRAGMA table_info(projects)').all().some(x => x.name === c)) db.exec(`ALTER TABLE projects ADD COLUMN ${c} ${d}`);
  for (const [c, d] of [['pay_status', "TEXT NOT NULL DEFAULT 'por faturar'"], ['invoice_ref', "TEXT NOT NULL DEFAULT ''"], ['paid_at', 'TEXT']])
    if (!db.prepare('PRAGMA table_info(projects)').all().some(x => x.name === c)) db.exec(`ALTER TABLE projects ADD COLUMN ${c} ${d}`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_files(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL,
    size INTEGER NOT NULL, data BLOB NOT NULL, uploader TEXT NOT NULL DEFAULT '', visible_crew INTEGER NOT NULL DEFAULT 1, share_token TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS project_files_project ON project_files(project_id);`);
  db.exec(`CREATE TABLE IF NOT EXISTS purchases(id INTEGER PRIMARY KEY, supplier_id INTEGER REFERENCES warehouses(id) ON DELETE SET NULL, item_id INTEGER REFERENCES items(id) ON DELETE SET NULL, item_name TEXT NOT NULL, warehouse_id INTEGER, qty INTEGER NOT NULL CHECK(qty>0), unit_cents INTEGER NOT NULL CHECK(unit_cents>=0), bought_on TEXT NOT NULL, invoice_ref TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  db.exec(`CREATE TABLE IF NOT EXISTS artist_files(id INTEGER PRIMARY KEY, artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, uploader TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS artist_files_artist ON artist_files(artist_id);`);
  for (const [c, d] of [['pay_status', "TEXT NOT NULL DEFAULT 'por pagar'"], ['paid_at', 'TEXT'], ['due_on', 'TEXT'], ['amortize_months', 'INTEGER NOT NULL DEFAULT 0'], ['file_name', "TEXT NOT NULL DEFAULT ''"], ['file_data', 'BLOB']])
    if (!db.prepare('PRAGMA table_info(purchases)').all().some(x => x.name === c)) db.exec(`ALTER TABLE purchases ADD COLUMN ${c} ${d}`);
  db.exec(`CREATE TABLE IF NOT EXISTS loans(id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, warehouse_id INTEGER NOT NULL, unit TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL CHECK(qty>0), returned_qty INTEGER NOT NULL DEFAULT 0, client_id INTEGER, client_name TEXT NOT NULL, due_on TEXT, notes TEXT NOT NULL DEFAULT '', out_at TEXT NOT NULL, out_by TEXT NOT NULL DEFAULT '', returned_at TEXT, returned_by TEXT NOT NULL DEFAULT '')`);
  for (const [c, d] of [['price_cents', 'INTEGER NOT NULL DEFAULT 0'], ['pay_status', "TEXT NOT NULL DEFAULT 'por faturar'"], ['invoice_ref', "TEXT NOT NULL DEFAULT ''"], ['paid_at', 'TEXT']])
    if (!db.prepare('PRAGMA table_info(loans)').all().some(x => x.name === c)) db.exec(`ALTER TABLE loans ADD COLUMN ${c} ${d}`);
  db.exec('CREATE TABLE IF NOT EXISTS employee_photos(employee_id INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE, data BLOB NOT NULL, type TEXT NOT NULL)');
  for (const [c, d] of [['contract', "TEXT NOT NULL DEFAULT 'recibo'"], ['salary_cents', 'INTEGER NOT NULL DEFAULT 0'], ['charges_bp', 'INTEGER NOT NULL DEFAULT 2375'], ['work_days', 'INTEGER NOT NULL DEFAULT 22']])
    if (!db.prepare('PRAGMA table_info(employees)').all().some(x => x.name === c)) db.exec(`ALTER TABLE employees ADD COLUMN ${c} ${d}`);
  db.exec(`CREATE TABLE IF NOT EXISTS contract_signatures(project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, signed_by TEXT NOT NULL, signed_at TEXT NOT NULL, ip TEXT NOT NULL DEFAULT '', via TEXT NOT NULL DEFAULT 'portal',
    clauses TEXT NOT NULL, hash TEXT NOT NULL, png BLOB NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_payments(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, label TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents>0), due_on TEXT NOT NULL,
    paid_at TEXT, paid_ref TEXT NOT NULL DEFAULT '', reminded_at TEXT, created_at TEXT NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS employee_absences(id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, from_date TEXT NOT NULL, to_date TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`);
  /* Colaboradores a contrato: salário mensal + encargos, com custo por dia calculado; prémios por mês, com projeto opcional. */
  db.exec(`CREATE TABLE IF NOT EXISTS employee_bonuses(id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
    month TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL, created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`);
  if (!db.prepare('PRAGMA table_info(employees)').all().some(x => x.name === 'access_pw')) db.exec("ALTER TABLE employees ADD COLUMN access_pw TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(sessions)').all().some(x => x.name === 'imp')) db.exec("ALTER TABLE sessions ADD COLUMN imp TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(employee_absences)').all().some(x => x.name === 'self')) db.exec('ALTER TABLE employee_absences ADD COLUMN self INTEGER NOT NULL DEFAULT 0');
  db.exec(`CREATE TABLE IF NOT EXISTS transfers(id INTEGER PRIMARY KEY, number TEXT NOT NULL DEFAULT '', from_wh INTEGER NOT NULL REFERENCES warehouses(id), to_wh INTEGER NOT NULL REFERENCES warehouses(id), status TEXT NOT NULL DEFAULT 'preparada', note TEXT NOT NULL DEFAULT '', driver TEXT NOT NULL DEFAULT '', vehicle TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT '', sent_at TEXT, sent_by TEXT NOT NULL DEFAULT '', received_at TEXT, received_by TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS transfer_lines(transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id), qty INTEGER NOT NULL CHECK(qty>0), recv_qty INTEGER, PRIMARY KEY(transfer_id,item_id));
    CREATE TABLE IF NOT EXISTS push_subs(endpoint TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ops_done(op TEXT PRIMARY KEY, at TEXT NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at TEXT NOT NULL, user_name TEXT NOT NULL, role TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_checks(project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, out_qty INTEGER NOT NULL DEFAULT 0, in_qty INTEGER NOT NULL DEFAULT 0, out_by TEXT NOT NULL DEFAULT '', out_at TEXT, in_by TEXT NOT NULL DEFAULT '', in_at TEXT, PRIMARY KEY(project_id,item_id))`);
  db.exec('CREATE TABLE IF NOT EXISTS company_logo(id INTEGER PRIMARY KEY CHECK(id=1), data BLOB NOT NULL, type TEXT NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS faults(id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, unit TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'media' CHECK(severity IN('baixa','media','alta')), status TEXT NOT NULL DEFAULT 'aberta' CHECK(status IN('aberta','em reparação','resolvida')),
    reported_by INTEGER REFERENCES users(id) ON DELETE SET NULL, reporter TEXT NOT NULL DEFAULT '', reported_at TEXT NOT NULL, resolved_at TEXT, resolution TEXT NOT NULL DEFAULT '');`);

db.exec(`CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS webhooks(id INTEGER PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, events TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_at TEXT, last_status TEXT NOT NULL DEFAULT '', last_event TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS project_schedule(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, day TEXT NOT NULL, start_time TEXT NOT NULL DEFAULT '', end_time TEXT NOT NULL DEFAULT '', label TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS maintenance(id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, unit TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, every_days INTEGER NOT NULL DEFAULT 0, next_due TEXT, last_done TEXT, notes TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS maintenance_log(id INTEGER PRIMARY KEY, maintenance_id INTEGER REFERENCES maintenance(id) ON DELETE SET NULL, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, unit TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, done_on TEXT NOT NULL, done_by TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', cost_cents INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS project_trips(id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, description TEXT NOT NULL DEFAULT '',
  km INTEGER NOT NULL CHECK(km>=0), round_trip INTEGER NOT NULL DEFAULT 1, rate_cents REAL NOT NULL DEFAULT 0 CHECK(rate_cents>=0), cost_cents REAL NOT NULL DEFAULT 0 CHECK(cost_cents>=0));`);
}
const EXPENSE_KINDS = ['Combustível', 'Portagens', 'Refeição', 'Alojamento', 'Material', 'Outro'];
const getSetting = k => +(db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? 0) || 0;
const settingsOf = () => ({ quote_photos: db.prepare("SELECT value FROM settings WHERE key='quote_photos'").get()?.value !== '0', accent: db.prepare("SELECT value FROM settings WHERE key='accent'").get()?.value || '', bg: db.prepare("SELECT value FROM settings WHERE key='bg'").get()?.value || 'dinamico', maps_key: process.env.GOOGLE_MAPS_KEY || '', km_rate_cents: getSetting('km_rate_cents'), km_cost_cents: getSetting('km_cost_cents'),
  moloni_connected: !!(db.prepare("SELECT value FROM settings WHERE key='moloni_refresh_token'").get()?.value && db.prepare("SELECT value FROM settings WHERE key='moloni_company_id'").get()?.value),
  inv_provider: invProvider(), inv_name: INV_NAMES[invProvider()], inv_connected: invCtx()[invProvider()].connected() });
const STATUSES = ['Rascunho', 'Orçamento enviado', 'Pendente', 'Confirmado', 'Efetuado', 'Cancelado'];
const FIRM = ['Confirmado', 'Efetuado'];   // estados em que o material tem de estar garantido

/* ---------- Palavras-passe e sessões ---------- */
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPw(pw, stored) {
  const [s, h] = stored.split(':');
  const a = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sha = t => crypto.createHash('sha256').update(t).digest('hex');

function seedAdmin(email, name, pw) {
  db.prepare('INSERT INTO users(email,name,role,pw) VALUES(?,?,?,?)').run(email, name, 'admin', hashPw(pw));
}

function seedDemo() {
  const it = db.prepare("INSERT INTO items(name,cat,category_id,qty,price_cents,kind) VALUES(?,'',?,?,?,?)");
  const add = (name, path, qty, price, kind = 'simple') => it.run(name, ensureCategoryPath(path.split(SEP)), qty, price, kind);
  add('Coluna ativa 12"', 'Som > Colunas > Ativas', 24, 1800); add('Subwoofer 18"', 'Som > Colunas > Subwoofers', 8, 3500);
  add('Mesa de mistura digital 32 canais', 'Som > Mesas', 2, 12000); add('Microfone sem fios', 'Som > Microfones', 16, 2200);
  add('Moving head LED', 'Luz > Cabeças móveis', 20, 2800); add('Par LED RGBW', 'Luz > Projetores fixos', 40, 800);
  add('Controlador DMX', 'Luz > Controlo', 4, 4500); add('Painel LED P3.9 (0,5 x 0,5 m)', 'Vídeo > Ecrãs LED', 100, 1200);
  add('Projetor 10 000 lm', 'Vídeo > Projeção', 3, 16000); add('Truss 2 m', 'Estrutura > Truss', 30, 600);
  add('Palco modular 2 x 1 m', 'Estrutura > Palcos', 24, 1500); add('Cabo powerCON 5 m', 'Luz > Cabos', 60, 100);
  add('Flight case 4 moving heads', 'Luz > Cabeças móveis', 3, 10000, 'case');   // id 13: caixa física, sai inteira
  add('Kit som conferência', 'Som > Kits', 0, 5000, 'kit');                       // id 14: kit virtual, expande para o conteúdo
  const ct = db.prepare('INSERT INTO item_content(parent_id,child_id,qty) VALUES(?,?,?)');
  ct.run(13, 5, 4); ct.run(13, 12, 4); ct.run(14, 1, 2); ct.run(14, 4, 2);
  const main = internalIds()[0];
  db.prepare("INSERT INTO item_stock(item_id,warehouse_id,qty) SELECT id, ?, qty FROM items WHERE kind<>'kit' AND qty>0").run(main);
  const porto = Number(db.prepare("INSERT INTO warehouses(name) VALUES('Armazém Porto')").run().lastInsertRowid);
  db.prepare("INSERT INTO warehouses(name,external,contact,email,phone) VALUES('Empresa Exemplo, Lda (subaluguer)',1,'Comercial','geral@empresa-exemplo.pt','+351 220 000 000')").run();
  db.prepare('UPDATE item_stock SET qty=20 WHERE item_id=10 AND warehouse_id=?').run(main);   // Truss 2 m: 20 em Lisboa + 10 no Porto
  db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(10,?,10)').run(porto);
  const pr = db.prepare('INSERT INTO projects(name,client,start,end,status,discount) VALUES(?,?,?,?,?,?)');
  const lnRaw = db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty) VALUES(?,?,?,?)');
  const ln = { run: (p, i, q) => lnRaw.run(p, i, main, q) };
  const p1 = pr.run('Conferência Tech Lisboa', 'Atlântico Eventos', '2026-12-03', '2026-12-05', 'Confirmado', 5).lastInsertRowid;
  [[1, 12], [4, 8], [13, 2], [8, 60], [10, 10]].forEach(([i, q]) => ln.run(p1, i, q));
  const p2 = pr.run('Concerto de Natal Sintra', 'Câmara Municipal', '2026-12-12', '2026-12-14', 'Orçamento enviado', 0).lastInsertRowid;
  [[1, 16], [2, 6], [3, 1], [6, 30], [11, 20]].forEach(([i, q]) => ln.run(p2, i, q));
  const p3 = pr.run('Gala Anual Seguros Tejo', 'Tejo Seguros', '2026-12-04', '2026-12-06', 'Rascunho', 0).lastInsertRowid;
  [[13, 1], [5, 4], [1, 10], [9, 2], [6, 20]].forEach(([i, q]) => ln.run(p3, i, q));
}

function seedArtists() {
  const a = db.prepare('INSERT INTO artists(name,genre,contact,email,phone,fee_cents,commission_type,commission_value) VALUES(?,?,?,?,?,?,?,?)');
  a.run('Artista Exemplo A', 'Fado', 'Agência Exemplo', 'a@exemplo.pt', '+351 910 000 001', 250000, 'percent', 1500);
  a.run('Banda Exemplo B', 'Pop/Rock', 'Manager B', 'b@exemplo.pt', '+351 910 000 002', 480000, 'percent', 1000);
  a.run('DJ Exemplo C', 'Eletrónica', 'DJ C', 'c@exemplo.pt', '+351 910 000 003', 150000, 'fixed', 20000);
  db.exec("UPDATE items SET cost_cents=CAST(price_cents*0.35 AS INTEGER) WHERE kind<>'kit'");
  db.exec("UPDATE items SET day_rule='1;1.7;2.2', day_extra=0.5 WHERE id IN (1,5,6)");   // regra de dias de exemplo   // custo interno de exemplo
  if (db.prepare('SELECT 1 FROM projects WHERE id=2').get())
    db.prepare('INSERT INTO project_artists(project_id,artist_id,fee_cents,commission_cents) VALUES(2,1,250000,37500)').run();
}

function seedEmployees() {
  const e = db.prepare('INSERT INTO employees(name,role,phone,email,cost_day_cents,rate_day_cents) VALUES(?,?,?,?,?,?)');
  e.run('Colaborador Exemplo 1', 'Técnico de som', '+351 920 000 001', 'f1@exemplo.pt', 9000, 16000);
  e.run('Colaborador Exemplo 2', 'Técnico de luz', '+351 920 000 002', 'f2@exemplo.pt', 9000, 16000);
  e.run('Colaborador Exemplo 3', 'Motorista', '+351 920 000 003', 'f3@exemplo.pt', 7000, 11000);
  if (db.prepare('SELECT 1 FROM projects WHERE id=1').get())
    db.prepare('INSERT INTO project_employees(project_id,employee_id,days,rate_cents,cost_cents) VALUES(1,1,3,16000,9000)').run();
}
function seedDemoAll() {
if (process.env.SEED_DEMO === '1' && !db.prepare('SELECT 1 FROM items LIMIT 1').get()) seedDemo();
if (process.env.SEED_DEMO === '1' && !db.prepare('SELECT 1 FROM artists LIMIT 1').get()) seedArtists();
if (process.env.SEED_DEMO === '1' && !db.prepare('SELECT 1 FROM employees LIMIT 1').get()) seedEmployees();
if (process.env.SEED_DEMO === '1' && !db.prepare('SELECT 1 FROM settings LIMIT 1').get()) {
  db.prepare("INSERT INTO settings(key,value) VALUES('km_rate_cents','60'),('km_cost_cents','40')").run();
  if (db.prepare('SELECT 1 FROM projects WHERE id=1').get())
    db.prepare("INSERT INTO project_trips(project_id,description,km,round_trip,rate_cents,cost_cents) VALUES(1,'Carrinha Sprinter',120,1,60,40)").run();
}

}
/* ---------- Lógica de negócio ---------- */
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const daysOf = p => Math.round((Date.parse(p.end + 'T00:00:00Z') - Date.parse(p.start + 'T00:00:00Z')) / 864e5) + 1;

/* Unidades do artigo (neste armazém) reservadas por OUTROS projetos não cancelados com datas sobrepostas */
function usedByOthers(itemId, wid, p) {
  return db.prepare(`SELECT COALESCE(SUM(l.qty),0) n FROM lines l JOIN projects o ON o.id=l.project_id
    WHERE l.item_id=? AND l.warehouse_id=? AND o.id<>? AND o.status<>'Cancelado' AND o.start<=? AND o.end>=?`).get(itemId, wid, p.id, p.end, p.start).n
    + db.prepare(`SELECT COALESCE(SUM(qty-returned_qty),0) n FROM loans WHERE item_id=? AND warehouse_id=? AND returned_qty<qty AND substr(out_at,1,10)<=? AND (due_on IS NULL OR due_on>=?)`).get(itemId, wid, p.end, p.start).n;   // empréstimos em aberto sem projeto
}
/* Conteúdo de caixas e kits */
const contentOf = id => db.prepare('SELECT c.child_id, c.qty, i.name FROM item_content c JOIN items i ON i.id=c.child_id WHERE c.parent_id=? ORDER BY i.name').all(id).map(r => ({ ...r }));
const stockIn = (itemId, wid) => db.prepare('SELECT qty FROM item_stock WHERE item_id=? AND warehouse_id=?').get(itemId, wid)?.qty ?? 0;
/* Stock alugável num armazém: artigos soltos perdem as unidades que vivem dentro de caixas desse armazém (como as "combinações físicas" do Rentman). */
function usableIn(it, wid) {
  if (it.kind === 'kit') return 0;
  const own = stockIn(it.id, wid);
  if (it.kind === 'case') return own;
  const locked = db.prepare(`SELECT COALESCE(SUM(c.qty*s.qty),0) n FROM item_content c JOIN items p ON p.id=c.parent_id AND p.kind='case' JOIN item_stock s ON s.item_id=p.id AND s.warehouse_id=? WHERE c.child_id=?`).get(wid, it.id).n;
  return own - locked;
}
const extStockRows = () => db.prepare('SELECT s.item_id, s.warehouse_id, s.qty, s.cost_cents FROM item_stock s JOIN warehouses w ON w.id=s.warehouse_id WHERE w.external=1');
const extOf = itemId => Object.fromEntries(extStockRows().all().filter(r => r.item_id === itemId).map(r => [r.warehouse_id, { qty: r.qty, cost_cents: r.cost_cents }]));
const supplierCost = (itemId, wid) => db.prepare('SELECT s.cost_cents FROM item_stock s JOIN warehouses w ON w.id=s.warehouse_id WHERE s.item_id=? AND s.warehouse_id=? AND w.external=1').get(itemId, wid)?.cost_cents ?? null;
const usableOf = it => internalIds().reduce((s, w) => s + usableIn(it, w), 0);
function conflictsOf(p) {
  if (p.status === 'Cancelado') return [];
  const rows = db.prepare('SELECT l.qty AS line_qty, l.warehouse_id, w.name AS wh, i.* FROM lines l JOIN items i ON i.id=l.item_id JOIN warehouses w ON w.id=l.warehouse_id WHERE l.project_id=? AND w.external=0').all(p.id);
  return rows.map(r => ({ item_id: r.id, item: r.name, warehouse_id: r.warehouse_id, warehouse: r.wh, need: r.line_qty, free: Math.max(usableIn(r, r.warehouse_id) - usedByOthers(r.id, r.warehouse_id, p), 0) }))
    .filter(c => c.need > c.free);
}
function ensureCategoryPath(parts) {
  let parent = null;
  for (const name of parts.length ? parts : ['Geral']) {
    const row = db.prepare('SELECT id FROM categories WHERE name=? COLLATE NOCASE AND parent_id IS ?').get(name, parent);
    parent = row ? row.id : Number(db.prepare('INSERT INTO categories(name,parent_id) VALUES(?,?)').run(name, parent).lastInsertRowid);
  }
  return parent;
}
/* Caminhos "Som > Colunas > Ativas" de todas as categorias, calculados de uma vez. */
function categoryPaths() {
  const by = new Map(db.prepare('SELECT id,name,parent_id FROM categories').all().map(r => [r.id, { ...r }])), memo = new Map();
  const path = id => {
    if (!memo.has(id)) { const r = by.get(id); memo.set(id, r.parent_id ? path(r.parent_id) + SEP + r.name : r.name); }
    return memo.get(id);
  };
  const depthBelow = id => 1 + Math.max(0, ...[...by.values()].filter(c => c.parent_id === id).map(c => depthBelow(c.id)));
  return { by, path, depthBelow };
}
/* "1; 1,7; 2,2" -> [1,1.7,2.2]; null se inválido. Aceita vírgula ou ponto decimal; separador ";". */
function parseRule(str) {
  if (typeof str !== 'string') return null;
  if (!str.trim()) return [];
  const parts = str.split(';').map(x => x.trim().replace(',', '.'));
  if (parts.length > 60 || parts.some(x => !/^\d+(\.\d+)?$/.test(x))) return null;
  const nums = parts.map(Number);
  return nums.every(n => n >= 0 && n <= 1000) ? nums : null;
}
function factorOf(it, days) {
  const r = parseRule(it.day_rule) || [];
  if (!r.length) return days;
  return days <= r.length ? r[days - 1] : r[r.length - 1] + (days - r.length) * it.day_extra;
}
function totalsOf(p, lines, arts, crew, trips = [], companyCosts = [], exp = { rev: 0, cost: 0 }) {
  const d = daysOf(p);
  const sub = lines.reduce((s, l) => s + l.line_total, 0);
  const disc = Math.round(sub * p.discount / 100), eqBase = sub - disc;
  const eqCost = lines.reduce((s, l) => s + l.qty * l.cost_cents * d, 0), extCost = companyCosts.reduce((s, c) => s + c.cost_cents, 0);
  const artFee = arts.reduce((s, a) => s + a.fee_cents, 0), commission = arts.reduce((s, a) => s + a.commission_cents, 0);
  const crewRev = crew.reduce((s, c) => s + c.days * c.rate_cents, 0), crewCost = crew.reduce((s, c) => s + c.days * c.cost_cents, 0);
  const tripRev = trips.reduce((s, x) => s + x.rev, 0), tripCost = trips.reduce((s, x) => s + x.cost, 0);
  const base = eqBase + artFee + crewRev + tripRev + exp.rev, vat = Math.round(base * VAT_RATE);
  /* O que a empresa ganha: margem do equipamento + comissões dos artistas + (cobrado - pago) à equipa. O desconto só incide sobre o equipamento. */
  const eqProfit = eqBase - eqCost - extCost, crewProfit = crewRev - crewCost, tripProfit = tripRev - tripCost, profit = (p.sub_company_id ? base - p.sub_cost_cents : eqProfit + commission + crewProfit + tripProfit + exp.rev) - exp.cost;
  return { days: d, sub, disc, eq_base: eqBase, art_fee: artFee, crew_rev: crewRev, base, vat, total: base + vat,
    eq_cost: eqCost, ext_cost: extCost, eq_profit: eqProfit, commission, crew_cost: crewCost, crew_profit: crewProfit, trip_rev: tripRev, trip_cost: tripCost, exp_rev: exp.rev, exp_cost: exp.cost, bonus_cost: exp.bonus || 0, trip_profit: tripProfit, subcontracted: !!p.sub_company_id, sub_cost: p.sub_company_id ? p.sub_cost_cents : 0, profit,
    profit_est: profit + exp.cost - exp.rev, base_est: base - exp.rev, margin_pct: base ? Math.round(profit / base * 1000) / 10 : 0 };
}
function crewSig(pid, emp) {
    const p = db.prepare('SELECT start, end, status, location, lodging, meals FROM projects WHERE id=?').get(pid), pe = db.prepare('SELECT role, vehicle, call_time, end_time FROM project_employees WHERE project_id=? AND employee_id=?').get(pid, emp);
    const sch = db.prepare('SELECT day, start_time, end_time, label FROM project_schedule WHERE project_id=? ORDER BY day, start_time, id').all(pid);
    return crypto.createHash('sha256').update(JSON.stringify([p, pe, sch])).digest('hex').slice(0, 16);
  }
function fullProject(p) {
  const cp = categoryPaths();
  const lines = db.prepare(`SELECT l.item_id, l.warehouse_id, w.name AS warehouse, w.external, l.qty, l.cost_override, (SELECT s.qty FROM item_stock s WHERE s.item_id=l.item_id AND s.warehouse_id=l.warehouse_id AND w.external=1) AS ext_listed, i.name, i.category_id, i.price_cents, CASE WHEN w.external=1 THEN 0 ELSE i.cost_cents END AS cost_cents, i.cost_cents AS item_cost_cents, i.kind, i.day_rule, i.day_extra FROM lines l JOIN items i ON i.id=l.item_id JOIN warehouses w ON w.id=l.warehouse_id WHERE l.project_id=?`).all(p.id)
    .map(l => { const factor = factorOf(l, daysOf(p)); return { ...l, external: !!l.external, cat: cp.path(l.category_id), factor, rule_applied: l.day_rule !== '', line_total: Math.round(l.qty * l.price_cents * factor), content: l.kind === 'case' ? contentOf(l.item_id) : [] }; })
    .sort((a, b) => a.cat.localeCompare(b.cat, 'pt') || a.name.localeCompare(b.name, 'pt') || a.warehouse.localeCompare(b.warehouse, 'pt'));
  const artists = db.prepare('SELECT pa.artist_id, a.name, a.genre, (a.image IS NOT NULL) has_image, pa.fee_cents, pa.commission_cents FROM project_artists pa JOIN artists a ON a.id=pa.artist_id WHERE pa.project_id=? ORDER BY a.name').all(p.id).map(a => ({ ...a }));
  const crew = db.prepare(`SELECT pe.employee_id, e.name, COALESCE(NULLIF(pe.role,''), e.role) AS role, pe.vehicle, pe.call_time, pe.end_time, e.phone, pe.ack_at, pe.ack_sig, pe.days, pe.rate_cents, pe.cost_cents FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=? ORDER BY e.name`).all(p.id).map(({ ack_sig, ack_at, ...c }) => ({ ...c, acked_at: ack_at || null, changed: !!ack_at && ack_sig !== crewSig(p.id, c.employee_id) }));
  const schedule = db.prepare('SELECT id, day, start_time, end_time, label FROM project_schedule WHERE project_id=? ORDER BY day, start_time, id').all(p.id).map(r => ({ ...r }));
  /* aviso (não bloqueia): o mesmo colaborador noutro projeto ativo com datas sobrepostas */
  const crewConflicts = p.status === 'Cancelado' ? [] : crew.flatMap(c => db.prepare(`SELECT o.name AS project FROM project_employees x JOIN projects o ON o.id=x.project_id
      WHERE x.employee_id=? AND o.id<>? AND o.status<>'Cancelado' AND o.start<=? AND o.end>=?`).all(c.employee_id, p.id, p.end, p.start).map(o => ({ employee: c.name, project: o.project })));
  const trips = db.prepare('SELECT * FROM project_trips WHERE project_id=? ORDER BY id').all(p.id).map(r => {
    const kmTotal = r.km * (r.round_trip ? 2 : 1);
    return { ...r, round_trip: !!r.round_trip, km_total: kmTotal, rev: Math.round(kmTotal * r.rate_cents), cost: Math.round(kmTotal * r.cost_cents) };
  });
  const invites = db.prepare('SELECT kind, ref_id, name, email, seq, status, error, sent_at FROM project_invites WHERE project_id=? ORDER BY kind, name').all(p.id).map(r => ({ ...r }));
  const companyCosts = db.prepare('SELECT c.warehouse_id, w.name, c.cost_cents FROM project_company_costs c JOIN warehouses w ON w.id=c.warehouse_id WHERE c.project_id=? ORDER BY w.name').all(p.id).map(r => ({ ...r }))
    .filter(c => c.warehouse_id !== p.sub_company_id);   // a empresa subcontratada é paga pelo valor da subcontratação
  const subName = p.sub_company_id ? db.prepare('SELECT name FROM warehouses WHERE id=?').get(p.sub_company_id)?.name ?? '' : '';
  const clientInfo = p.client_id ? db.prepare('SELECT id, name, vat, address, zip, city, contact, email, phone, discount FROM clients WHERE id=?').get(p.client_id) : null;
  const expenses = db.prepare("SELECT id, reporter, kind, description, amount_cents, spent_on, bill_cents, reimbursed FROM expenses WHERE project_id=? AND status='aprovada' ORDER BY spent_on, id").all(p.id).map(r => ({ ...r }));
  const bonuses = db.prepare('SELECT b.id, b.employee_id, e.name, b.amount_cents, b.month, b.reason FROM employee_bonuses b JOIN employees e ON e.id=b.employee_id WHERE b.project_id=? ORDER BY b.month, b.id').all(p.id).map(r => ({ ...r }));
  const files = filesOf(p.id);
  const exp = db.prepare('SELECT provider, doc_id, number, total_cents, at FROM project_exports WHERE project_id=?').get(p.id);
  const payments = db.prepare('SELECT id, label, amount_cents, due_on, paid_at, paid_ref, reminded_at FROM project_payments WHERE project_id=? ORDER BY due_on, id').all(p.id).map(r => ({ ...r }));
  const sig = db.prepare('SELECT signed_by, signed_at, via FROM contract_signatures WHERE project_id=?').get(p.id);
  const ck = db.prepare('SELECT COALESCE(SUM(out_qty),0) o, COALESCE(SUM(in_qty),0) i FROM project_checks WHERE project_id=?').get(p.id);
  const progress = { quote: p.status !== 'Rascunho', approved: ['Confirmado', 'Efetuado'].includes(p.status) || !!sig, out: ck.o > 0, back: ck.o > 0 && ck.i >= ck.o, invoiced: !!exp, paid: payments.length > 0 && payments.every(x => x.paid_at), has_lines: lines.length > 0 };
  return { ...p, progress, payments, contract: sig ? { ...sig } : null, files, moloni_export: exp ? { ...exp } : null, client_info: clientInfo ? { ...clientInfo } : null, schedule, sub_company_name: subName, sub_show_client: !!p.sub_show_client, bonuses, lines, artists, crew, trips, invites, company_costs: companyCosts, crew_conflicts: crewConflicts, expenses, totals: totalsOf(p, lines, artists, crew, trips, companyCosts, { rev: expenses.reduce((s, x) => s + x.bill_cents, 0), cost: expenses.reduce((s, x) => s + x.amount_cents, 0) + bonuses.reduce((s, x) => s + x.amount_cents, 0), bonus: bonuses.reduce((s, x) => s + x.amount_cents, 0) }), conflicts: conflictsOf(p) };
}
const commissionOf = a => Math.min(a.fee_cents, a.commission_type === 'percent' ? Math.round(a.fee_cents * a.commission_value / 10000) : a.commission_value);
const fullArtist = a0 => { const { image, image_type, ...a } = a0; const c = commissionOf(a); return { ...a, has_image: !!image, commission_cents: c, net_cents: a.fee_cents - c, files: db.prepare('SELECT id, name, size, uploader, created_at FROM artist_files WHERE artist_id=? ORDER BY created_at, id').all(a.id) }; };
const getProject = id => { const p = db.prepare('SELECT * FROM projects WHERE id=?').get(id); return p && { ...p }; };

class HttpError extends Error { constructor(code, msg, extra) { super(msg); this.code = code; this.extra = extra; } }
/* Executa uma alteração de forma atómica; projetos confirmados nunca podem ficar com conflitos. */
function mutate(projectId, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    const p = getProject(projectId);
    if (p && FIRM.includes(p.status)) {
      const c = conflictsOf(p);
      if (c.length) throw new HttpError(409, 'Não há stock suficiente para confirmar este projeto.', { conflicts: c });
    }
    db.exec('COMMIT');
    return out;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/* ---------- PDF do orçamento ---------- */
const eur = c => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' }).replace(/ /g, ' ').replace(/ /g, ' ');
/* pdf-lib só escreve caracteres WinAnsi: o resto (emojis, etc.) passa a "?" em vez de rebentar */
const clean = s => String(s ?? '').replace(/[^\x20-\x7E\u00A0-\u00FF€–—‘’“”]/g, '?');
const fmtDate = s => s.split('-').reverse().join('/');
/* Cabeçalho dos PDFs: logótipo da empresa (se existir), nome e dados. Devolve a altura ocupada; (y) é o topo. */
const coInfo = () => {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  return { address: g('co_address'), vat: g('co_vat'), phone: g('co_phone'), email: g('co_email'), iban: g('co_iban'), color: /^#[0-9a-f]{6}$/i.test(g('co_color')) ? g('co_color') : '#6b7280', color_dark: /^#[0-9a-f]{6}$/i.test(g('co_color_dark')) ? g('co_color_dark') : '#2b2f36', terms: g('co_terms'), contract: g('co_contract'), deposit_pct: +g('pay_deposit_pct') || 30, balance_days: g('pay_balance_days') === '' ? 30 : +g('pay_balance_days'), reminders: g('pay_reminders') !== '0' };
};
async function brandHeader(pdf, page, y, { M, W, font, bold, grey }) {
  const info = coInfo(), lines = [info.address, info.vat && `NIF ${info.vat}`, [info.phone, info.email].filter(Boolean).join('  ·  ')].filter(Boolean).map(clean);
  const logo = db.prepare('SELECT data,type FROM company_logo WHERE id=1').get();
  let img = null, iw = 0, ih = 0;
  if (logo) {
    try {
      img = logo.type === 'image/png' ? await pdf.embedPng(logo.data) : await pdf.embedJpg(logo.data);
      const k = Math.min(160 / img.width, 54 / img.height, 1); iw = img.width * k; ih = img.height * k;
    } catch { img = null; }
  }
  const name = clean(companyName());
  if (img) {
    page.drawImage(img, { x: M, y: y + 10 - ih, width: iw, height: ih });
    let ty = y; const nameW = bold.widthOfTextAtSize(name, 11);
    page.drawText(name, { x: W - M - nameW, y: ty, size: 11, font: bold, color: grey }); ty -= 12;
    for (const l of lines) { page.drawText(l, { x: W - M - font.widthOfTextAtSize(l, 8), y: ty, size: 8, font, color: grey }); ty -= 10; }
    return Math.max(ih - 10, y - ty) + 26;
  }
  page.drawText(name, { x: M, y, size: 11, font: bold, color: grey });
  let ty = y - 12;
  for (const l of lines) { page.drawText(l, { x: M, y: ty, size: 8, font, color: grey }); ty -= 10; }
  return Math.max(30, y - ty + 18);
}
/* Tipos de ficheiro aceites nos projetos (por extensão; HTML, SVG, scripts e executáveis ficam de fora). Só PDF e imagens abrem no browser; os restantes descarregam. */
const FILE_TYPES = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip', dwg: 'application/octet-stream', dxf: 'application/octet-stream' };
const INLINE_TYPES = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp']);
const extOfName = n => (/\.([A-Za-z0-9]+)$/.exec(n) || [])[1]?.toLowerCase() || '';
const MAX_FILE = 8e6;
function sendFile(res, f) {
  const ext = extOfName(f.name), inline = INLINE_TYPES.has(ext);
  return send(res, 200, Buffer.from(f.data), { 'Content-Type': FILE_TYPES[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store' });
}
const filesOf = pid => db.prepare('SELECT id, name, size, uploader, visible_crew, share_token, created_at FROM project_files WHERE project_id=? ORDER BY created_at, id').all(pid).map(r => ({ ...r, visible_crew: !!r.visible_crew, shared: !!r.share_token }));

/* Linhas do orçamento como saem no PDF (valores sem IVA, em cêntimos), para exportar para o programa de faturação. O desconto do projeto incide só no equipamento. */
function billingLines(full) {
  const t = full.totals, out = [], days = t.days, d = n => `${n} dia${n > 1 ? 's' : ''}`;
  const merged = new Map();
  for (const l of full.lines) { const m = merged.get(l.item_id); if (m) { m.qty += l.qty; m.line_total += l.line_total; } else merged.set(l.item_id, { ...l }); }
  for (const l of merged.values()) {
    const exact = l.qty > 0 && l.line_total % l.qty === 0;
    out.push({ kind: 'equip', section: l.cat, name: l.name, summary: `${l.qty} un. x ${d(days)}`, qty: exact ? l.qty : 1, unit_cents: exact ? l.line_total / l.qty : l.line_total, discount: full.discount || 0 });
  }
  for (const a of full.artists) out.push({ kind: 'artist', section: 'Artistas', name: a.name, summary: 'Espetáculo', qty: 1, unit_cents: a.fee_cents, discount: 0 });
  for (const c of full.crew) out.push({ kind: 'crew', section: 'Equipa', name: c.role || c.name, summary: `${d(c.days)} a ${eur(c.rate_cents)}/dia`, qty: c.days, unit_cents: c.rate_cents, discount: 0 });
  for (const x of full.trips.filter(x => x.rev > 0)) out.push({ kind: 'trip', section: 'Deslocações', name: x.description || 'Deslocação', summary: `${x.km_total} km${x.round_trip ? ' (ida e volta)' : ''} x ${eur(x.rate_cents)}/km`, qty: 1, unit_cents: x.rev, discount: 0 });
  for (const x of full.expenses.filter(x => x.bill_cents > 0)) out.push({ kind: 'expense', section: 'Despesas', name: `${x.kind}${x.description ? ': ' + x.description : ''}`.slice(0, 120), summary: fmtDate(x.spent_on), qty: 1, unit_cents: x.bill_cents, discount: 0 });
  return out.filter(l => l.qty > 0);
}
const isTime = v => v === '' || /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const csvCell = v => { const s = String(v ?? ''); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const moloniCtx = () => moloni({ sget: k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '', sset: (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)) });

const INV_NAMES = { moloni: 'Moloni', invoicexpress: 'InvoiceXpress', vendus: 'Vendus' };
const invIO = () => ({ sget: k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '', sset: (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)) });
const invCtx = () => ({ moloni: moloniCtx(), invoicexpress: invoicexpress(invIO()), vendus: vendus(invIO()) });
function invProvider() { const v = db.prepare("SELECT value FROM settings WHERE key='inv_provider'").get()?.value; return INV_NAMES[v] ? v : 'moloni'; }

/* Faixa do topo do orçamento: fundo escuro, título, logótipo num cartão branco e dados da empresa. */
async function quoteBanner(pdf, page, { M, W, H, font, bold, navy, accent, white, soft, name, label = 'ORÇAMENTO' }) {
  const info = coInfo(), bh = 96;
  page.drawRectangle({ x: 0, y: H - bh, width: W, height: bh, color: navy });
  page.drawRectangle({ x: 0, y: H - bh, width: W, height: 3, color: accent });
  page.drawRectangle({ x: 0, y: H - 6, width: W, height: 6, color: accent });
  page.drawText(clean(label), { x: M, y: H - 32, size: 9, font: bold, color: soft, characterSpacing: 2 });
  let ts = 20; while (bold.widthOfTextAtSize(clean(name), ts) > 310 && ts > 12) ts--;
  page.drawText(clean(name), { x: M, y: H - 56, size: ts, font: bold, color: white });
  const contact = clean([info.phone, info.email].filter(Boolean).join('  ·  '));
  if (contact) page.drawText(contact, { x: M, y: H - 76, size: 8, font, color: soft });
  const logo = db.prepare('SELECT data,type FROM company_logo WHERE id=1').get();
  let img = null, iw = 0, ih = 0;
  if (logo) { try { img = logo.type === 'image/png' ? await pdf.embedPng(logo.data) : await pdf.embedJpg(logo.data); const k = Math.min(110 / img.width, 34 / img.height, 1); iw = img.width * k; ih = img.height * k; } catch { img = null; } }
  const cn = clean(companyName()), cw = Math.max(iw, bold.widthOfTextAtSize(cn, 9)) + 24, ch = (img ? ih + 8 : 0) + 24;
  const cx = W - M - cw, cyTop = H - 20;
  page.drawRectangle({ x: cx, y: cyTop - ch, width: cw, height: ch, color: white });
  let yy = cyTop - 8;
  if (img) { page.drawImage(img, { x: cx + (cw - iw) / 2, y: yy - ih, width: iw, height: ih }); yy -= ih + 6; }
  page.drawText(cn, { x: cx + (cw - bold.widthOfTextAtSize(cn, 9)) / 2, y: yy - 9, size: 9, font: bold, color: navy });
}
async function quotePdf(p) {
  const full = fullProject(p), t = full.totals;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, ink = rgb(.09, .12, .17), grey = rgb(.4, .45, .5);
  const hexc = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255), mixw = (c, k) => rgb(...c.map(v => v + (1 - v) * k));
  const cc = coInfo(), ac = hexc(cc.color), nv = hexc(cc.color_dark);
  const navy = rgb(...nv), accent = rgb(...ac), tint = mixw(ac, .93), stripe = mixw(ac, .86), white = rgb(1, 1, 1), soft = mixw(ac, .72);
  const onAccent = (.299 * ac[0] + .587 * ac[1] + .114 * ac[2]) > .68 ? navy : white;
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: tint }); page.drawRectangle({ x: 0, y: H - 8, width: W, height: 8, color: accent }); y = H - M; };
  newPage();
  const text = (s, x, size = 10, f = font, color = ink) => page.drawText(clean(s), { x, y, size, font: f, color });
  const right = (s, x, size = 10, f = font) => text(s, x - f.widthOfTextAtSize(clean(s), size), size, f);
  const fit = (s, w, size) => { let o = s; while (font.widthOfTextAtSize(o, size) > w && o.length > 1) o = o.slice(0, -1); return o === s ? s : o.slice(0, -1) + '...'; };
  const cols = { qty: 330, price: 400, days: 450, sub: W - M };
  const header = () => {
    page.drawRectangle({ x: M - 8, y: y - 7, width: W - 2 * M + 16, height: 22, color: navy });
    const hw = (s, x, r) => { const w = bold.widthOfTextAtSize(s, 9); page.drawText(s, { x: r ? x - w : x, y, size: 9, font: bold, color: white }); };
    hw('MATERIAL', M, false); hw('QTD.', cols.qty, true); hw('EUR/DIA', cols.price, true); hw('DIAS', cols.days, true); hw('SUBTOTAL', cols.sub, true);
    y -= 26;
  };
  let ri = 0;
  const band = (h = 16) => { if (ri++ % 2 === 0) page.drawRectangle({ x: M - 8, y: y - 5, width: W - 2 * M + 16, height: h, color: stripe }); };
  const cat = (label) => { y -= 6; page.drawRectangle({ x: M - 8, y: y - 5, width: 4, height: 16, color: accent }); text(label.toUpperCase(), M + 2, 9.5, bold, accent); y -= 20; ri = 0; };
  await quoteBanner(pdf, page, { M, W, H, font, bold, navy, accent, white, soft, name: p.name });
  y = H - 124;
  const ci = full.client_info, cliLines = ci ? [ci.vat && 'NIF ' + ci.vat, ci.address, [ci.zip, ci.city].filter(Boolean).join(' '), ci.contact && 'A/C ' + ci.contact].filter(Boolean) : [];
  const cardH = 34 + Math.max(1, cliLines.length) * 12 + 6, cw = (W - 2 * M - 12) / 2;
  page.drawRectangle({ x: M, y: y - cardH, width: cw, height: cardH, color: white, borderColor: soft, borderWidth: .8 });
  page.drawRectangle({ x: M, y: y - cardH, width: 4, height: cardH, color: accent });
  page.drawRectangle({ x: M + cw + 12, y: y - cardH, width: cw, height: cardH, color: white, borderColor: soft, borderWidth: .8 });
  page.drawRectangle({ x: M + cw + 12, y: y - cardH, width: 4, height: cardH, color: navy });
  let cy = y - 16; const sv = y; y = cy; text('CLIENTE', M + 14, 8, bold, accent); y -= 14; text(fit(p.client || '-', cw - 24, 12), M + 14, 12, bold); y -= 13;
  for (const l of cliLines) { text(fit(l, cw - 24, 9), M + 14, 9, font, grey); y -= 12; }
  y = cy; const x2 = M + cw + 26; text('PERÍODO', x2, 8, bold, navy); y -= 14; text(`${fmtDate(p.start)} a ${fmtDate(p.end)}`, x2, 12, bold); y -= 13;
  text(`${t.days} dia${t.days > 1 ? 's' : ''} de aluguer`, x2, 9, font, grey); y -= 12;
  text(`Emitido em ${fmtDate(new Date().toISOString().slice(0, 10))}  ·  Válido por 30 dias`, x2, 9, font, grey);
  y = sv - cardH - 26;
  header();
  let lastCat = null;
  const merged = new Map();   // o cliente não vê armazéns: junta as linhas do mesmo artigo
  for (const l of full.lines) { const m = merged.get(l.item_id); if (m) { m.qty += l.qty; m.line_total += l.line_total; } else merged.set(l.item_id, { ...l }); }
  /* fotos dos artigos (opcional, por empresa): só JPEG/PNG leves, para o PDF não ficar pesado */
  const photos = new Map();
  if (db.prepare("SELECT value FROM settings WHERE key='quote_photos'").get()?.value !== '0') {
    let bytes = 0;
    for (const id of merged.keys()) {
      const r = db.prepare('SELECT image, image_type FROM items WHERE id=?').get(id);
      if (!r?.image || r.image.length > 400e3 || bytes + r.image.length > 8e6) continue;
      try { photos.set(id, r.image_type === 'image/png' ? await pdf.embedPng(r.image) : await pdf.embedJpg(r.image)); bytes += r.image.length; } catch { }
    }
  }
  for (const l of merged.values()) {
    if (y < 150) { newPage(); header(); }
    if (l.cat !== lastCat) {   // material agrupado por categoria
      if (y < 170) { newPage(); header(); }
      lastCat = l.cat; cat(l.cat);
    }
    const ph = photos.get(l.item_id), tx = ph ? M + 40 : M;
    if (ph) {
      const y0 = y; y -= 12; band(34);
      page.drawRectangle({ x: M, y: y - 2, width: 30, height: 30, color: white, borderColor: soft, borderWidth: .6 });
      const k = Math.min(28 / ph.width, 28 / ph.height); page.drawImage(ph, { x: M + 1 + (28 - ph.width * k) / 2, y: y - 1 + (28 - ph.height * k) / 2, width: ph.width * k, height: ph.height * k });
      y = y0 - 4;   // texto centrado na faixa
      text(fit(l.name, 230, 10), tx); right(l.qty, cols.qty); right(eur(l.price_cents), cols.price); right(t.days, cols.days); right(eur(l.line_total), cols.sub);
      let sub = y - 11;
      if (l.rule_applied) { page.drawText(clean(`Tarifa de ${t.days} dia${t.days > 1 ? 's' : ''}: ${(Math.round(l.factor * 100) / 100).toLocaleString('pt-PT')}x o preço diário`), { x: tx, y: sub, size: 8, font, color: grey }); sub -= 10; }
      if (l.content.length) page.drawText(clean('Contém: ' + fit(l.content.map(c => `${c.qty}x ${c.name}`).join(', '), 400, 8)), { x: tx, y: sub, size: 8, font, color: grey });
      y = y0 - 38; continue;
    }
    band(16); text(fit(l.name, 270, 10), M); right(l.qty, cols.qty); right(eur(l.price_cents), cols.price);
    right(t.days, cols.days); right(eur(l.line_total), cols.sub); y -= 14;
    if (l.rule_applied) { text(`Tarifa de ${t.days} dia${t.days > 1 ? 's' : ''}: ${(Math.round(l.factor * 100) / 100).toLocaleString('pt-PT')}x o preço diário`, M + 8, 8, font, grey); y -= 12; }
    if (l.content.length) { text('Contém: ' + fit(l.content.map(c => `${c.qty}x ${c.name}`).join(', '), 440, 8), M + 8, 8, font, grey); y -= 12; }
    y -= 4;
  }
  if (full.artists.length) { if (y < 170) { newPage(); header(); } cat('Artistas'); }
  for (const a of full.artists) {
    if (y < 150) { newPage(); header(); }
    band(); text(fit(a.name, 270, 10), M); right(1, cols.qty); right(eur(a.fee_cents), cols.price); right('-', cols.days); right(eur(a.fee_cents), cols.sub); y -= 18;
  }
  if (full.crew.length) { if (y < 170) { newPage(); header(); } cat('Equipa'); }
  for (const c of full.crew) {
    if (y < 150) { newPage(); header(); }
    band(); text(fit(c.role || c.name, 270, 10), M); right(1, cols.qty); right(eur(c.rate_cents), cols.price); right(c.days, cols.days); right(eur(c.days * c.rate_cents), cols.sub); y -= 18;
  }
  const billTrips = full.trips.filter(x => x.rev > 0);
  if (billTrips.length) { if (y < 170) { newPage(); header(); } cat('Deslocações'); }
  for (const x of billTrips) {
    if (y < 150) { newPage(); header(); }
    const km = `${x.km_total.toLocaleString('pt-PT')} km${x.round_trip ? ' (ida e volta)' : ''} x ${eur(x.rate_cents)}/km`;
    band(); text(fit((x.description || 'Deslocação') + ' - ' + km, 330, 10), M); right(1, cols.qty); right(eur(x.rev), cols.price); right('-', cols.days); right(eur(x.rev), cols.sub); y -= 18;
  }
  const billExp = full.expenses.filter(x => x.bill_cents > 0);
  if (billExp.length) { if (y < 170) { newPage(); header(); } cat('Despesas'); }
  for (const x of billExp) {
    if (y < 150) { newPage(); header(); }
    band(); text(fit(`${x.kind}${x.description ? ' - ' + x.description : ''}`, 330, 10), M); right(1, cols.qty); right(eur(x.bill_cents), cols.price); right('-', cols.days); right(eur(x.bill_cents), cols.sub); y -= 18;
  }
  if (y < 230) newPage();
  y -= 10;
  const row = (label, val, f2 = font, size = 10) => { text(label, 330, size, f2, grey); right(val, cols.sub, size, f2); y -= 16; };
  row(t.art_fee || t.crew_rev || t.trip_rev || t.exp_rev ? 'Subtotal equipamento' : 'Subtotal', eur(t.sub));
  if (p.discount) row(`Desconto ${p.discount}%`, '- ' + eur(t.disc));
  if (t.art_fee) row('Artistas', eur(t.art_fee));
  if (t.crew_rev) row('Equipa', eur(t.crew_rev));
  if (t.trip_rev) row('Deslocações', eur(t.trip_rev));
  if (t.exp_rev) row('Despesas', eur(t.exp_rev));
  row('Base tributável', eur(t.base)); row('IVA 23%', eur(t.vat));
  y -= 16; page.drawRectangle({ x: 318, y: y - 12, width: W - M + 8 - 318, height: 34, color: accent });
  y += 2; text('TOTAL', 330, 11, bold, onAccent); page.drawText(clean(eur(t.total)), { x: cols.sub - 4 - bold.widthOfTextAtSize(clean(eur(t.total)), 16), y, size: 16, font: bold, color: onAccent }); y -= 40;
  const ci2 = coInfo(), foot = [];
  if (p.approved_at) foot.push(['Aprovado', `Aprovado online por ${p.approved_by} em ${fmtDate(p.approved_at.slice(0, 10))}.`]);
  if (ci2.terms) foot.push(['Condições', ci2.terms]);
  if (ci2.iban) foot.push(['Pagamento por transferência', `IBAN ${ci2.iban}`]);
  for (const [lab, txt] of foot) {
    const lines = []; for (const para of String(txt).split(/\r?\n/)) { let ln = ''; for (const w of clean(para).split(' ')) { const x = ln ? ln + ' ' + w : w; if (font.widthOfTextAtSize(x, 9) > W - 2 * M && ln) { lines.push(ln); ln = w; } else ln = x; } lines.push(ln); }
    if (y < 70 + lines.length * 12) { newPage(); }
    const ch = 30 + lines.length * 12;
    y -= 6; page.drawRectangle({ x: M, y: y - ch + 14, width: W - 2 * M, height: ch, color: white, borderColor: soft, borderWidth: .8 }); page.drawRectangle({ x: M, y: y - ch + 14, width: 4, height: ch, color: accent });
    y -= 4; text(lab.toUpperCase(), M + 14, 8, bold, accent); y -= 14; for (const l of lines) { text(l, M + 14, 9); y -= 12; } y -= 6;
  }
  const pgs = pdf.getPages(), fcn = clean([companyName(), ci2.phone, ci2.email].filter(Boolean).join('  ·  '));
  pgs.forEach((pg, i) => { pg.drawText(fcn, { x: M, y: 24, size: 7.5, font, color: grey }); const n = `Página ${i + 1} de ${pgs.length}`; pg.drawText(n, { x: W - M - font.widthOfTextAtSize(n, 7.5), y: 24, size: 7.5, font, color: grey }); });
  return Buffer.from(await pdf.save());
}

/* Cabeçalho dos documentos internos e de fornecedores: página branca, faixa lateral âmbar e etiqueta de uso, para não se confundirem com os documentos do cliente. */
const INTERNAL_AMBER = rgb(.96, .62, .04);
function internalChrome(page, { W, H }) {
  page.drawRectangle({ x: 0, y: 0, width: 14, height: H, color: INTERNAL_AMBER });
}
async function internalBanner(pdf, page, { M, W, H, font, bold, navy, soft, name, label, tag }) {
  const tw = bold.widthOfTextAtSize(clean(tag), 8) + 20;
  page.drawRectangle({ x: M, y: H - 44, width: tw, height: 18, color: INTERNAL_AMBER });
  page.drawText(clean(tag), { x: M + 10, y: H - 38, size: 8, font: bold, color: navy });
  page.drawText(clean(label), { x: M + tw + 12, y: H - 38, size: 9, font: bold, color: rgb(.4, .45, .5), characterSpacing: 1.5 });
  let ts = 22; while (bold.widthOfTextAtSize(clean(name), ts) > W - 2 * M - 170 && ts > 12) ts--;
  page.drawText(clean(name), { x: M, y: H - 72, size: ts, font: bold, color: navy });
  const logo = db.prepare('SELECT data,type FROM company_logo WHERE id=1').get();
  const cn = clean(companyName());
  let img = null, iw = 0, ih = 0;
  if (logo) { try { img = logo.type === 'image/png' ? await pdf.embedPng(logo.data) : await pdf.embedJpg(logo.data); const k = Math.min(110 / img.width, 34 / img.height, 1); iw = img.width * k; ih = img.height * k; } catch { img = null; } }
  let yy = H - 30;
  if (img) { page.drawImage(img, { x: W - M - iw, y: yy - ih, width: iw, height: ih }); yy -= ih + 6; }
  page.drawText(cn, { x: W - M - bold.widthOfTextAtSize(cn, 9), y: yy - 8, size: 9, font: bold, color: navy });
  page.drawRectangle({ x: M, y: H - 92, width: W - 2 * M, height: 2, color: navy });
}
/* Tema comum dos documentos internos (mesmas cores do orçamento). */
function docTheme() {
  const ci = coInfo(), h = x => [1, 3, 5].map(i => parseInt(x.slice(i, i + 2), 16) / 255), mx = (c, k) => rgb(...c.map(v => v + (1 - v) * k));
  const ac = h(ci.color), nv = h(ci.color_dark);
  return { navy: rgb(...nv), accent: rgb(...ac), tint: mx(ac, .93), stripe: mx(ac, .86), soft: mx(ac, .72), white: rgb(1, 1, 1) };
}
/* Dois cartões de informação lado a lado (esquerda com barra de cor, direita com barra escura). Devolve o y abaixo deles. */
function infoCards(page, y0, { M, W, font, bold, th, grey }, L, R) {
  const rows = Math.max(L.lines.length, R.lines.length, 1), cw = (W - 2 * M - 12) / 2, ch = 38 + rows * 12;
  const fitw = (s, w, size, f) => { let o = clean(s); while (f.widthOfTextAtSize(o, size) > w && o.length > 1) o = o.slice(0, -1); return o; };
  [[L, M, th.accent], [R, M + cw + 12, th.navy]].forEach(([c, x, bar]) => {
    page.drawRectangle({ x, y: y0 - ch, width: cw, height: ch, color: th.white, borderColor: th.soft, borderWidth: .8 });
    page.drawRectangle({ x, y: y0 - ch, width: 4, height: ch, color: bar });
    let yy = y0 - 16; page.drawText(clean(c.title).toUpperCase(), { x: x + 14, y: yy, size: 8, font: bold, color: bar }); yy -= 15;
    page.drawText(fitw(c.head || '-', cw - 24, 12, bold), { x: x + 14, y: yy, size: 12, font: bold, color: th.navy }); yy -= 13;
    for (const l of c.lines) { page.drawText(fitw(l, cw - 24, 9, font), { x: x + 14, y: yy, size: 9, font, color: grey }); yy -= 12; }
  });
  return y0 - ch - 24;
}
/* Processo do projeto para a equipa (local, dormidas, equipa, viaturas e material): sem valores monetários. */
async function crewSheetPdf(p) {
  const full = fullProject(p);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, ink = rgb(.09, .12, .17), grey = rgb(.4, .45, .5);
  const th = docTheme(), { navy, accent, tint, stripe, soft, white } = th;
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: white }); internalChrome(page, { W, H }); y = H - M; };
  newPage();
  const ensure = n => { if (y < M + n) newPage(); };
  const catLabel = s => { y -= 4; page.drawRectangle({ x: M - 8, y: y - 5, width: 4, height: 15, color: accent }); page.drawText(clean(s).toUpperCase(), { x: M + 2, y, size: 9, font: bold, color: accent }); y -= 16; };
  const bar = (cols) => { page.drawRectangle({ x: M - 8, y: y - 7, width: W - 2 * M + 16, height: 20, color: navy }); for (const [t, x, r] of cols) { const w = bold.widthOfTextAtSize(t, 8); page.drawText(t, { x: r ? x - w : x, y: y - 1, size: 8, font: bold, color: white }); } y -= 24; };
  const band = (h = 16, off = 5) => page.drawRectangle({ x: M - 8, y: y - off, width: W - 2 * M + 16, height: h, color: stripe });
  let ri = 0;
  const put = (s, x, size = 10, f = font, color = ink) => page.drawText(clean(s), { x, y, size, font: f, color });
  const fit = (s, w, size, f = font) => { let o = clean(s); while (f.widthOfTextAtSize(o, size) > w && o.length > 1) o = o.slice(0, -1); return o; };
  const wrap = (s, w, size) => {
    const out = [];
    for (const para of String(s ?? '').split(/\r?\n/).map(clean)) {
      let line = '';
      for (const word of para.split(' ')) { const t = line ? line + ' ' + word : word; if (font.widthOfTextAtSize(t, size) > w && line) { out.push(line); line = word; } else line = t; }
      out.push(line);
    }
    return out;
  };
  const block = (label, s) => {
    ensure(44); put(label, M, 9, bold, accent); y -= 14;
    for (const l of wrap(s || '-', W - 2 * M, 10)) { ensure(14); put(l, M); y -= 13; }
    y -= 10;
  };
  const head = (label) => { ensure(60); y -= 6; page.drawRectangle({ x: M - 8, y: y - 6, width: 4, height: 19, color: accent }); put(label.toUpperCase(), M + 2, 11, bold, accent); y -= 8; page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: .6, color: soft }); y -= 16; };
  const days = daysOf(p);
  await internalBanner(pdf, page, { M, W, H, font, bold, navy, soft, name: p.name, label: 'PROCESSO DA EQUIPA', tag: 'USO INTERNO' });
  y = H - 118;
  y = infoCards(page, y, { M, W, font, bold, th, grey }, { title: 'Evento', head: p.name, lines: [p.location && 'Local: ' + String(p.location).split(/\r?\n/)[0]].filter(Boolean) }, { title: 'Datas', head: `${fmtDate(p.start)} a ${fmtDate(p.end)}`, lines: [`${days} dia${days > 1 ? 's' : ''}`] });
  block('LOCAL DO SERVIÇO', p.location);
  block('DORMIDAS', p.lodging);
  block('REFEIÇÕES', p.meals);

  if (full.schedule.length) {   // horários do projeto, dia a dia
    head('Horários');
    let lastDay = null;
    for (const h of full.schedule) {
      const lines = wrap(h.label, W - M - 220, 10); ensure(13 * lines.length + 12);
      if (h.day !== lastDay) { lastDay = h.day; put(fmtDate(h.day), M, 10, bold); }
      put(h.start_time ? h.start_time + (h.end_time ? ' - ' + h.end_time : '') : 'todo o dia', 130, 10, bold);
      lines.forEach((l, i) => page.drawText(clean(l), { x: 220, y: y - i * 13, size: 10, font, color: ink }));
      y -= 13 * lines.length + 5;
    }
    y -= 6;
  }
  head('Equipa');
  const cx = { role: 148, call: 248, vehicle: 325, phone: 455 };
  ensure(30); bar([['NOME', M], ['FUNÇÃO', cx.role], ['CHAMADA', cx.call], ['VIATURA', cx.vehicle], ['CONTACTO', cx.phone]]); ri = 0;
  for (const c of full.crew) {
    /* cada célula quebra em várias linhas em vez de cortar texto (ex.: matrículas) */
    const callTxt = c.call_time ? c.call_time + (c.end_time ? ' - ' + c.end_time : '') : '-';
    const cells = [[c.name, M, 100], [c.role || '-', cx.role, 95], [callTxt, cx.call, 72], [c.vehicle || '-', cx.vehicle, 125], [c.phone || '-', cx.phone, W - M - cx.phone]].map(([t, x, w]) => [wrap(t, w, 10), x]);
    const n = Math.max(...cells.map(([l]) => l.length));
    ensure(13 * n + 10); if (ri++ % 2 === 0) band(13 * n + 4, 13 * (n - 1) + 4);
    for (const [lines, x] of cells) lines.forEach((l, i) => page.drawText(clean(l), { x, y: y - i * 13, size: 10, font, color: ink }));
    y -= 13 * n + 6;
  }
  if (!full.crew.length) { put('Sem equipa atribuída.', M, 10, font, grey); y -= 18; }
  if (full.artists.length) {
    head('Artistas');
    for (const a of full.artists) { ensure(16); put(a.name + (a.genre ? ` (${a.genre})` : ''), M); y -= 16; }
  }

  head('Material e carga');
  const cOut = W - M - 120, cQty = W - M - 74, cIn = W - M - 12;
  const box = x => page.drawRectangle({ x, y: y - 2, width: 11, height: 11, borderColor: ink, borderWidth: 1, color: white });
  const sorted = list => [...list].sort((a, b) => a.warehouse.localeCompare(b.warehouse, 'pt') || a.cat.localeCompare(b.cat, 'pt') || a.name.localeCompare(b.name, 'pt'));
  const internal = full.lines.filter(l => !l.external), external = full.lines.filter(l => l.external);
  const loadHeader = () => { ensure(30); bar([['MATERIAL', M], ['SAIDA', cOut - 8], ['QTD.', cQty], ['VOLTA', cIn - 18]]); ri = 0; };
  const drawLines = list => {
    let lastCat = null, lastWh = null;
    for (const l of sorted(list)) {
      ensure(40);
      if (l.warehouse_id !== lastWh) { ensure(70); lastWh = l.warehouse_id; lastCat = null; y -= 4; page.drawRectangle({ x: M - 8, y: y - 6, width: W - 2 * M + 16, height: 19, color: soft }); put(l.warehouse, M, 11, bold, navy); y -= 22; ri = 0; }
      if (l.cat !== lastCat) { ensure(44); lastCat = l.cat; catLabel(l.cat); ri = 0; }
      if (ri++ % 2 === 0) band(l.content.length ? 29 : 18, l.content.length ? 18 : 6);
      box(cOut); box(cIn);
      put(fit(l.name, cOut - M - 24, 10, bold), M, 10, bold); const q = String(l.qty); put(q, cQty + 14 - font.widthOfTextAtSize(q, 11), 11, bold); y -= 14;
      if (l.content.length) { put(fit('Caixa, contem: ' + l.content.map(c => `${c.qty}x ${c.name}`).join(', '), cOut - M - 24, 8), M + 8, 8, font, grey); y -= 11; }
      y -= 5;
    }
  };
  if (internal.length) { loadHeader(); drawLines(internal); } else { put('Sem material do armazem neste projeto.', M, 10, font, grey); y -= 18; }
  if (external.length) { y -= 8; ensure(60); catLabel('A recolher a fornecedores externos'); loadHeader(); drawLines(external); }
  const units = internal.reduce((s, l) => s + l.qty, 0);
  y -= 8; ensure(120); page.drawRectangle({ x: M - 8, y: y - 10, width: W - 2 * M + 16, height: 28, color: accent }); y -= 2;
  put(`Total: ${internal.length} artigo(s), ${units} unidade(s) do armazem.`, M, 11, bold, white); y -= 44;
  put('Carregado por: ______________________', M, 10); put('Data/hora: ________________', 300, 10); y -= 28;
  put('Recebido por: _______________________', M, 10); put('Devolvido em: ______________', 300, 10); y -= 26;
  put('Documento interno. Não contém valores.', M, 8, font, grey);
  return Buffer.from(await pdf.save());
}

/* Modelos de projeto: guardam a "receita" de um evento (material, equipa, artistas, deslocações, horários, local) para recriar noutras datas. Não levam valores de execução (despesas, pagamentos, contrato, aprovação). */
const SNAP = { lines: { skip: ['id', 'project_id'] }, project_artists: { skip: ['project_id'] }, project_employees: { skip: ['project_id', 'ack_at', 'ack_sig'] }, project_trips: { skip: ['id', 'project_id'] }, project_company_costs: { skip: ['project_id'] } };
const dayAdd = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
const dayDiffIso = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 864e5);
function snapshotProject(p) {
  const out = { discount: p.discount || 0, location: p.location || '', lodging: p.lodging || '', meals: p.meals || '', span: dayDiffIso(p.start, p.end), tables: {}, schedule: [] };
  for (const [t, o] of Object.entries(SNAP)) out.tables[t] = db.prepare(`SELECT * FROM ${t} WHERE project_id=?`).all(p.id).map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !o.skip.includes(k))));
  out.schedule = db.prepare('SELECT day, start_time, end_time, label FROM project_schedule WHERE project_id=? ORDER BY day, start_time, id').all(p.id).map(r => ({ off: dayDiffIso(p.start, r.day), start_time: r.start_time, end_time: r.end_time, label: r.label }));
  return out;
}
/* Cria um projeto novo (Rascunho) a partir de um snapshot, nas datas indicadas. Itens, colaboradores, artistas e armazéns que entretanto foram apagados são ignorados. */
function projectFromSnapshot(snap, { name, client, client_id, start }) {
  const pid = Number(db.prepare('INSERT INTO projects(name,client,client_id,start,end,discount) VALUES(?,?,?,?,?,?)').run(name, client || '', client_id || null, start, dayAdd(start, Math.max(0, snap.span || 0)), snap.discount || 0).lastInsertRowid);
  db.prepare('UPDATE projects SET location=?, lodging=?, meals=? WHERE id=?').run(snap.location || '', snap.lodging || '', snap.meals || '', pid);
  const has = (t, id) => !!db.prepare(`SELECT 1 FROM ${t} WHERE id=?`).get(id);
  const exists = { lines: r => has('items', r.item_id) && has('warehouses', r.warehouse_id), project_artists: r => has('artists', r.artist_id), project_employees: r => has('employees', r.employee_id), project_trips: () => true, project_company_costs: r => has('warehouses', r.warehouse_id) };
  let skipped = 0;
  for (const [t, rows] of Object.entries(snap.tables || {})) {
    if (!SNAP[t]) continue;
    for (const r of rows) {
      if (!exists[t](r)) { skipped++; continue; }
      const cols = Object.keys(r).filter(k => /^[a-z_]+$/.test(k));
      db.prepare(`INSERT INTO ${t}(project_id,${cols.join(',')}) VALUES(?,${cols.map(() => '?').join(',')})`).run(pid, ...cols.map(k => r[k]));
    }
  }
  for (const h of snap.schedule || []) db.prepare('INSERT INTO project_schedule(project_id,day,start_time,end_time,label) VALUES(?,?,?,?,?)').run(pid, dayAdd(start, h.off), h.start_time, h.end_time, h.label);
  return { pid, skipped };
}
/* Texto-modelo das condições gerais: cláusulas por tipo (aluguer, serviços, artistas); só entram as que se aplicam ao projeto. Genérico: deve ser revisto por um advogado. */
const CLAUSES = {
  objeto: ['Objeto', 'O Locador fornece ao Cliente, para o evento, local e datas indicados neste contrato, o material e/ou os serviços descritos, nas condições do orçamento aceite, que faz parte integrante deste contrato.'],
  uso: ['Utilização do material', 'O material destina-se exclusivamente ao evento indicado e não pode ser cedido, subalugado nem usado noutro local ou data sem autorização escrita do Locador. O equipamento técnico deve ser operado por pessoas com formação adequada, salvo se a operação estiver incluída nos serviços contratados.'],
  entrega: ['Entrega, recolha e devolução', 'O material é conferido pelas duas partes na saída e na devolução. O Cliente devolve-o nas datas e locais acordados, limpo e no mesmo estado, salvo o desgaste normal de utilização. Quando o transporte for do Locador, o Cliente assegura acessos, estacionamento e condições seguras de carga e descarga.'],
  danos: ['Responsabilidade pelo material', 'Desde a entrega até à devolução, o Cliente responde pelo material, incluindo perda, furto, roubo e danos, e deve repor ou reparar o que não for devolvido ou for devolvido danificado, ao valor de reposição ou de reparação indicado pelo Locador. Os danos causados por mau uso, queda de líquidos, chuva ou vandalismo não se consideram desgaste normal.'],
  atraso: ['Atraso na devolução', 'Cada dia de atraso na devolução é faturado ao preço de aluguer diário do material em atraso, sem prejuízo de outras indemnizações devidas, designadamente por reservas posteriores comprometidas.'],
  servicos: ['Prestação de serviços', 'O Locador presta os serviços contratados (montagem, operação técnica, produção, desmontagem ou outros descritos) com pessoal qualificado e com os meios adequados, obrigando-se a atuar com diligência e profissionalismo, mas não garantindo resultados que dependam de terceiros ou de condições fora do seu controlo.'],
  cliente: ['Obrigações do Cliente nos serviços', 'O Cliente assegura, a expensas suas: o acesso ao local nos horários combinados; alimentação elétrica adequada e segura; condições de segurança do local e do público; licenças, autorizações e taxas necessárias (incluindo direitos de autor); estacionamento para viaturas; e, quando previstos no projeto, alojamento e refeições da equipa.'],
  horas: ['Horários e tempo extra', 'Os serviços decorrem nos horários acordados. O tempo adicional solicitado pelo Cliente, ou causado por atrasos que não sejam da responsabilidade do Locador, é faturado ao preço da tabela em vigor ou, na falta dela, em proporção do valor diário contratado.'],
  subcontrata: ['Subcontratação', 'O Locador pode recorrer a colaboradores independentes e a terceiros para executar o contrato, mantendo-se responsável perante o Cliente.'],
  artistas: ['Artistas e espetáculos', 'A contratação de artistas fica sujeita às condições deles (cachet, rider técnico, camarins, transporte e dormidas) comunicadas ao Cliente, que as aceita. O Cliente é responsável pelo licenciamento do espetáculo e pelos direitos de autor e conexos devidos. O Locador atua na contratação e coordenação do artista e não responde por cancelamentos por doença, acidente ou força maior, procurando uma substituição equivalente ou o reembolso do valor pago pelo artista não prestado.'],
  pagamento: ['Pagamento', 'O pagamento segue as condições indicadas neste contrato e no orçamento. A falta de pagamento nos prazos acordados permite ao Locador suspender o fornecimento ou a prestação dos serviços e cobrar juros de mora à taxa legal aplicável às transações comerciais.'],
  cancel: ['Cancelamento e alterações', 'O cancelamento pelo Cliente deve ser comunicado por escrito. Salvo condições diferentes no orçamento: com mais de 30 dias de antecedência, são cobrados apenas os custos já incorridos; entre 30 e 8 dias, 50% do valor contratado; com menos de 8 dias, 100% dos serviços e artistas e 50% do aluguer de material. As alterações ao contrato só são válidas se confirmadas por escrito pelas duas partes.'],
  risco: ['Segurança, seguros e riscos do local', 'O Cliente garante que o local é adequado e seguro para o material e para o público, incluindo estabilidade do piso, cobertura em caso de chuva ou vento e proteção contra furto. Cada parte mantém os seguros exigidos por lei; o Cliente deve segurar o material contra furto e danos quando tal for acordado ou exigido pelo Locador.'],
  forca: ['Força maior', 'Nenhuma das partes responde pelo incumprimento causado por eventos fora do seu controlo razoável (por exemplo, fenómenos meteorológicos extremos, decisões de autoridades, falhas de energia, greves, doença súbita). A parte afetada informa a outra logo que possível e as partes procuram uma data ou solução alternativa; se não for possível, são devidos apenas os custos já incorridos.'],
  limite: ['Limitação de responsabilidade', 'Salvo dolo ou culpa grave, a responsabilidade do Locador fica limitada ao valor total deste contrato e exclui lucros cessantes e danos indiretos, nomeadamente a perda de receitas do evento.'],
  dados: ['Dados pessoais', 'As partes tratam os dados pessoais trocados para execução deste contrato nos termos do Regulamento Geral sobre a Proteção de Dados e da lei aplicável, usando-os apenas para esse fim.'],
  foro: ['Lei e foro', 'Aplica-se a lei portuguesa. Para qualquer litígio é competente o tribunal da comarca da sede do Locador, com renúncia a qualquer outro.'],
};
const clausesFor = kinds => { const order = ['objeto', ...kinds.filter(k => k !== 'objeto'), 'pagamento', 'cancel', 'risco', 'forca', 'limite', 'dados', 'foro']; return order.map((k, i) => `${i + 1}. ${CLAUSES[k][0]}. ${CLAUSES[k][1]}`).join('\n'); };
const CONTRACT_DEFAULT = clausesFor(['uso', 'entrega', 'danos', 'atraso', 'servicos', 'cliente', 'horas', 'subcontrata', 'artistas']);   // versão completa, para o botão "Usar texto-modelo"
const contractKinds = full => [...(full.lines.length ? ['uso', 'entrega', 'danos', 'atraso'] : []), ...(full.crew.length || full.trips.length ? ['servicos', 'cliente', 'horas', 'subcontrata'] : []), ...(full.artists.length ? ['artistas'] : [])];
const contractClauses = full => coInfo().contract || clausesFor(full ? contractKinds(full) : ['uso', 'entrega', 'danos', 'atraso']);
const contractTitle = full => full.lines.length && (full.crew.length || full.artists.length) ? 'Contrato de aluguer e prestação de serviços' : full.lines.length ? 'Contrato de aluguer' : 'Contrato de prestação de serviços';
const ctrHash = (p, full, clauses) => sha(JSON.stringify([p.id, p.name, p.client, p.start, p.end, p.location, full.totals.total, full.lines.map(l => [l.item_id, l.qty]), clauses])).slice(0, 16);

async function contractPdf(p) {
  const full = fullProject(p), t = full.totals, ci = coInfo();
  const sig = db.prepare('SELECT * FROM contract_signatures WHERE project_id=?').get(p.id);
  const clauses = sig ? sig.clauses : contractClauses(full);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, ink = rgb(.09, .12, .17), grey = rgb(.4, .45, .5);
  const hexc = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255), mixw = (c, k) => rgb(...c.map(v => v + (1 - v) * k));
  const ac = hexc(ci.color), nv = hexc(ci.color_dark), navy = rgb(...nv), accent = rgb(...ac), tint = mixw(ac, .93), soft = mixw(ac, .72), white = rgb(1, 1, 1);
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: tint }); page.drawRectangle({ x: 0, y: H - 8, width: W, height: 8, color: accent }); y = H - M; };
  newPage();
  const ensure = n => { if (y < M + n) newPage(); };
  const put = (s, x, size = 10, f = font, color = ink) => page.drawText(clean(s), { x, y, size, font: f, color });
  const wrap = (s, w, size, f = font) => { const out = []; for (const para of String(s ?? '').split(/\r?\n/).map(clean)) { let line = ''; for (const word of para.split(' ')) { const x = line ? line + ' ' + word : word; if (f.widthOfTextAtSize(x, size) > w && line) { out.push(line); line = word; } else line = x; } out.push(line); } return out; };
  const para = (s, size = 10, f = font, color = ink, gap = 13) => { for (const l of wrap(s, W - 2 * M, size, f)) { ensure(gap + 4); put(l, M, size, f, color); y -= gap; } };
  const head = label => { ensure(50); y -= 8; page.drawRectangle({ x: M - 8, y: y - 5, width: 4, height: 17, color: accent }); put(label.toUpperCase(), M + 2, 10.5, bold, accent); y -= 8; page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: .6, color: soft }); y -= 14; };
  await quoteBanner(pdf, page, { M, W, H, font, bold, navy, accent, white, soft, name: p.name, label: clean(contractTitle(full)).toUpperCase() });
  y = H - 126;
  head('Partes');
  para(`LOCADOR: ${companyName()}${ci.vat ? ', NIF ' + ci.vat : ''}${ci.address ? ', ' + ci.address : ''}.`);
  const c = full.client_info;
  para(`CLIENTE: ${p.client || '-'}${c?.vat ? ', NIF ' + c.vat : ''}${c?.address ? ', ' + c.address : ''}${c?.city ? ', ' + [c.zip, c.city].filter(Boolean).join(' ') : ''}${c?.contact ? ' (A/C ' + c.contact + ')' : ''}.`);
  head('Evento');
  const days = t.days;
  para(`Datas: ${fmtDate(p.start)} a ${fmtDate(p.end)} (${days} dia${days > 1 ? 's' : ''})${p.location ? '\nLocal: ' + p.location : ''}`);
  head('Material e serviços');
  const merged = new Map(); for (const l of full.lines) { const m = merged.get(l.item_id); if (m) m.qty += l.qty; else merged.set(l.item_id, { name: l.name, qty: l.qty }); }
  for (const l of [...merged.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt'))) { ensure(16); put(l.name, M + 6, 10); const q = `${l.qty} un.`; put(q, W - M - font.widthOfTextAtSize(q, 10), 10); y -= 13; }
  for (const a of full.artists) { ensure(16); put(`Artista: ${a.name}`, M + 6, 10); y -= 13; }
  for (const cr of full.crew) { ensure(16); put(`Equipa: ${cr.role || cr.name} (${cr.days} dia${cr.days > 1 ? 's' : ''})`, M + 6, 10); y -= 13; }
  if (!merged.size && !full.artists.length && !full.crew.length) { put('(ver orçamento)', M + 6, 10, font, grey); y -= 13; }
  head('Valor');
  const money = x => (x / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
  para(`Base tributável ${money(t.base)}  +  IVA 23% ${money(t.vat)}  =  Total ${money(t.total)}`, 11, bold);
  if (ci.terms) para('Condições de pagamento: ' + ci.terms, 9, font, grey, 12);
  if (ci.iban) para('IBAN: ' + ci.iban, 9, font, grey, 12);
  head('Condições gerais');
  for (const l of String(clauses).split(/\r?\n/).filter(x => x.trim())) para(l, 9, font, ink, 12);
  ensure(170); y -= 14; head('Assinaturas');
  const colW = (W - 2 * M - 30) / 2, x2 = M + colW + 30;
  const top = y;
  put('O Locador', M, 9, bold, grey); put('O Cliente', x2, 9, bold, grey); y -= 70;
  if (sig) {
    try { const img = await pdf.embedPng(sig.png); const sc = Math.min(colW / img.width, 62 / img.height, 1); page.drawImage(img, { x: x2, y: y + 4, width: img.width * sc, height: img.height * sc }); } catch { }
  }
  page.drawLine({ start: { x: M, y }, end: { x: M + colW, y }, thickness: .7, color: grey }); page.drawLine({ start: { x: x2, y }, end: { x: x2 + colW, y }, thickness: .7, color: grey });
  y -= 13; put(companyName(), M, 9); put(sig ? sig.signed_by : p.client || '', x2, 9);
  if (sig) {
    const d = new Date(sig.signed_at), pad = n => String(n).padStart(2, '0'), when = `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
    y -= 13; put(`Assinado digitalmente em ${when}`, x2, 8, font, grey);
    y -= 11; put(`Codigo de verificacao ${sig.hash}${sig.ip ? ' · IP ' + sig.ip : ''}`, x2, 7, font, grey);
  } else { y -= 13; put('Data: ____/____/________', x2, 9, font, grey); }
  return Buffer.from(await pdf.save());
}

/* ---------- Webhooks de saída (plano Empresa): a app avisa um endereço externo quando acontece algo ---------- */
const WH_EVENTS = { 'project.created': 'Projeto criado', 'project.status_changed': 'Estado do projeto alterado', 'quote.approved': 'Orçamento aprovado pelo cliente', 'contract.signed': 'Contrato assinado', 'payment.paid': 'Prestação marcada como paga' };
function privateIp(ip) {
  if (net.isIPv6(ip)) { const l = ip.toLowerCase(); if (l.startsWith('::ffff:')) return privateIp(l.slice(7)); return l === '::1' || l === '::' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l); }
  const p = ip.split('.').map(Number); if (p.length !== 4) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
}
async function whCheckUrl(u) {   // só https para endereços públicos (impede pedidos a redes internas); WEBHOOK_ALLOW_PRIVATE=1 só para testes
  let x; try { x = new URL(u); } catch { throw new HttpError(400, 'Endereço inválido.'); }
  const test = process.env.WEBHOOK_ALLOW_PRIVATE === '1';
  if (!(x.protocol === 'https:' || (test && x.protocol === 'http:')) || x.username || x.password || u.length > 500) throw new HttpError(400, 'O endereço tem de começar por https:// e não pode conter utilizador nem palavra-passe.');
  if (!test) {
    let addrs; try { addrs = await dnsP.lookup(x.hostname, { all: true }); } catch { throw new HttpError(400, 'Não consegui resolver o endereço. Confirme o nome do servidor.'); }
    if (!addrs.length || addrs.some(a => privateIp(a.address))) throw new HttpError(400, 'O endereço aponta para uma rede interna e não é permitido.');
  }
  return x;
}
async function whDeliver(hook, event, payload, ctx, attempt = 0) {
  const body = JSON.stringify(payload), t = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', hook.secret).update(`${t}.${body}`).digest('hex');
  let status = '';
  try {
    const x = await whCheckUrl(hook.url);
    const r = await fetch(x, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json', 'User-Agent': 'Rentcase-Webhooks/1', 'X-Rentcase-Event': event, 'X-Rentcase-Delivery': payload.id, 'X-Rentcase-Signature': `t=${t},v1=${sig}` }, body });
    status = r.status >= 200 && r.status < 300 ? 'ok ' + r.status : 'erro ' + r.status;
  } catch (e) { status = 'erro: ' + String(e.message || e).slice(0, 80); }
  als.run(ctx, () => db.prepare('UPDATE webhooks SET last_at=?, last_status=?, last_event=? WHERE id=?').run(new Date().toISOString(), status + (attempt ? ` (tentativa ${attempt + 1})` : ''), event, hook.id));
  if (!status.startsWith('ok') && attempt < 2) setTimeout(() => whDeliver(hook, event, payload, ctx, attempt + 1), attempt === 0 ? 30e3 : 5 * 60e3).unref();
  return status;
}
function emit(event, data) {   // nunca falha nem atrasa o pedido que o originou
  try {
    const ctx = als.getStore(); if (!ctx) return;
    const plan = master.prepare('SELECT plan FROM companies WHERE slug=?').get(ctx.slug)?.plan; if (plan === 'essencial' || plan === 'profissional') return;
    for (const h of db.prepare('SELECT * FROM webhooks WHERE active=1').all()) {
      if (!h.events.split(',').includes(event)) continue;
      whDeliver(h, event, { id: crypto.randomUUID(), event, created_at: new Date().toISOString(), company: ctx.slug, data }, ctx).catch(e => console.error('Webhook:', e.message));
    }
  } catch (e) { console.error('Webhook:', e.message); }
}
const projectBrief = p => { const f = fullProject({ ...p }); return { id: p.id, name: p.name, client: p.client, client_id: p.client_id ?? null, start: p.start, end: p.end, status: p.status, location: p.location || '', total_cents: f.totals.total }; };
/* Chave de API só de leitura (plano Empresa): rc_<empresa>_<segredo>; só o hash fica guardado. */
const apiKeyHint = () => db.prepare("SELECT value FROM settings WHERE key='api_key_hint'").get()?.value || '';
/* Aviso por email à empresa quando o cliente aprova ou assina no portal (não bloqueia nem falha o pedido do cliente). */
function notifyCompany(p, what, who) {
  try {
    const cfg = mailConfig(), to = coInfo().email;
    if (!cfg.configured || !to || !EMAIL_RE.test(to)) return;
    const subject = `${what === 'aprovou' ? 'Orçamento aprovado' : 'Contrato assinado'}: ${p.name}`, text = `${who} ${what === 'aprovou' ? 'aprovou o orçamento' : 'assinou o contrato'} do projeto "${p.name}"${p.client ? ' (' + p.client + ')' : ''} através do portal do cliente.\n\nAbra a app para ver os detalhes.\n\n${companyName()}`;
    sendText(cfg, to, subject, text).catch(e => console.error('Aviso à empresa falhou:', e.message));
  } catch (e) { console.error('Aviso à empresa falhou:', e.message); }
}
function signContract(p, { name, signature, ip, via }) {
  if (db.prepare('SELECT 1 FROM contract_signatures WHERE project_id=?').get(p.id)) throw new HttpError(409, 'Este contrato já está assinado.');
  need(typeof name === 'string' && name.trim().length >= 2 && name.length <= 100, 'Indique o nome de quem assina.');
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(signature || ''));
  need(m && m[1].length <= 400000, 'Assinatura inválida.');
  const png = Buffer.from(m[1], 'base64');
  need(png.length > 200 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'Assinatura inválida.');
  const full = fullProject(p), clauses = contractClauses(full), now = new Date().toISOString();
  db.prepare('INSERT INTO contract_signatures(project_id,signed_by,signed_at,ip,via,clauses,hash,png) VALUES(?,?,?,?,?,?,?,?)').run(p.id, name.trim(), now, String(ip || '').slice(0, 60), via, clauses, ctrHash(p, full, clauses), png);
  db.prepare('INSERT INTO audit(at,user_name,role,method,path,status) VALUES(?,?,?,?,?,?)').run(now, name.trim(), via === 'portal' ? 'cliente' : 'equipa', 'POST', `/projects/${p.id}/contrato-assinado`, 200);
  if (via === 'portal') notifyCompany(p, 'assinou', name.trim());
  emit('contract.signed', { project: projectBrief(p), signed_by: name.trim(), via, at: now });
}

/* Pagamentos em prestações (sinal + restante) e lembretes ao cliente */
function syncPayStatus(pid) {   // tudo pago -> projeto "pago"; se deixar de estar, volta a "faturado"
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(pid), rows = db.prepare('SELECT amount_cents, paid_at FROM project_payments WHERE project_id=?').all(pid);
  if (!rows.length) return;
  const total = fullProject({ ...p }).totals.total, paid = rows.filter(r => r.paid_at).reduce((s, r) => s + r.amount_cents, 0);
  if (paid >= total && total > 0) db.prepare("UPDATE projects SET pay_status='pago', paid_at=? WHERE id=?").run(rows.map(r => r.paid_at).filter(Boolean).sort().pop(), pid);
  else if (p.pay_status === 'pago') db.prepare("UPDATE projects SET pay_status=?, paid_at=NULL WHERE id=?").run(p.invoice_ref ? 'faturado' : 'por faturar', pid);
}
const payTextFor = (pr, pay) => {
  const co = companyName(), ci = coInfo(), E = c => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' }), late = pay.due_on < new Date().toISOString().slice(0, 10);
  return { subject: `${late ? 'Pagamento em atraso' : 'Lembrete de pagamento'} - ${pr.name} - ${co}`,
    text: `Olá,\n\n${late ? 'Verificámos que o pagamento abaixo já passou do prazo' : 'Lembramos que o pagamento abaixo vence em breve'}:\n\nProjeto: ${pr.name}\nPagamento: ${pay.label}\nValor (IVA incluído): ${E(pay.amount_cents)}\nData limite: ${fmtDate(pay.due_on)}\n${ci.iban ? `\nTransferência para o IBAN ${ci.iban}, indicando o nome do projeto.\n` : ''}\nSe já efetuou o pagamento, por favor ignore este aviso e envie-nos o comprovativo.\n\nObrigado,\n${co}` };
};
async function sendText(cfg, to, subject, text) {
  const raw = [`From: "${encWord(hdr(cfg.fromName))}" <${cfg.from}>`, `To: <${to}>`, `Subject: ${encWord(hdr(subject))}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text)].join('\r\n');
  await smtpSend(cfg, to, raw);
}
const clientEmailOf = pr => (pr.client_id ? db.prepare('SELECT email FROM clients WHERE id=?').get(pr.client_id)?.email : '') || '';
async function sendPaymentReminders(cfg) {   // por empresa: pagamentos por receber a vencer em 3 dias ou em atraso, no máximo 1 aviso por semana
  if (!coInfo().reminders) return 0;
  const today = new Date().toISOString().slice(0, 10), soon = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10), weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  let n = 0;
  for (const pay of db.prepare("SELECT y.*, p.status FROM project_payments y JOIN projects p ON p.id=y.project_id WHERE y.paid_at IS NULL AND y.due_on<=? AND (y.reminded_at IS NULL OR y.reminded_at<?) AND p.status NOT IN ('Cancelado','Rascunho')").all(soon, weekAgo)) {
    const pr = db.prepare('SELECT * FROM projects WHERE id=?').get(pay.project_id), to = clientEmailOf(pr); if (!to || !EMAIL_RE.test(to)) continue;
    const { subject, text } = payTextFor(pr, pay);
    try { await sendText(cfg, to, subject, text); db.prepare('UPDATE project_payments SET reminded_at=? WHERE id=?').run(new Date().toISOString(), pay.id); n++; } catch (e) { console.error('Lembrete falhou:', e.message); }
  }
  return n;
}

/* Lembretes ao cliente para aprovar o orçamento / assinar o contrato: começam 3 dias depois de a ligação ser enviada por email, a cada 3 dias, no máximo 3. */
function markPortalSent(ids, origin) {
  const now = new Date().toISOString();
  for (const i of ids) db.prepare('UPDATE projects SET portal_sent_at=?, portal_reminded_at=NULL, portal_reminders=0 WHERE id=?').run(now, i);
  db.prepare("INSERT INTO settings(key,value) VALUES('portal_origin',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(origin || '').slice(0, 120));
}
async function sendPortalReminders(cfg) {
  if (!coInfo().reminders) return 0;
  const origin = (process.env.PUBLIC_URL || db.prepare("SELECT value FROM settings WHERE key='portal_origin'").get()?.value || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(origin)) return 0;
  const today = new Date().toISOString().slice(0, 10), cut = new Date(Date.now() - 3 * 864e5).toISOString(), slug = als.getStore().slug;
  let n = 0;
  for (const p of db.prepare("SELECT * FROM projects WHERE portal_token<>'' AND portal_sent_at IS NOT NULL AND portal_reminders<3 AND status NOT IN ('Cancelado','Rascunho','Efetuado') AND end>=? AND COALESCE(portal_reminded_at, portal_sent_at)<=?").all(today, cut)) {
    const needApprove = ['Orçamento enviado', 'Pendente'].includes(p.status) && !p.approved_at, needSign = !db.prepare('SELECT 1 FROM contract_signatures WHERE project_id=?').get(p.id);
    if (!needApprove && !needSign) continue;
    const to = clientEmailOf(p); if (!to || !EMAIL_RE.test(to)) continue;
    const ct = p.client_id && db.prepare('SELECT portal_token FROM clients WHERE id=?').get(p.client_id)?.portal_token, link = ct ? `${origin}/p/${slug}/${ct}` : `${origin}/c/${slug}/${p.portal_token}`;
    const todo = [needApprove && 'aprovar o orçamento', needSign && 'assinar o contrato'].filter(Boolean).join(' e ');
    const text = `Olá,\n\nAinda falta ${todo} do projeto "${p.name}" (${fmtDate(p.start)} a ${fmtDate(p.end)}). Pode fazê-lo em poucos segundos, sem iniciar sessão:\n${link}\n\nSe já tratou de tudo ou tiver alguma dúvida, responda a este email.\n\n${companyName()}`;
    try { await sendText(cfg, to, `Lembrete: ${todo} - ${p.name} - ${companyName()}`, text); db.prepare('UPDATE projects SET portal_reminded_at=?, portal_reminders=portal_reminders+1 WHERE id=?').run(new Date().toISOString(), p.id); n++; } catch (e) { console.error('Lembrete do portal falhou:', e.message); }
  }
  return n;
}

/* A folha de carga faz agora parte da folha de processo (um só ficheiro). */
const loadSheetPdf = p => crewSheetPdf(p);

/* Pedido de material a outra empresa: o que falta, para que datas e onde. Sem preços nem margens. */
async function requestPdf(p, ext) {
  const full = fullProject(p), lines = full.lines.filter(l => l.warehouse_id === ext.id);
  if (!lines.length) throw new HttpError(400, 'Não há material pedido a esta empresa neste projeto.');
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, ink = rgb(.09, .12, .17), grey = rgb(.4, .45, .5);
  const th = docTheme(), { navy, accent, tint, stripe, soft, white } = th;
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: white }); internalChrome(page, { W, H }); y = H - M; };
  newPage();
  const ensure = n => { if (y < M + n) newPage(); };
  const catLabel = s => { y -= 4; page.drawRectangle({ x: M - 8, y: y - 5, width: 4, height: 15, color: accent }); page.drawText(clean(s).toUpperCase(), { x: M + 2, y, size: 9, font: bold, color: accent }); y -= 16; };
  const bar = (cols) => { page.drawRectangle({ x: M - 8, y: y - 7, width: W - 2 * M + 16, height: 20, color: navy }); for (const [t, x, r] of cols) { const w = bold.widthOfTextAtSize(t, 8); page.drawText(t, { x: r ? x - w : x, y: y - 1, size: 8, font: bold, color: white }); } y -= 24; };
  const band = (h = 16, off = 5) => page.drawRectangle({ x: M - 8, y: y - off, width: W - 2 * M + 16, height: h, color: stripe });
  let ri = 0;
  const put = (s, x, size = 10, f = font, color = ink) => page.drawText(clean(s), { x, y, size, font: f, color });
  const fit = (s, w, size, f = font) => { let o = clean(s); while (f.widthOfTextAtSize(o, size) > w && o.length > 1) o = o.slice(0, -1); return o; };
  const fmtDate = d => d.split('-').reverse().join('/');
  await internalBanner(pdf, page, { M, W, H, font, bold, navy, soft, name: p.name, label: 'PEDIDO DE MATERIAL', tag: 'PARA FORNECEDOR' });
  y = H - 118;
  y = infoCards(page, y, { M, W, font, bold, th, grey }, { title: 'Para', head: ext.name, lines: [ext.contact && 'A/C ' + ext.contact, ext.email, ext.phone].filter(Boolean) },
    { title: 'Período de utilização', head: `${fmtDate(p.start)} a ${fmtDate(p.end)}`, lines: [`${full.totals.days} dia${full.totals.days > 1 ? 's' : ''}`, p.location && 'Local: ' + clean(p.location).split(/\r?\n/)[0], 'Emitido em ' + fmtDate(new Date().toISOString().slice(0, 10))].filter(Boolean) });
  put('Pedimos confirmação de disponibilidade, condições e preço para o material abaixo:', M); y -= 26;
  bar([['MATERIAL', M], ['QTD.', W - M, true]]);
  let lastCat = null;
  for (const l of lines) {
    ensure(40);
    if (l.cat !== lastCat) { lastCat = l.cat; catLabel(l.cat); ri = 0; }
    if (ri++ % 2 === 0) band(); put(fit(l.name, W - 2 * M - 50, 10), M); const q = String(l.qty); put(q, W - M - font.widthOfTextAtSize(q, 10), 10); y -= 16;
  }
  y -= 14; ensure(20); put('Obrigado. Aguardamos a vossa resposta.', M, 10, font, grey);
  return Buffer.from(await pdf.save());
}

/* Ordem de serviço para a empresa subcontratada: o que tem de fazer e o valor acordado com ela. Nunca contém preços nem totais do orçamento ao cliente. */
async function transferPdf(t) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, ink = rgb(.09, .12, .17), grey = rgb(.4, .45, .5);
  const th = docTheme(), { navy, accent, stripe, soft, white } = th;
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: white }); internalChrome(page, { W, H }); y = H - M; };
  newPage();
  const put = (s, x, size = 10, f = font, color = ink) => page.drawText(clean(s), { x, y, size, font: f, color });
  const fit = (s, w, size, f = font) => { let o = clean(s); while (f.widthOfTextAtSize(o, size) > w && o.length > 1) o = o.slice(0, -1); return o; };
  await internalBanner(pdf, page, { M, W, H, font, bold, navy, soft, name: t.number, label: 'GUIA DE TRANSPORTE', tag: 'TRANSFERÊNCIA INTERNA' });
  y = H - 118;
  y = infoCards(page, y, { M, W, font, bold, th, grey }, { title: 'Origem', head: t.from_name, lines: [t.sent_at ? 'Saída: ' + fmtPt(t.sent_at.slice(0, 10)) : 'Ainda não saiu'] },
    { title: 'Destino', head: t.to_name, lines: [t.received_at ? 'Receção: ' + fmtPt(t.received_at.slice(0, 10)) : 'Ainda não recebido', 'Estado: ' + t.status] });
  const meta = [t.driver && 'Motorista: ' + t.driver, t.vehicle && 'Viatura: ' + t.vehicle, t.note && 'Nota: ' + t.note].filter(Boolean);
  for (const m of meta) { put(fit(m, W - 2 * M, 10), M); y -= 14; }
  y -= 8;
  const header = () => { page.drawRectangle({ x: M - 8, y: y - 7, width: W - 2 * M + 16, height: 20, color: navy }); const w = bold.widthOfTextAtSize('ENVIADO', 8), w2 = bold.widthOfTextAtSize('RECEBIDO', 8); put('ARTIGO', M, 8, bold, white); put('ENVIADO', W - M - 90 - w, 8, bold, white); put('RECEBIDO', W - M - w2, 8, bold, white); y -= 24; };
  header(); let ri = 0;
  for (const l of t.lines) {
    if (y < M + 90) { newPage(); y = H - 80; header(); }
    if (ri++ % 2 === 0) page.drawRectangle({ x: M - 8, y: y - 5, width: W - 2 * M + 16, height: 17, color: stripe });
    put(fit(l.name, W - 2 * M - 200, 10), M); const a = String(l.qty), r = l.recv_qty === null || l.recv_qty === undefined ? '____' : String(l.recv_qty);
    put(a, W - M - 90 - font.widthOfTextAtSize(a, 10), 10); put(r, W - M - font.widthOfTextAtSize(r, 10), 10); y -= 18;
  }
  y -= 24; if (y < M + 70) { newPage(); y = H - 100; }
  for (const [lab, x] of [['Entregue por (assinatura)', M], ['Recebido por (assinatura)', W / 2 + 10]]) { page.drawLine({ start: { x, y }, end: { x: x + 200, y }, thickness: .7, color: grey }); page.drawText(clean(lab), { x, y: y - 12, size: 8, font, color: grey }); }
  return Buffer.from(await pdf.save());
}
async function serviceOrderPdf(p) {
  const full = fullProject(p), co = db.prepare('SELECT * FROM warehouses WHERE id=?').get(p.sub_company_id);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, ink = rgb(.09, .12, .17), grey = rgb(.4, .45, .5);
  const th = docTheme(), { navy, accent, tint, stripe, soft, white } = th;
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: white }); internalChrome(page, { W, H }); y = H - M; };
  newPage();
  const ensure = n => { if (y < M + n) newPage(); };
  const catLabel = s => { y -= 4; page.drawRectangle({ x: M - 8, y: y - 5, width: 4, height: 15, color: accent }); page.drawText(clean(s).toUpperCase(), { x: M + 2, y, size: 9, font: bold, color: accent }); y -= 16; };
  const bar = (cols) => { page.drawRectangle({ x: M - 8, y: y - 7, width: W - 2 * M + 16, height: 20, color: navy }); for (const [t, x, r] of cols) { const w = bold.widthOfTextAtSize(t, 8); page.drawText(t, { x: r ? x - w : x, y: y - 1, size: 8, font: bold, color: white }); } y -= 24; };
  const band = (h = 16, off = 5) => page.drawRectangle({ x: M - 8, y: y - off, width: W - 2 * M + 16, height: h, color: stripe });
  let ri = 0;
  const put = (s, x, size = 10, f = font, color = ink) => page.drawText(clean(s), { x, y, size, font: f, color });
  const fit = (s, w, size, f = font) => { let o = clean(s); while (f.widthOfTextAtSize(o, size) > w && o.length > 1) o = o.slice(0, -1); return o; };
  const wrap = (s, w, size) => {
    const out = [];
    for (const para of String(s ?? '').split(/\r?\n/).map(clean)) {
      let line = '';
      for (const word of para.split(' ')) { const t = line ? line + ' ' + word : word; if (font.widthOfTextAtSize(t, size) > w && line) { out.push(line); line = word; } else line = t; }
      out.push(line);
    }
    return out;
  };
  const block = (title, text) => { if (!text) return; ensure(40); put(title.toUpperCase(), M, 9, bold, accent); y -= 15; for (const l of wrap(text, W - 2 * M, 10)) { ensure(16); put(l, M); y -= 13; } y -= 10; };
  await internalBanner(pdf, page, { M, W, H, font, bold, navy, soft, name: p.name, label: 'ORDEM DE SERVIÇO', tag: 'PARA SUBCONTRATADO' });
  y = H - 118;
  y = infoCards(page, y, { M, W, font, bold, th, grey }, { title: 'Para', head: co.name, lines: [co.contact && 'A/C ' + co.contact, co.email, co.phone].filter(Boolean) },
    { title: 'Período', head: `${fmtPt(p.start)} a ${fmtPt(p.end)}`, lines: [`${full.totals.days} dia${full.totals.days > 1 ? 's' : ''}`, p.sub_show_client && p.client && 'Cliente: ' + p.client, 'Emitida em ' + fmtPt(new Date().toISOString().slice(0, 10))].filter(Boolean) });
  block('Local do serviço', p.location);
  block('Descrição do serviço', p.sub_scope);
  const section = (title, lines, empty) => {
    ensure(60); bar([[title.toUpperCase(), M], ['QTD.', W - M, true]]); ri = 0;
    const byItem = new Map();
    for (const l of lines) { const m = byItem.get(l.item_id); if (m) m.qty += l.qty; else byItem.set(l.item_id, { ...l }); }
    let lastCat = null;
    for (const l of byItem.values()) {
      ensure(34);
      if (l.cat !== lastCat) { lastCat = l.cat; catLabel(l.cat); ri = 0; }
      if (ri++ % 2 === 0) band(l.content.length ? 27 : 16, l.content.length ? 16 : 5); put(fit(l.name, W - 2 * M - 50, 10), M); const q = String(l.qty); put(q, W - M - font.widthOfTextAtSize(q, 10), 10); y -= 14;
      if (l.content.length) { put(fit('Contém: ' + l.content.map(c => `${c.qty}x ${c.name}`).join(', '), W - 2 * M - 12, 8), M + 8, 8, font, grey); y -= 12; }
      y -= 3;
    }
    if (!byItem.size) { put(empty, M, 10, font, grey); y -= 16; }
    y -= 8;
  };
  const theirs = full.lines.filter(l => l.warehouse_id === p.sub_company_id), ours = full.lines.filter(l => l.warehouse_id !== p.sub_company_id);
  section('Material a utilizar (da vossa empresa)', theirs, 'Sem material indicado. Utilizam o vosso material, conforme combinado.');
  if (ours.length) section('Material fornecido por nós', ours, '');
  y -= 14; ensure(70);
  page.drawRectangle({ x: M - 8, y: y - 12, width: W - 2 * M + 16, height: 30, color: accent }); y -= 2;
  put('VALOR ACORDADO (SEM IVA)', M, 11, bold, white); const v = eur(p.sub_cost_cents); put(v, W - M - bold.widthOfTextAtSize(clean(v), 14), 14, bold, white); y -= 36;
  put(`Serviço realizado em nome de ${companyName()}.`, M, 9, font, grey);
  return Buffer.from(await pdf.save());
}

/* ---------- HTTP ---------- */
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const files = new Map(fs.readdirSync(PUBLIC, { withFileTypes: true }).filter(d => d.isFile()).map(d => [d.name, fs.readFileSync(path.join(PUBLIC, d.name))]));
const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://maps.googleapis.com https://maps.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://*.googleapis.com https://*.gstatic.com https://*.ggpht.com; connect-src 'self' https://maps.googleapis.com; frame-src https://www.google.com; frame-ancestors 'none'" };

const attempts = new Map(); // limite de tentativas de login por IP
function tooMany(ip) {
  const now = Date.now(), a = (attempts.get(ip) || []).filter(t => now - t < 15 * 60e3);
  attempts.set(ip, a); return a.length >= 10;
}

function send(res, code, body, headers = {}) {
  const isJson = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { ...SEC, ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } : {}), ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}
function readBody(req, max = 100e3) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(new HttpError(413, 'Pedido demasiado grande.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(new HttpError(400, 'JSON inválido.')); } });
  });
}

/* ---------- Empresas (multi-tenant): base "master" + uma base de dados por empresa ---------- */
const DATA_DIR = path.dirname(DB_FILE), CO_DIR = path.join(DATA_DIR, 'empresas');
fs.mkdirSync(CO_DIR, { recursive: true });
const master = new DatabaseSync(path.join(DATA_DIR, 'master.db'));
master.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS companies(id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, file TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS supers(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS super_sessions(token TEXT PRIMARY KEY, super_id INTEGER NOT NULL REFERENCES supers(id) ON DELETE CASCADE, expires INTEGER NOT NULL);`);
/* ---------- Rede de parceiros: empresas da mesma app ligam-se, trocam pedidos de material e partilham projetos ---------- */
master.exec(`CREATE TABLE IF NOT EXISTS partner_links(id INTEGER PRIMARY KEY, slug_a TEXT NOT NULL, slug_b TEXT NOT NULL, requested_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pendente', created_at TEXT NOT NULL, UNIQUE(slug_a,slug_b));
CREATE TABLE IF NOT EXISTS partner_requests(id INTEGER PRIMARY KEY, from_slug TEXT NOT NULL, to_slug TEXT NOT NULL, kind TEXT NOT NULL, from_project_id INTEGER NOT NULL, from_warehouse_id INTEGER NOT NULL,
  project_name TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', lines TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'enviado',
  reply_note TEXT NOT NULL DEFAULT '', quoted_cents INTEGER, to_project_id INTEGER, unmatched TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS partner_shares(id INTEGER PRIMARY KEY, from_slug TEXT NOT NULL, to_slug TEXT NOT NULL, from_project_id INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(from_slug,to_slug,from_project_id));`);
const coRow = slug => master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').get(slug);
const inCompany = (slug, fn) => { const r = coRow(slug); return r ? als.run(openCompany(r), fn) : null; };
const linkBetween = (a, b) => { const [x, y] = a < b ? [a, b] : [b, a]; return master.prepare('SELECT * FROM partner_links WHERE slug_a=? AND slug_b=?').get(x, y); };
const activeLink = (a, b) => linkBetween(a, b)?.status === 'ativa';
/* Na empresa atual: garante o fornecedor (armazém externo) e o cliente "parceira" que representam a empresa ligada. */
function ensurePartnerRecords(slug, name) {
  let w = db.prepare('SELECT id FROM warehouses WHERE partner_slug=?').get(slug);
  if (!w) {
    const same = db.prepare("SELECT id, external, partner_slug FROM warehouses WHERE name=?").get(name);
    if (same && same.external && !same.partner_slug) { db.prepare('UPDATE warehouses SET partner_slug=? WHERE id=?').run(slug, same.id); w = same; }
    else { const nm = same ? name + ' (Rentcase)' : name; w = { id: Number(db.prepare("INSERT INTO warehouses(name,external,partner_slug) VALUES(?,1,?)").run(nm, slug).lastInsertRowid) }; }
  }
  let c = db.prepare('SELECT id FROM clients WHERE name=? COLLATE NOCASE').get(name);
  if (!c) c = { id: Number(db.prepare("INSERT INTO clients(name,kind) VALUES(?,'parceira')").run(name).lastInsertRowid) };
  return { warehouse_id: w.id, client_id: c.id };
}
/* ---------- Subscrições: página de preços, registo automático depois do pagamento (Stripe Checkout) ---------- */
for (const [c, d] of [['plan', "TEXT NOT NULL DEFAULT ''"], ['stripe_customer', "TEXT NOT NULL DEFAULT ''"], ['stripe_sub', "TEXT NOT NULL DEFAULT ''"], ['sub_status', "TEXT NOT NULL DEFAULT ''"], ['period_end', "TEXT NOT NULL DEFAULT ''"], ['max_users', 'INTEGER NOT NULL DEFAULT 0'], ['extra_users', 'INTEGER NOT NULL DEFAULT 0'], ['stripe_extra_item', "TEXT NOT NULL DEFAULT ''"], ['flags', "TEXT NOT NULL DEFAULT ''"], ['max_projects', 'INTEGER NOT NULL DEFAULT 0'], ['domain', "TEXT NOT NULL DEFAULT ''"]])
  if (!master.prepare('PRAGMA table_info(companies)').all().some(x => x.name === c)) master.exec(`ALTER TABLE companies ADD COLUMN ${c} ${d}`);
master.exec(`CREATE TABLE IF NOT EXISTS super_audit(id INTEGER PRIMARY KEY, at TEXT NOT NULL, who TEXT NOT NULL, action TEXT NOT NULL, slug TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS announcements(id INTEGER PRIMARY KEY, text TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'info', created TEXT NOT NULL, until TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS support_requests(id INTEGER PRIMARY KEY, slug TEXT NOT NULL, user_name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'aberto', reply TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, replied TEXT NOT NULL DEFAULT '');`);
for (const [c, d] of [['meta', "TEXT NOT NULL DEFAULT ''"], ['shot', 'BLOB']]) if (!master.prepare('PRAGMA table_info(support_requests)').all().some(x => x.name === c)) master.exec(`ALTER TABLE support_requests ADD COLUMN ${c} ${d}`);
const saudit = (who, action, slug = '', detail = '') => { try { master.prepare('INSERT INTO super_audit(at,who,action,slug,detail) VALUES(?,?,?,?,?)').run(new Date().toISOString(), who, action, slug, String(detail).slice(0, 300)); master.prepare('DELETE FROM super_audit WHERE id<=(SELECT MAX(id)-3000 FROM super_audit)').run(); } catch { } };
const ERRLOG = []; const logErr = (where, msg) => { ERRLOG.unshift({ at: new Date().toISOString(), where: String(where).slice(0, 120), msg: String(msg).slice(0, 300) }); ERRLOG.length = Math.min(ERRLOG.length, 50); };
process.on('uncaughtException', e => { console.error(e); logErr('uncaught', e.message); });
process.on('unhandledRejection', e => { console.error(e); logErr('unhandled', e?.message || e); });
master.exec(`CREATE TABLE IF NOT EXISTS signups(id INTEGER PRIMARY KEY, token TEXT UNIQUE NOT NULL, company_name TEXT NOT NULL, admin_name TEXT NOT NULL, admin_email TEXT NOT NULL, plan TEXT NOT NULL, interval TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente', slug TEXT NOT NULL DEFAULT '', temp_pw TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`);
/* Planos (preços em cêntimos, sem IVA). Podem ser alterados com a variável PLANS_JSON. Anual = 10 meses. */
const PLANS = (() => {
  try { if (process.env.PLANS_JSON) { const p = JSON.parse(process.env.PLANS_JSON); if (Array.isArray(p) && p.length) return p; } } catch { console.error('PLANS_JSON inválido; a usar os planos por omissão.'); }
  return [
    { id: 'essencial', name: 'Essencial', month: 1990, year: 19900, users: 1, features: ['Inventário com QR e etiquetas', 'Projetos', 'Valores da equipa nos projetos', '1 utilizador'] },
    { id: 'profissional', name: 'Profissional', month: 2990, year: 29900, users: 10, popular: true, features: ['Tudo do Essencial', 'Despesas e recibos dos colaboradores', 'Até 10 utilizadores', 'Utilizadores extra a 2 € por mês cada'] },
    { id: 'empresa', name: 'Empresa', month: 4990, year: 49900, users: 50, features: ['Tudo do Profissional', 'Artistas, fornecedores e calendário', 'Portal do cliente e financeiro', 'Parceiros Rentcase', 'Compras, relatórios e importação', 'Suporte prioritário', 'Até 50 utilizadores'] }];
})();
const STRIPE = () => ({ key: process.env.STRIPE_SECRET_KEY || '', whsec: process.env.STRIPE_WEBHOOK_SECRET || '', base: (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '') });
const formEnc = (o, pre = '') => Object.entries(o).flatMap(([k, v]) => v === undefined || v === null ? [] : typeof v === 'object' ? formEnc(v, pre ? `${pre}[${k}]` : k) : [`${encodeURIComponent(pre ? `${pre}[${k}]` : k)}=${encodeURIComponent(v)}`]);
async function stripeCall(pathname, params, method = 'POST') {
  const c = STRIPE(); if (!c.key) throw new HttpError(503, 'Os pagamentos ainda não estão configurados.');
  const enc = params ? formEnc(params).join('&') : '', url = c.base + pathname + (method !== 'POST' && enc ? '?' + enc : '');
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + c.key, ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, body: method === 'POST' ? enc : undefined, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error('Stripe:', r.status, j.error?.message); throw new HttpError(502, 'Não foi possível contactar o serviço de pagamentos. Tente novamente.'); }
  return j;
}
const EXTRA_USER_CENTS = () => +process.env.EXTRA_USER_CENTS || 200;   // utilizador extra do plano Profissional, por mês (anual = 10 meses)
master.exec("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
function stripeVerify(raw, header) {
  const c = STRIPE(); if (!c.whsec) return false;
  const parts = Object.fromEntries(String(header || '').split(',').map(x => x.split('=')));
  const t = +parts.t, v1 = parts.v1; if (!t || !v1 || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const exp = crypto.createHmac('sha256', c.whsec).update(`${t}.${raw}`).digest('hex');
  return exp.length === v1.length && crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(v1));
}
const slugFromName = n => String(n).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'empresa';
/* Cria a empresa depois do pagamento confirmado (idempotente) e envia o acesso por email. */
async function provisionSignup(sg, stripeIds = {}) {
  const cur = master.prepare('SELECT * FROM signups WHERE id=?').get(sg.id);
  if (!cur || cur.status === 'ativa') return;
  const plan = PLANS.find(p => p.id === cur.plan) || PLANS[0];
  let slug = slugFromName(cur.company_name), k = 1; const base = slug;
  while (master.prepare('SELECT 1 FROM companies WHERE slug=?').get(slug) || !slugOk(slug)) slug = `${base.slice(0, 24)}-${++k}`;
  const pw = crypto.randomBytes(9).toString('base64url');
  const row = createCompany({ name: cur.company_name, slug, file: path.join(CO_DIR, slug + '.db') });
  master.prepare('UPDATE companies SET plan=?, stripe_customer=?, stripe_sub=?, sub_status=?, max_users=? WHERE id=?').run(plan.id, stripeIds.customer || '', stripeIds.sub || '', 'active', plan.users || 0, row.id);
  als.run(openCompany(row), () => seedAdmin(cur.admin_email, cur.admin_name, pw));
  master.prepare("UPDATE signups SET status='ativa', slug=?, temp_pw=? WHERE id=?").run(slug, pw, cur.id);
  const cfg = mailConfig();
  if (cfg.configured) {
    const base = (process.env.PUBLIC_URL || '').replace(/\/+$/, ''), text = `Olá ${cur.admin_name},\n\nA subscrição do plano ${plan.name} foi confirmada e a conta da ${cur.company_name} já está pronta.\n\nEndereço: ${base}/entrar?c=${slug}\nEmail: ${cur.admin_email}\nPalavra-passe temporária: ${pw}\n\nAltere a palavra-passe depois de entrar.\n\nRentcase`;
    const raw = [`From: "${encWord(hdr(cfg.fromName))}" <${cfg.from}>`, `To: <${cur.admin_email}>`, `Subject: ${encWord('A sua conta Rentcase está pronta')}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text)].join('\r\n');
    try { await smtpSend(cfg, cur.admin_email, raw); } catch (e) { console.error('Email de boas-vindas:', e.message); }
  }
}
function stripeEvent(ev) {
  const o = ev.data?.object || {};
  if (ev.type === 'checkout.session.completed') {
    const id = +(o.metadata?.signup || o.client_reference_id || 0), sg = id && master.prepare('SELECT * FROM signups WHERE id=?').get(id);
    if (sg && (o.payment_status === 'paid' || o.payment_status === 'no_payment_required')) return provisionSignup(sg, { customer: o.customer, sub: o.subscription });
  } else if (ev.type === 'customer.subscription.updated' || ev.type === 'customer.subscription.deleted') {
    const co = master.prepare('SELECT * FROM companies WHERE stripe_sub=? AND stripe_sub<>\'\'').get(o.id); if (!co) return;
    const st = ev.type === 'customer.subscription.deleted' ? 'canceled' : o.status, on = ['active', 'trialing', 'past_due'].includes(st);
    master.prepare('UPDATE companies SET sub_status=?, period_end=?, active=? WHERE id=?').run(st, o.current_period_end ? new Date(o.current_period_end * 1000).toISOString().slice(0, 10) : '', on ? 1 : 0, co.id);
  } else if (ev.type === 'invoice.payment_failed') {
    const co = master.prepare("SELECT id FROM companies WHERE stripe_customer=? AND stripe_customer<>''").get(o.customer); if (co) master.prepare("UPDATE companies SET sub_status='past_due' WHERE id=?").run(co.id);
  }
}
const signupHits = new Map();
const userLimit = () => master.prepare('SELECT max_users FROM companies WHERE slug=?').get(als.getStore().slug)?.max_users || 0;
const checkUserLimit = () => { const lim = userLimit(); if (lim && db.prepare('SELECT COUNT(*) n FROM users').get().n >= lim) throw new HttpError(402, `O seu plano permite ${lim} utilizadores. Mude de plano para acrescentar mais.`); };
const opened = new Map();   // id -> { id, slug, name, db }
function openCompany(row) {
  let c = opened.get(row.id);
  if (c && c.name === row.name) return c;
  if (!c) c = { id: row.id, slug: row.slug, name: row.name, db: new DatabaseSync(row.file) };
  c.name = row.name;
  if (!c.ready) { als.run(c, () => { initSchema(); initSchema2(); }); c.ready = true; }
  opened.set(row.id, c); return c;
}
const companyById = id => { const r = master.prepare('SELECT * FROM companies WHERE id=? AND active=1').get(id); return r ? openCompany(r) : null; };
const slugOk = v => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{1,29}$/.test(v);
function createCompany({ name, slug, file }) {
  const r = master.prepare("INSERT INTO companies(slug,name,file,created) VALUES(?,?,?,?)").run(slug, name, file, new Date().toISOString().slice(0, 10));
  return master.prepare('SELECT * FROM companies WHERE id=?').get(Number(r.lastInsertRowid));
}
/* Arranque: a base de dados antiga (DB_FILE) passa a ser a primeira empresa, sem perder dados. */
if (!master.prepare('SELECT 1 FROM companies LIMIT 1').get()) {
  const row = createCompany({ name: LEGACY_NAME, slug: 'principal', file: DB_FILE });
  const c = openCompany(row);
  als.run(c, () => {
    if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
      const email = (process.env.ADMIN_EMAIL || 'admin@exemplo.pt').toLowerCase();
      const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
      seedAdmin(email, 'Administrador', pw);
      console.log(`\n>>> Utilizador inicial criado: ${email}  palavra-passe: ${pw}\n    Altere-a depois de entrar.\n`);
    }
    if (process.env.SEED_DEMO === '1') seedDemoAll();
  });
}
if (!master.prepare('SELECT 1 FROM supers LIMIT 1').get()) {
  const email = (process.env.SUPER_EMAIL || process.env.ADMIN_EMAIL || 'admin@exemplo.pt').toLowerCase();
  const pw = process.env.SUPER_PASSWORD || crypto.randomBytes(9).toString('base64url');
  master.prepare('INSERT INTO supers(email,pw) VALUES(?,?)').run(email, hashPw(pw));
  console.log(`\n>>> Super-administrador (gestão de empresas em /super.html): ${email}  palavra-passe: ${pw}\n`);
}
/* Se SUPER_PASSWORD estiver definida, passa a mandar: alterá-la no Railway muda a palavra-passe do super-administrador. */
if (process.env.SUPER_PASSWORD) {
  const email = (process.env.SUPER_EMAIL || process.env.ADMIN_EMAIL || 'admin@exemplo.pt').toLowerCase();
  const row = master.prepare('SELECT pw FROM supers WHERE email=?').get(email);
  if (!row) {
    if (master.prepare('SELECT COUNT(*) n FROM supers').get().n === 1) master.prepare('UPDATE supers SET email=?, pw=?').run(email, hashPw(process.env.SUPER_PASSWORD));
    else master.prepare('INSERT INTO supers(email,pw) VALUES(?,?)').run(email, hashPw(process.env.SUPER_PASSWORD));
  } else if (!checkPw(process.env.SUPER_PASSWORD, row.pw)) master.prepare('UPDATE supers SET pw=? WHERE email=?').run(hashPw(process.env.SUPER_PASSWORD), email);
}
/* ---------- Empresa de demonstração (para mostrar a clientes) ----------
   Cria a empresa "demo" com artigos, clientes, projetos, equipa, despesas e avarias. As datas são relativas a hoje, por isso há sempre
   projetos futuros. Entrada: demo@rentme.pt / palavra-passe em DEMO_PASSWORD (por omissão Demo2026!). Idempotente. */
const DEMO_SLUG = 'demo', DEMO_PW = () => process.env.DEMO_PASSWORD || 'Demo2026!';
function seedShowcase() {
  const main = internalIds()[0];
  const day = n => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const set = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  [['co_address', 'Rua da Boavista 120, 1200-066 Lisboa'], ['co_vat', 'PT 509 000 000'], ['co_phone', '+351 210 000 000'], ['co_email', 'geral@somluz-demo.pt'], ['km_rate_cents', '60'], ['km_cost_cents', '40']].forEach(([k, v]) => set.run(k, v));
  const it = db.prepare("INSERT INTO items(name,cat,category_id,qty,price_cents,kind,cost_cents) VALUES(?,'',?,?,?,?,?)"), I = {};
  const add = (name, path, qty, price, kind = 'simple') => { I[name] = Number(it.run(name, ensureCategoryPath(path.split(SEP)), qty, price, kind, kind === 'kit' ? 0 : Math.round(price * 0.35)).lastInsertRowid); };
  [['Coluna ativa 12"', 'Som > Colunas > Ativas', 24, 1800], ['Coluna ativa 15"', 'Som > Colunas > Ativas', 16, 2400], ['Subwoofer 18"', 'Som > Colunas > Subwoofers', 10, 3500],
   ['Line array (módulo)', 'Som > Colunas > Line array', 24, 4500], ['Mesa de mistura digital 32 canais', 'Som > Mesas', 2, 12000], ['Mesa de mistura 16 canais', 'Som > Mesas', 3, 6000],
   ['Microfone sem fios', 'Som > Microfones', 16, 2200], ['Microfone de mão com fio', 'Som > Microfones', 20, 600], ['Retorno de palco', 'Som > Colunas > Retornos', 12, 1500],
   ['Moving head LED', 'Luz > Cabeças móveis', 40, 2800], ['Par LED RGBW', 'Luz > Projetores fixos', 48, 800], ['Barra LED', 'Luz > Projetores fixos', 20, 1000],
   ['Controlador DMX', 'Luz > Controlo', 4, 4500], ['Máquina de fumo', 'Luz > Efeitos', 6, 1800], ['Cabo powerCON 5 m', 'Luz > Cabos', 80, 100], ['Cabo XLR 10 m', 'Som > Cabos', 80, 80],
   ['Painel LED P3.9 (0,5 x 0,5 m)', 'Vídeo > Ecrãs LED', 120, 1200], ['Projetor 10 000 lm', 'Vídeo > Projeção', 3, 16000], ['Ecrã de projeção 4 m', 'Vídeo > Projeção', 3, 6000],
   ['Truss 2 m', 'Estrutura > Truss', 40, 600], ['Palco modular 2 x 1 m', 'Estrutura > Palcos', 30, 1500], ['Motor de corrente 1 t', 'Estrutura > Elevação', 10, 3500]].forEach(a => add(...a));
  add('Flight case 4 moving heads', 'Luz > Cabeças móveis', 4, 10000, 'case'); add('Kit som conferência', 'Som > Kits', 0, 5000, 'kit'); add('Kit palco pequeno', 'Estrutura > Kits', 0, 9000, 'kit');
  const ct = db.prepare('INSERT INTO item_content(parent_id,child_id,qty) VALUES(?,?,?)');
  ct.run(I['Flight case 4 moving heads'], I['Moving head LED'], 4); ct.run(I['Flight case 4 moving heads'], I['Cabo powerCON 5 m'], 4);
  ct.run(I['Kit som conferência'], I['Coluna ativa 12"'], 2); ct.run(I['Kit som conferência'], I['Microfone sem fios'], 2); ct.run(I['Kit som conferência'], I['Mesa de mistura 16 canais'], 1);
  ct.run(I['Kit palco pequeno'], I['Palco modular 2 x 1 m'], 6); ct.run(I['Kit palco pequeno'], I['Truss 2 m'], 4);
  db.prepare("INSERT INTO item_stock(item_id,warehouse_id,qty) SELECT id, ?, qty FROM items WHERE kind<>'kit' AND qty>0").run(main);
  const porto = Number(db.prepare("INSERT INTO warehouses(name) VALUES('Armazém Porto')").run().lastInsertRowid);
  const ext = Number(db.prepare("INSERT INTO warehouses(name,external,contact,email,phone) VALUES('AudioVisual Norte, Lda (subaluguer)',1,'Marta Sousa','geral@audiovisualnorte.pt','+351 220 000 000')").run().lastInsertRowid);
  db.prepare('UPDATE item_stock SET qty=30 WHERE item_id=? AND warehouse_id=?').run(I['Truss 2 m'], main); db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,10)').run(I['Truss 2 m'], porto);
  db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,30)').run(I['Painel LED P3.9 (0,5 x 0,5 m)'], ext);
  db.exec("UPDATE items SET day_rule='1;1.7;2.2', day_extra=0.5 WHERE name IN ('Coluna ativa 12\"','Moving head LED','Par LED RGBW')");
  /* clientes */
  const cl = db.prepare('INSERT INTO clients(name,vat,address,contact,email,phone,notes,kind,zip,city,discount) VALUES(?,?,?,?,?,?,?,?,?,?,?)'), C = {};
  [['Atlântico Eventos, Lda', '508 111 222', 'Av. da Liberdade 200', 'Rita Fernandes', 'rita@atlanticoeventos.pt', '+351 912 000 111', 'Cliente recorrente.', 'final', '1250-147', 'Lisboa', 5],
   ['Câmara Municipal de Sintra', '501 305 600', 'Largo Rainha Dona Amélia', 'Paulo Matos', 'cultura@cm-sintra.pt', '+351 219 000 000', '', 'final', '2710-616', 'Sintra', 0],
   ['Tejo Seguros, S.A.', '503 222 333', 'Rua Castilho 50', 'Inês Barbosa', 'ines.barbosa@tejoseguros.pt', '+351 213 000 000', 'Gala anual em dezembro.', 'final', '1250-071', 'Lisboa', 0],
   ['Hotel Mar & Serra', '510 666 777', 'Estrada da Serra 1', 'Sofia Lopes', 'eventos@marserra.pt', '+351 289 000 000', '', 'final', '8000-100', 'Faro', 0]]
    .forEach(c => { C[c[0]] = Number(cl.run(...c).lastInsertRowid); });
  db.prepare('INSERT INTO warehouses(name,external,contact,email,phone,address,vat,notes) VALUES(?,1,?,?,?,?,?,?)').run('Palco Total Produções', 'João Ribeiro', 'joao@palcototal.pt', '+351 914 000 222', 'Rua do Alecrim 10, 1200-014 Lisboa', '509 444 555', 'Faz trabalhos por nós: montagem de palcos.');
  /* equipa */
  const ec = db.prepare('INSERT INTO employee_categories(name) VALUES(?)'), EC = {};
  ['Técnico de som', 'Técnico de luz', 'Motorista', 'Montador'].forEach(n => { EC[n] = Number(ec.run(n).lastInsertRowid); });
  const em = db.prepare('INSERT INTO employees(name,role,phone,email,cost_day_cents,rate_day_cents,category_id) VALUES(?,?,?,?,?,?,?)'), E = {};
  [['Miguel Santos', 'Técnico de som', '+351 920 000 001', 'miguel@exemplo.pt', 9500, 17000], ['Ana Pereira', 'Técnico de luz', '+351 920 000 002', 'ana@exemplo.pt', 9500, 17000],
   ['Rui Costa', 'Motorista', '+351 920 000 003', 'rui@exemplo.pt', 7000, 11000], ['Tiago Alves', 'Montador', '+351 920 000 004', 'tiago@exemplo.pt', 6500, 10000], ['Carla Dias', 'Técnico de som', '+351 920 000 005', 'carla@exemplo.pt', 9000, 16000]]
    .forEach(e => { E[e[0]] = Number(em.run(...e, EC[e[1]]).lastInsertRowid); });
  const ar = db.prepare('INSERT INTO artists(name,genre,contact,email,phone,fee_cents,commission_type,commission_value,notes) VALUES(?,?,?,?,?,?,?,?,?)');
  const A1 = Number(ar.run('Marta Ventura', 'Fado', 'Agência Fado Vivo', 'agencia@fadovivo.pt', '+351 910 000 001', 250000, 'percent', 1500, '').lastInsertRowid);
  const A2 = Number(ar.run('Banda Horizonte', 'Pop/Rock', 'Manager Pedro', 'pedro@horizonte.pt', '+351 910 000 002', 480000, 'percent', 1000, '').lastInsertRowid);
  /* projetos */
  const cname = Object.fromEntries(Object.entries(C).map(([k, v]) => [v, k]));
  const pr = db.prepare('INSERT INTO projects(name,client,client_id,start,end,status,discount,location,lodging,meals) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const ln = db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty) VALUES(?,?,?,?)');
  const crew = db.prepare('INSERT INTO project_employees(project_id,employee_id,days,rate_cents,cost_cents,role,vehicle) VALUES(?,?,?,?,?,?,?)');
  const mk = (name, cid, s, e, st, disc, loc, lodg, meals, lines, team) => {
    const id = Number(pr.run(name, cname[cid], cid, day(s), day(e), st, disc, loc, lodg, meals).lastInsertRowid);
    lines.forEach(([n, q, w]) => ln.run(id, I[n], w || main, q));
    const d = e - s + 1;
    team.forEach(([n, role, veh]) => { const r = db.prepare('SELECT cost_day_cents c, rate_day_cents r FROM employees WHERE id=?').get(E[n]); crew.run(id, E[n], d, r.r, r.c, role, veh || ''); });
    return id;
  };
  const p1 = mk('Conferência Tech Lisboa', C['Atlântico Eventos, Lda'], 6, 8, 'Confirmado', 5, 'Centro de Congressos de Lisboa', 'Hotel Lisboa Centro (2 noites)', 'Almoço e jantar incluídos',
    [['Mesa de mistura 16 canais', 2], ['Coluna ativa 12"', 12], ['Microfone sem fios', 12], ['Flight case 4 moving heads', 2], ['Painel LED P3.9 (0,5 x 0,5 m)', 60], ['Truss 2 m', 10]],
    [['Miguel Santos', 'Técnico de som'], ['Ana Pereira', 'Técnico de luz'], ['Rui Costa', 'Motorista', 'Sprinter']]);
  const p2 = mk('Concerto de Natal Sintra', C['Câmara Municipal de Sintra'], 14, 15, 'Orçamento enviado', 0, 'Praça da República, Sintra', '', '',
    [['Line array (módulo)', 12], ['Subwoofer 18"', 6], ['Mesa de mistura digital 32 canais', 1], ['Moving head LED', 12], ['Palco modular 2 x 1 m', 24], ['Retorno de palco', 6]],
    [['Miguel Santos', 'Técnico de som'], ['Carla Dias', 'Técnico de som'], ['Tiago Alves', 'Montador']]);
  db.prepare('INSERT INTO project_artists(project_id,artist_id,fee_cents,commission_cents) VALUES(?,?,250000,37500)').run(p2, A1);
  const p3 = mk('Gala Anual Seguros Tejo', C['Tejo Seguros, S.A.'], 9, 10, 'Pendente', 0, 'Palácio Foz, Lisboa', '', 'Catering no local',
    [['Flight case 4 moving heads', 1], ['Par LED RGBW', 24], ['Coluna ativa 15"', 8], ['Projetor 10 000 lm', 2], ['Ecrã de projeção 4 m', 2]], [['Ana Pereira', 'Técnico de luz'], ['Miguel Santos', 'Técnico de som']]);
  mk('Festival de Verão Faro', C['Hotel Mar & Serra'], 40, 42, 'Rascunho', 0, 'Faro', 'Hotel Mar & Serra', '',
    [['Line array (módulo)', 16], ['Subwoofer 18"', 8], ['Painel LED P3.9 (0,5 x 0,5 m)', 150, ext], ['Moving head LED', 16]], []);
  const p5 = mk('Lançamento Produto Marca X', C['Atlântico Eventos, Lda'], -12, -11, 'Efetuado', 0, 'Pátio da Galé, Lisboa', '', '',
    [['Par LED RGBW', 20], ['Barra LED', 10], ['Coluna ativa 12"', 6], ['Máquina de fumo', 2]], [['Ana Pereira', 'Técnico de luz'], ['Rui Costa', 'Motorista', 'Carrinha']]);
  db.prepare("UPDATE projects SET sub_cost_cents=0 WHERE id=?").run(p5);
  db.prepare('INSERT INTO project_trips(project_id,description,km,round_trip,rate_cents,cost_cents) VALUES(?,?,?,?,60,40)').run(p1, 'Carrinha Sprinter', 25, 1);
  db.prepare('INSERT INTO project_trips(project_id,description,km,round_trip,rate_cents,cost_cents) VALUES(?,?,?,?,60,40)').run(p2, 'Carrinha + reboque', 30, 1);
  /* despesas (uma por estado) */
  const u = Number(db.prepare("INSERT INTO users(email,name,role,pw,employee_id) VALUES(?,?,?,?,?)").run('colaborador@demo.rentme.pt', 'Miguel Santos', 'funcionario', hashPw(DEMO_PW()), E['Miguel Santos']).lastInsertRowid);
  db.prepare("INSERT INTO users(email,name,role,pw) VALUES(?,?,?,?)").run('comercial@demo.rentme.pt', 'Sara Comercial', 'comercial', hashPw(DEMO_PW()));
  const ex = db.prepare("INSERT INTO expenses(project_id,user_id,reporter,kind,description,amount_cents,spent_on,status,decided_by,bill_cents,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const now = new Date().toISOString();
  ex.run(p5, u, 'Miguel Santos', 'Combustível', 'Depósito da carrinha', 5840, day(-11), 'aprovada', 'Administrador', 0, now);
  ex.run(p5, u, 'Miguel Santos', 'Refeição', 'Almoço da equipa', 3200, day(-11), 'aprovada', 'Administrador', 3500, now);
  ex.run(p1, u, 'Miguel Santos', 'Portagens', 'Autoestrada A1', 1260, day(-1), 'pendente', '', 0, now);
  /* avarias */
  const fa = db.prepare('INSERT INTO faults(item_id,unit,description,severity,status,reporter,reported_at,resolved_at,resolution) VALUES(?,?,?,?,?,?,?,?,?)');
  fa.run(I['Moving head LED'], '#7', 'Roda de cores encravada', 'media', 'aberta', 'Ana Pereira', now, null, '');
  fa.run(I['Microfone sem fios'], '#3', 'Cápsula amolgada', 'alta', 'em reparação', 'Miguel Santos', now, null, '');
  fa.run(I['Coluna ativa 12"'], '#12', 'Ruído no canal 2', 'baixa', 'resolvida', 'Carla Dias', now, now, 'Cabo substituído');
}
/* Cria (ou devolve) a empresa de demonstração. */
/* Exemplos das funcionalidades mais recentes (financeiro, compras, saídas avulsas, portal, conferência, acessos). Corre uma vez por empresa demo (marcador demo_v2). */
function seedShowcaseExtras() {
  if (db.prepare("SELECT 1 FROM settings WHERE key='demo_v2'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try { seedShowcaseExtras0(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function seedShowcaseExtras0() {
  const main = internalIds()[0], day = n => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }, iso = n => new Date(Date.now() + n * 864e5).toISOString();
  const set = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  set.run('co_iban', 'PT50 0035 0000 0000 0000 0000 0'); set.run('co_terms', 'Orçamento válido por 30 dias. 50% na adjudicação e 50% após o evento. Transporte e montagem incluídos salvo indicação em contrário.');
  const cid = n => db.prepare('SELECT id FROM clients WHERE name=?').get(n).id, eid = n => db.prepare('SELECT id FROM employees WHERE name=?').get(n).id, iid = n => db.prepare('SELECT id FROM items WHERE name=?').get(n).id;
  const proj = n => db.prepare('SELECT id FROM projects WHERE name=?').get(n).id;
  /* fornecedores de equipamento + compras (os artigos novos entram no inventário pela compra) */
  const wh = db.prepare('INSERT INTO warehouses(name,external,contact,email,phone,address,vat,notes) VALUES(?,1,?,?,?,?,?,?)');
  const sup1 = Number(wh.run('Som Pro Distribuição, Lda', 'Nuno Teixeira', 'vendas@somprodist.pt', '+351 218 000 300', 'Zona Industrial de Alcochete', '505 123 456', 'Fornecedor de colunas e iluminação. Prazo de pagamento 30 dias.').lastInsertRowid);
  const sup2 = Number(wh.run('LuzImport Portugal', 'Helena Gomes', 'comercial@luzimport.pt', '+351 226 000 400', 'Rua da Indústria 8, Maia', '508 765 432', 'Importador de iluminação e comunicações.').lastInsertRowid);
  const cat = db.prepare('SELECT id FROM categories LIMIT 1').get().id;
  const buy = (supplier, name, path, qty, unit, price, boughtOn, ref, pay, due, amort) => {
    const catId = ensureCategoryPath(path.split(SEP));
    let item = db.prepare('SELECT id FROM items WHERE name=?').get(name)?.id;
    if (!item) item = Number(db.prepare("INSERT INTO items(name,cat,category_id,qty,price_cents,kind,cost_cents,day_rule,day_extra) VALUES(?,'',?,0,?,'simple',?,'',1)").run(name, catId, price, unit).lastInsertRowid);
    db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(item, main, qty);
    db.prepare('UPDATE items SET qty=qty+? WHERE id=?').run(qty, item);
    db.prepare('INSERT INTO purchases(supplier_id,item_id,item_name,warehouse_id,qty,unit_cents,bought_on,invoice_ref,notes,pay_status,paid_at,due_on,amortize_months) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(supplier, item, name, main, qty, unit, boughtOn, ref, '', pay, pay === 'pago' ? boughtOn : null, due, amort);
  };
  buy(sup1, 'Projetor de perfil LED 200 W', 'Luz > Projetores fixos', 6, 48000, 3500, day(-45), 'FC 2026/118', 'pago', day(-15), 12);
  buy(sup2, 'Intercom sem fios (belt pack)', 'Som > Comunicações', 4, 31000, 2500, day(-12), 'F-5521', 'por pagar', day(-3), 0);
  buy(sup1, 'Cabo HDMI 15 m', 'Vídeo > Cabos', 20, 1400, 150, day(-4), 'FC 2026/187', 'pago', null, 0);
  buy(sup2, 'Tripé de coluna reforçado', 'Som > Suportes', 10, 5200, 500, day(-1), 'F-5560', 'por pagar', day(+25), 6);
  /* projetos passados para o Financeiro: pago, faturado e em atraso */
  const mkp = (name, client, s, e, status, pay, ref, paidAt, lines, team) => {
    const id = Number(db.prepare('INSERT INTO projects(name,client,client_id,start,end,status,discount,location,lodging,meals,pay_status,invoice_ref,paid_at) VALUES(?,?,?,?,?,?,0,?,?,?,?,?,?)').run(name, client, cid(client), day(s), day(e), status, 'Cascais', '', '', pay, ref, paidAt ? day(paidAt) : null).lastInsertRowid);
    lines.forEach(([n, q]) => db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty) VALUES(?,?,?,?)').run(id, iid(n), main, q));
    team.forEach(n => { const r = db.prepare('SELECT cost_day_cents c, rate_day_cents r FROM employees WHERE id=?').get(eid(n)); db.prepare('INSERT INTO project_employees(project_id,employee_id,days,rate_cents,cost_cents,role,vehicle) VALUES(?,?,?,?,?,?,?)').run(id, eid(n), e - s + 1, r.r, r.c, '', ''); });
    return id;
  };
  mkp('Feira Gourmet Cascais', 'Atlântico Eventos, Lda', -40, -38, 'Efetuado', 'pago', 'FT 2026/37', -20, [['Coluna ativa 12"', 8], ['Par LED RGBW', 16], ['Microfone sem fios', 4]], ['Miguel Santos', 'Rui Costa']);
  mkp('Jantar de Gala Banco do Tejo', 'Tejo Seguros, S.A.', -75, -75, 'Efetuado', 'faturado', 'FT 2026/22', null, [['Moving head LED', 10], ['Coluna ativa 15"', 6], ['Mesa de mistura digital 32 canais', 1]], ['Ana Pereira', 'Miguel Santos']);
  db.prepare("UPDATE projects SET pay_status='faturado', invoice_ref='FT 2026/41' WHERE id=?").run(proj('Lançamento Produto Marca X'));
  /* portal do cliente: um orçamento aprovado online e outro enviado */
  const tok = () => crypto.randomBytes(18).toString('base64url');
  db.prepare("UPDATE projects SET portal_token=?, approved_at=?, approved_by='Inês Barbosa' WHERE id=?").run(tok(), iso(-1), proj('Gala Anual Seguros Tejo'));
  db.prepare("UPDATE projects SET portal_token=? WHERE id=?").run(tok(), proj('Concerto de Natal Sintra'));
  /* conferência de material do projeto já efetuado (falta devolver 2 pares LED) */
  const lan = proj('Lançamento Produto Marca X'), chk = db.prepare('INSERT OR REPLACE INTO project_checks(project_id,item_id,out_qty,in_qty,out_by,out_at,in_by,in_at) VALUES(?,?,?,?,?,?,?,?)');
  chk.run(lan, iid('Par LED RGBW'), 20, 18, 'Miguel Santos', iso(-13), 'Miguel Santos', iso(-10)); chk.run(lan, iid('Barra LED'), 10, 10, 'Miguel Santos', iso(-13), 'Miguel Santos', iso(-10));
  chk.run(lan, iid('Coluna ativa 12"'), 6, 6, 'Miguel Santos', iso(-13), 'Miguel Santos', iso(-10)); chk.run(lan, iid('Máquina de fumo'), 2, 2, 'Miguel Santos', iso(-13), 'Miguel Santos', iso(-10));
  /* saídas avulsas: empréstimos sem custo e alugueres com valor */
  const ln = db.prepare('INSERT INTO loans(item_id,warehouse_id,unit,qty,returned_qty,client_id,client_name,due_on,notes,out_at,out_by,returned_at,returned_by,price_cents,pay_status,invoice_ref,paid_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  ln.run(iid('Coluna ativa 12"'), main, '', 2, 0, cid('Atlântico Eventos, Lda'), 'Atlântico Eventos, Lda', day(3), 'Empréstimo para ensaio', iso(-2), 'Miguel Santos', null, '', 0, 'por faturar', '', null);
  ln.run(iid('Microfone sem fios'), main, '', 4, 0, null, 'Escola de Dança de Lisboa', day(-2), 'Espetáculo de fim de ano', iso(-6), 'Sara Comercial', null, '', 12000, 'faturado', 'FT 2026/44', null);
  ln.run(iid('Projetor 10 000 lm'), main, '', 1, 0, cid('Tejo Seguros, S.A.'), 'Tejo Seguros, S.A.', day(5), 'Reunião de administração', iso(-1), 'Sara Comercial', null, '', 35000, 'por faturar', '', null);
  ln.run(iid('Controlador DMX'), main, 'unidade 2', 1, 0, null, 'Banda Horizonte (ensaio)', day(1), '', iso(0), 'Miguel Santos', null, '', 0, 'por faturar', '', null);
  ln.run(iid('Moving head LED'), main, '', 4, 4, cid('Hotel Mar & Serra'), 'Hotel Mar & Serra', day(-18), 'Festa de aniversário', iso(-20), 'Sara Comercial', iso(-17), 'Miguel Santos', 28000, 'pago', 'FT 2026/35', day(-15));
  /* colaborador com acesso e credenciais na ficha; ficheiro de artista */
  db.prepare('UPDATE employees SET access_pw=? WHERE id=?').run(DEMO_PW(), eid('Miguel Santos'));
  const aid = db.prepare("SELECT id FROM artists WHERE name='Marta Ventura'").get()?.id;
  if (aid) {
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    const stream = 'BT /F1 18 Tf 30 130 Td (Rider tecnico - Marta Ventura) Tj 0 -28 Td /F1 11 Tf (Exemplo: 2 microfones, 1 monitor, DI para guitarra portuguesa) Tj ET';
    objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    let pdf = '%PDF-1.4\n'; const off = [];
    objs.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xr = pdf.length; pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xr}\n%%EOF`;
    const buf = Buffer.from(pdf, 'latin1');
    db.prepare('INSERT INTO artist_files(artist_id,name,type,size,data,uploader,created_at) VALUES(?,?,?,?,?,?,?)').run(aid, 'Rider técnico.pdf', 'application/pdf', buf.length, buf, 'Administrador Demo', iso(-5));
  }
  set.run('demo_v2', '1');
}
/* Recibos de exemplo nas fichas dos colaboradores (marcador demo_v3). */
function tinyPdf(text) {
  const stream = `BT /F1 16 Tf 30 130 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xr = pdf.length; pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xr}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}
function seedShowcaseExtras3() {
  if (db.prepare("SELECT 1 FROM settings WHERE key='demo_v3'").get()) return;
  const rows = db.prepare("SELECT pe.project_id, pe.employee_id, pe.days, pe.cost_cents, e.name AS en, p.name AS pn FROM project_employees pe JOIN projects p ON p.id=pe.project_id JOIN employees e ON e.id=pe.employee_id WHERE p.status='Efetuado' AND pe.days>0 ORDER BY pe.employee_id, p.id LIMIT 4").all();
  const ins = db.prepare('INSERT INTO payment_receipts(project_id,employee_id,user_id,reporter,days,due_cents,declared_cents,file,file_type,file_name,status,note,decided_by,paid_at,created_at) VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?)');
  rows.forEach((r, i) => {
    const due = r.days * r.cost_cents; if (!(due > 0)) return;
    const paid = i % 2 === 1, diff = i === 2;
    ins.run(r.project_id, r.employee_id, r.en, r.days, due, diff ? due + 2500 : due, tinyPdf(`Recibo ${r.en} - ${r.pn}`), 'application/pdf', `recibo-${i + 1}.pdf`, paid ? 'pago' : 'enviado', '', paid ? 'Administrador Demo' : '', paid ? new Date(Date.now() - 2 * 864e5).toISOString() : null, new Date(Date.now() - (5 - i) * 864e5).toISOString());
  });
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('demo_v3','1')").run();
}
function ensureDemoCompany() {
  let row = master.prepare('SELECT * FROM companies WHERE slug=?').get(DEMO_SLUG);
  if (row) { try { als.run(openCompany(row), () => { if (db.prepare('SELECT 1 FROM employees WHERE name=?').get('Miguel Santos')) { seedShowcaseExtras(); seedShowcaseExtras3(); } }); } catch (e) { console.error('Exemplos da demo falharam:', e.message); } return { row, created: false }; }
  row = createCompany({ name: 'Som & Luz Eventos (demo)', slug: DEMO_SLUG, file: path.join(CO_DIR, DEMO_SLUG + '.db') });
  als.run(openCompany(row), () => { seedAdmin('demo@rentme.pt', 'Administrador Demo', DEMO_PW()); seedShowcase(); seedShowcaseExtras(); seedShowcaseExtras3(); });
  return { row, created: true };
}
if (process.env.DEMO_COMPANY === '1') { const r = ensureDemoCompany(); if (r.created) console.log(`\n>>> Empresa demo criada: demo@rentme.pt  palavra-passe: ${DEMO_PW()}\n`); }

const cookieOf = (req, name) => new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(req.headers.cookie || '')?.[1] || '';
const sessionCookie = (req, name, value, maxAge) => {
  const secure = process.env.COOKIE_SECURE === '1' || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
};
/* Empresa do pedido, a partir do cookie "sid=<idEmpresa>.<token>" */
function tenantOf(req) {
  const m = /^(\d+)\.([a-f0-9]{64})$/.exec(cookieOf(req, 'sid'));
  return m ? companyById(+m[1]) : null;
}
function superFrom(req) {
  const t = cookieOf(req, 'ssid');
  if (!/^[a-f0-9]{64}$/.test(t)) return null;
  return master.prepare('SELECT s.id,s.email FROM super_sessions x JOIN supers s ON s.id=x.super_id WHERE x.token=? AND x.expires>?').get(sha(t), Date.now()) || null;
}
function userFrom(req) {
  const m = /^\d+\.([a-f0-9]{64})$/.exec(cookieOf(req, 'sid'));
  if (!m || !als.getStore()) return null;
  return db.prepare('SELECT u.id,u.email,u.name,u.role,s.imp FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?').get(sha(m[1]), Date.now()) || null;
}
const need = (cond, msg = 'Dados inválidos.') => { if (!cond) throw new HttpError(400, msg); };
const int = (v, min = 0, max = 1e9) => Number.isInteger(v) && v >= min && v <= max;
const str = (v, max = 200) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;


/* ---------- Imagens dos artigos: pesquisa na internet (Openverse e Wikimedia Commons) ---------- */
const IMG_HOSTS = h => h === 'openverse.org' || h.endsWith('.openverse.org') || h === 'wikimedia.org' || h.endsWith('.wikimedia.org');
async function getJson(u) {
  const r = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Rentcase/1.0', Accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function searchImages(q) {
  const out = [];
  try {
    const d = await getJson(`https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&page_size=10&mature=false&category=photograph`);
    for (const r of d.results || []) if (r.thumbnail) out.push({ url: r.thumbnail, title: r.title || q,
      credit: `${r.title || q}${r.creator ? ' — ' + r.creator : ''} (${String(r.license || '').toUpperCase()} ${r.license_version || ''})`.trim() + (r.foreign_landing_url ? ' ' + r.foreign_landing_url : '') });
  } catch { /* tenta o Commons */ }
  if (out.length < 4) {
    try {
      const d = await getJson(`https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrsearch=${encodeURIComponent(q + ' filetype:bitmap')}&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=600`);
      for (const p of Object.values(d.query?.pages || {})) {
        const ii = p.imageinfo?.[0]; if (!ii?.thumburl) continue;
        out.push({ url: ii.thumburl, title: String(p.title || '').replace(/^File:/, ''), credit: `${String(p.title || '').replace(/^File:/, '')} (Wikimedia Commons${ii.extmetadata?.LicenseShortName?.value ? ', ' + ii.extmetadata.LicenseShortName.value : ''}) ${ii.descriptionurl || ''}`.trim() });
      }
    } catch { /* sem mais fontes */ }
  }
  return out.slice(0, 12);
}
async function fetchImage(u) {
  let url;
  for (let hop = 0; hop < 4; hop++) {
    let p; try { p = new URL(u); } catch { throw new HttpError(400, 'Endereço de imagem inválido.'); }
    if (p.protocol !== 'https:' || !IMG_HOSTS(p.hostname)) throw new HttpError(400, 'Origem de imagem não permitida.');
    const r = await fetch(p, { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Rentcase/1.0' } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), p).href; continue; }
    if (!r.ok) throw new HttpError(502, 'Não foi possível descarregar a imagem.');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 2e6) throw new HttpError(413, 'A imagem é demasiado grande.');
    const type = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
    if (!type) throw new HttpError(415, 'Formato de imagem não suportado.');
    return { buf, type };
  }
  throw new HttpError(502, 'Demasiados redirecionamentos.');
}

/* ---------- Etiquetas com QR code ---------- */
const MM = 72 / 25.4;
const itemCode = id => 'ART-' + String(id).padStart(4, '0');
const win = t => String(t ?? '').replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
async function labelsPdf(base, slug, items, { layout, units }) {
  const list = [];
  for (const it of items) {
    const n = units && it.kind !== 'kit' ? Math.max(1, it.qty) : 1;
    for (let u = 1; u <= n; u++) { list.push({ it, u: n > 1 ? u : 0, n }); if (list.length > 600) throw new HttpError(400, 'Demasiadas etiquetas de uma vez (máximo 600). Escolha menos artigos.'); }
  }
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let logoImg = null;
  try { const lg = db.prepare('SELECT data,type FROM company_logo WHERE id=1').get(); if (lg) logoImg = lg.type === 'image/png' ? await doc.embedPng(lg.data) : await doc.embedJpg(lg.data); } catch { logoImg = null; }
  const putLogo = (page, x, y, bw, bh) => { if (!logoImg) return false; const sc = Math.min(bw / logoImg.width, bh / logoImg.height); page.drawImage(logoImg, { x, y, width: logoImg.width * sc, height: logoImg.height * sc }); return true; };
  if (layout === 'caixa') {   // etiqueta de caixa: QR + conteúdo (A6 horizontal, 148 × 105 mm)
    const WW = 148 * MM, HH = 105 * MM, pad = 8 * MM, qs = 62 * MM, company = companyName();
    const fit = (txt, f, size, max) => { let t = win(txt); while (t.length > 1 && f.widthOfTextAtSize(t, size) > max) t = t.slice(0, -2); return t === win(txt) ? t : t.replace(/.$/, '') + '...'; };
    for (const { it, u, n } of list) {
      const page = doc.addPage([WW, HH]), content = it.kind === 'simple' ? [] : contentOf(it.id);
      const M = qr.encode(`${base}/?c=${slug}&i=${it.id}${u ? '&u=' + u : ''}`), nn = M.length, q = 2, mod = qs / (nn + 2 * q), qx = pad, qy = HH - pad - qs;
      page.drawRectangle({ x: qx, y: qy, width: qs, height: qs, color: rgb(1, 1, 1) });
      M.forEach((row, y) => row.forEach((v, x) => { if (v) page.drawRectangle({ x: qx + (x + q) * mod, y: qy + qs - (y + q + 1) * mod, width: mod + 0.05, height: mod + 0.05, color: rgb(0, 0, 0) }); }));
      page.drawText(itemCode(it.id) + (u ? `  ${u}/${n}` : ''), { x: qx, y: qy - 16, size: 13, font: bold, color: rgb(0, 0, 0) });
      if (!putLogo(page, qx, pad, qs, 15 * MM)) page.drawText(fit(company, font, 8, qs), { x: qx, y: pad, size: 8, font, color: rgb(.4, .4, .4) });
      const tx = pad + qs + 8 * MM, tw = WW - tx - pad; let ty = HH - pad - 16;
      const words = win(it.name).split(/\s+/); let line = '', nl = 0;
      for (const w of words.concat([null])) {
        const t = line ? line + ' ' + w : w;
        if (w === null || bold.widthOfTextAtSize(t, 17) > tw) { if (line && nl < 2) { page.drawText(line, { x: tx, y: ty, size: 17, font: bold, color: rgb(0, 0, 0) }); ty -= 20; nl++; } line = w || ''; } else line = t;
      }
      if (it.cat) { page.drawText(fit(it.cat, font, 9, tw), { x: tx, y: ty + 2, size: 9, font, color: rgb(.35, .35, .35) }); ty -= 14; }
      page.drawLine({ start: { x: tx, y: ty }, end: { x: tx + tw, y: ty }, thickness: .6, color: rgb(.6, .6, .6) }); ty -= 16;
      page.drawText(content.length ? 'CONTEUDO' : '', { x: tx, y: ty, size: 9, font: bold, color: rgb(.35, .35, .35) }); ty -= 16;
      const maxRows = Math.floor((ty - pad) / 15);
      content.slice(0, content.length > maxRows ? maxRows - 1 : maxRows).forEach(c => { page.drawText(String(c.qty) + 'x', { x: tx, y: ty, size: 12, font: bold, color: rgb(0, 0, 0) }); page.drawText(fit(c.name, font, 12, tw - 30), { x: tx + 30, y: ty, size: 12, font, color: rgb(0, 0, 0) }); ty -= 15; });
      if (content.length > maxRows) page.drawText(`+ ${content.length - maxRows + 1} artigos (ver na app)`, { x: tx, y: ty, size: 10, font, color: rgb(.35, .35, .35) });
    }
    return Buffer.from(await doc.save());
  }
  const A4 = layout !== 'small';
  const W = A4 ? 63.5 : 62, H = A4 ? 38.1 : 29, cols = A4 ? 3 : 1, rows = A4 ? 7 : 1, ox = A4 ? 7.2 : 0, oy = A4 ? 15.15 : 0, gx = A4 ? 2.5 : 0;
  const per = cols * rows, company = companyName();
  const wrap = (txt, f, size, max, lines) => {
    const words = win(txt).split(/\s+/), out = []; let cur = '';
    for (const w of words) { const t = cur ? cur + ' ' + w : w; if (f.widthOfTextAtSize(t, size) <= max) cur = t; else { if (cur) out.push(cur); cur = w; } }
    if (cur) out.push(cur);
    if (out.length > lines) { out.length = lines; out[lines - 1] = out[lines - 1].replace(/.{0,2}$/, '') + '...'; }
    return out;
  };
  let page;
  list.forEach((lb, idx) => {
    if (idx % per === 0) page = doc.addPage(A4 ? [595.28, 841.89] : [W * MM, H * MM]);
    const k = idx % per, cx = k % cols, cy = Math.floor(k / cols);
    const x0 = (ox + cx * (W + gx)) * MM, yTop = A4 ? 841.89 - (oy + cy * H) * MM : H * MM, y0 = yTop - H * MM;
    const pad = 2.2 * MM, qs = (H - 4.4) * MM;
    const url = `${base}/?c=${slug}&i=${lb.it.id}${lb.u ? '&u=' + lb.u : ''}`;
    const M = qr.encode(url), n = M.length, q = 2, mod = qs / (n + 2 * q);
    page.drawRectangle({ x: x0 + pad, y: y0 + pad, width: qs, height: qs, color: rgb(1, 1, 1) });
    M.forEach((row, y) => row.forEach((v, x) => { if (v) page.drawRectangle({ x: x0 + pad + (x + q) * mod, y: y0 + pad + qs - (y + q + 1) * mod, width: mod + 0.05, height: mod + 0.05, color: rgb(0, 0, 0) }); }));
    const tx = x0 + pad + qs + 2.4 * MM, tw = (W - 4.4) * MM - qs - 2.4 * MM;
    let ty = yTop - pad - 8;
    const nameSize = A4 ? 9 : 9;
    for (const l of wrap(lb.it.name, bold, nameSize, tw, 3)) { page.drawText(l, { x: tx, y: ty, size: nameSize, font: bold, color: rgb(0, 0, 0) }); ty -= nameSize + 1.5; }
    const cat = wrap(lb.it.cat || '', font, 6.5, tw, 1)[0];
    if (cat) { page.drawText(cat, { x: tx, y: ty - 1, size: 6.5, font, color: rgb(.35, .35, .35) }); ty -= 9; }
    const code = itemCode(lb.it.id) + (lb.u ? `  ${lb.u}/${lb.n}` : ''), lh = A4 ? 15 : 11;
    const hasLogo = putLogo(page, tx, y0 + pad, tw, lh);
    page.drawText(code, { x: tx, y: y0 + pad + (hasLogo ? lh + 3 : 9), size: 9.5, font: bold, color: rgb(0, 0, 0) });
    if (!hasLogo) page.drawText(wrap(company, font, 6, tw, 1)[0] || '', { x: tx, y: y0 + pad + 1, size: 6, font, color: rgb(.4, .4, .4) });
    if (A4) page.drawRectangle({ x: x0, y: y0, width: W * MM, height: H * MM, borderColor: rgb(.85, .85, .85), borderWidth: .3 });
  });
  return Buffer.from(await doc.save());
}

async function api(req, res, url) {
  const method = req.method, parts = url.pathname.split('/').filter(Boolean).slice(1); // sem "api"
  if (method !== 'GET') {
    const o = req.headers.origin;
    if (o && new URL(o).host !== req.headers.host) throw new HttpError(403, 'Origem não permitida.');
  }
  const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req, ['/api/company/logo', '/api/expenses'].includes(url.pathname) ? 1.6e6 : url.pathname === '/api/receipts' ? 2.4e6 : url.pathname.startsWith('/api/import/') ? 2e6 : url.pathname === '/api/support' ? 1e6 : /^\/api\/projects\/\d+\/files$/.test(url.pathname) && method === 'POST' ? 12e6 : 100e3);

  /* ----- Público: planos, subscrição e estado do registo ----- */
  if (parts[0] === 'public') {
    if (parts[1] === 'host-company' && method === 'GET') {   // domínio próprio: o login já sabe a empresa
      const h = String(req.headers.host || '').split(':')[0].toLowerCase();
      const r = h && master.prepare("SELECT slug,name FROM companies WHERE domain=? AND domain<>'' AND active=1").get(h);
      return send(res, 200, r ? { slug: r.slug, name: r.name } : {});
    }
    if (parts[1] === 'plans' && method === 'GET') return send(res, 200, { plans: PLANS, payments: !!STRIPE().key, trial_days: +process.env.TRIAL_DAYS || 0 });
    if (parts[1] === 'checkout' && method === 'POST') {
      const ip = req.socket.remoteAddress, now = Date.now(), hits = (signupHits.get(ip) || []).filter(t => now - t < 3600e3);
      if (hits.length >= 10) throw new HttpError(429, 'Demasiadas tentativas. Tente novamente mais tarde.');
      signupHits.set(ip, [...hits, now]);
      const plan = PLANS.find(p => p.id === body.plan); need(plan, 'Escolha um plano.');
      need(['month', 'year'].includes(body.interval), 'Escolha mensal ou anual.');
      need(str(body.company, 100), 'Indique o nome da empresa.'); need(str(body.name, 100), 'Indique o seu nome.');
      need(typeof body.email === 'string' && EMAIL_RE.test(body.email.trim()) && body.email.length <= 200, 'Indique um email válido.');
      need(body.terms === true, 'É necessário aceitar os termos e a política de privacidade.');
      const email = body.email.trim().toLowerCase(), token = crypto.randomBytes(24).toString('base64url');
      const sid = Number(master.prepare('INSERT INTO signups(token,company_name,admin_name,admin_email,plan,interval,created_at) VALUES(?,?,?,?,?,?,?)').run(token, body.company.trim(), body.name.trim(), email, plan.id, body.interval, new Date().toISOString()).lastInsertRowid);
      const origin = (process.env.PUBLIC_URL || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`).replace(/\/+$/, ''), trial = +process.env.TRIAL_DAYS || 0;
      const sess = await stripeCall('/v1/checkout/sessions', {
        mode: 'subscription', locale: 'pt', customer_email: email, client_reference_id: String(sid), allow_promotion_codes: 'true', billing_address_collection: 'required', tax_id_collection: { enabled: 'true' },
        success_url: `${origin}/precos.html?ok=1&s=${token}`, cancel_url: `${origin}/precos.html?cancelado=1`, metadata: { signup: String(sid) },
        subscription_data: { metadata: { signup: String(sid) }, ...(trial ? { trial_period_days: trial } : {}) },
        line_items: [{ quantity: 1, price_data: { currency: 'eur', unit_amount: plan[body.interval], recurring: { interval: body.interval }, product_data: { name: `Rentcase ${plan.name} (${body.interval === 'year' ? 'anual' : 'mensal'})` } } }] });
      return send(res, 200, { url: sess.url });
    }
    if (parts[1] === 'signup' && method === 'GET') {
      const t = url.searchParams.get('token') || '', sg = /^[A-Za-z0-9_-]{20,60}$/.test(t) && master.prepare('SELECT * FROM signups WHERE token=?').get(t);
      if (!sg) throw new HttpError(404, 'Registo não encontrado.');
      if (sg.status !== 'ativa') return send(res, 200, { status: 'pendente' });
      const pw = sg.temp_pw; if (pw) master.prepare("UPDATE signups SET temp_pw='' WHERE id=?").run(sg.id);   // a palavra-passe só é mostrada uma vez
      return send(res, 200, { status: 'ativa', slug: sg.slug, email: sg.admin_email, password: pw, company: sg.company_name });
    }
    throw new HttpError(404, 'Não encontrado.');
  }

  /* ----- Super-administrador: gere as empresas ----- */
  if (parts[0] === 'super') {
    if (parts[1] === 'login' && method === 'POST') {
      const ip = req.socket.remoteAddress;
      if (tooMany(ip)) throw new HttpError(429, 'Demasiadas tentativas. Tente novamente dentro de 15 minutos.');
      const u = str(body.email) && str(body.password, 500) && master.prepare('SELECT * FROM supers WHERE email=?').get(body.email.trim().toLowerCase());
      if (!u || !checkPw(body.password, u.pw)) { attempts.get(ip).push(Date.now()); saudit(String(body.email || '').slice(0, 100), 'login falhado', '', ip); throw new HttpError(401, 'Email ou palavra-passe incorretos.'); }
      saudit(u.email, 'login', '', ip);
      const token = crypto.randomBytes(32).toString('hex');
      master.prepare('DELETE FROM super_sessions WHERE expires<?').run(Date.now());
      master.prepare('INSERT INTO super_sessions(token,super_id,expires) VALUES(?,?,?)').run(sha(token), u.id, Date.now() + 7 * 864e5);
      return send(res, 200, { email: u.email }, { 'Set-Cookie': sessionCookie(req, 'ssid', token, 7 * 86400) });
    }
    const sup = superFrom(req);
    if (!sup) throw new HttpError(401, 'Sessão expirada.');
    if (parts[1] === 'logout' && method === 'POST') {
      master.prepare('DELETE FROM super_sessions WHERE token=?').run(sha(cookieOf(req, 'ssid')));
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'ssid=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (parts[1] === 'me') return send(res, 200, sup);
    if (parts[1] === 'companies' && method === 'GET' && !parts[2]) {
      return send(res, 200, master.prepare('SELECT * FROM companies ORDER BY id').all().map(r => {
        const c = openCompany(r);
        const n = als.run(c, () => ({ users: db.prepare('SELECT COUNT(*) n FROM users').get().n, projects: db.prepare('SELECT COUNT(*) n FROM projects').get().n }));
        const lastLogin = als.run(c, () => { const m = db.prepare('SELECT MAX(expires) m FROM sessions').get().m; return m ? new Date(m - SESSION_DAYS * 864e5).toISOString().slice(0, 10) : ''; });
        const recent = als.run(c, () => db.prepare("SELECT COUNT(*) n FROM projects WHERE start>=date('now','-30 day')").get().n);
        let size = 0; try { size = fs.statSync(r.file).size; } catch { }
        return { id: r.id, slug: r.slug, name: r.name, active: !!r.active, created: r.created, plan: r.plan || '', max_users: r.max_users || 0, sub_status: r.sub_status || '', period_end: r.period_end || '', extra_users: r.extra_users || 0, flags: r.flags || '[]', max_projects: r.max_projects || 0, domain: r.domain || '', last_login: lastLogin, recent_projects: recent, size, month_cents: PLANS.find(p => p.id === r.plan)?.month || 0, ...n };
      }));
    }
    if (parts[1] === 'backups' && method === 'GET') {   // cópias diárias no servidor
      const root = path.join(DATA_DIR, 'backups'); let days = [];
      try { days = fs.readdirSync(root).sort().reverse().map(d => ({ day: d, files: fs.readdirSync(path.join(root, d)).length, size: fs.readdirSync(path.join(root, d)).reduce((a, f) => a + fs.statSync(path.join(root, d, f)).size, 0) })); } catch { }
      return send(res, 200, days);
    }
    if (parts[1] === 'backups' && method === 'POST') { backupAll(true); saudit(sup.email, 'cópia manual'); return send(res, 200, { ok: true }); }
    if (parts[1] === 'companies' && parts[2] && parts[3] === 'backup' && method === 'GET') {
      const row = master.prepare('SELECT * FROM companies WHERE id=?').get(+parts[2]); if (!row) throw new HttpError(404, 'Empresa não encontrada.');
      const tmp = path.join(os.tmpdir(), `bk-${crypto.randomBytes(6).toString('hex')}.db`);
      openCompany(row).db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const buf = fs.readFileSync(tmp); fs.unlinkSync(tmp);
      return send(res, 200, buf, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="backup-${row.slug}-${new Date().toISOString().slice(0, 10)}.db"` });
    }
    if (parts[1] === 'companies' && parts[2] && parts[3] === 'export.zip' && method === 'GET') {
      const row = master.prepare('SELECT * FROM companies WHERE id=?').get(+parts[2]); if (!row) throw new HttpError(404, 'Empresa não encontrada.');
      return send(res, 200, exportAllZip(openCompany(row).db, row.name), { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="dados-${row.slug}-${new Date().toISOString().slice(0, 10)}.zip"` });
    }
    const A = (action, slug = '', detail = '') => saudit(sup.email, action, slug, detail);
    if (parts[1] === 'audit' && method === 'GET') return send(res, 200, master.prepare('SELECT at,who,action,slug,detail FROM super_audit ORDER BY id DESC LIMIT 200').all());
    if (parts[1] === 'health' && method === 'GET') {
      let disk = null; try { const st = fs.statfsSync(DATA_DIR); disk = { free: st.bavail * st.bsize, total: st.blocks * st.bsize }; } catch { }
      let lastBk = null; try { const d = fs.readdirSync(path.join(DATA_DIR, 'backups')).sort().pop(); if (d) lastBk = { day: d, at: fs.statSync(path.join(DATA_DIR, 'backups', d, 'master.db')).mtime.toISOString() }; } catch { }
      let masterSize = 0; try { masterSize = fs.statSync(path.join(DATA_DIR, "master.db")).size; } catch { }
      const mem = process.memoryUsage();
      return send(res, 200, { uptime: Math.round(process.uptime()), node: process.version, rss: mem.rss, heap: mem.heapUsed, disk, master_size: masterSize, last_backup: lastBk, stripe: !!STRIPE().key, mail: (() => { try { return als.run(openCompany(master.prepare('SELECT * FROM companies ORDER BY id LIMIT 1').get()), () => mailConfig().configured); } catch { return false; } })(), errors: ERRLOG });
    }
    if (parts[1] === 'metrics' && method === 'GET') {
      const cos = master.prepare('SELECT * FROM companies').all(), months = [];
      for (let i = 5; i >= 0; i--) { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); months.push(d.toISOString().slice(0, 7)); }
      const proj = Object.fromEntries(months.map(m => [m, 0])), newCo = Object.fromEntries(months.map(m => [m, 0])); let act30 = 0, totalUsers = 0, ptot = 0;
      for (const r of cos) {
        if (newCo[r.created.slice(0, 7)] !== undefined) newCo[r.created.slice(0, 7)]++;
        try { als.run(openCompany(r), () => {
          for (const x of db.prepare("SELECT substr(start,1,7) m, COUNT(*) n FROM projects GROUP BY 1").all()) if (proj[x.m] !== undefined) proj[x.m] += x.n;
          ptot += db.prepare('SELECT COUNT(*) n FROM projects').get().n; totalUsers += db.prepare('SELECT COUNT(*) n FROM users').get().n;
          act30 += db.prepare('SELECT COUNT(DISTINCT user_id) n FROM sessions WHERE expires>=?').get(Date.now() + (SESSION_DAYS - 30) * 864e5).n;
        }); } catch { }
      }
      const st = k => cos.filter(c => c.sub_status === k).length, today = new Date().toISOString().slice(0, 10), in7 = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
      const everSubs = st('active') + st('canceled') + st('past_due');
      const lastSeen = r => als.run(openCompany(r), () => { const m = db.prepare('SELECT MAX(expires) m FROM sessions').get().m; return m ? new Date(m - SESSION_DAYS * 864e5).toISOString().slice(0, 10) : ''; });
      const risk = cos.filter(c => c.active || c.sub_status).map(r => {
        const why = []; if (r.sub_status === 'past_due') why.push('pagamento em atraso'); if (r.sub_status === 'canceled') why.push('subscrição cancelada');
        if (r.sub_status === 'trialing' && r.period_end && r.period_end <= in7) why.push(r.period_end < today ? 'teste terminado' : 'teste termina em ' + r.period_end);
        const l = r.active ? lastSeen(r) : ''; if (r.active && (!l || l < new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10))) why.push('sem acesso há mais de 30 dias');
        return why.length ? { slug: r.slug, name: r.name, why: why.join(' · ') } : null;
      }).filter(Boolean);
      return send(res, 200, { months, projects: months.map(m => proj[m]), new_companies: months.map(m => newCo[m]), active_users_30d: act30, users: totalUsers, projects_total: ptot,
        funnel: { signups: master.prepare('SELECT COUNT(*) n FROM signups').get().n, activated: master.prepare("SELECT COUNT(*) n FROM signups WHERE status='ativa'").get().n, trialing: st('trialing'), paid: st('active'), lost: st('canceled') + st('past_due') },
        conversion_pct: everSubs + st('trialing') ? Math.round(100 * st('active') / (everSubs + st('trialing'))) : null, risk });
    }
    if (parts[1] === 'announcements') {
      if (method === 'GET') return send(res, 200, master.prepare('SELECT * FROM announcements ORDER BY id DESC LIMIT 30').all());
      if (method === 'POST') {
        need(str(body.text, 500), 'Escreva a mensagem (até 500 caracteres).');
        const level = ['info', 'warn'].includes(body.level) ? body.level : 'info', until = /^\d{4}-\d{2}-\d{2}$/.test(body.until || '') ? body.until : '';
        master.prepare('INSERT INTO announcements(text,level,created,until) VALUES(?,?,?,?)').run(body.text.trim(), level, new Date().toISOString().slice(0, 10), until);
        A('aviso na app', '', body.text.trim().slice(0, 100)); return send(res, 201, { ok: true });
      }
      if (method === 'DELETE' && parts[2]) { master.prepare('DELETE FROM announcements WHERE id=?').run(+parts[2]); A('aviso removido', '', parts[2]); return send(res, 200, { ok: true }); }
    }
    if (parts[1] === 'broadcast' && method === 'POST') {   // email em massa aos administradores das empresas ativas
      need(str(body.subject, 150) && str(body.text, 6000), 'Indique o assunto e o texto.');
      const first = master.prepare('SELECT * FROM companies ORDER BY id LIMIT 1').get();
      const cfg = als.run(openCompany(first), () => mailConfig()); need(cfg.configured, 'O envio de email não está configurado no servidor.');
      const to = new Set(); const sel = master.prepare('SELECT * FROM companies WHERE active=1').all().filter(c => !body.plan || c.plan === body.plan);
      for (const r of sel) try { als.run(openCompany(r), () => { for (const u of db.prepare("SELECT email FROM users WHERE role='admin'").all()) if (EMAIL_RE.test(u.email)) to.add(u.email); }); } catch { }
      if (body.dry) return send(res, 200, { recipients: to.size });
      let ok = 0, fail = 0; for (const e of to) { try { await sendText({ ...cfg, fromName: 'Rentcase' }, e, body.subject.trim(), body.text.trim()); ok++; } catch (x) { fail++; console.error('Broadcast:', x.message); } }
      A('email em massa', '', `${body.subject.trim().slice(0, 80)} (${ok} enviados, ${fail} falhas)`); return send(res, 200, { sent: ok, failed: fail });
    }
    if (parts[1] === 'support') {
      if (method === 'GET' && !parts[2]) return send(res, 200, master.prepare('SELECT s.id,s.slug,s.user_name,s.email,s.subject,s.message,s.status,s.reply,s.created,s.replied,s.meta,(s.shot IS NOT NULL) has_shot, c.name company FROM support_requests s LEFT JOIN companies c ON c.slug=s.slug ORDER BY (s.status=\'fechado\'), s.id DESC LIMIT 100').all().map(r => ({ ...r, has_shot: !!r.has_shot })));
      if (method === 'POST' && parts[2] && parts[3] === 'reply') {
        const r = master.prepare('SELECT * FROM support_requests WHERE id=?').get(+parts[2]); if (!r) throw new HttpError(404, 'Pedido não encontrado.');
        need(str(body.reply, 4000), 'Escreva a resposta.');
        master.prepare("UPDATE support_requests SET reply=?, status=?, replied=? WHERE id=?").run(body.reply.trim(), body.close ? 'fechado' : 'respondido', new Date().toISOString(), r.id);
        A('resposta a suporte', r.slug, r.subject.slice(0, 80));
        if (EMAIL_RE.test(r.email)) { try { const first = master.prepare('SELECT * FROM companies ORDER BY id LIMIT 1').get(); const cfg = als.run(openCompany(first), () => mailConfig()); if (cfg.configured) await sendText({ ...cfg, fromName: 'Rentcase' }, r.email, 'Re: ' + r.subject, body.reply.trim()); } catch (e) { console.error('Suporte:', e.message); } }
        return send(res, 200, { ok: true });
      }
      if (method === 'GET' && parts[2] && parts[3] === 'shot') { const r = master.prepare('SELECT shot FROM support_requests WHERE id=?').get(+parts[2]); if (!r?.shot) throw new HttpError(404, 'Sem imagem.'); const b = Buffer.from(r.shot); return send(res, 200, b, { 'Content-Type': b[0] === 0x89 ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' }); }
      if (method === 'POST' && parts[2] && parts[3] === 'close') { master.prepare("UPDATE support_requests SET status='fechado' WHERE id=?").run(+parts[2]); return send(res, 200, { ok: true }); }
    }
    if (parts[1] === 'companies' && method === 'POST' && !parts[2]) {
      need(str(body.name, 100), 'Indique o nome da empresa.');
      need(str(body.admin_email, 200) && EMAIL_RE.test(body.admin_email.trim()), 'Indique um email válido para o administrador.');
      const slug = (body.slug ? String(body.slug) : body.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30));
      need(slugOk(slug), 'Código da empresa inválido (2 a 30 letras minúsculas, números ou hífens).');
      if (master.prepare('SELECT 1 FROM companies WHERE slug=?').get(slug)) throw new HttpError(409, 'Já existe uma empresa com esse código.');
      const pw = crypto.randomBytes(9).toString('base64url');
      const row = createCompany({ name: body.name.trim(), slug, file: path.join(CO_DIR, slug + '.db') });
      const pl = PLANS.find(p => p.id === body.plan); if (pl) master.prepare('UPDATE companies SET plan=?, max_users=? WHERE id=?').run(pl.id, pl.users || 0, row.id);
      const c = openCompany(row);
      als.run(c, () => seedAdmin(body.admin_email.trim().toLowerCase(), str(body.admin_name, 100) ? body.admin_name.trim() : 'Administrador', pw));
      A('empresa criada', slug, row.name);
      return send(res, 201, { id: row.id, slug, name: row.name, plan: pl?.name || '', admin_email: body.admin_email.trim().toLowerCase(), password: pw });
    }
    if (parts[1] === 'demo' && method === 'POST') {   // cria a empresa de demonstração (idempotente)
      const r = ensureDemoCompany();
      return send(res, 200, { slug: r.row.slug, created: r.created, admin_email: 'demo@rentme.pt', password: DEMO_PW() });
    }
    if (parts[1] === 'companies' && parts[2]) {
      const row = master.prepare('SELECT * FROM companies WHERE id=?').get(+parts[2]);
      if (!row) throw new HttpError(404, 'Empresa não encontrada.');
      if (parts[3] === 'impersonate' && method === 'POST') {   // entrar como a empresa (suporte), sessão de 2 h com registo
        if (!row.active) throw new HttpError(400, 'A empresa está suspensa.');
        const c = openCompany(row);
        const u = als.run(c, () => (str(body.email, 200) ? db.prepare("SELECT * FROM users WHERE email=?").get(body.email.trim().toLowerCase()) : db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get()));
        if (!u) throw new HttpError(404, 'Utilizador não encontrado.');
        const token = crypto.randomBytes(32).toString('hex');
        als.run(c, () => db.prepare('INSERT INTO sessions(token,user_id,expires,imp) VALUES(?,?,?,?)').run(sha(token), u.id, Date.now() + 2 * 36e5, sup.email));
        A('entrou como empresa', row.slug, u.email);
        return send(res, 200, { ok: true, slug: row.slug, email: u.email }, { 'Set-Cookie': [sessionCookie(req, 'sid', `${c.id}.${token}`, 7200), `imp=${encodeURIComponent(row.name)}; Path=/; SameSite=Lax; Max-Age=7200`] });
      }
      if (parts[3] === 'flags' && method === 'PUT') {   // módulos desativados, limite de projetos e domínio próprio
        const ok = ['financeiro', 'artistas', 'compras', 'parceiros', 'importacao', 'faturacao', 'api', 'despesas'];
        const off = Array.isArray(body.off) ? body.off.filter(k => ok.includes(k)) : [];
        const mp = Number.isInteger(body.max_projects) && body.max_projects >= 0 && body.max_projects <= 1e6 ? body.max_projects : 0;
        const dom = String(body.domain || '').trim().toLowerCase();
        need(!dom || /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(dom), 'Domínio inválido.');
        if (dom && master.prepare('SELECT 1 FROM companies WHERE domain=? AND id<>?').get(dom, row.id)) throw new HttpError(409, 'Esse domínio já está atribuído a outra empresa.');
        master.prepare('UPDATE companies SET flags=?, max_projects=?, domain=? WHERE id=?').run(JSON.stringify(off), mp, dom, row.id);
        A('controlo da empresa', row.slug, `desativados: ${off.join(',') || '—'}; projetos: ${mp || '∞'}; domínio: ${dom || '—'}`); return send(res, 200, { ok: true });
      }
      if (parts[3] === 'trial' && method === 'POST') {   // prolonga o período de teste
        need(Number.isInteger(body.days) && body.days >= 1 && body.days <= 365, 'Indique entre 1 e 365 dias.');
        const today = new Date().toISOString().slice(0, 10), base = row.period_end && row.period_end > today ? row.period_end : today;
        const end = new Date(Date.parse(base) + body.days * 864e5).toISOString().slice(0, 10);
        if (row.stripe_sub && STRIPE().key) await stripeCall(`/v1/subscriptions/${row.stripe_sub}`, { trial_end: Math.floor(Date.parse(end) / 1000), proration_behavior: 'none' });
        master.prepare("UPDATE companies SET period_end=?, sub_status=CASE WHEN sub_status IN ('','canceled','past_due') THEN 'trialing' ELSE sub_status END, active=1 WHERE id=?").run(end, row.id);
        A('teste prolongado', row.slug, `+${body.days} dias, até ${end}`); return send(res, 200, { ok: true, period_end: end });
      }
      if (parts[3] === 'invoices' && method === 'GET') {
        if (!row.stripe_customer || !STRIPE().key) return send(res, 200, []);
        const r = await stripeCall('/v1/invoices', { customer: row.stripe_customer, limit: 12 }, 'GET');
        return send(res, 200, (r.data || []).map(i => ({ number: i.number || i.id, date: i.created ? new Date(i.created * 1000).toISOString().slice(0, 10) : '', status: i.status, amount_cents: i.amount_due ?? i.total ?? 0, paid: !!i.paid, url: i.hosted_invoice_url || '' })));
      }
      if (parts[3] === 'restore' && method === 'POST') {   // repõe a empresa a partir de uma cópia diária
        need(typeof body.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.day), 'Dia inválido.');
        need(body.confirm === row.slug, 'Escreva o código da empresa para confirmar.');
        const src = path.join(DATA_DIR, 'backups', body.day, row.slug + '.db'); if (!fs.existsSync(src)) throw new HttpError(404, 'Não há cópia dessa empresa nesse dia.');
        const keep = path.join(DATA_DIR, 'backups', `antes-restauro-${row.slug}-${Date.now()}.db`);
        openCompany(row).db.exec(`VACUUM INTO '${keep.replace(/'/g, "''")}'`);
        const o = opened.get(row.id); try { o?.db.close(); } catch { } opened.delete(row.id);
        for (const x of ['-wal', '-shm']) fs.rmSync(row.file + x, { force: true });
        fs.copyFileSync(src, row.file); openCompany(row);
        A('restauro', row.slug, `cópia de ${body.day}`); return send(res, 200, { ok: true });
      }
      if (parts[3] === 'delete' && method === 'POST') {   // RGPD: apagar todos os dados da empresa (fica 30 dias em quarentena)
        need(body.confirm === row.slug, 'Escreva o código da empresa para confirmar.');
        const o = opened.get(row.id); try { o?.db.close(); } catch { } opened.delete(row.id);
        const qd = path.join(DATA_DIR, 'deleted'); fs.mkdirSync(qd, { recursive: true });
        for (const x of ['', '-wal', '-shm']) try { fs.renameSync(row.file + x, path.join(qd, `${row.slug}-${new Date().toISOString().slice(0, 10)}.db${x}`)); } catch { }
        master.prepare('DELETE FROM partner_links WHERE slug_a=? OR slug_b=?').run(row.slug, row.slug);
        master.prepare('DELETE FROM companies WHERE id=?').run(row.id);
        A('empresa apagada', row.slug, row.name); return send(res, 200, { ok: true });
      }
      if (parts[3] === 'active' && method === 'PUT') {
        master.prepare('UPDATE companies SET active=? WHERE id=?').run(body.active ? 1 : 0, row.id); A(body.active ? 'empresa reativada' : 'empresa suspensa', row.slug);
        if (!body.active) opened.delete(row.id);
        return send(res, 200, { ok: true });
      }
      if (parts[3] === 'max-users' && method === 'PUT') {   // limite de utilizadores à medida (0 = sem limite)
        need(Number.isInteger(body.max_users) && body.max_users >= 0 && body.max_users <= 100000, 'Indique um número inteiro (0 = sem limite).');
        master.prepare('UPDATE companies SET max_users=? WHERE id=?').run(body.max_users, row.id); A('limite de utilizadores', row.slug, body.max_users);
        return send(res, 200, { ok: true });
      }
      if (parts[3] === 'plan' && method === 'PUT') {   // muda o plano (ou tira o plano: sem limites)
        const pl = PLANS.find(p => p.id === body.plan); need(pl || body.plan === '', 'Plano inválido.');
        master.prepare('UPDATE companies SET plan=?, max_users=? WHERE id=?').run(pl ? pl.id : '', pl ? (pl.users || 0) + (pl.id === 'profissional' ? row.extra_users || 0 : 0) : 0, row.id);
        A('plano alterado', row.slug, body.plan || 'sem plano'); return send(res, 200, { ok: true });
      }
      if (parts[3] === 'rename' && method === 'PUT') {
        need(str(body.name, 100), 'Indique o nome.');
        master.prepare('UPDATE companies SET name=? WHERE id=?').run(body.name.trim(), row.id); A('empresa renomeada', row.slug, body.name.trim());
        return send(res, 200, { ok: true });
      }
      if (parts[3] === 'reset-admin' && method === 'POST') {   // gera nova palavra-passe para um administrador da empresa
        need(str(body.email, 200), 'Indique o email do administrador.');
        const pw = crypto.randomBytes(9).toString('base64url');
        const done = als.run(openCompany(row), () => db.prepare("UPDATE users SET pw=? WHERE email=? AND role='admin'").run(hashPw(pw), body.email.trim().toLowerCase()).changes);
        if (!done) throw new HttpError(404, 'Administrador não encontrado nessa empresa.');
        A('nova palavra-passe de administrador', row.slug, body.email.trim()); return send(res, 200, { password: pw });
      }
    }
    throw new HttpError(404, 'Não encontrado.');
  }

  /* ----- Entrada numa empresa ----- */
  if (parts[0] === 'login' && method === 'POST') {
    const ip = req.socket.remoteAddress;
    if (tooMany(ip)) throw new HttpError(429, 'Demasiadas tentativas. Tente novamente dentro de 15 minutos.');
    const bad = () => { attempts.get(ip).push(Date.now()); return new HttpError(401, 'Email ou palavra-passe incorretos.'); };
    if (!(str(body.email) && str(body.password, 500))) throw bad();
    const email = body.email.trim().toLowerCase();
    const code = typeof body.company === 'string' ? body.company.trim().toLowerCase() : '';
    const rows = code ? master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').all(code) : master.prepare('SELECT * FROM companies WHERE active=1 ORDER BY id').all();
    const hits = [];
    for (const r of rows) {
      const c = openCompany(r);
      const u = als.run(c, () => db.prepare('SELECT * FROM users WHERE email=?').get(email));
      if (u && checkPw(body.password, u.pw)) hits.push({ c, u });
    }
    if (!hits.length) throw bad();
    if (hits.length > 1) throw new HttpError(409, 'Este email existe em mais do que uma empresa. Indique o código da empresa.', { need_company: true });
    const { c, u } = hits[0];
    const token = crypto.randomBytes(32).toString('hex');
    als.run(c, () => {
      db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
      db.prepare('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)').run(sha(token), u.id, Date.now() + SESSION_DAYS * 864e5);
    });
    return send(res, 200, { id: u.id, email: u.email, name: u.name, role: u.role, company: c.name, slug: c.slug },
      { 'Set-Cookie': sessionCookie(req, 'sid', `${c.id}.${token}`, SESSION_DAYS * 86400) });
  }
  const me = userFrom(req);
  if (!me) throw new HttpError(401, 'Sessão expirada.');
  const admin = () => { if (me.role !== 'admin') throw new HttpError(403, 'Apenas administradores.'); };
  /* Módulos por plano: Essencial = inventário e projetos; Profissional = + despesas e recibos; Empresa (ou sem plano) = tudo. */
  {
    const plan = master.prepare('SELECT plan FROM companies WHERE slug=?').get(als.getStore().slug)?.plan;
    const base = ['loans', 'partners', 'purchases', 'purchase-files', 'bonuses', 'payroll', 'forecast', 'finance', 'artists', 'artist-files', 'absences', 'moloni', 'invoicing', 'webhooks', 'apikey', 'ical', 'import'];
    const closed = plan === 'essencial' ? [...base, 'receipts', 'expenses', 'transfers'] : plan === 'profissional' ? base : [];
    const FLAGS = { financeiro: ['finance', 'forecast', 'payroll', 'bonuses'], artistas: ['artists', 'artist-files'], compras: ['purchases', 'purchase-files'], parceiros: ['partners'], importacao: ['import'], faturacao: ['moloni', 'invoicing'], api: ['apikey', 'webhooks'], despesas: ['expenses', 'receipts'] };
    let off = []; try { off = JSON.parse(master.prepare('SELECT flags FROM companies WHERE slug=?').get(als.getStore().slug)?.flags || '[]'); } catch { }
    for (const k of off) if ((FLAGS[k] || []).includes(parts[0])) throw new HttpError(403, 'Este módulo está desativado para a sua empresa. Fale com o suporte.');
    if (me.imp && parts[0] === 'password') throw new HttpError(403, 'Não é possível alterar a palavra-passe numa sessão de suporte.');
    if (closed.includes(parts[0]) || (closed.length && ['projects', 'clients'].includes(parts[0]) && ['portal', 'portal-send', 'invoicing', 'moloni'].includes(parts[2])))
      throw new HttpError(403, `Este módulo não está incluído no plano ${plan === 'essencial' ? 'Essencial' : 'Profissional'}.`);
  }
  if (method !== 'GET' && parts[0] !== 'logout') {   // registo de alterações: quem fez o quê (sem conteúdo dos pedidos)
    const co = als.getStore(), who = { n: me.name + (me.imp ? ' [superutilizador]' : ''), r: me.role }, pth = '/' + parts.join('/');
    res.on('finish', () => { if (res.statusCode < 400) als.run(co, () => { try {
      db.prepare('INSERT INTO audit(at,user_name,role,method,path,status) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(), who.n, who.r, method, pth, res.statusCode);
      db.prepare('DELETE FROM audit WHERE id<=(SELECT MAX(id)-5000 FROM audit)').run();
    } catch {} }); });
  }
  if (parts[0] === 'import' && parts[1] && method === 'POST') {   // importação em lote a partir de CSV (linhas já lidas no browser)
    admin();
    need(Array.isArray(body.rows) && body.rows.length > 0 && body.rows.length <= 2000, 'O ficheiro tem de ter entre 1 e 2000 linhas.');
    const S_ = (r, k, n = 200) => String(r[k] ?? '').trim().slice(0, n), num = v => { const x = parseFloat(String(v ?? '').replace(/[€\s]/g, '').replace(',', '.')); return Number.isFinite(x) && x >= 0 ? Math.round(x * 100) : 0; };
    let created = 0, updated = 0; const skipped = [], kind = parts[1], upd = body.update === true, dry = body.dry === true;
    class DryRun extends Error { }
    const ne = v => v === '' ? null : v;
    need(['clientes', 'fornecedores', 'inventario', 'colaboradores'].includes(kind), 'Tipo de importação inválido.');
    try { mutate(0, () => {
      body.rows.forEach((r, n) => {
        const name = S_(r, 'nome', 120); const line = n + 2;
        if (!name) { skipped.push(`Linha ${line}: sem nome.`); return; }
        if (kind === 'clientes') {
          const ex = db.prepare('SELECT id FROM clients WHERE name=? COLLATE NOCASE').get(name);
          const email = S_(r, 'email'); if (email && !EMAIL_RE.test(email)) { skipped.push(`Linha ${line}: email inválido.`); return; }
          if (ex) { if (!upd) { skipped.push(`Linha ${line}: "${name}" já existe.`); return; } db.prepare('UPDATE clients SET vat=COALESCE(?,vat), address=COALESCE(?,address), contact=COALESCE(?,contact), email=COALESCE(?,email), phone=COALESCE(?,phone), notes=COALESCE(?,notes) WHERE id=?').run(ne(S_(r, 'nif', 30)), ne(S_(r, 'morada', 300)), ne(S_(r, 'contacto')), ne(email), ne(S_(r, 'telefone', 40)), ne(S_(r, 'notas', 1000)), ex.id); updated++; return; }
          db.prepare('INSERT INTO clients(name,vat,address,contact,email,phone,notes) VALUES(?,?,?,?,?,?,?)').run(name, S_(r, 'nif', 30), S_(r, 'morada', 300), S_(r, 'contacto'), email, S_(r, 'telefone', 40), S_(r, 'notas', 1000));
        } else if (kind === 'colaboradores') {
          const ex = db.prepare('SELECT id FROM employees WHERE name=? COLLATE NOCASE').get(name);
          const email = S_(r, 'email'); if (email && !EMAIL_RE.test(email)) { skipped.push(`Linha ${line}: email inválido.`); return; }
          if (ex) { if (!upd) { skipped.push(`Linha ${line}: "${name}" já existe.`); return; } db.prepare('UPDATE employees SET role=COALESCE(?,role), phone=COALESCE(?,phone), email=COALESCE(?,email), cost_day_cents=CASE WHEN ?>0 THEN ? ELSE cost_day_cents END, rate_day_cents=CASE WHEN ?>0 THEN ? ELSE rate_day_cents END WHERE id=?').run(ne(S_(r, 'funcao')), ne(S_(r, 'telefone', 40)), ne(email), num(r.custo), num(r.custo), num(r.preco), num(r.preco), ex.id); updated++; return; }
          let cat = null; const cn = S_(r, 'categoria', 60);
          if (cn) { const f = db.prepare('SELECT id FROM employee_categories WHERE name=? COLLATE NOCASE').get(cn); cat = f ? f.id : Number(db.prepare('INSERT INTO employee_categories(name) VALUES(?)').run(cn).lastInsertRowid); }
          const cc = db.prepare('SELECT cost_day_cents, rate_day_cents FROM employee_categories WHERE id=?').get(cat ?? -1);
          db.prepare('INSERT INTO employees(name,role,phone,email,cost_day_cents,rate_day_cents,category_id) VALUES(?,?,?,?,?,?,?)').run(name, S_(r, 'funcao'), S_(r, 'telefone', 40), email, num(r.custo) || cc?.cost_day_cents || 0, num(r.preco) || cc?.rate_day_cents || 0, cat);
        } else if (kind === 'fornecedores') {
          const ex = db.prepare('SELECT id FROM warehouses WHERE name=? COLLATE NOCASE AND external=1').get(name);
          if (ex) { if (!upd) { skipped.push(`Linha ${line}: "${name}" já existe.`); return; } db.prepare('UPDATE warehouses SET contact=COALESCE(?,contact), email=COALESCE(?,email), phone=COALESCE(?,phone), address=COALESCE(?,address), vat=COALESCE(?,vat), notes=COALESCE(?,notes) WHERE id=?').run(ne(S_(r, 'contacto')), ne(S_(r, 'email')), ne(S_(r, 'telefone', 40)), ne(S_(r, 'morada', 500)), ne(S_(r, 'nif', 30)), ne(S_(r, 'notas', 1000)), ex.id); updated++; return; }
          if (db.prepare('SELECT 1 FROM warehouses WHERE name=? COLLATE NOCASE').get(name)) { skipped.push(`Linha ${line}: "${name}" já existe (armazém próprio).`); return; }
          const id = Number(db.prepare('INSERT INTO warehouses(name,external,contact,email,phone,address) VALUES(?,1,?,?,?,?)').run(name, S_(r, 'contacto'), S_(r, 'email'), S_(r, 'telefone', 40), S_(r, 'morada', 500)).lastInsertRowid);
          db.prepare('UPDATE warehouses SET vat=?, notes=? WHERE id=?').run(S_(r, 'nif', 30), S_(r, 'notas', 1000), id);
        } else {
          const ex = db.prepare('SELECT id FROM items WHERE name=? COLLATE NOCASE').get(name);
          if (ex) { if (!upd) { skipped.push(`Linha ${line}: "${name}" já existe.`); return; } db.prepare('UPDATE items SET price_cents=CASE WHEN ?>0 THEN ? ELSE price_cents END, cost_cents=CASE WHEN ?>0 THEN ? ELSE cost_cents END WHERE id=?').run(num(r.preco), num(r.preco), num(r.custo), num(r.custo), ex.id); updated++; return; }
          const levels = S_(r, 'categoria', 200).split('>').map(x => x.trim()).filter(Boolean); if (!levels.length) levels.push('Importado');
          if (levels.length > MAX_DEPTH) { skipped.push(`Linha ${line}: categoria com demasiados níveis.`); return; }
          let parent = null;
          for (const lv of levels) { const f = db.prepare('SELECT id FROM categories WHERE name=? COLLATE NOCASE AND parent_id IS ?').get(lv.slice(0, 60), parent); parent = f ? f.id : Number(db.prepare('INSERT INTO categories(name,parent_id) VALUES(?,?)').run(lv.slice(0, 60), parent).lastInsertRowid); }
          const qty = Math.max(0, Math.min(10000000, parseInt(S_(r, 'quantidade', 10), 10) || 0)), wid = internalIds()[0];
          const id = Number(db.prepare("INSERT INTO items(name,cat,category_id,qty,price_cents,kind,cost_cents,day_rule,day_extra) VALUES(?,?,?,?,?,'simple',?,'',1)").run(name, '', parent, qty, num(r.preco), num(r.custo)).lastInsertRowid);
          if (qty > 0) db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,?)').run(id, wid, qty);
        }
        created++;
      });
      if (dry) throw new DryRun();
    }); } catch (e) { if (!(e instanceof DryRun)) throw e; }
    return send(res, 200, { dry, created, updated, skipped: skipped.slice(0, 50), skipped_total: skipped.length });
  }
  if (parts[0] === 'loans') {   // empréstimos de material sem projeto (cliente + material, normalmente a partir do QR)
    const today = new Date().toISOString().slice(0, 10), id = +parts[1];
    const rows = all => db.prepare(`SELECT l.*, i.name AS item_name, i.kind FROM loans l JOIN items i ON i.id=l.item_id ${all ? '' : 'WHERE l.returned_qty<l.qty'} ORDER BY (l.returned_qty>=l.qty), l.out_at DESC LIMIT 500`).all().map(r => ({ ...r }));
    const hide = me.role === 'funcionario' ? r => ({ ...r, price_cents: 0, pay_status: '', invoice_ref: '', paid_at: null }) : r => r;
    if (method === 'GET') return send(res, 200, { loans: rows(url.searchParams.get('all') === '1').map(hide), clients: db.prepare('SELECT id, name FROM clients ORDER BY name').all().map(r => ({ ...r })) });
    if (method === 'POST' && !parts[1]) {
      const it = db.prepare('SELECT * FROM items WHERE id=?').get(body.item_id);
      need(it && it.kind !== 'kit', 'Escolha o material (artigos simples ou caixas).');
      const unit = typeof body.unit === 'string' ? body.unit.trim().slice(0, 40) : '';
      need(int(body.qty, 1, 100000), 'Indique a quantidade.');
      let cname = typeof body.client_name === 'string' ? body.client_name.trim().slice(0, 120) : '', cid = null;
      if (body.client_id) { const c = db.prepare('SELECT id, name FROM clients WHERE id=?').get(body.client_id); need(c, 'Cliente inválido.'); cid = c.id; cname = c.name; }
      need(cname, 'Indique com que cliente fica o material.');
      need(!body.due_on || (isDate(body.due_on) && body.due_on >= today), 'Data de devolução inválida.');
      const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 300) : '';
      const price = me.role === 'funcionario' ? 0 : (body.price_cents ?? 0); need(int(price, 0, 100000000), 'Valor inválido.');
      const wid = internalIds().find(w => usableIn(it, w) > 0) ?? internalIds()[0];
      if (unit) need(!db.prepare("SELECT 1 FROM loans WHERE item_id=? AND unit=? AND returned_qty<qty").get(it.id, unit), `A ${unit} deste artigo já está emprestada.`);
      const free = usableIn(it, wid) - usedByOthers(it.id, wid, { id: 0, start: today, end: body.due_on || today });
      need(body.qty <= free, `Só há ${Math.max(free, 0)} unidades livres.`);
      const r = db.prepare('INSERT INTO loans(item_id,warehouse_id,unit,qty,client_id,client_name,due_on,notes,out_at,out_by,price_cents) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(it.id, wid, unit, body.qty, cid, cname, body.due_on || null, notes, new Date().toISOString(), me.name, price);
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const ln = db.prepare('SELECT * FROM loans WHERE id=?').get(id);
    if (!ln) throw new HttpError(404, 'Empréstimo não encontrado.');
    if (method === 'PUT') {   // devolução (total ou parcial)
      const n = body.return_qty ?? (ln.qty - ln.returned_qty);
      need(int(n, 1, ln.qty - ln.returned_qty), 'Quantidade a devolver inválida.');
      const done = ln.returned_qty + n >= ln.qty;
      db.prepare('UPDATE loans SET returned_qty=returned_qty+?, returned_at=?, returned_by=? WHERE id=?').run(n, done ? new Date().toISOString() : null, me.name, id);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') { admin(); db.prepare('DELETE FROM loans WHERE id=?').run(id); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'alerts') {   // alertas por utilizador; "dispensar" esconde-o até o texto mudar (ex.: o número de itens)
    if (me.role === 'funcionario') throw new HttpError(403, 'Sem acesso.');
    db.exec('CREATE TABLE IF NOT EXISTS alert_dismissals(user_id INTEGER NOT NULL, key TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(user_id, key))');
    const keyOf = a => sha((a.view || '') + '|' + (a.pid || '') + '|' + a.text).slice(0, 24);
    if (method === 'GET') {
      db.prepare('DELETE FROM alert_dismissals WHERE created_at<?').run(new Date(Date.now() - 90 * 864e5).toISOString());
      const gone = new Set(db.prepare('SELECT key FROM alert_dismissals WHERE user_id=?').all(me.id).map(r => r.key));
      return send(res, 200, alertsOf(me.role).map(a => ({ ...a, key: keyOf(a) })).filter(a => !gone.has(a.key)));
    }
    if (method === 'POST' && parts[1] === 'dismiss') {
      const keys = Array.isArray(body.keys) ? body.keys : [body.key];
      need(keys.length && keys.length <= 200 && keys.every(k => typeof k === 'string' && /^[0-9a-f]{24}$/.test(k)), 'Alerta inválido.');
      for (const k of keys) db.prepare('INSERT OR IGNORE INTO alert_dismissals(user_id,key,created_at) VALUES(?,?,?)').run(me.id, k, new Date().toISOString());
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') { db.prepare('DELETE FROM alert_dismissals WHERE user_id=?').run(me.id); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'ical' && method === 'POST') {   // cria/renova (ou revoga) a ligação do calendário
    admin();
    const tok = body.enable === false ? '' : crypto.randomBytes(18).toString('base64url');
    db.prepare("INSERT INTO settings(key,value) VALUES('ical_token',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(tok);
    return send(res, 200, { token: tok });
  }
  if (parts[0] === 'ical' && method === 'GET') { admin(); return send(res, 200, { token: db.prepare("SELECT value FROM settings WHERE key='ical_token'").get()?.value || '' }); }
  if (parts[0] === 'purchase-files' && parts[1] && method === 'GET') {
    admin();
    const f = db.prepare('SELECT file_name AS name, file_data AS data FROM purchases WHERE id=? AND file_data IS NOT NULL').get(+parts[1]);
    if (!f) throw new HttpError(404, 'Ficheiro não encontrado.');
    return sendFile(res, f);
  }
  if (parts[0] === 'audit' && method === 'GET') { admin(); return send(res, 200, db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 300').all()); }
  if (parts[0] === 'export-all.zip' && method === 'GET') {   // exportação completa dos dados (portabilidade)
    admin();
    return send(res, 200, exportAllZip(db, companyName()), { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="dados-${als.getStore().slug}-${new Date().toISOString().slice(0, 10)}.zip"`, 'Cache-Control': 'no-store' });
  }
  if (parts[0] === 'backup' && method === 'GET') {   // descarrega uma cópia consistente da base de dados da empresa
    admin();
    const tmp = path.join(os.tmpdir(), `bk-${crypto.randomBytes(6).toString('hex')}.db`);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const buf = fs.readFileSync(tmp); fs.unlinkSync(tmp);
    return send(res, 200, buf, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="backup-${als.getStore().slug}-${new Date().toISOString().slice(0, 10)}.db"` });
  }

  if (parts[0] === 'logout' && method === 'POST') {
    const m = /^\d+\.([a-f0-9]{64})$/.exec(cookieOf(req, 'sid'));
    if (m) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(m[1]));
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0' });
  }
  if (parts[0] === 'password' && method === 'POST') {   // o utilizador muda a sua própria palavra-passe
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(me.id);
    if (!checkPw(String(body.current ?? ''), u.pw)) throw new HttpError(403, 'A palavra-passe atual está errada.');
    need(typeof body.password === 'string' && body.password.length >= 8 && body.password.length <= 200, 'A nova palavra-passe tem de ter pelo menos 8 caracteres.');
    need(body.password !== body.current, 'Escolha uma palavra-passe diferente da atual.');
    const keep = /^\d+\.([a-f0-9]{64})$/.exec(cookieOf(req, 'sid'))?.[1];
    db.prepare('UPDATE users SET pw=? WHERE id=?').run(hashPw(body.password), me.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(me.id, keep ? sha(keep) : '');   // termina as outras sessões
    if (u.employee_id) db.prepare("UPDATE employees SET access_pw='' WHERE id=?").run(u.employee_id);   // a palavra-passe impressa deixa de valer
    return send(res, 200, { ok: true });
  }
  if (parts[0] === 'announcements' && method === 'GET') {
    const today = new Date().toISOString().slice(0, 10);
    return send(res, 200, master.prepare("SELECT id,text,level FROM announcements WHERE active=1 AND (until='' OR until>=?) ORDER BY id DESC LIMIT 5").all(today));
  }
  if (parts[0] === 'support') {
    const slug = als.getStore().slug;
    if (method === 'GET') return send(res, 200, master.prepare('SELECT id,subject,message,status,reply,created,replied FROM support_requests WHERE slug=? ORDER BY id DESC LIMIT 30').all(slug));
    if (method === 'POST') {
      need(str(body.subject, 120) && str(body.message, 4000), 'Indique o assunto e a mensagem.');
      if (master.prepare("SELECT COUNT(*) n FROM support_requests WHERE slug=? AND created>=?").get(slug, new Date(Date.now() - 864e5).toISOString()).n >= 10) throw new HttpError(429, 'Demasiados pedidos hoje.');
      let meta = ''; try { if (body.meta && typeof body.meta === 'object') meta = JSON.stringify(body.meta).slice(0, 3000); } catch { }
      let shot = null; if (typeof body.shot === 'string') { const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(body.shot); need(m, 'Imagem inválida.'); shot = Buffer.from(m[2], 'base64'); need(shot.length <= 700e3, 'A imagem é demasiado grande.'); }
      const r = master.prepare('INSERT INTO support_requests(slug,user_name,email,subject,message,created,meta,shot) VALUES(?,?,?,?,?,?,?,?)').run(slug, me.name, me.email, body.subject.trim(), body.message.trim(), new Date().toISOString(), meta, shot);
      const to = process.env.SUPPORT_EMAIL || '';
      if (to && EMAIL_RE.test(to)) { const cfg = mailConfig(); if (cfg.configured) sendText({ ...cfg, fromName: 'Rentcase' }, to, `Pedido de suporte: ${body.subject.trim()} (${slug})`, `${me.name} <${me.email}> · ${companyName()}\n\n${body.message.trim()}`).catch(e => console.error('Suporte:', e.message)); }
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
  }
  if (parts[0] === 'me') return send(res, 200, { ...me, imp: !!me.imp, company: companyName(), slug: als.getStore().slug, plan: master.prepare('SELECT plan FROM companies WHERE slug=?').get(als.getStore().slug)?.plan || '' });

  /* O perfil "funcionario" só vê material (sem preços) e trabalha com avarias. */
  if (me.role === 'funcionario') {
    const ok = (parts[0] === 'items' && method === 'GET' && (!parts[1] || parts[2] === 'image')) || (parts[0] === 'faults' && !(method === 'PUT' || method === 'DELETE'))
      || (['categories', 'warehouses'].includes(parts[0]) && method === 'GET' && !parts[1])
      || (['my-projects', 'my-work', 'files', 'my-agenda'].includes(parts[0]) && method === 'GET') || parts[0] === 'my-ical' || parts[0] === 'my-availability' || parts[0] === 'push' || (parts[0] === 'support' && method === 'POST') || (parts[0] === 'my-projects' && parts[2] === 'ack' && method === 'POST') || (parts[0] === 'checks' && ['GET', 'POST'].includes(method)) || (parts[0] === 'loans' && method !== 'DELETE') || (parts[0] === 'password' && method === 'POST') || (['expenses', 'receipts'].includes(parts[0]) && method !== 'PUT');
    if (!ok) throw new HttpError(403, 'O seu perfil não tem acesso a esta área.');
  }
  const staff = () => { if (me.role === 'funcionario') throw new HttpError(403, 'Apenas administradores e comerciais.'); };


  if (parts[0] === 'company') {
    const sel = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
    if (parts[1] === 'logo') {
      if (method === 'GET') {
        const r = db.prepare('SELECT data,type FROM company_logo WHERE id=1').get();
        if (!r) throw new HttpError(404, 'Sem logótipo.');
        return send(res, 200, Buffer.from(r.data), { 'Content-Type': r.type, 'Cache-Control': 'no-cache' });
      }
      admin();
      if (method === 'POST') {
        const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(body.data || '');
        need(m, 'Use uma imagem PNG ou JPG.');
        const buf = Buffer.from(m[2], 'base64');
        need(buf.length > 100 && buf.length <= 1.2e6, 'A imagem é demasiado grande (máximo 1 MB).');
        const okPng = buf[0] === 0x89 && buf[1] === 0x50, okJpg = buf[0] === 0xff && buf[1] === 0xd8;
        need((m[1] === 'image/png' && okPng) || (m[1] === 'image/jpeg' && okJpg), 'Ficheiro de imagem inválido.');
        db.prepare('INSERT INTO company_logo(id,data,type) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, type=excluded.type').run(buf, m[1]);
        return send(res, 200, { ok: true });
      }
      if (method === 'DELETE') { db.prepare('DELETE FROM company_logo').run(); return send(res, 200, { ok: true }); }
    }
    if (method === 'GET') return send(res, 200, { name: companyName(), ...coInfo(), contract_default: CONTRACT_DEFAULT, has_logo: !!db.prepare('SELECT 1 FROM company_logo').get() });
    admin();
    if (method === 'PUT') {
      need(str(body.name, 100), 'Indique o nome da empresa.');
      const f = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      if (body.email) need(EMAIL_RE.test(f(body.email, 200)), 'Email da empresa inválido.');
      master.prepare('UPDATE companies SET name=? WHERE id=?').run(body.name.trim(), als.getStore().id);
      als.getStore().name = body.name.trim();
      const up = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      up.run('co_address', f(body.address, 200)); up.run('co_vat', f(body.vat, 30)); up.run('co_phone', f(body.phone, 40)); up.run('co_email', f(body.email, 200)); up.run('co_iban', f(body.iban, 40)); up.run('co_terms', f(body.terms, 1000)); up.run('co_contract', f(body.contract, 8000));
      for (const [k, key] of [['color', 'co_color'], ['color_dark', 'co_color_dark']]) if (body[k] !== undefined) { need(body[k] === '' || /^#[0-9a-f]{6}$/i.test(body[k]), 'Cor inválida.'); up.run(key, body[k]); }
      if (body.deposit_pct !== undefined) { need(int(body.deposit_pct, 1, 100), 'O sinal tem de estar entre 1 e 100 %.'); need(int(body.balance_days ?? 30, 0, 365), 'Prazo do restante inválido.'); up.run('pay_deposit_pct', String(body.deposit_pct)); up.run('pay_balance_days', String(body.balance_days ?? 30)); up.run('pay_reminders', body.reminders === false ? '0' : '1'); }
      return send(res, 200, { ok: true });
    }
  }

  if (parts[0] === 'webhooks') {   // webhooks de saída (administradores, plano Empresa)
    admin();
    const id = +parts[1], evs = b => { const l = Array.isArray(b) ? b.filter(e => WH_EVENTS[e]) : []; need(l.length, 'Escolha pelo menos um evento.'); return [...new Set(l)].join(','); };
    const row = h => ({ id: h.id, url: h.url, events: h.events.split(','), active: !!h.active, last_at: h.last_at, last_status: h.last_status, last_event: h.last_event });
    const list = () => ({ events: WH_EVENTS, hooks: db.prepare('SELECT * FROM webhooks ORDER BY id').all().map(row) });
    if (method === 'GET' && !id) return send(res, 200, list());
    if (method === 'POST' && !id) {
      need(db.prepare('SELECT COUNT(*) n FROM webhooks').get().n < 10, 'Pode ter no máximo 10 webhooks.');
      await whCheckUrl(String(body.url || '').trim());
      const secret = 'whsec_' + crypto.randomBytes(24).toString('hex');
      const r = db.prepare('INSERT INTO webhooks(url,secret,events,created_at) VALUES(?,?,?,?)').run(String(body.url).trim(), secret, evs(body.events), new Date().toISOString());
      return send(res, 201, { ...list(), created: { id: Number(r.lastInsertRowid), secret } });
    }
    const h = id && db.prepare('SELECT * FROM webhooks WHERE id=?').get(id); if (!h) throw new HttpError(404, 'Webhook não encontrado.');
    if (parts[2] === 'test' && method === 'POST') {
      const st = await whDeliver(h, 'ping', { id: crypto.randomUUID(), event: 'ping', created_at: new Date().toISOString(), company: als.getStore().slug, data: { message: 'Teste da Rentcase' } }, als.getStore(), 2);
      return send(res, 200, { status: st, ...list() });
    }
    if (parts[2] === 'rotate' && method === 'POST') {
      const secret = 'whsec_' + crypto.randomBytes(24).toString('hex'); db.prepare('UPDATE webhooks SET secret=? WHERE id=?').run(secret, id);
      return send(res, 200, { ...list(), created: { id, secret } });
    }
    if (method === 'PUT') {
      if (body.url !== undefined) await whCheckUrl(String(body.url).trim());
      db.prepare('UPDATE webhooks SET url=?, events=?, active=? WHERE id=?').run(body.url !== undefined ? String(body.url).trim() : h.url, body.events !== undefined ? evs(body.events) : h.events, body.active === undefined ? h.active : (body.active ? 1 : 0), id);
      return send(res, 200, list());
    }
    if (method === 'DELETE') { db.prepare('DELETE FROM webhooks WHERE id=?').run(id); return send(res, 200, list()); }
  }
  if (parts[0] === 'apikey') {   // chave de API só de leitura: mostrada uma única vez
    admin();
    const up = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    if (method === 'GET') return send(res, 200, { has_key: !!apiKeyHint(), hint: apiKeyHint() });
    if (method === 'POST') {
      const key = `rc_${als.getStore().slug}_${crypto.randomBytes(20).toString('hex')}`;
      up.run('api_key_hash', sha(key)); up.run('api_key_hint', `rc_${als.getStore().slug}_…` + key.slice(-4));
      return send(res, 200, { has_key: true, hint: apiKeyHint(), key });
    }
    if (method === 'DELETE') { up.run('api_key_hash', ''); up.run('api_key_hint', ''); return send(res, 200, { has_key: false, hint: '' }); }
  }

  if (parts[0] === 'invoicing') {   // escolha e ligação do programa de faturação (Moloni tem as suas rotas em /api/moloni)
    admin();
    const ctx = invCtx(), f = k => String(body[k] ?? '').trim();
    const state = () => ({ provider: invProvider(), providers: Object.keys(INV_NAMES).map(id => ({ id, name: INV_NAMES[id], connected: invCtx()[id].connected() })), invoicexpress: invCtx().invoicexpress.status(), vendus: invCtx().vendus.status() });
    try {
      if (method === 'GET' && !parts[1]) return send(res, 200, state());
      if (method === 'PUT' && !parts[1]) { need(INV_NAMES[body.provider], 'Programa de faturação inválido.'); db.prepare("INSERT INTO settings(key,value) VALUES('inv_provider',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(body.provider); return send(res, 200, state()); }
      if (['invoicexpress', 'vendus'].includes(parts[1])) {
        if (method === 'DELETE') { ctx[parts[1]].clear(); return send(res, 200, state()); }
        if (method === 'POST') {
          if (parts[1] === 'invoicexpress') await ctx.invoicexpress.connect({ account: f('account'), api_key: f('api_key') });
          else await ctx.vendus.connect({ api_key: f('api_key'), register_id: f('register_id') });
          db.prepare("INSERT INTO settings(key,value) VALUES('inv_provider',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(parts[1]);
          return send(res, 200, state());
        }
      }
    } catch (e) { if (e instanceof InvoicingError) throw new HttpError(400, e.message); throw e; }
  }

  if (parts[0] === 'moloni') {
    admin();
    const mo = moloniCtx();
    try {
      if (method === 'GET') return send(res, 200, mo.status());
      if (method === 'DELETE') { mo.clear(); return send(res, 200, mo.status()); }
      if (method === 'POST' && parts[1] === 'connect') {
        const f = k => String(body[k] ?? '').trim();
        if (body.company_id && !f('password')) {   // 2.ª fase: escolher a empresa com a autorização já guardada
          need(int(+body.company_id, 1), 'Empresa inválida.');
          await mo.configure(+body.company_id, f('company_name')); return send(res, 200, mo.status());
        }
        const saved = db.prepare("SELECT value FROM settings WHERE key='moloni_client_secret'").get()?.value || '';
        const secret = f('client_secret') || saved;
        need(f('client_id') && secret && f('username') && f('password'), 'Preencha o Client ID, o Client Secret, o utilizador e a palavra-passe do Moloni.');
        const companies = await mo.connect({ client_id: f('client_id'), client_secret: secret, username: f('username'), password: f('password') });
        need(companies.length, 'Esta conta do Moloni não tem empresas.');
        if (companies.length === 1) { await mo.configure(companies[0].company_id, companies[0].name); return send(res, 200, mo.status()); }
        return send(res, 200, { ...mo.status(), need_company: companies });
      }
    } catch (e) { if (e instanceof MoloniError) throw new HttpError(400, e.message); throw e; }
  }

  if (parts[0] === 'maintenance') {   // manutenção programada por equipamento (ver: equipa; criar/editar/apagar: administradores)
    staff();
    const id = +parts[1], today = new Date().toISOString().slice(0, 10);
    const plus = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    const list = () => db.prepare('SELECT m.*, i.name AS item_name FROM maintenance m JOIN items i ON i.id=m.item_id ORDER BY m.active DESC, COALESCE(m.next_due, \'9999\'), m.id').all().map(r => ({ ...r }));
    if (method === 'GET' && parts[1] === 'history') {   // histórico de um artigo: revisões feitas + avarias
      const item = +url.searchParams.get('item'); need(int(item, 1), 'Artigo inválido.');
      return send(res, 200, {
        logs: db.prepare('SELECT id, unit, title, done_on, done_by, notes, cost_cents FROM maintenance_log WHERE item_id=? ORDER BY done_on DESC, id DESC LIMIT 100').all(item).map(r => ({ ...r })),
        faults: db.prepare('SELECT id, unit, description, severity, status, reporter, reported_at, resolved_at, resolution FROM faults WHERE item_id=? ORDER BY reported_at DESC LIMIT 100').all(item).map(r => ({ ...r })) });
    }
    if (method === 'GET' && !id) return send(res, 200, list());
    const chk = b => {
      need(int(b.item_id, 1) && db.prepare('SELECT 1 FROM items WHERE id=?').get(b.item_id), 'Escolha o material.');
      need(str(b.title, 120), 'Indique a tarefa (ex.: Revisão geral).'); need(typeof (b.unit ?? '') === 'string' && (b.unit ?? '').length <= 40, 'Peça inválida.');
      need(int(b.every_days, 0, 3650), 'A periodicidade deve estar entre 0 e 3650 dias.'); need(b.next_due === null || b.next_due === undefined || b.next_due === '' || isDate(b.next_due), 'Data inválida.');
      need(typeof (b.notes ?? '') === 'string' && (b.notes ?? '').length <= 1000, 'Notas demasiado longas.');
    };
    if (method === 'POST' && !id) {
      admin(); chk(body); need(db.prepare('SELECT COUNT(*) n FROM maintenance').get().n < 2000, 'Há tarefas a mais.');
      db.prepare('INSERT INTO maintenance(item_id,unit,title,every_days,next_due,notes,created_at) VALUES(?,?,?,?,?,?,?)').run(body.item_id, String(body.unit ?? '').trim(), body.title.trim(), body.every_days, body.next_due || null, String(body.notes ?? '').trim(), new Date().toISOString());
      return send(res, 201, list());
    }
    const m = id && db.prepare('SELECT * FROM maintenance WHERE id=?').get(id); if (!m) throw new HttpError(404, 'Tarefa não encontrada.');
    if (parts[2] === 'done' && method === 'POST') {   // marcar como feita: regista no histórico e agenda a próxima
      const on = body.done_on || today; need(isDate(on) && on <= today, 'Data inválida.'); need(typeof (body.notes ?? '') === 'string' && (body.notes ?? '').length <= 1000, 'Notas demasiado longas.'); need(int(body.cost_cents ?? 0, 0, 1e9), 'Custo inválido.');
      db.prepare('INSERT INTO maintenance_log(maintenance_id,item_id,unit,title,done_on,done_by,notes,cost_cents) VALUES(?,?,?,?,?,?,?,?)').run(m.id, m.item_id, m.unit, m.title, on, me.name, String(body.notes ?? '').trim(), body.cost_cents ?? 0);
      db.prepare('UPDATE maintenance SET last_done=?, next_due=?, active=? WHERE id=?').run(on, m.every_days > 0 ? plus(on, m.every_days) : null, m.every_days > 0 ? 1 : 0, m.id);
      return send(res, 200, list());
    }
    admin();
    if (method === 'PUT') { const n = { ...m, ...body }; chk(n); db.prepare('UPDATE maintenance SET item_id=?, unit=?, title=?, every_days=?, next_due=?, notes=?, active=? WHERE id=?').run(n.item_id, String(n.unit ?? '').trim(), n.title.trim(), n.every_days, n.next_due || null, String(n.notes ?? '').trim(), body.active === undefined ? m.active : (body.active ? 1 : 0), id); return send(res, 200, list()); }
    if (method === 'DELETE') { db.prepare('DELETE FROM maintenance WHERE id=?').run(id); return send(res, 200, list()); }
  }

  if (parts[0] === 'faults') {
    if (method === 'GET') {
      const all = url.searchParams.get('all') === '1';
      return send(res, 200, db.prepare(`SELECT f.*, i.name item_name FROM faults f JOIN items i ON i.id=f.item_id ${all ? '' : "WHERE f.status<>'resolvida'"} ORDER BY (f.status='resolvida'), f.reported_at DESC LIMIT 500`).all());
    }
    if (method === 'POST' && !parts[1]) {
      need(int(body.item_id, 1) && db.prepare('SELECT 1 FROM items WHERE id=?').get(body.item_id), 'Escolha o material.');
      need(str(body.description, 1000), 'Descreva a avaria.');
      need(['baixa', 'media', 'alta'].includes(body.severity ?? 'media'));
      const unit = typeof body.unit === 'string' ? body.unit.trim().slice(0, 40) : '';
      const r = db.prepare('INSERT INTO faults(item_id,unit,description,severity,reported_by,reporter,reported_at) VALUES(?,?,?,?,?,?,?)')
        .run(body.item_id, unit, body.description.trim(), body.severity ?? 'media', me.id, me.name, new Date().toISOString());
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
    staff();
    const fid = +parts[1], cur = db.prepare('SELECT * FROM faults WHERE id=?').get(fid);
    if (!cur) throw new HttpError(404, 'Avaria não encontrada.');
    if (method === 'PUT') {
      need(['aberta', 'em reparação', 'resolvida'].includes(body.status ?? cur.status));
      const status = body.status ?? cur.status, resolution = typeof body.resolution === 'string' ? body.resolution.trim().slice(0, 1000) : cur.resolution;
      db.prepare('UPDATE faults SET status=?, resolution=?, resolved_at=? WHERE id=?').run(status, resolution, status === 'resolvida' ? (cur.resolved_at || new Date().toISOString()) : null, fid);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') { admin(); db.prepare('DELETE FROM faults WHERE id=?').run(fid); return send(res, 200, { ok: true }); }
  }

  const whOf = wid => {
    const w = db.prepare('SELECT * FROM warehouses WHERE id=?').get(wid ?? internalIds()[0]);
    if (!w) throw new HttpError(400, 'Armazém inválido.');
    return w;
  };
  if (parts[0] === 'mail-status' && method === 'GET') { const c = mailConfig(); return send(res, 200, { configured: c.configured, from: c.configured ? c.from : '' }); }
  if (parts[0] === 'mail-test' && method === 'POST') {
    admin();
    const c = mailConfig();
    if (!c.configured) throw new HttpError(409, 'O envio de email não está configurado no servidor (SMTP_HOST e MAIL_FROM).');
    need(typeof body.to === 'string' && EMAIL_RE.test(body.to), 'Indique um email válido.');
    const raw = [`From: "${encWord(hdr(c.fromName))}" <${c.from}>`, `To: <${body.to}>`, `Subject: ${encWord('Teste de email - ' + companyName())}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines('O envio de email está a funcionar. Os convites de agenda dos projetos confirmados vão sair por aqui.')].join('\r\n');
    try { await smtpSend(c, body.to, raw); } catch (e) { throw new HttpError(502, 'Não foi possível enviar: ' + e.message); }
    return send(res, 200, { ok: true });
  }
  if (parts[0] === 'billing') {   // subscrição da empresa
    admin();
    const co = master.prepare('SELECT plan, stripe_customer, stripe_sub, stripe_extra_item, extra_users, sub_status, period_end, max_users FROM companies WHERE slug=?').get(als.getStore().slug) || {};
    if (method === 'GET') return send(res, 200, { plan: PLANS.find(p => p.id === co.plan)?.name || '', status: co.sub_status || '', period_end: co.period_end || '', max_users: co.max_users || 0, users: db.prepare('SELECT COUNT(*) n FROM users').get().n, manage: !!co.stripe_customer && !!STRIPE().key,
      extra: co.plan === 'profissional' ? { users: co.extra_users || 0, base: PLANS.find(p => p.id === co.plan).users, price_cents: EXTRA_USER_CENTS(), can_buy: !!co.stripe_sub && !!STRIPE().key } : null });
    if (method === 'POST' && parts[1] === 'extra-users') {   // comprar ou retirar utilizadores extra (plano Profissional); cobrado na subscrição
      need(co.plan === 'profissional', 'Os utilizadores extra só existem no plano Profissional.');
      need(co.stripe_sub && STRIPE().key, 'Esta conta não tem subscrição ativa para acrescentar utilizadores.');
      const qty = Number.isInteger(body.qty) ? body.qty : NaN; need(qty >= 0 && qty <= 10000, 'Indique um número inteiro de utilizadores extra.');
      const base = PLANS.find(p => p.id === co.plan).users, used = db.prepare('SELECT COUNT(*) n FROM users').get().n;
      need(base + qty >= used, `Tem ${used} utilizadores. Retire primeiro alguns utilizadores antes de reduzir os extra.`);
      let item = co.stripe_extra_item || '';
      if (qty !== (co.extra_users || 0)) {
        const sub = await stripeCall(`/v1/subscriptions/${co.stripe_sub}`, null, 'GET'), interval = sub.items?.data?.[0]?.price?.recurring?.interval === 'year' ? 'year' : 'month';
        const pr = { proration_behavior: 'create_prorations' };
        if (qty === 0) { if (item) await stripeCall(`/v1/subscription_items/${item}`, pr, 'DELETE'); item = ''; }
        else if (item) await stripeCall(`/v1/subscription_items/${item}`, { quantity: qty, ...pr });
        else {
          const kk = 'extra_product:' + crypto.createHash('sha256').update(STRIPE().key).digest('hex').slice(0, 12);
          let product = master.prepare('SELECT v FROM kv WHERE k=?').get(kk)?.v;
          if (!product) { product = (await stripeCall('/v1/products', { name: 'Rentcase · utilizador extra' })).id; master.prepare('INSERT OR REPLACE INTO kv(k,v) VALUES(?,?)').run(kk, product); }
          item = (await stripeCall('/v1/subscription_items', { subscription: co.stripe_sub, quantity: qty, ...pr, price_data: { currency: 'eur', product, recurring: { interval }, unit_amount: EXTRA_USER_CENTS() * (interval === 'year' ? 10 : 1) } })).id;
        }
      }
      master.prepare('UPDATE companies SET extra_users=?, stripe_extra_item=?, max_users=? WHERE slug=?').run(qty, item, base + qty, als.getStore().slug);
      return send(res, 200, { ok: true, extra: qty, max_users: base + qty });
    }
    if (method === 'POST' && parts[1] === 'portal') {
      need(co.stripe_customer, 'Esta conta não tem subscrição associada.');
      const origin = (process.env.PUBLIC_URL || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`).replace(/\/+$/, '');
      const r = await stripeCall('/v1/billing_portal/sessions', { customer: co.stripe_customer, return_url: origin + '/entrar' });
      return send(res, 200, { url: r.url });
    }
  }
  if (parts[0] === 'partners') {   // rede de parceiros (empresas na mesma app)
    staff();
    const mine = als.getStore().slug, myName = companyName(), now = () => new Date().toISOString();
    const nameOf = sl => master.prepare('SELECT name FROM companies WHERE slug=?').get(sl)?.name || sl;
    const state = () => {
      const links = master.prepare('SELECT * FROM partner_links WHERE slug_a=? OR slug_b=? ORDER BY id').all(mine, mine).map(l => { const other = l.slug_a === mine ? l.slug_b : l.slug_a; return { id: l.id, slug: other, name: nameOf(other), status: l.status, incoming: l.status === 'pendente' && l.requested_by !== mine }; });
      const req = r => ({ ...r, lines: JSON.parse(r.lines), unmatched: JSON.parse(r.unmatched), from_name: nameOf(r.from_slug), to_name: nameOf(r.to_slug) });
      const incoming = master.prepare('SELECT * FROM partner_requests WHERE to_slug=? ORDER BY id DESC LIMIT 200').all(mine).map(r => req({ ...r }));
      const outgoing = master.prepare('SELECT * FROM partner_requests WHERE from_slug=? ORDER BY id DESC LIMIT 200').all(mine).map(r => req({ ...r }));
      const shares_in = master.prepare('SELECT * FROM partner_shares WHERE to_slug=? ORDER BY id DESC').all(mine).map(sh => {
        const snap = inCompany(sh.from_slug, () => {
          const p = getProject(sh.from_project_id); if (!p) return null;
          const wh = db.prepare('SELECT id FROM warehouses WHERE partner_slug=?').get(mine), full = fullProject(p);
          return { project: p.name, start: p.start, end: p.end, location: p.location || '', status: p.status, crew: full.crew.length, lines: wh ? full.lines.filter(l => l.warehouse_id === wh.id).map(l => ({ name: l.name, qty: l.qty })) : [] };
        });
        return { id: sh.id, from_slug: sh.from_slug, from_name: nameOf(sh.from_slug), ...(snap || { removed: true }) };
      });
      const shares_out = master.prepare('SELECT * FROM partner_shares WHERE from_slug=? ORDER BY id DESC').all(mine).map(sh => ({ id: sh.id, to_slug: sh.to_slug, to_name: nameOf(sh.to_slug), project_id: sh.from_project_id }));
      const wh = db.prepare("SELECT id, name, partner_slug FROM warehouses WHERE external=1 AND partner_slug<>''").all().map(w => ({ ...w }));
      return { me: { slug: mine, name: myName }, links, incoming, outgoing, shares_in, shares_out, warehouses: wh };
    };
    if (parts[1] === undefined && method === 'GET') return send(res, 200, state());
    if (parts[1] === 'invite' && method === 'POST') {
      admin();
      need(slugOk(body.slug) && body.slug !== mine, 'Indique o código da empresa parceira.');
      need(coRow(body.slug), 'Não existe nenhuma empresa com esse código.');
      const cur = linkBetween(mine, body.slug);
      if (cur) { need(cur.status === 'pendente' && cur.requested_by !== mine, cur.status === 'ativa' ? 'Já estão ligadas.' : 'O convite já foi enviado.'); master.prepare("UPDATE partner_links SET status='ativa' WHERE id=?").run(cur.id); }
      else { const [x, y] = mine < body.slug ? [mine, body.slug] : [body.slug, mine]; master.prepare('INSERT INTO partner_links(slug_a,slug_b,requested_by,status,created_at) VALUES(?,?,?,?,?)').run(x, y, mine, 'pendente', now()); }
      if (activeLink(mine, body.slug)) { ensurePartnerRecords(body.slug, nameOf(body.slug)); inCompany(body.slug, () => ensurePartnerRecords(mine, myName)); }
      return send(res, 200, state());
    }
    if (parts[1] === 'links' && parts[2]) {
      admin();
      const l = master.prepare('SELECT * FROM partner_links WHERE id=? AND (slug_a=? OR slug_b=?)').get(+parts[2], mine, mine);
      if (!l) throw new HttpError(404, 'Ligação não encontrada.');
      const other = l.slug_a === mine ? l.slug_b : l.slug_a;
      if (method === 'POST') {   // aceitar convite
        need(l.status === 'pendente' && l.requested_by !== mine, 'Não há convite para aceitar.');
        master.prepare("UPDATE partner_links SET status='ativa' WHERE id=?").run(l.id);
        ensurePartnerRecords(other, nameOf(other)); inCompany(other, () => ensurePartnerRecords(mine, myName));
        return send(res, 200, state());
      }
      if (method === 'DELETE') {   // recusar, cancelar ou terminar a ligação
        master.prepare('DELETE FROM partner_links WHERE id=?').run(l.id);
        master.prepare("DELETE FROM partner_shares WHERE (from_slug=? AND to_slug=?) OR (from_slug=? AND to_slug=?)").run(mine, other, other, mine);
        master.prepare("UPDATE partner_requests SET status='cancelado', updated_at=? WHERE status='enviado' AND ((from_slug=? AND to_slug=?) OR (from_slug=? AND to_slug=?))").run(now(), mine, other, other, mine);
        return send(res, 200, state());
      }
    }
    if (parts[1] === 'requests' && method === 'POST' && !parts[2]) {   // enviar pedido (material ou serviço) a uma empresa parceira
      need(int(body.project_id, 1) && int(body.warehouse_id, 1) && ['material', 'servico'].includes(body.kind), 'Pedido inválido.');
      need(body.message === undefined || (typeof body.message === 'string' && body.message.length <= 1000), 'Mensagem demasiado longa.');
      const p = getProject(body.project_id); need(p, 'Projeto não encontrado.');
      const w = db.prepare('SELECT * FROM warehouses WHERE id=? AND external=1').get(body.warehouse_id);
      need(w && w.partner_slug, 'Esta empresa não está ligada na app.');
      need(activeLink(mine, w.partner_slug), 'A ligação com esta empresa não está ativa.');
      const full = fullProject(p);
      let lines;
      if (body.kind === 'material') { lines = full.lines.filter(l => l.warehouse_id === w.id).map(l => ({ name: l.name, qty: l.qty })); need(lines.length, 'Não há material pedido a esta empresa neste projeto.'); }
      else { need(p.sub_company_id === w.id, 'Este projeto não está subcontratado a esta empresa.'); lines = full.lines.map(l => ({ name: l.name, qty: l.qty })); }
      const msg = [body.kind === 'servico' && p.sub_scope ? `Âmbito: ${p.sub_scope}` : '', body.message || ''].filter(Boolean).join('\n').slice(0, 1500);
      const prev = master.prepare("SELECT id FROM partner_requests WHERE from_slug=? AND from_project_id=? AND from_warehouse_id=? AND kind=? AND status='enviado'").get(mine, p.id, w.id, body.kind);
      const vals = [p.name, p.start, p.end, p.location || '', msg, JSON.stringify(lines), now()];
      if (prev) master.prepare("UPDATE partner_requests SET project_name=?,start=?,end=?,location=?,message=?,lines=?,updated_at=? WHERE id=?").run(...vals, prev.id);
      else master.prepare('INSERT INTO partner_requests(from_slug,to_slug,kind,from_project_id,from_warehouse_id,project_name,start,end,location,message,lines,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(mine, w.partner_slug, body.kind, p.id, w.id, ...vals.slice(0, 6), vals[6], vals[6]);
      return send(res, 200, state());
    }
    if (parts[1] === 'requests' && parts[2] && method === 'PUT') {
      const r = master.prepare('SELECT * FROM partner_requests WHERE id=?').get(+parts[2]);
      if (!r || (r.from_slug !== mine && r.to_slug !== mine)) throw new HttpError(404, 'Pedido não encontrado.');
      need(r.status === 'enviado', 'Este pedido já foi tratado.');
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
      if (body.action === 'cancelar') { need(r.from_slug === mine, 'Só quem enviou pode cancelar.'); master.prepare("UPDATE partner_requests SET status='cancelado', updated_at=? WHERE id=?").run(now(), r.id); return send(res, 200, state()); }
      need(r.to_slug === mine, 'Só a empresa que recebeu pode responder.');
      if (body.action === 'recusar') { master.prepare("UPDATE partner_requests SET status='recusado', reply_note=?, updated_at=? WHERE id=?").run(note, now(), r.id); return send(res, 200, state()); }
      need(body.action === 'aceitar', 'Ação inválida.');
      const quoted = body.quoted_cents === undefined || body.quoted_cents === null || body.quoted_cents === '' ? null : body.quoted_cents;
      need(quoted === null || int(quoted, 0, 1e9), 'Valor inválido.');
      const rec = ensurePartnerRecords(r.from_slug, nameOf(r.from_slug)), lines = JSON.parse(r.lines), unmatched = [];
      const pid = Number(db.prepare("INSERT INTO projects(name,client,client_id,start,end,status,location,created_by) VALUES(?,?,?,?,?,'Pendente',?,?)").run(r.project_name, nameOf(r.from_slug), rec.client_id, r.start, r.end, r.location, me.id).lastInsertRowid);
      const home = internalIds()[0];
      for (const l of lines) {
        const it = db.prepare("SELECT id FROM items WHERE name=? COLLATE NOCASE AND kind<>'kit'").get(String(l.name).trim());
        if (!it) { unmatched.push(`${l.qty}× ${l.name}`); continue; }
        db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty) VALUES(?,?,?,?) ON CONFLICT(project_id,item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(pid, it.id, home, l.qty);
      }
      const np = getProject(pid);
      if (!conflictsOf(np).length) db.prepare("UPDATE projects SET status='Confirmado' WHERE id=?").run(pid);
      master.prepare("UPDATE partner_requests SET status='aceite', reply_note=?, quoted_cents=?, to_project_id=?, unmatched=?, updated_at=? WHERE id=?").run(note, quoted, pid, JSON.stringify(unmatched), now(), r.id);
      if (quoted > 0) { try { inCompany(r.from_slug, () => { if (getProject(r.from_project_id) && db.prepare('SELECT 1 FROM warehouses WHERE id=? AND external=1').get(r.from_warehouse_id)) db.prepare('INSERT INTO project_company_costs(project_id,warehouse_id,cost_cents) VALUES(?,?,?) ON CONFLICT(project_id,warehouse_id) DO UPDATE SET cost_cents=excluded.cost_cents').run(r.from_project_id, r.from_warehouse_id, quoted); }); } catch (e) { console.error('Parceiros:', e.message); } }
      return send(res, 200, state());
    }
    if (parts[1] === 'shares') {
      if (method === 'POST') {
        need(int(body.project_id, 1) && slugOk(body.slug), 'Pedido inválido.');
        need(getProject(body.project_id), 'Projeto não encontrado.'); need(activeLink(mine, body.slug), 'A ligação com esta empresa não está ativa.');
        master.prepare('INSERT OR IGNORE INTO partner_shares(from_slug,to_slug,from_project_id,created_at) VALUES(?,?,?,?)').run(mine, body.slug, body.project_id, now());
        return send(res, 200, state());
      }
      if (method === 'DELETE' && parts[2]) { master.prepare('DELETE FROM partner_shares WHERE id=? AND from_slug=?').run(+parts[2], mine); return send(res, 200, state()); }
    }
    throw new HttpError(404, 'Não encontrado.');
  }
  if (parts[0] === 'warehouses') {
    const id = +parts[1];
    if (parts[2] === 'stock' && parts[3] && method === 'PUT') {   // inventário de uma empresa externa
      admin();
      const itemId = +parts[3];
      if (!db.prepare('SELECT 1 FROM warehouses WHERE id=? AND external=1').get(id)) throw new HttpError(404, 'Empresa externa não encontrada.');
      const it = db.prepare('SELECT kind FROM items WHERE id=?').get(itemId);
      if (!it || it.kind === 'kit') throw new HttpError(400, 'Artigo inválido.');
      need(int(body.qty, 0, 10000000), 'Quantidade inválida.');
      const cost = null;
      if (body.qty === 0) db.prepare('DELETE FROM item_stock WHERE item_id=? AND warehouse_id=?').run(itemId, id);
      else db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty,cost_cents) VALUES(?,?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty=excluded.qty, cost_cents=excluded.cost_cents').run(itemId, id, body.qty, cost);
      return send(res, 200, { ok: true });
    }
    if (method === 'GET') return send(res, 200, db.prepare('SELECT * FROM warehouses ORDER BY external, name').all().map(w => ({ ...w, external: !!w.external })));
    admin();
    const f = () => {
      need(str(body.name, 80), 'Indique o nome.');
      const o = (k, n = 200) => { need(typeof (body[k] ?? '') === 'string' && (body[k] ?? '').length <= n, 'Texto demasiado longo.'); return body[k] ?? ''; };
      return [body.name.trim(), o('contact'), o('email'), o('phone'), o('address', 500)];
    };
    const extra = wid => { for (const k of ['vat', 'notes']) if (body[k] !== undefined) { need(typeof body[k] === 'string' && body[k].length <= (k === 'vat' ? 30 : 1000), 'Texto demasiado longo.'); db.prepare(`UPDATE warehouses SET ${k}=? WHERE id=?`).run(body[k], wid); } };
    const dupe = (e) => { throw /UNIQUE/.test(String(e.message)) ? new HttpError(409, 'Já existe um armazém com esse nome.') : e; };
    if (method === 'POST') {
      try { const nid = Number(db.prepare('INSERT INTO warehouses(name,contact,email,phone,address,external) VALUES(?,?,?,?,?,?)').run(...f(), body.external ? 1 : 0).lastInsertRowid); extra(nid); return send(res, 201, { id: nid }); } catch (e) { dupe(e); }
    }
    if (method === 'PUT') {
      try { const r = db.prepare('UPDATE warehouses SET name=?,contact=?,email=?,phone=?,address=? WHERE id=?').run(...f(), id); if (!r.changes) throw new HttpError(404, 'Armazém não encontrado.'); extra(id); return send(res, 200, { ok: true }); } catch (e) { dupe(e); }
    }
    if (method === 'DELETE') {
      const w = db.prepare('SELECT * FROM warehouses WHERE id=?').get(id);
      if (!w) throw new HttpError(404, 'Armazém não encontrado.');
      if (!w.external && internalIds().length < 2) throw new HttpError(409, 'Tem de existir pelo menos um armazém interno.');
      if (db.prepare('SELECT 1 FROM projects WHERE sub_company_id=?').get(id)) throw new HttpError(409, 'Esta empresa está associada a projetos subcontratados.');
      if (db.prepare('SELECT 1 FROM lines WHERE warehouse_id=?').get(id)) throw new HttpError(409, 'Este armazém está em uso em projetos.');
      try { if (w.external) db.prepare('DELETE FROM item_stock WHERE warehouse_id=?').run(id); db.prepare('DELETE FROM warehouses WHERE id=?').run(id); } catch { throw new HttpError(409, 'Este armazém tem stock ou está em uso em projetos.'); }
      return send(res, 200, { ok: true });
    }
  }
  if (parts[0] === 'settings') {
    if (method === 'GET') return send(res, 200, settingsOf());
    if (method === 'PUT') {
      admin();
      for (const k of ['km_rate_cents', 'km_cost_cents']) if (body[k] !== undefined) {
        need(typeof body[k] === 'number' && body[k] >= 0 && body[k] <= 100000, 'Valor por km inválido.');
        db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(body[k]));
      }
      if (body.quote_photos !== undefined) {
        need(typeof body.quote_photos === 'boolean', 'Valor inválido.');
        db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('quote_photos', body.quote_photos ? '1' : '0');
      }
      if (body.accent !== undefined) {   // cor dos botões e destaques ('' = cor original)
        need(typeof body.accent === 'string' && /^(#[0-9a-fA-F]{6})?$/.test(body.accent), 'Cor inválida.');
        db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('accent', body.accent.toLowerCase());
      }
      if (body.bg !== undefined) {   // fundo da app escolhido pela empresa: predefinição ou cor própria
        need(typeof body.bg === 'string' && /^(dinamico|aurora|por-do-sol|floresta|oceano|solido|#[0-9a-fA-F]{6})$/.test(body.bg), 'Fundo inválido.');
        db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('bg', body.bg.toLowerCase());
      }
      return send(res, 200, settingsOf());
    }
  }

  if (parts[0] === 'categories') {
    const id = +parts[1], cp = categoryPaths();
    if (method === 'GET') {
      const cnt = new Map(db.prepare('SELECT category_id, COUNT(*) n FROM items GROUP BY category_id').all().map(c => [c.category_id, c.n]));
      return send(res, 200, [...cp.by.values()].map(r => ({ id: r.id, name: r.name, parent_id: r.parent_id, path: cp.path(r.id), depth: cp.path(r.id).split(SEP).length, items: cnt.get(r.id) || 0 }))
        .sort((a, b) => a.path.localeCompare(b.path, 'pt')));
    }
    admin();
    const okName = n => str(n, 60) && !n.includes('>');
    const dup = (name, parent, except = 0) => db.prepare('SELECT id FROM categories WHERE name=? COLLATE NOCASE AND parent_id IS ? AND id<>?').get(name.trim(), parent, except);
    if (method === 'POST') {
      need(okName(body.name), 'Indique um nome (até 60 letras, sem o símbolo >).');
      const parent = body.parent_id ?? null;
      if (parent !== null) {
        need(int(parent, 1) && cp.by.has(parent), 'A categoria de cima não existe.');
        need(cp.path(parent).split(SEP).length < MAX_DEPTH, `No máximo ${MAX_DEPTH} níveis de categorias.`);
      }
      if (dup(body.name, parent)) throw new HttpError(409, 'Já existe uma categoria com esse nome neste nível.');
      return send(res, 201, { id: Number(db.prepare('INSERT INTO categories(name,parent_id) VALUES(?,?)').run(body.name.trim(), parent).lastInsertRowid) });
    }
    const cur = cp.by.get(id);
    if (!cur) throw new HttpError(404, 'Categoria não encontrada.');
    if (method === 'PUT') {
      const name = body.name ?? cur.name, parent = body.parent_id === undefined ? cur.parent_id : body.parent_id;
      need(okName(name), 'Indique um nome (até 60 letras, sem o símbolo >).');
      if (parent !== null) {
        need(int(parent, 1) && cp.by.has(parent), 'A categoria de cima não existe.');
        for (let q = parent; q; q = cp.by.get(q).parent_id) if (q === id) throw new HttpError(400, 'Não pode mover uma categoria para dentro dela própria.');
      }
      const above = parent === null ? 0 : cp.path(parent).split(SEP).length;
      need(above + cp.depthBelow(id) <= MAX_DEPTH, `No máximo ${MAX_DEPTH} níveis de categorias.`);
      if (dup(name, parent, id)) throw new HttpError(409, 'Já existe uma categoria com esse nome neste nível.');
      db.prepare('UPDATE categories SET name=?,parent_id=? WHERE id=?').run(name.trim(), parent, id);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') {
      if (db.prepare('SELECT 1 FROM categories WHERE parent_id=?').get(id)) throw new HttpError(409, 'Esta categoria tem subcategorias. Apague ou mova-as primeiro.');
      if (db.prepare('SELECT 1 FROM items WHERE category_id=?').get(id)) throw new HttpError(409, 'Esta categoria tem artigos. Mude-os de categoria primeiro.');
      db.prepare('DELETE FROM categories WHERE id=?').run(id);
      return send(res, 200, { ok: true });
    }
  }


  if (parts[0] === 'image-search' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    need(q.length >= 2, 'Escreva o nome do artigo.');
    return send(res, 200, await searchImages(q));
  }
  if (parts[0] === 'image-proxy' && method === 'GET') {   // miniaturas das sugestões (a CSP não deixa carregar de fora)
    const { buf, type } = await fetchImage(url.searchParams.get('u') || '');
    return send(res, 200, buf, { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' });
  }
  if (parts[0] === 'items' && parts[1] === 'labels.pdf' && method === 'GET') {
    const ids = [...new Set((url.searchParams.get('ids') || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 400);
    need(ids.length, 'Escolha pelo menos um artigo.');
    const items = ids.map(i => db.prepare('SELECT id,name,kind,qty,category_id FROM items WHERE id=?').get(i)).filter(Boolean);
    need(items.length, 'Artigos não encontrados.');
    const cp = categoryPaths();
    const base = (process.env.PUBLIC_URL || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`).replace(/\/+$/, '');
    const pdf = await labelsPdf(base, als.getStore().slug, items.map(i => ({ ...i, cat: cp.path(i.category_id) })), { layout: url.searchParams.get('layout'), units: url.searchParams.get('units') === '1' });
    return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="etiquetas-qr.pdf"', 'Cache-Control': 'no-store' });
  }
  if (parts[0] === 'items' && parts[2] === 'image') {
    const iid = +parts[1];
    if (method === 'GET') {
      const r = db.prepare('SELECT image, image_type FROM items WHERE id=?').get(iid);
      if (!r?.image) throw new HttpError(404, 'Sem imagem.');
      return send(res, 200, Buffer.from(r.image), { 'Content-Type': r.image_type || 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
    }
    admin();
    need(db.prepare('SELECT 1 FROM items WHERE id=?').get(iid), 'Artigo não encontrado.');
    if (method === 'PUT') {
      if (typeof body.data === 'string') {   // enviada do dispositivo (já reduzida no browser)
        const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.data); need(m, 'Imagem inválida. Use JPEG, PNG ou WebP.');
        const buf = Buffer.from(m[2], 'base64'); need(buf.length > 0 && buf.length <= 1.5e6, 'A imagem é demasiado grande.');
        need(m[1] === 'image/png' ? buf[0] === 0x89 && buf[1] === 0x50 : m[1] === 'image/jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 : buf.slice(0, 4).toString() === 'RIFF', 'O conteúdo não corresponde ao tipo de imagem.');
        db.prepare("UPDATE items SET image=?, image_type=?, image_credit='Foto própria' WHERE id=?").run(buf, m[1], iid);
        return send(res, 200, { ok: true });
      }
      need(typeof body.url === 'string' && body.url.length < 2000);
      const { buf, type } = await fetchImage(body.url);
      db.prepare('UPDATE items SET image=?, image_type=?, image_credit=? WHERE id=?').run(buf, type, String(body.credit || '').slice(0, 400), iid);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') { db.prepare("UPDATE items SET image=NULL, image_type=NULL, image_credit='' WHERE id=?").run(iid); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'items') {
    const id = +parts[1];
    if (method === 'GET') {
      const cp = categoryPaths();
      return send(res, 200, db.prepare('SELECT id,name,cat,qty,price_cents,kind,cost_cents,day_rule,day_extra,category_id,image_credit,(image IS NOT NULL) has_image,(SELECT COUNT(*) FROM faults f WHERE f.item_id=items.id AND f.status<>\'resolvida\') open_faults FROM items').all()
        .map(i => ({ ...i, cat: cp.path(i.category_id), usable: usableOf(i), content: i.kind === 'simple' ? [] : contentOf(i.id),
          stock: Object.fromEntries(internalIds().map(w => [w, stockIn(i.id, w)])), usable_by: Object.fromEntries(internalIds().map(w => [w, usableIn(i, w)])), ext_stock: extOf(i.id) }))
        .map(i => me.role === 'funcionario' ? { ...i, price_cents: 0, cost_cents: 0, day_rule: '', day_extra: 1, ext_stock: {} } : i)
        .sort((a, b) => a.cat.localeCompare(b.cat, 'pt') || a.name.localeCompare(b.name, 'pt')));
    }
    admin();
    /* Criar/editar artigo. Tipos (como no Rentman): simple = artigo com stock em quantidade; case = caixa física com conteúdo
       fixo que sai inteira (tem o seu próprio stock de caixas); kit = combinação virtual, sem stock, expande para o conteúdo. */
    const save = isNew => {
      need(str(body.name) && int(body.price_cents) && int(body.cost_cents ?? 0));
      need(int(body.category_id, 1) && db.prepare('SELECT 1 FROM categories WHERE id=?').get(body.category_id), 'Escolha uma categoria. As categorias têm de ser criadas primeiro.');
      if (body.day_rule !== undefined) need(parseRule(body.day_rule) !== null, 'Regra de dias inválida. Use valores separados por ponto e vírgula, por exemplo 1; 1,7; 2,2.');
      if (body.day_extra !== undefined) need(typeof body.day_extra === 'number' && body.day_extra >= 0 && body.day_extra <= 1000, 'O valor do dia extra é inválido.');
      const cost = body.cost_cents ?? 0;
      const kind = body.kind ?? 'simple';
      need(['simple', 'case', 'kit'].includes(kind));
      const ints = internalIds(), stock = {};
      if (kind !== 'kit') {
        if (body.stock && typeof body.stock === 'object') for (const [k, v] of Object.entries(body.stock)) { need(ints.includes(+k) && int(v, 0, 10000000), 'Stock inválido.'); stock[+k] = v; }
        else { need(ints.length === 1 && int(body.qty), 'Indique o stock de cada armazém.'); stock[ints[0]] = body.qty; }
      }
      const qty = Object.values(stock).reduce((a, b) => a + b, 0);
      const content = Array.isArray(body.content) ? body.content : [];
      if (kind !== 'simple') {
        need(content.length > 0 && content.length <= 100, 'Indique o conteúdo (pelo menos um artigo).');
        const seen = new Set();
        for (const c of content) {
          need(int(c.child_id, 1) && int(c.qty, 1, 10000) && !seen.has(c.child_id), 'Conteúdo inválido.');
          seen.add(c.child_id);
          const ch = db.prepare('SELECT kind FROM items WHERE id=?').get(c.child_id);
          need(ch && ch.kind === 'simple' && c.child_id !== id, 'O conteúdo só pode ter artigos simples.');
        }
      }
      return mutate(0, () => {
        let itemId = id;
        if (isNew) {
          itemId = Number(db.prepare('INSERT INTO items(name,cat,category_id,qty,price_cents,kind,cost_cents,day_rule,day_extra) VALUES(?,?,?,?,?,?,?,?,?)').run(body.name.trim(), '', body.category_id, qty, body.price_cents, kind, cost, parseRule(body.day_rule ?? '').join(';'), body.day_extra ?? 1).lastInsertRowid);
        } else {
          const cur = db.prepare('SELECT * FROM items WHERE id=?').get(id);
          if (!cur) throw new HttpError(404, 'Artigo não encontrado.');
          if (cur.kind !== kind && db.prepare('SELECT 1 FROM lines WHERE item_id=?').get(id)) throw new HttpError(409, 'Este artigo está em projetos; não pode mudar de tipo.');
          if (cur.kind === 'simple' && kind !== 'simple' && db.prepare('SELECT 1 FROM item_content WHERE child_id=?').get(id)) throw new HttpError(409, 'Este artigo faz parte do conteúdo de caixas ou kits.');
          db.prepare('UPDATE items SET name=?,category_id=?,qty=?,price_cents=?,kind=?,cost_cents=?,day_rule=?,day_extra=? WHERE id=?').run(body.name.trim(), body.category_id, qty, body.price_cents, kind, body.cost_cents ?? cur.cost_cents,
            body.day_rule !== undefined ? parseRule(body.day_rule).join(';') : cur.day_rule, body.day_extra ?? cur.day_extra, id);
        }
        db.prepare(`DELETE FROM item_stock WHERE item_id=? AND (warehouse_id IN (${ints.join(',')}) OR ?)`).run(itemId, kind === 'kit' ? 1 : 0);
        for (const [w, q] of Object.entries(stock)) if (q > 0) db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,?)').run(itemId, +w, q);
        if (Array.isArray(body.content) || kind === 'simple') {
          db.prepare('DELETE FROM item_content WHERE parent_id=?').run(itemId);
          if (kind !== 'simple') for (const c of content) db.prepare('INSERT INTO item_content(parent_id,child_id,qty) VALUES(?,?,?)').run(itemId, c.child_id, c.qty);
        }
        /* o stock solto não pode ficar negativo (mais unidades em caixas do que as que existem) */
        for (const s of db.prepare("SELECT * FROM items WHERE kind='simple'").all())
          for (const w of ints) if (usableIn(s, w) < 0) throw new HttpError(409, `Há mais unidades de "${s.name}" dentro de caixas do que as que existem em stock (${db.prepare('SELECT name FROM warehouses WHERE id=?').get(w).name}).`);
        /* nenhum projeto confirmado pode ficar sem material */
        for (const p of db.prepare("SELECT * FROM projects WHERE status IN ('Confirmado','Efetuado')").all()) {
          const c = conflictsOf({ ...p });
          if (c.length) throw new HttpError(409, `Com esta alteração, o projeto confirmado "${p.name}" ficaria sem material suficiente.`, { conflicts: c });
        }
        return itemId;
      });
    };
    if (method === 'POST') return send(res, 201, { id: save(true) });
    if (method === 'PUT') { save(false); return send(res, 200, { ok: true }); }
    if (method === 'DELETE') {
      try { db.prepare('DELETE FROM items WHERE id=?').run(id); } catch { throw new HttpError(409, 'Este artigo está em uso em projetos ou dentro de caixas e kits.'); }
      return send(res, 200, { ok: true });
    }
  }

  if (parts[0] === 'clients') {
    const id = +parts[1];
    if (method === 'GET') return send(res, 200, db.prepare('SELECT c.*, (SELECT COUNT(*) FROM projects p WHERE p.client_id=c.id) AS projects FROM clients c ORDER BY c.name COLLATE NOCASE').all().map(r => ({ ...r })));
    if (parts[2] === 'portal' && method === 'POST') {   // portal do cliente: todos os orçamentos dele numa só ligação
      staff();
      const c = db.prepare('SELECT * FROM clients WHERE id=?').get(id); if (!c) throw new HttpError(404, 'Cliente não encontrado.');
      db.prepare('UPDATE clients SET portal_token=? WHERE id=?').run(body.enable === false ? '' : (c.portal_token || crypto.randomBytes(18).toString('base64url')), id);
      return send(res, 200, { ok: true, portal_token: db.prepare('SELECT portal_token FROM clients WHERE id=?').get(id).portal_token });
    }
    if (parts[2] === 'portal-send' && method === 'POST') {
      staff();
      const mc = mailConfig(), c = db.prepare('SELECT * FROM clients WHERE id=?').get(id);
      if (!mc.configured) throw new HttpError(409, 'O envio de email não está configurado no servidor (SMTP_HOST e MAIL_FROM).');
      need(c && c.portal_token, 'Crie primeiro a ligação do portal.');
      need(typeof body.to === 'string' && EMAIL_RE.test(body.to.trim()), 'Indique um email válido.');
      need(typeof body.origin === 'string' && /^https?:\/\/[A-Za-z0-9.:-]{1,100}$/.test(body.origin), 'Origem inválida.');
      const to = body.to.trim(), co = companyName(), link = `${body.origin}/p/${als.getStore().slug}/${c.portal_token}`;
      const text = `Olá,\n\nNo seu portal pode ver os orçamentos e contratos, aprová-los e assiná-los online:\n${link}\n\nQualquer dúvida, responda a este email.\n\n${co}`;
      const raw = [`From: "${encWord(hdr(mc.fromName))}" <${mc.from}>`, `To: <${to}>`, `Subject: ${encWord(hdr(`O seu portal - ${co}`))}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text)].join('\r\n');
      try { await smtpSend(mc, to, raw); } catch (e) { throw new HttpError(502, 'Não foi possível enviar: ' + e.message); }
      markPortalSent(db.prepare("SELECT id FROM projects WHERE client_id=? AND status NOT IN ('Rascunho','Cancelado')").all(id).map(r => r.id), body.origin);
      return send(res, 200, { ok: true });
    }
    const clean = () => {
      need(str(body.name) && String(body.name).length <= 200, 'Indique o nome do cliente.');
      const o = (f, n = 200) => String(body[f] ?? '').trim().slice(0, n);
      need(!o('email') || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(o('email')), 'Email inválido.');
      const discount = body.discount ?? 0; need(int(discount, 0, 100), 'O desconto deve estar entre 0 e 100%.');
      const kind = body.kind ?? 'final'; need(['final', 'parceira'].includes(kind), 'Tipo de cliente inválido.');
      return [body.name.trim(), o('vat', 30), o('address'), o('contact'), o('email'), o('phone', 40), o('notes', 1000), kind, discount, o('zip', 20), o('city', 100)];
    };
    const cols = 'name,vat,address,contact,email,phone,notes,kind,discount,zip,city';
    if (method === 'POST') return send(res, 201, { id: Number(db.prepare(`INSERT INTO clients(${cols}) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(...clean()).lastInsertRowid) });
    if (method === 'PUT') {
      const v = clean();
      const r = db.prepare(`UPDATE clients SET ${cols.split(',').map(c => c + '=?').join(',')} WHERE id=?`).run(...v, id);
      if (!r.changes) throw new HttpError(404, 'Cliente não encontrado.');
      db.prepare('UPDATE projects SET client=? WHERE client_id=?').run(v[0].slice(0, 200), id);   // o nome nos projetos acompanha a ficha
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') {
      db.prepare('UPDATE projects SET client_id=NULL WHERE client_id=?').run(id);   // os projetos mantêm o nome como texto
      db.prepare('DELETE FROM clients WHERE id=?').run(id); return send(res, 200, { ok: true });
    }
  }

  if (parts[0] === 'artists') {
    const id = +parts[1];
    if (parts[2] === 'image') {   // foto do artista: enviada do dispositivo (JPEG/PNG/WebP, já reduzida no browser)
      if (method === 'GET') {
        const r = db.prepare('SELECT image, image_type FROM artists WHERE id=?').get(id);
        if (!r?.image) throw new HttpError(404, 'Sem foto.');
        return send(res, 200, Buffer.from(r.image), { 'Content-Type': r.image_type || 'image/jpeg', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' });
      }
      admin();
      need(db.prepare('SELECT 1 FROM artists WHERE id=?').get(id), 'Artista não encontrado.');
      if (method === 'PUT') {
        if (typeof body.url === 'string') {   // por endereço (pesquisa ou colado): o servidor descarrega e guarda
          need(body.url.length < 2000, 'Endereço inválido.'); const { buf, type } = await fetchImage(body.url);
          db.prepare('UPDATE artists SET image=?, image_type=? WHERE id=?').run(buf, type, id); return send(res, 200, { ok: true });
        }
        const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.data || ''); need(m, 'Imagem inválida. Use JPEG, PNG ou WebP.');
        const buf = Buffer.from(m[2], 'base64'); need(buf.length > 0 && buf.length <= 1.5e6, 'A imagem é demasiado grande.');
        const ok = m[1] === 'image/png' ? buf[0] === 0x89 && buf[1] === 0x50 : m[1] === 'image/jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 : buf.slice(0, 4).toString() === 'RIFF';
        need(ok, 'O conteúdo não corresponde ao tipo de imagem.');
        db.prepare('UPDATE artists SET image=?, image_type=? WHERE id=?').run(buf, m[1], id);
        return send(res, 200, { ok: true });
      }
      if (method === 'DELETE') { db.prepare('UPDATE artists SET image=NULL, image_type=NULL WHERE id=?').run(id); return send(res, 200, { ok: true }); }
    }
    if (parts[2] === 'files') {   // ficheiros do artista (contratos, riders, fotos...): ver/descarregar admin e comercial; enviar/apagar só admin
      const aFiles = () => db.prepare('SELECT id, name, size, uploader, created_at FROM artist_files WHERE artist_id=? ORDER BY created_at, id').all(id);
      if (!db.prepare('SELECT 1 FROM artists WHERE id=?').get(id)) throw new HttpError(404, 'Artista não encontrado.');
      if (method === 'GET') return send(res, 200, aFiles());
      admin();
      if (method === 'POST') {
        need(str(body.name, 200), 'Indique o nome do ficheiro.');
        const name = body.name.trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_'), ext = extOfName(name);
        need(FILE_TYPES[ext], 'Tipo de ficheiro não permitido. Aceites: PDF, imagens, Word, Excel, PowerPoint, TXT, CSV, ZIP.');
        const m = /^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/.exec(body.data || ''); need(m, 'Ficheiro inválido.');
        const buf = Buffer.from(m[1], 'base64');
        need(buf.length > 0 && buf.length <= MAX_FILE, `O ficheiro é demasiado grande (máximo ${MAX_FILE / 1e6} MB).`);
        const magic = { pdf: b => b.slice(0, 4).toString() === '%PDF', png: b => b[0] === 0x89 && b[1] === 0x50, jpg: b => b[0] === 0xff && b[1] === 0xd8, jpeg: b => b[0] === 0xff && b[1] === 0xd8, gif: b => b.slice(0, 3).toString() === 'GIF' }[ext];
        need(!magic || magic(buf), 'O conteúdo do ficheiro não corresponde ao tipo.');
        need(db.prepare('SELECT COUNT(*) n FROM artist_files WHERE artist_id=?').get(id).n < 40, 'Este artista já tem 40 ficheiros.');
        db.prepare('INSERT INTO artist_files(artist_id,name,type,size,data,uploader,created_at) VALUES(?,?,?,?,?,?,?)').run(id, name.slice(0, 200), FILE_TYPES[ext], buf.length, buf, me.name, new Date().toISOString());
        return send(res, 201, aFiles());
      }
      if (method === 'DELETE' && parts[3]) { db.prepare('DELETE FROM artist_files WHERE id=? AND artist_id=?').run(+parts[3], id); return send(res, 200, aFiles()); }
    }
    if (method === 'GET') return send(res, 200, db.prepare('SELECT * FROM artists ORDER BY name').all().map(a => fullArtist({ ...a })));
    admin();
    const clean = () => {
      const t = body.commission_type;
      need(str(body.name) && int(body.fee_cents) && ['percent', 'fixed'].includes(t) && int(body.commission_value), 'Indique nome, valor para o cliente e comissão.');
      need(t === 'percent' ? body.commission_value <= 10000 : body.commission_value <= body.fee_cents, 'A comissão não pode ser superior ao valor para o cliente.');
      const o = f => String(body[f] ?? '').slice(0, 200);
      return [body.name.trim(), o('genre'), o('contact'), o('email'), o('phone'), body.fee_cents, t, body.commission_value, String(body.notes ?? '').slice(0, 1000)];
    };
    const cols = 'name,genre,contact,email,phone,fee_cents,commission_type,commission_value,notes';
    if (method === 'POST') return send(res, 201, { id: Number(db.prepare(`INSERT INTO artists(${cols}) VALUES(?,?,?,?,?,?,?,?,?)`).run(...clean()).lastInsertRowid) });
    if (method === 'PUT') {
      const r = db.prepare(`UPDATE artists SET ${cols.split(',').map(c => c + '=?').join(',')} WHERE id=?`).run(...clean(), id);
      if (!r.changes) throw new HttpError(404, 'Artista não encontrado.');
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') { db.prepare('DELETE FROM artists WHERE id=?').run(id); return send(res, 200, { ok: true }); }
  }

  /* equipa: um colaborador vê os ficheiros visíveis dos projetos em que está na equipa */
  const onCrew = pid => { const emp = me.role === 'funcionario' && db.prepare('SELECT employee_id FROM users WHERE id=?').get(me.id)?.employee_id; return !!emp && !!db.prepare('SELECT 1 FROM project_employees WHERE project_id=? AND employee_id=?').get(pid, emp); };
  if (parts[0] === 'artist-files' && parts[1] && method === 'GET') {
    if (me.role === 'funcionario') throw new HttpError(403, 'Sem acesso a este ficheiro.');
    const f = db.prepare('SELECT * FROM artist_files WHERE id=?').get(+parts[1]);
    if (!f) throw new HttpError(404, 'Ficheiro não encontrado.');
    return sendFile(res, f);
  }
  if (parts[0] === 'push') {   // subscrição de notificações do telemóvel/PC deste utilizador
    if (parts[1] === 'key' && method === 'GET') return send(res, 200, { key: vapid().pub });
    if (parts[1] === 'subscribe' && method === 'POST') {
      need(typeof body.endpoint === 'string' && body.endpoint.length < 600 && pushUrlOk(body.endpoint) && body.keys && typeof body.keys.p256dh === 'string' && typeof body.keys.auth === 'string' && body.keys.p256dh.length < 200 && body.keys.auth.length < 60, 'Subscrição inválida.');
      db.prepare('INSERT INTO push_subs(endpoint,user_id,p256dh,auth,created_at) VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth').run(body.endpoint, me.id, body.keys.p256dh, body.keys.auth, new Date().toISOString());
      return send(res, 200, { ok: true });
    }
    if (parts[1] === 'unsubscribe' && method === 'POST') { db.prepare('DELETE FROM push_subs WHERE endpoint=? AND user_id=?').run(String(body.endpoint || ''), me.id); return send(res, 200, { ok: true }); }
    if (parts[1] === 'test' && method === 'POST') { const n = await pushUsers([me.id], { title: 'Rentcase', body: 'As notificações estão a funcionar neste dispositivo.', url: '/entrar' }); return send(res, 200, { sent: n }); }
    if (parts[1] === 'status' && method === 'GET') return send(res, 200, { subscribed: !!db.prepare('SELECT 1 FROM push_subs WHERE user_id=?').get(me.id) });
  }
  if (parts[0] === 'my-availability') {   // o colaborador marca os dias em que não pode trabalhar
    const emp = me.role === 'funcionario' ? db.prepare('SELECT employee_id FROM users WHERE id=?').get(me.id)?.employee_id : null;
    need(emp, 'A sua conta ainda não está ligada a uma ficha de colaborador.');
    if (method === 'GET') return send(res, 200, db.prepare('SELECT id, from_date, to_date, reason, self FROM employee_absences WHERE employee_id=? AND to_date>=? ORDER BY from_date').all(emp, new Date().toISOString().slice(0, 10)).map(r => ({ ...r })));
    if (method === 'POST') {
      const isD = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)), today = new Date().toISOString().slice(0, 10);
      need(isD(body.from_date) && isD(body.to_date) && body.to_date >= body.from_date && body.to_date >= today, 'Indique as datas (a data final não pode ser anterior à inicial nem ao dia de hoje).');
      need(Date.parse(body.to_date) - Date.parse(body.from_date) <= 90 * 864e5, 'O período máximo é de 90 dias.');
      need(typeof (body.reason ?? '') === 'string' && (body.reason ?? '').length <= 120, 'Motivo demasiado longo.');
      need(db.prepare('SELECT COUNT(*) n FROM employee_absences WHERE employee_id=? AND self=1 AND to_date>=?').get(emp, today).n < 40, 'Demasiados períodos registados.');
      db.prepare('INSERT INTO employee_absences(employee_id,from_date,to_date,reason,created_by,created_at,self) VALUES(?,?,?,?,?,?,1)').run(emp, body.from_date, body.to_date, String(body.reason ?? '').trim() || 'Indisponível', me.name, new Date().toISOString());
      return send(res, 201, { ok: true });
    }
    if (method === 'DELETE' && parts[1]) { const r = db.prepare('DELETE FROM employee_absences WHERE id=? AND employee_id=? AND self=1').run(+parts[1], emp); if (!r.changes) throw new HttpError(404, 'Registo não encontrado.'); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'transfers') {   // transferências de material entre armazéns internos, com guia de transporte
    const wname = id => db.prepare('SELECT name FROM warehouses WHERE id=?').get(id)?.name || '';
    const full = t => ({ ...t, from_name: wname(t.from_wh), to_name: wname(t.to_wh), lines: db.prepare('SELECT l.item_id, i.name, l.qty, l.recv_qty FROM transfer_lines l JOIN items i ON i.id=l.item_id WHERE l.transfer_id=? ORDER BY i.name').all(t.id).map(r => ({ ...r })) });
    const get = id => { const t = db.prepare('SELECT * FROM transfers WHERE id=?').get(id); if (!t) throw new HttpError(404, 'Transferência não encontrada.'); return t; };
    if (!parts[1] && method === 'GET') return send(res, 200, db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT 200').all().map(t => full({ ...t })));
    if (!parts[1] && method === 'POST') {
      need(int(body.from, 1) && int(body.to, 1) && body.from !== body.to, 'Escolha dois armazéns diferentes.');
      for (const w of [body.from, body.to]) need(db.prepare('SELECT 1 FROM warehouses WHERE id=? AND external=0').get(w), 'Só é possível transferir entre armazéns internos.');
      need(Array.isArray(body.lines) && body.lines.length > 0 && body.lines.length <= 200, 'Acrescente pelo menos um artigo.');
      const seen = new Set();
      for (const l of body.lines) {
        need(int(l.item_id, 1) && int(l.qty, 1, 1e6) && !seen.has(l.item_id), 'Linha inválida.'); seen.add(l.item_id);
        const it = db.prepare("SELECT name, kind FROM items WHERE id=?").get(l.item_id); need(it && it.kind !== 'kit', 'Artigo inválido (os kits não têm stock próprio).');
        need(stockIn(l.item_id, body.from) >= l.qty, `Stock insuficiente de "${it.name}" no armazém de origem (${stockIn(l.item_id, body.from)}).`);
      }
      const year = new Date().getFullYear(), n = db.prepare("SELECT COUNT(*) n FROM transfers WHERE created_at>=?").get(year + '-01-01').n + 1;
      const id = Number(db.prepare('INSERT INTO transfers(number,from_wh,to_wh,note,driver,vehicle,created_at,created_by) VALUES(?,?,?,?,?,?,?,?)').run(`GT ${year}/${String(n).padStart(3, '0')}`, body.from, body.to, String(body.note || '').slice(0, 300), String(body.driver || '').slice(0, 100), String(body.vehicle || '').slice(0, 100), new Date().toISOString(), me.name).lastInsertRowid);
      for (const l of body.lines) db.prepare('INSERT INTO transfer_lines(transfer_id,item_id,qty) VALUES(?,?,?)').run(id, l.item_id, l.qty);
      return send(res, 201, full(get(id)));
    }
    if (parts[1] && /^\d+$/.test(parts[1])) {
      const t = get(+parts[1]);
      if (parts[2] === 'guia.pdf' && method === 'GET') return send(res, 200, await transferPdf(full({ ...t })), { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="guia-${t.number.replace(/\W+/g, '-')}.pdf"`, 'Cache-Control': 'no-store' });
      if (parts[2] === 'send' && method === 'POST') {
        need(t.status === 'preparada', 'Esta transferência já foi enviada ou cancelada.');
        const lines = db.prepare('SELECT l.*, i.name FROM transfer_lines l JOIN items i ON i.id=l.item_id WHERE transfer_id=?').all(t.id);
        for (const l of lines) need(stockIn(l.item_id, t.from_wh) >= l.qty, `Stock insuficiente de "${l.name}" na origem (${stockIn(l.item_id, t.from_wh)}).`);
        db.exec('BEGIN');
        try {
          for (const l of lines) { const left = stockIn(l.item_id, t.from_wh) - l.qty; if (left === 0) db.prepare('DELETE FROM item_stock WHERE item_id=? AND warehouse_id=?').run(l.item_id, t.from_wh); else db.prepare('UPDATE item_stock SET qty=? WHERE item_id=? AND warehouse_id=?').run(left, l.item_id, t.from_wh); }
          db.prepare("UPDATE transfers SET status='em transporte', sent_at=?, sent_by=? WHERE id=?").run(new Date().toISOString(), me.name, t.id); db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return send(res, 200, full(get(t.id)));
      }
      if (parts[2] === 'receive' && method === 'POST') {
        need(t.status === 'em transporte', 'Só se pode receber uma transferência em transporte.');
        const lines = db.prepare('SELECT * FROM transfer_lines WHERE transfer_id=?').all(t.id), got = body.received && typeof body.received === 'object' ? body.received : {};
        db.exec('BEGIN');
        try {
          for (const l of lines) {
            const q = got[l.item_id] === undefined ? l.qty : got[l.item_id]; need(Number.isInteger(q) && q >= 0 && q <= l.qty, 'Quantidade recebida inválida.');
            db.prepare('UPDATE transfer_lines SET recv_qty=? WHERE transfer_id=? AND item_id=?').run(q, t.id, l.item_id);
            if (q > 0) db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(l.item_id, t.to_wh, q);
          }
          db.prepare("UPDATE transfers SET status='recebida', received_at=?, received_by=? WHERE id=?").run(new Date().toISOString(), me.name, t.id); db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return send(res, 200, full(get(t.id)));
      }
      if (parts[2] === 'cancel' && method === 'POST') {
        need(['preparada', 'em transporte'].includes(t.status), 'Esta transferência já está fechada.');
        db.exec('BEGIN');
        try {
          if (t.status === 'em transporte') for (const l of db.prepare('SELECT * FROM transfer_lines WHERE transfer_id=?').all(t.id)) db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(l.item_id, t.from_wh, l.qty);
          db.prepare("UPDATE transfers SET status='cancelada' WHERE id=?").run(t.id); db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return send(res, 200, full(get(t.id)));
      }
    }
  }
  if (parts[0] === 'checks' && parts[1]) {   // saída e devolução de material de um projeto (staff ou colaborador da equipa)
    const pid = +parts[1], pr = db.prepare("SELECT id, name, status FROM projects WHERE id=? AND status<>'Cancelado'").get(pid);
    if (!pr) throw new HttpError(404, 'Projeto não encontrado.');
    if (me.role === 'funcionario') need(onCrew(pid), 'Não está na equipa deste projeto.');
    const rows = () => db.prepare(`SELECT l.item_id, i.name, SUM(l.qty) qty, COALESCE(c.out_qty,0) out_qty, COALESCE(c.in_qty,0) in_qty, c.out_by, c.out_at, c.in_by, c.in_at FROM lines l JOIN items i ON i.id=l.item_id JOIN warehouses w ON w.id=l.warehouse_id AND w.external=0 LEFT JOIN project_checks c ON c.project_id=l.project_id AND c.item_id=l.item_id WHERE l.project_id=? GROUP BY l.item_id ORDER BY i.name`).all(pid).map(r => ({ ...r }));
    if (parts[2] === 'sheet.pdf' && method === 'GET') return send(res, 200, await loadSheetPdf(getProject(pid)), { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="folha-de-carga-${pid}.pdf"`, 'Cache-Control': 'no-store' });
    if (method === 'GET') return send(res, 200, { project: pr, rows: rows() });
    if (method === 'POST') {
      if (typeof body.op === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.op)) {   // ação feita sem rede e reenviada: não aplicar duas vezes
        if (db.prepare('SELECT 1 FROM ops_done WHERE op=?').get(body.op)) return send(res, 200, { project: pr, rows: rows() });
        db.prepare('INSERT INTO ops_done(op,at) VALUES(?,?)').run(body.op, new Date().toISOString()); db.prepare("DELETE FROM ops_done WHERE at<?").run(new Date(Date.now() - 14 * 864e5).toISOString());
      }
      const row = rows().find(r => r.item_id === body.item_id);
      need(row, 'Este material não faz parte do projeto.');
      need(['out', 'in'].includes(body.mode), 'Modo inválido.');
      const cur = body.mode === 'out' ? row.out_qty : row.in_qty, want = body.delta !== undefined ? cur + body.delta : body.qty;
      need(Number.isInteger(want) && want >= 0, 'Quantidade inválida.');
      need(body.mode === 'out' ? want <= row.qty : want <= row.out_qty, body.mode === 'out' ? `Só estão reservadas ${row.qty} unidades.` : `Só saíram ${row.out_qty} unidades.`);
      const now = new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO project_checks(project_id,item_id) VALUES(?,?)').run(pid, row.item_id);
      if (body.mode === 'out') db.prepare('UPDATE project_checks SET out_qty=?, out_by=?, out_at=? WHERE project_id=? AND item_id=?').run(want, me.name, now, pid, row.item_id);
      else db.prepare('UPDATE project_checks SET in_qty=?, in_by=?, in_at=? WHERE project_id=? AND item_id=?').run(want, me.name, now, pid, row.item_id);
      return send(res, 200, { project: pr, rows: rows() });
    }
  }
  if (parts[0] === 'files' && parts[1] && method === 'GET') {
    const f = db.prepare('SELECT * FROM project_files WHERE id=?').get(+parts[1]);
    if (!f) throw new HttpError(404, 'Ficheiro não encontrado.');
    if (me.role === 'funcionario' && !(f.visible_crew && onCrew(f.project_id))) throw new HttpError(403, 'Sem acesso a este ficheiro.');
    return sendFile(res, f);
  }
  /* Agenda do colaborador: só o que a equipa precisa de saber (sem valores). A "assinatura" resume local, datas, horários e chamada; se mudar depois de confirmada, o colaborador vê "alterado". */
  const myEmp = () => me.role === 'funcionario' ? (db.prepare('SELECT employee_id FROM users WHERE id=?').get(me.id)?.employee_id || null) : null;
  const myCrewInfo = (pid, emp) => {
    const pe = db.prepare('SELECT COALESCE(NULLIF(pe.role,\'\'), e.role) AS role, pe.vehicle, pe.call_time, pe.end_time, pe.ack_at, pe.ack_sig FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=? AND pe.employee_id=?').get(pid, emp);
    if (!pe) return null;
    return { role: pe.role, vehicle: pe.vehicle, call_time: pe.call_time, end_time: pe.end_time, acked_at: pe.ack_at || null, changed: !!pe.ack_at && pe.ack_sig !== crewSig(pid, emp) };
  };
  if (parts[0] === 'my-ical') {   // calendário pessoal do colaborador (só as escalas dele, sem valores)
    const emp = myEmp(); need(emp, 'A sua conta ainda não está ligada a uma ficha de colaborador.');
    const key = 'ical_emp_' + emp;
    if (method === 'POST') {
      const tok = body.enable === false ? '' : crypto.randomBytes(18).toString('base64url');
      db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, tok);
      return send(res, 200, { token: tok });
    }
    return send(res, 200, { token: db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || '' });
  }
  if (parts[0] === 'my-agenda' && method === 'GET') {
    const emp = myEmp(), today = new Date().toISOString().slice(0, 10);
    if (!emp) return send(res, 200, { linked: false, rows: [], phone: coInfo().phone });
    const rows = db.prepare("SELECT p.id, p.name, p.start, p.end, p.status, p.location FROM project_employees pe JOIN projects p ON p.id=pe.project_id WHERE pe.employee_id=? AND p.status IN ('Pendente','Confirmado') AND p.end>=? ORDER BY p.start, p.id LIMIT 30").all(emp, today);
    return send(res, 200, { linked: true, phone: coInfo().phone, rows: rows.map(r => ({ ...r, ...myCrewInfo(r.id, emp), schedule: db.prepare('SELECT day, start_time, end_time, label FROM project_schedule WHERE project_id=? ORDER BY day, start_time, id').all(r.id).map(x => ({ ...x })) })) });
  }
  if (parts[0] === 'my-projects' && parts[1] && parts[2] === 'ack' && method === 'POST') {
    const pid = +parts[1], emp = myEmp(); need(emp && onCrew(pid), 'Não está na equipa deste projeto.');
    db.prepare('UPDATE project_employees SET ack_at=?, ack_sig=? WHERE project_id=? AND employee_id=?').run(new Date().toISOString(), crewSig(pid, emp), pid, emp);
    return send(res, 200, { ok: true });
  }
  if (parts[0] === 'my-projects' && parts[1] && parts[2] === 'processo.pdf' && method === 'GET') {
    const pid = +parts[1]; if (me.role === 'funcionario') need(onCrew(pid), 'Não está na equipa deste projeto.');
    const pr = db.prepare("SELECT * FROM projects WHERE id=? AND status<>'Cancelado'").get(pid); if (!pr) throw new HttpError(404, 'Projeto não encontrado.');
    return send(res, 200, await crewSheetPdf(pr), { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="processo.pdf"', 'Cache-Control': 'private, no-store' });
  }
  if (parts[0] === 'my-projects' && parts[1] && method === 'GET') {
    const pid = +parts[1];
    if (me.role === 'funcionario') need(onCrew(pid), 'Não está na equipa deste projeto.');
    const p = db.prepare("SELECT id, name, start, end, status, location, lodging, meals FROM projects WHERE id=? AND status<>'Cancelado'").get(pid);
    if (!p) throw new HttpError(404, 'Projeto não encontrado.');
    const emp = myEmp();
    return send(res, 200, { ...p, mine: emp ? myCrewInfo(pid, emp) : null, phone: coInfo().phone, schedule: db.prepare('SELECT day, start_time, end_time, label FROM project_schedule WHERE project_id=? ORDER BY day, start_time, id').all(pid).map(x => ({ ...x })), files: filesOf(pid).filter(f => f.visible_crew).map(({ share_token, ...f }) => f),
      crew: db.prepare("SELECT e.name, COALESCE(NULLIF(pe.role,''), e.role) AS role, pe.vehicle FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=? ORDER BY e.name").all(pid).map(r => ({ ...r })) });
  }
  if (parts[0] === 'my-projects' && method === 'GET') {   // lista mínima, sem valores, para escolher o projeto de uma despesa
    const emp = db.prepare('SELECT employee_id FROM users WHERE id=?').get(me.id)?.employee_id;
    const mine = me.role === 'funcionario' && emp;   // com ficha ligada, só os projetos em que está na equipa
    return send(res, 200, db.prepare(`SELECT id, name, start, end, status FROM projects WHERE status IN ('Pendente','Confirmado','Efetuado') ${mine ? 'AND id IN (SELECT project_id FROM project_employees WHERE employee_id=?)' : ''} ORDER BY start DESC LIMIT 100`).all(...(mine ? [emp] : [])).map(r => ({ ...r })));
  }
  const myEmployee = () => db.prepare('SELECT employee_id FROM users WHERE id=?').get(me.id)?.employee_id || null;
  if (parts[0] === 'my-work' && method === 'GET') {   // dias de trabalho do colaborador e valor a receber (sem valores cobrados ao cliente)
    const emp = myEmployee();
    if (!emp) return send(res, 200, { linked: false, rows: [] });
    const rows = db.prepare(`SELECT p.id AS project_id, p.name, p.start, p.end, p.status, pe.days, pe.cost_cents, COALESCE(NULLIF(pe.role,''), e.role) AS role FROM project_employees pe
      JOIN projects p ON p.id=pe.project_id JOIN employees e ON e.id=pe.employee_id WHERE pe.employee_id=? AND p.status<>'Cancelado' ORDER BY p.start DESC`).all(emp);
    const rec = db.prepare('SELECT id, project_id, status, declared_cents, note, paid_at FROM payment_receipts WHERE employee_id=? ORDER BY id DESC').all(emp);
    const today = new Date().toISOString().slice(0, 10);
    return send(res, 200, { linked: true, rows: rows.map(r => ({ project_id: r.project_id, name: r.name, start: r.start, end: r.end, status: r.status, role: r.role, days: r.days, due_cents: r.days * r.cost_cents,
      can_submit: r.status === 'Efetuado' || r.end <= today, receipt: rec.find(x => x.project_id === r.project_id) || null })) });
  }
  if (parts[0] === 'receipts') {
    const id = +parts[1], isAdmin = me.role === 'admin';
    const cols = 'r.id, r.project_id, p.name AS project, r.employee_id, e.name AS employee, r.user_id, r.days, r.due_cents, r.declared_cents, r.file_type, r.file_name, r.status, r.note, r.decided_by, r.paid_at, r.created_at';
    if (method === 'GET' && !parts[1]) {
      const rows = !isAdmin
        ? db.prepare(`SELECT ${cols} FROM payment_receipts r JOIN projects p ON p.id=r.project_id JOIN employees e ON e.id=r.employee_id WHERE r.user_id=? ORDER BY r.id DESC`).all(me.id)
        : db.prepare(`SELECT ${cols} FROM payment_receipts r JOIN projects p ON p.id=r.project_id JOIN employees e ON e.id=r.employee_id ORDER BY (r.status='enviado') DESC, r.id DESC LIMIT 500`).all();
      return send(res, 200, rows.map(r => ({ ...r })));
    }
    if (method === 'GET' && parts[2] === 'file') {
      const r = db.prepare('SELECT user_id, file, file_type, file_name FROM payment_receipts WHERE id=?').get(id);
      if (!r) throw new HttpError(404, 'Recibo não encontrado.');
      if (!isAdmin && r.user_id !== me.id) throw new HttpError(403, 'Sem acesso.');
      return send(res, 200, Buffer.from(r.file), { 'Content-Type': r.file_type, 'Content-Disposition': `inline; filename="${String(r.file_name || 'recibo').replace(/[^\w.\-]+/g, '_')}"`, 'Cache-Control': 'private, no-store' });
    }
    if (method === 'POST' && !parts[1]) {
      const emp = myEmployee();
      need(emp, 'A sua conta ainda não está ligada à sua ficha de colaborador. Peça ao administrador.');
      need(int(body.project_id, 1), 'Escolha o projeto.');
      const pe = db.prepare('SELECT pe.days, pe.cost_cents, p.status, p."end" AS pend FROM project_employees pe JOIN projects p ON p.id=pe.project_id WHERE pe.project_id=? AND pe.employee_id=?').get(body.project_id, emp);
      need(pe, 'Não está na equipa deste projeto.');
      need(pe.status !== 'Cancelado' && (pe.status === 'Efetuado' || pe.pend <= new Date().toISOString().slice(0, 10)), 'Só pode enviar o recibo depois de o projeto terminar.');
      need(!db.prepare("SELECT 1 FROM payment_receipts WHERE project_id=? AND employee_id=? AND status IN ('enviado','pago')").get(body.project_id, emp), 'Já enviou o recibo deste projeto.');
      need(int(body.declared_cents, 1) && body.declared_cents <= 10000000, 'Indique o valor do recibo.');
      const m = /^data:(application\/pdf|image\/png|image\/jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(body.file || '');
      need(m, 'Envie o recibo em PDF, PNG ou JPG.');
      const buf = Buffer.from(m[2], 'base64'), type = m[1];
      need(buf.length > 100 && buf.length <= 1.7e6, 'O ficheiro é demasiado grande (máximo 1,7 MB).');
      need((type === 'application/pdf' && buf.slice(0, 4).toString() === '%PDF') || (type === 'image/png' && buf[0] === 0x89 && buf[1] === 0x50) || (type === 'image/jpeg' && buf[0] === 0xff && buf[1] === 0xd8), 'Ficheiro inválido.');
      const name = typeof body.file_name === 'string' ? body.file_name.slice(0, 100) : '';
      const r = db.prepare('INSERT INTO payment_receipts(project_id,employee_id,user_id,reporter,days,due_cents,declared_cents,file,file_type,file_name,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(body.project_id, emp, me.id, me.name, pe.days, pe.days * pe.cost_cents, body.declared_cents, buf, type, name, new Date().toISOString());
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
    if (method === 'DELETE' && parts[1]) {
      const r = db.prepare('SELECT user_id, status FROM payment_receipts WHERE id=?').get(id);
      if (!r) throw new HttpError(404, 'Recibo não encontrado.');
      if (!isAdmin) need(r.user_id === me.id && r.status !== 'pago', 'Não pode apagar este recibo.');
      db.prepare('DELETE FROM payment_receipts WHERE id=?').run(id); return send(res, 200, { ok: true });
    }
    if (method === 'PUT' && parts[1]) {
      admin();
      need(['enviado', 'pago', 'recusado'].includes(body.status), 'Estado inválido.');
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
      const r = db.prepare('UPDATE payment_receipts SET status=?, note=?, decided_by=?, paid_at=? WHERE id=?')
        .run(body.status, note, body.status === 'enviado' ? '' : me.name, body.status === 'pago' ? new Date().toISOString() : null, id);
      if (!r.changes) throw new HttpError(404, 'Recibo não encontrado.');
      return send(res, 200, { ok: true });
    }
  }
  if (parts[0] === 'expenses') {
    const id = +parts[1], isAdmin = me.role === 'admin';
    const cols = 'e.id, e.project_id, p.name AS project, e.user_id, e.reporter, e.kind, e.description, e.amount_cents, e.spent_on, (e.receipt IS NOT NULL) AS has_receipt, e.status, e.decided_by, e.note, e.bill_cents, e.reimbursed, e.created_at';
    if (method === 'GET' && !parts[1]) {
      const rows = !isAdmin ? db.prepare(`SELECT ${cols} FROM expenses e JOIN projects p ON p.id=e.project_id WHERE e.user_id=? ORDER BY e.id DESC LIMIT 300`).all(me.id)
        : db.prepare(`SELECT ${cols} FROM expenses e JOIN projects p ON p.id=e.project_id ORDER BY (e.status='pendente') DESC, e.id DESC LIMIT 500`).all();
      return send(res, 200, rows.map(r => ({ ...r, has_receipt: !!r.has_receipt })));
    }
    if (method === 'GET' && parts[2] === 'receipt') {
      const r = db.prepare('SELECT user_id, receipt, receipt_type FROM expenses WHERE id=?').get(id);
      if (!r || !r.receipt) throw new HttpError(404, 'Sem foto.');
      if (!isAdmin && r.user_id !== me.id) throw new HttpError(403, 'Sem acesso.');
      return send(res, 200, Buffer.from(r.receipt), { 'Content-Type': r.receipt_type, 'Cache-Control': 'private, no-store' });
    }
    if (method === 'POST' && !parts[1]) {
      need(int(body.project_id, 1) && db.prepare("SELECT 1 FROM projects WHERE id=? AND status<>'Cancelado'").get(body.project_id), 'Escolha o projeto.');
      need(EXPENSE_KINDS.includes(body.kind), 'Escolha o tipo de despesa.');
      need(int(body.amount_cents, 1) && body.amount_cents <= 10000000, 'Indique o valor da despesa.');
      need(isDate(body.spent_on), 'Indique a data da despesa.');
      const desc = typeof body.description === 'string' ? body.description.trim().slice(0, 300) : '';
      let buf = null, type = '';
      if (body.receipt) {
        const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(body.receipt);
        need(m, 'A foto tem de ser PNG ou JPG.');
        buf = Buffer.from(m[2], 'base64'); type = m[1];
        need(buf.length > 100 && buf.length <= 1.2e6, 'A foto é demasiado grande.');
        need((type === 'image/png' && buf[0] === 0x89 && buf[1] === 0x50) || (type === 'image/jpeg' && buf[0] === 0xff && buf[1] === 0xd8), 'Ficheiro de imagem inválido.');
      }
      const r = db.prepare('INSERT INTO expenses(project_id,user_id,reporter,kind,description,amount_cents,spent_on,receipt,receipt_type,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(body.project_id, me.id, me.name, body.kind, desc, body.amount_cents, body.spent_on, buf, type, new Date().toISOString());
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
    if (method === 'DELETE' && parts[1]) {   // o autor apaga enquanto está pendente; o administrador apaga sempre
      const r = db.prepare('SELECT user_id, status FROM expenses WHERE id=?').get(id);
      if (!r) throw new HttpError(404, 'Despesa não encontrada.');
      if (!isAdmin) { need(r.user_id === me.id && r.status === 'pendente', 'Só pode apagar as suas despesas pendentes.'); }
      db.prepare('DELETE FROM expenses WHERE id=?').run(id); return send(res, 200, { ok: true });
    }
    if (method === 'PUT' && parts[1]) {
      admin();
      const r = db.prepare('SELECT * FROM expenses WHERE id=?').get(id);
      if (!r) throw new HttpError(404, 'Despesa não encontrada.');
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : r.note;
      if (body.status !== undefined) {
        need(['aprovada', 'recusada', 'pendente'].includes(body.status), 'Estado inválido.');
        const bill = body.status === 'aprovada' ? (body.bill_cents ?? 0) : 0;
        need(int(bill, 0) && bill <= 10000000, 'Valor a faturar inválido.');
        db.prepare('UPDATE expenses SET status=?, note=?, bill_cents=?, decided_by=?, decided_at=?, reimbursed=? WHERE id=?')
          .run(body.status, note, bill, body.status === 'pendente' ? '' : me.name, body.status === 'pendente' ? null : new Date().toISOString(), body.status === 'aprovada' ? r.reimbursed : 0, id);
      } else if (body.reimbursed !== undefined) {
        need(r.status === 'aprovada', 'Só se reembolsam despesas aprovadas.');
        db.prepare('UPDATE expenses SET reimbursed=? WHERE id=?').run(body.reimbursed ? 1 : 0, id);
      } else if (body.bill_cents !== undefined) {
        need(r.status === 'aprovada' && int(body.bill_cents, 0) && body.bill_cents <= 10000000, 'Valor a faturar inválido.');
        db.prepare('UPDATE expenses SET bill_cents=? WHERE id=?').run(body.bill_cents, id);
      }
      return send(res, 200, { ok: true });
    }
  }

  if (parts[0] === 'employee-categories') {
    const id = +parts[1];
    if (method === 'GET') return send(res, 200, db.prepare('SELECT c.id, c.name, c.cost_day_cents, c.rate_day_cents, (SELECT COUNT(*) FROM employees e WHERE e.category_id=c.id) AS employees FROM employee_categories c ORDER BY c.name COLLATE NOCASE').all().map(r => ({ ...r })));
    admin();
    const name = () => { need(str(body.name, 60), 'Indique o nome da categoria (até 60 letras).'); return body.name.trim(); };
    try {
      const money = k => { const v = body[k] ?? 0; need(int(v, 0, 1e8), 'Valor inválido.'); return v; };
      if (method === 'POST') return send(res, 201, { id: Number(db.prepare('INSERT INTO employee_categories(name,cost_day_cents,rate_day_cents) VALUES(?,?,?)').run(name(), money('cost_day_cents'), money('rate_day_cents')).lastInsertRowid) });
      if (method === 'PUT') {
        const cat = db.prepare('SELECT * FROM employee_categories WHERE id=?').get(id);
        if (!cat) throw new HttpError(404, 'Categoria não encontrada.');
        if (body.name !== undefined) db.prepare('UPDATE employee_categories SET name=? WHERE id=?').run(name(), id);
        let applied = 0;
        if (body.cost_day_cents !== undefined || body.rate_day_cents !== undefined) {   // valores da categoria: aplicam-se a todos os colaboradores dela
          const cost = body.cost_day_cents !== undefined ? money('cost_day_cents') : cat.cost_day_cents, rate = body.rate_day_cents !== undefined ? money('rate_day_cents') : cat.rate_day_cents;
          db.prepare('UPDATE employee_categories SET cost_day_cents=?, rate_day_cents=? WHERE id=?').run(cost, rate, id);
          if (body.cost_day_cents !== undefined) applied = db.prepare("UPDATE employees SET cost_day_cents=? WHERE category_id=? AND contract<>'contrato'").run(cost, id).changes;   // contratados têm o custo calculado do salário
          if (body.rate_day_cents !== undefined) applied = Math.max(applied, db.prepare('UPDATE employees SET rate_day_cents=? WHERE category_id=?').run(rate, id).changes);
        }
        return send(res, 200, { ok: true, applied });
      }
      if (method === 'DELETE') {
        db.prepare('UPDATE employees SET category_id=NULL WHERE category_id=?').run(id);   // os colaboradores ficam sem categoria
        db.prepare('DELETE FROM employee_categories WHERE id=?').run(id); return send(res, 200, { ok: true });
      }
    } catch (e) { if (/UNIQUE/.test(String(e.message))) throw new HttpError(409, 'Já existe uma categoria com esse nome.'); throw e; }
  }

  if (parts[0] === 'absences') {   // férias e ausências dos colaboradores (para avisar de conflitos no planeamento)
    if (me.role === 'funcionario') throw new HttpError(403, 'Sem acesso.');
    if (method === 'GET') return send(res, 200, db.prepare('SELECT a.id, a.employee_id, a.from_date, a.to_date, a.reason, a.self FROM employee_absences a WHERE a.to_date>=? ORDER BY a.from_date').all(new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10)).map(r => ({ ...r })));
    if (method === 'POST') {
      need(int(body.employee_id, 1) && db.prepare('SELECT 1 FROM employees WHERE id=?').get(body.employee_id), 'Colaborador inválido.');
      const isD = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
      need(isD(body.from_date) && isD(body.to_date) && body.to_date >= body.from_date, 'Indique as datas (a data final não pode ser anterior à inicial).');
      need(typeof (body.reason ?? '') === 'string' && (body.reason ?? '').length <= 200, 'Motivo demasiado longo.');
      db.prepare('INSERT INTO employee_absences(employee_id,from_date,to_date,reason,created_by,created_at) VALUES(?,?,?,?,?,?)').run(body.employee_id, body.from_date, body.to_date, String(body.reason ?? '').trim(), me.name, new Date().toISOString());
      return send(res, 201, { ok: true });
    }
    if (method === 'DELETE' && parts[1]) { db.prepare('DELETE FROM employee_absences WHERE id=?').run(+parts[1]); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'bonuses') {   // prémios dos colaboradores
    admin();
    if (method === 'GET') {
      const eid = +url.searchParams.get('employee') || 0;
      return send(res, 200, db.prepare(`SELECT b.id, b.employee_id, b.amount_cents, b.month, b.reason, b.project_id, p.name AS project FROM employee_bonuses b LEFT JOIN projects p ON p.id=b.project_id ${eid ? 'WHERE b.employee_id=?' : ''} ORDER BY b.month DESC, b.id DESC LIMIT 500`).all(...(eid ? [eid] : [])).map(r => ({ ...r })));
    }
    if (method === 'POST') {
      need(int(body.employee_id, 1) && db.prepare('SELECT 1 FROM employees WHERE id=?').get(body.employee_id), 'Colaborador inválido.');
      need(int(body.amount_cents, 1, 1e8), 'Indique o valor do prémio.');
      need(typeof body.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.month), 'Indique o mês.');
      need(body.project_id == null || (int(body.project_id, 1) && getProject(body.project_id)), 'Projeto inválido.');
      need(typeof (body.reason ?? '') === 'string' && (body.reason ?? '').length <= 200, 'Motivo demasiado longo.');
      db.prepare('INSERT INTO employee_bonuses(employee_id,amount_cents,month,reason,project_id,created_by,created_at) VALUES(?,?,?,?,?,?,?)').run(body.employee_id, body.amount_cents, body.month, String(body.reason ?? '').trim(), body.project_id ?? null, me.name, new Date().toISOString());
      return send(res, 201, { ok: true });
    }
    if (method === 'DELETE' && parts[1]) { db.prepare('DELETE FROM employee_bonuses WHERE id=?').run(+parts[1]); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'forecast') {   // previsão de tesouraria dos próximos meses (só administradores)
    admin();
    if (method === 'PUT') {
      need(Number.isInteger(body.start_cents) && Math.abs(body.start_cents) <= 1e11, 'Saldo inválido.');
      db.prepare("INSERT INTO settings(key,value) VALUES('cash_start_cents',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(body.start_cents));
      return send(res, 200, { ok: true });
    }
    const today = new Date().toISOString().slice(0, 10), N = Math.min(Math.max(+url.searchParams.get('months') || 6, 3), 12), ci = coInfo();
    const mAt = i => { const d = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 + i, 1)); return d.toISOString().slice(0, 7); };
    const months = Array.from({ length: N }, (_, i) => ({ month: mAt(i), in_cents: 0, overdue_cents: 0, pipeline_cents: 0, out: { salaries: 0, bonuses: 0, purchases: 0, pending: 0, projects: 0 } }));
    const slot = d => { const m = String(d).slice(0, 7); const i = months.findIndex(x => x.month === m); return d < today ? 0 : i; };   // vencido conta no mês atual
    const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    for (const p of db.prepare("SELECT * FROM projects WHERE status IN ('Confirmado','Efetuado','Pendente','Orçamento enviado')").all()) {
      const full = fullProject({ ...p }), firm = FIRM.includes(p.status), t = full.totals;
      const pays = full.payments, unpaid = pays.filter(y => !y.paid_at);
      if (firm) {
        if (pays.length) for (const y of unpaid) { const i = slot(y.due_on); if (i >= 0) { months[i].in_cents += y.amount_cents; if (y.due_on < today) months[i].overdue_cents += y.amount_cents; } }
        else if (p.pay_status !== 'pago') { const due = addDays(p.end, ci.balance_days), i = slot(due < today ? today : due); if (i >= 0) months[i].in_cents += t.total; }
      } else { const i = slot(addDays(p.end, ci.balance_days) < today ? today : addDays(p.end, ci.balance_days)); if (i >= 0) months[i].pipeline_cents += t.total; }
      if (firm && p.end >= today) {   // custos variáveis do evento, no mês em que acaba
        const i = slot(p.end); if (i >= 0) {
          const freelance = db.prepare("SELECT COALESCE(SUM(pe.days*pe.cost_cents),0) n FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=? AND e.contract<>'contrato'").get(p.id).n;
          months[i].out.projects += (t.subcontracted ? t.sub_cost : t.ext_cost) + (t.art_fee - t.commission) + freelance + t.trip_cost;
        }
      }
    }
    const fixed = db.prepare("SELECT salary_cents, charges_bp FROM employees WHERE contract='contrato'").all().reduce((s, e) => s + Math.round(e.salary_cents * (1 + e.charges_bp / 10000)), 0);
    months.forEach(m => { m.out.salaries = fixed; m.out.bonuses = db.prepare('SELECT COALESCE(SUM(amount_cents),0) n FROM employee_bonuses WHERE month=?').get(m.month).n; });
    for (const b of db.prepare("SELECT qty, unit_cents, due_on FROM purchases WHERE pay_status='por pagar'").all()) { const i = b.due_on ? slot(b.due_on) : 0; if (i >= 0) months[i].out.purchases += b.qty * b.unit_cents; }
    months[0].out.pending += db.prepare("SELECT COALESCE(SUM(declared_cents),0) n FROM payment_receipts WHERE status='enviado'").get().n + db.prepare("SELECT COALESCE(SUM(amount_cents),0) n FROM expenses WHERE status='aprovada' AND reimbursed=0").get().n;
    const start = getSetting('cash_start_cents'); let bal = start;
    for (const m of months) { m.out_cents = Object.values(m.out).reduce((a, b) => a + b, 0); m.net_cents = m.in_cents - m.out_cents; bal += m.net_cents; m.balance_cents = bal; }
    return send(res, 200, { start_cents: start, months });
  }
  if (parts[0] === 'payroll' && method === 'GET') {   // folha mensal dos colaboradores a contrato: custo fixo, prémios e quanto já está alocado a projetos
    admin();
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(url.searchParams.get('month') || '') ? url.searchParams.get('month') : new Date().toISOString().slice(0, 7);
    const rows = db.prepare("SELECT id, name, role, salary_cents, charges_bp, work_days, cost_day_cents FROM employees WHERE contract='contrato' ORDER BY name").all().map(e => {
      const fixed = Math.round(e.salary_cents * (1 + e.charges_bp / 10000));
      const bonus = db.prepare('SELECT COALESCE(SUM(amount_cents),0) n FROM employee_bonuses WHERE employee_id=? AND month=?').get(e.id, month).n;
      const alloc = db.prepare("SELECT COALESCE(SUM(pe.days*pe.cost_cents),0) n, COALESCE(SUM(pe.days),0) d FROM project_employees pe JOIN projects p ON p.id=pe.project_id WHERE pe.employee_id=? AND p.status<>'Cancelado' AND substr(p.start,1,7)=?").get(e.id, month);
      return { id: e.id, name: e.name, role: e.role, salary_cents: e.salary_cents, fixed_cents: fixed, bonus_cents: bonus, days: alloc.d, alloc_cents: Math.min(alloc.n, fixed), idle_cents: Math.max(0, fixed - alloc.n), cost_day_cents: e.cost_day_cents };
    });
    const sum = k => rows.reduce((t, r) => t + r[k], 0);
    return send(res, 200, { month, rows, totals: { fixed_cents: sum('fixed_cents'), bonus_cents: sum('bonus_cents'), alloc_cents: sum('alloc_cents'), idle_cents: sum('idle_cents') } });
  }
  if (parts[0] === 'employees') {
    const id = +parts[1];
    if (parts[2] === 'photo' && method === 'GET') {
      if (me.role === 'funcionario') throw new HttpError(403, 'Sem acesso.');
      const ph = db.prepare('SELECT data, type FROM employee_photos WHERE employee_id=?').get(id);
      if (!ph) throw new HttpError(404, 'Sem foto.');
      return send(res, 200, Buffer.from(ph.data), { 'Content-Type': ph.type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' });
    }
    if (method === 'GET') return send(res, 200, db.prepare('SELECT e.*, (SELECT u.email FROM users u WHERE u.employee_id=e.id LIMIT 1) AS access_email, EXISTS(SELECT 1 FROM employee_photos p WHERE p.employee_id=e.id) AS has_photo FROM employees e ORDER BY e.name').all().map(r => ({ ...r, has_photo: !!r.has_photo, access_pw: me.role === 'admin' ? r.access_pw : '' })));
    admin();
    if (parts[2] === 'photo') {
      if (method === 'DELETE') { db.prepare('DELETE FROM employee_photos WHERE employee_id=?').run(id); return send(res, 200, { ok: true }); }
      if (method === 'PUT') {
        need(db.prepare('SELECT 1 FROM employees WHERE id=?').get(id), 'Colaborador não encontrado.');
        const m = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(body.data || ''); need(m, 'Use uma foto JPG ou PNG.');
        const buf = Buffer.from(m[2], 'base64'); need(buf.length > 0 && buf.length <= 400e3, 'A foto é demasiado grande.');
        need(m[1] === 'image/jpeg' ? (buf[0] === 0xff && buf[1] === 0xd8) : (buf[0] === 0x89 && buf[1] === 0x50), 'O ficheiro não é uma imagem válida.');
        db.prepare('INSERT INTO employee_photos(employee_id,data,type) VALUES(?,?,?) ON CONFLICT(employee_id) DO UPDATE SET data=excluded.data, type=excluded.type').run(id, buf, m[1]);
        return send(res, 200, { ok: true });
      }
    }
    if (parts[2] === 'access') {   // credenciais de acesso do colaborador (perfil colaborador): criar, repor palavra-passe ou retirar
      const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(id); if (!emp) throw new HttpError(404, 'Colaborador não encontrado.');
      const u = db.prepare('SELECT * FROM users WHERE employee_id=?').get(id);
      if (method === 'DELETE') { if (u) db.prepare('DELETE FROM users WHERE id=?').run(u.id); db.prepare("UPDATE employees SET access_pw='' WHERE id=?").run(id); return send(res, 200, { ok: true }); }
      if (method === 'POST') {
        const pw = Array.from(crypto.randomBytes(10), b => 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 55]).join('');
        if (u) { db.prepare('UPDATE users SET pw=? WHERE id=?').run(hashPw(pw), u.id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); db.prepare('UPDATE employees SET access_pw=? WHERE id=?').run(pw, id); return send(res, 200, { email: u.email, password: pw, created: false }); }
        checkUserLimit();
        const email = String(body.email || emp.email || '').trim().toLowerCase();
        need(/^\S+@\S+\.\S+$/.test(email), 'Indique um email válido para o acesso.');
        try { db.prepare("INSERT INTO users(email,name,role,pw,employee_id) VALUES(?,?,'funcionario',?,?)").run(email, emp.name, hashPw(pw), id); }
        catch { throw new HttpError(409, 'Já existe um utilizador com esse email.'); }
        db.prepare('UPDATE employees SET access_pw=? WHERE id=?').run(pw, id);
        return send(res, 201, { email, password: pw, created: true });
      }
    }
    const cur = id ? db.prepare('SELECT * FROM employees WHERE id=?').get(id) : null;
    const clean = () => {
      const contract = body.contract ?? cur?.contract ?? 'recibo', salary = body.salary_cents ?? cur?.salary_cents ?? 0, chg = body.charges_bp ?? cur?.charges_bp ?? 2375, wd = body.work_days ?? cur?.work_days ?? 22;
      need(['recibo', 'contrato'].includes(contract), 'Tipo de contrato inválido.');
      need(int(salary, 0, 1e8) && int(chg, 0, 10000) && int(wd, 1, 31), 'Verifique o salário, os encargos e os dias úteis.');
      if (contract === 'contrato') need(salary > 0, 'Indique o salário mensal.');
      const catRow = body.category_id ? db.prepare('SELECT cost_day_cents, rate_day_cents FROM employee_categories WHERE id=?').get(body.category_id) : null;   // sem valor próprio: usa o da categoria
      const cost = contract === 'contrato' ? Math.round(salary * (1 + chg / 10000) / wd) : (body.cost_day_cents || catRow?.cost_day_cents || 0);
      const rate = body.rate_day_cents || catRow?.rate_day_cents || 0;
      need(str(body.name) && int(cost) && int(rate), 'Indique nome, valor pago por dia e valor cobrado por dia.');
      const o = (f, n = 200) => String(body[f] ?? '').slice(0, n);
      const cat = body.category_id ?? null;
      need(cat === null || (int(cat, 1) && db.prepare('SELECT 1 FROM employee_categories WHERE id=?').get(cat)), 'Categoria inválida.');
      return [body.name.trim(), o('role'), o('phone'), o('email'), cost, rate, o('notes', 1000), cat, contract, salary, chg, wd];
    };
    const cols = 'name,role,phone,email,cost_day_cents,rate_day_cents,notes,category_id,contract,salary_cents,charges_bp,work_days';
    if (method === 'POST') return send(res, 201, { id: Number(db.prepare(`INSERT INTO employees(${cols}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(...clean()).lastInsertRowid) });
    if (method === 'PUT') {
      const r = db.prepare(`UPDATE employees SET ${cols.split(',').map(c => c + '=?').join(',')} WHERE id=?`).run(...clean(), id);
      if (!r.changes) throw new HttpError(404, 'Colaborador não encontrado.');
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE') {
      try { db.prepare('DELETE FROM employees WHERE id=?').run(id); } catch { throw new HttpError(409, 'Este colaborador está em projetos.'); }
      return send(res, 200, { ok: true });
    }
  }

  if (parts[0] === 'availability' && method === 'GET') {
    const itemId = +url.searchParams.get('item'), from = url.searchParams.get('from'), n = Math.min(+url.searchParams.get('days') || 28, 120);
    need(isDate(from));
    const it = db.prepare('SELECT * FROM items WHERE id=?').get(itemId);
    if (!it) throw new HttpError(404, 'Artigo não encontrado.');
    const out = [], wid = +url.searchParams.get('warehouse') || 0, ints = internalIds();
    need(!wid || ints.includes(wid), 'Armazém inválido.');
    const ids = wid ? [wid] : ints, cap = ids.reduce((s, w) => s + usableIn(it, w), 0);
    for (let k = 0; k < n; k++) {
      const d = new Date(Date.parse(from + 'T00:00:00Z') + k * 864e5).toISOString().slice(0, 10);
      const used = db.prepare(`SELECT COALESCE(SUM(l.qty),0) n FROM lines l JOIN projects p ON p.id=l.project_id WHERE l.item_id=? AND l.warehouse_id IN (${ids.join(',')}) AND p.status<>'Cancelado' AND p.start<=? AND p.end>=?`).get(itemId, d, d).n;
      out.push({ date: d, used, qty: cap, free: cap - used });
    }
    return send(res, 200, out);
  }

  if (parts[0] === 'templates') {   // modelos de projeto
    staff();
    if (method === 'GET' && !parts[1]) return send(res, 200, db.prepare('SELECT id, name, data, created_by, created_at FROM project_templates ORDER BY name').all().map(r => { const d = JSON.parse(r.data), n = t => (d.tables?.[t] || []).length; return { id: r.id, name: r.name, created_by: r.created_by, created_at: r.created_at, days: (d.span || 0) + 1, items: n('lines'), crew: n('project_employees'), artists: n('project_artists') }; }));
    if (method === 'POST' && !parts[1]) {   // guardar um projeto como modelo
      const src = getProject(+body.project_id); need(src, 'Projeto não encontrado.');
      const name = String(body.name || src.name).trim().slice(0, 120); need(name, 'Indique o nome do modelo.');
      need(db.prepare('SELECT COUNT(*) n FROM project_templates').get().n < 100, 'Há modelos a mais. Apague alguns.');
      const r = db.prepare('INSERT INTO project_templates(name,data,created_by,created_at) VALUES(?,?,?,?)').run(name, JSON.stringify(snapshotProject(src)), me.name, new Date().toISOString());
      return send(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const tp = parts[1] && db.prepare('SELECT * FROM project_templates WHERE id=?').get(+parts[1]);
    if (!tp) throw new HttpError(404, 'Modelo não encontrado.');
    if (method === 'DELETE' && !parts[2]) { db.prepare('DELETE FROM project_templates WHERE id=?').run(tp.id); return send(res, 200, { ok: true }); }
    if (method === 'POST' && parts[2] === 'use') {   // novo projeto a partir do modelo
      need(isDate(body.start), 'Indique a data de início.');
      const name = String(body.name || tp.name).trim().slice(0, 120); need(name, 'Indique o nome do projeto.');
      const out = mutate(0, () => projectFromSnapshot(JSON.parse(tp.data), { name, client: String(body.client || '').slice(0, 200), start: body.start }));
      emit('project.created', { project: projectBrief(getProject(out.pid)) });
      return send(res, 201, { ...fullProject(getProject(out.pid)), skipped: out.skipped });
    }
  }
  if (parts[0] === 'projects') {
    const id = parts[1] && +parts[1];
    if (!id) {
      if (method === 'GET') return send(res, 200, db.prepare('SELECT * FROM projects ORDER BY start').all().map(p => fullProject({ ...p })));
      if (method === 'POST') {
        need(str(body.name) && isDate(body.start) && isDate(body.end) && body.start <= body.end);
        { const lim = master.prepare('SELECT max_projects FROM companies WHERE slug=?').get(als.getStore().slug)?.max_projects || 0;
          if (lim && db.prepare('SELECT COUNT(*) n FROM projects').get().n >= lim) throw new HttpError(403, `Atingiu o limite de ${lim} projetos da sua conta. Fale com o suporte para o aumentar.`); }
        const r = db.prepare('INSERT INTO projects(name,client,start,end,created_by) VALUES(?,?,?,?,?)')
          .run(body.name.trim(), String(body.client || '').slice(0, 200), body.start, body.end, me.id);
        emit('project.created', { project: projectBrief(getProject(Number(r.lastInsertRowid))) });
        return send(res, 201, fullProject(getProject(Number(r.lastInsertRowid))));
      }
    }
    const p = getProject(id);
    if (!p) throw new HttpError(404, 'Projeto não encontrado.');
    if (parts[2] === 'duplicate' && method === 'POST') {   // duplicar o projeto para novas datas (Rascunho, sem valores de execução)
      staff(); need(isDate(body.start), 'Indique a data de início.');
      const name = String(body.name || p.name + ' (cópia)').trim().slice(0, 120);
      const out = mutate(0, () => projectFromSnapshot(snapshotProject(p), { name, client: body.keep_client === false ? '' : p.client, client_id: body.keep_client === false ? null : p.client_id, start: body.start }));
      emit('project.created', { project: projectBrief(getProject(out.pid)) });
      return send(res, 201, { ...fullProject(getProject(out.pid)), skipped: out.skipped });
    }
    if (parts[2] === 'portal' && method === 'POST') {   // ligação do portal do cliente (ver orçamento, aprovar, estado do pagamento)
      staff();
      db.prepare('UPDATE projects SET portal_token=? WHERE id=?').run(body.enable === false ? '' : (p.portal_token || crypto.randomBytes(18).toString('base64url')), id);
      return send(res, 200, fullProject(getProject(id)));
    }
    if (parts[2] === 'portal-send' && method === 'POST') {   // envia a ligação do portal ao cliente por email
      staff();
      const c = mailConfig();
      if (!c.configured) throw new HttpError(409, 'O envio de email não está configurado no servidor (SMTP_HOST e MAIL_FROM).');
      need(p.portal_token, 'Crie primeiro a ligação do portal.');
      need(typeof body.to === 'string' && EMAIL_RE.test(body.to.trim()), 'Indique um email válido.');
      need(typeof body.origin === 'string' && /^https?:\/\/[A-Za-z0-9.:-]{1,100}$/.test(body.origin), 'Origem inválida.');
      const to = body.to.trim(), co = companyName(), link = `${body.origin}/c/${als.getStore().slug}/${p.portal_token}`;
      const text = `Olá,\n\nPode consultar o orçamento "${p.name}" e aprová-lo online através desta ligação:\n${link}\n\nQualquer dúvida, responda a este email.\n\n${co}`;
      const raw = [`From: "${encWord(hdr(c.fromName))}" <${c.from}>`, `To: <${to}>`, `Subject: ${encWord(hdr(`Orçamento ${p.name} - ${co}`))}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text)].join('\r\n');
      try { await smtpSend(c, to, raw); } catch (e) { throw new HttpError(502, 'Não foi possível enviar: ' + e.message); }
      markPortalSent([id], body.origin);
      return send(res, 200, { ok: true });
    }
    if (parts[2] === 'quote.pdf' && method === 'GET') {
      const pdf = await quotePdf(p);
      const fname = 'orcamento-' + p.name.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() + '.pdf';
      return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${fname}"`, 'Cache-Control': 'no-store' });
    }
    if (parts[2] === 'company-costs' && parts[3] && method === 'PUT') {
      const wid = +parts[3];
      need(int(body.cost_cents ?? 0), 'Valor inválido.');
      if (!db.prepare('SELECT 1 FROM warehouses WHERE id=? AND external=1').get(wid)) throw new HttpError(404, 'Empresa externa não encontrada.');
      if (!(body.cost_cents > 0)) db.prepare('DELETE FROM project_company_costs WHERE project_id=? AND warehouse_id=?').run(id, wid);
      else db.prepare('INSERT INTO project_company_costs(project_id,warehouse_id,cost_cents) VALUES(?,?,?) ON CONFLICT(project_id,warehouse_id) DO UPDATE SET cost_cents=excluded.cost_cents').run(id, wid, body.cost_cents);
      return send(res, 200, fullProject(getProject(id)));
    }
    if (parts[2] === 'trips') {
      const clean = b => {
        const km = b.km ?? 0, rate = b.rate_cents, cost = b.cost_cents;
        need(int(km, 0, 100000), 'Indique os km (número inteiro).');
        need([rate, cost].every(v => typeof v === 'number' && v >= 0 && v <= 100000), 'Valor por km inválido.');
        need(typeof (b.description ?? '') === 'string' && (b.description ?? '').length <= 200, 'Descrição demasiado longa.');
        return [String(b.description ?? ''), km, b.round_trip === false ? 0 : 1, rate, cost];
      };
      if (method === 'POST' && !parts[3]) {
        const d = settingsOf();
        const a = clean({ km: 0, ...body, rate_cents: body.rate_cents ?? d.km_rate_cents, cost_cents: body.cost_cents ?? d.km_cost_cents });
        db.prepare('INSERT INTO project_trips(project_id,description,km,round_trip,rate_cents,cost_cents) VALUES(?,?,?,?,?,?)').run(id, ...a);
        return send(res, 200, fullProject(getProject(id)));
      }
      if (parts[3]) {
        const tid = +parts[3], cur = db.prepare('SELECT * FROM project_trips WHERE id=? AND project_id=?').get(tid, id);
        if (!cur) throw new HttpError(404, 'Deslocação não encontrada.');
        if (method === 'DELETE') { db.prepare('DELETE FROM project_trips WHERE id=?').run(tid); return send(res, 200, fullProject(getProject(id))); }
        if (method === 'PUT') {
          const a = clean({ ...cur, round_trip: !!cur.round_trip, ...body });
          db.prepare('UPDATE project_trips SET description=?, km=?, round_trip=?, rate_cents=?, cost_cents=? WHERE id=?').run(...a, tid);
          return send(res, 200, fullProject(getProject(id)));
        }
      }
    }
    if (parts[2] === 'schedule') {   // horários do projeto (montagem, ensaio, evento, desmontagem...), visíveis no processo
      staff();
      const chk = b => { need(isDate(b.day) && b.day >= p.start && b.day <= p.end, 'Escolha um dia dentro das datas do projeto.'); need(typeof b.start_time === 'string' && isTime(b.start_time) && typeof (b.end_time ?? '') === 'string' && isTime(b.end_time ?? ''), 'Hora inválida (use HH:MM).'); need(!b.end_time || !b.start_time || b.end_time >= b.start_time, 'A hora de fim é anterior à de início.'); need(str(b.label, 120), 'Indique a atividade.'); };
      if (method === 'POST' && !parts[3]) { chk(body); need(db.prepare('SELECT COUNT(*) n FROM project_schedule WHERE project_id=?').get(id).n < 200, 'Há horários a mais neste projeto.'); db.prepare('INSERT INTO project_schedule(project_id,day,start_time,end_time,label) VALUES(?,?,?,?,?)').run(id, body.day, body.start_time, body.end_time ?? '', body.label.trim()); return send(res, 200, fullProject(getProject(id))); }
      const sid = +parts[3], cur = sid && db.prepare('SELECT * FROM project_schedule WHERE id=? AND project_id=?').get(sid, id); if (!cur) throw new HttpError(404, 'Horário não encontrado.');
      if (method === 'PUT') { const m = { day: cur.day, start_time: cur.start_time, end_time: cur.end_time, label: cur.label, ...body }; chk(m); db.prepare('UPDATE project_schedule SET day=?, start_time=?, end_time=?, label=? WHERE id=?').run(m.day, m.start_time, m.end_time ?? '', m.label.trim(), sid); return send(res, 200, fullProject(getProject(id))); }
      if (method === 'DELETE') { db.prepare('DELETE FROM project_schedule WHERE id=?').run(sid); return send(res, 200, fullProject(getProject(id))); }
    }
    if (parts[2] === 'push' && method === 'POST') {   // notificação na app da equipa (só quem a instalou recebe)
      const uids = crewUserIds(id, !!body.only_unconfirmed), msg = String(body.message || '').trim().slice(0, 200);
      const subs = new Set(db.prepare(`SELECT DISTINCT user_id FROM push_subs WHERE user_id IN (${uids.map(() => '?').join(',') || 'NULL'})`).all(...uids).map(r => r.user_id));
      const sent = await pushUsers([...subs], { title: p.name, body: msg || (body.only_unconfirmed ? 'Falta confirmar a sua escala.' : 'Há novidades sobre este projeto.'), url: '/entrar' });
      const noApp = db.prepare(`SELECT e.name FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=?${body.only_unconfirmed ? ' AND pe.ack_at IS NULL' : ''} AND NOT EXISTS (SELECT 1 FROM users u JOIN push_subs s ON s.user_id=u.id WHERE u.employee_id=pe.employee_id)`).all(id).map(r => r.name);
      return send(res, 200, { sent, without_app: noApp });
    }
    if (parts[2] === 'employees' && parts[3]) {
      const eid = +parts[3];
      if (method === 'DELETE') { db.prepare('DELETE FROM project_employees WHERE project_id=? AND employee_id=?').run(id, eid); return send(res, 200, fullProject(getProject(id))); }
      if (method === 'PUT') {
        const e = db.prepare('SELECT * FROM employees WHERE id=?').get(eid);
        if (!e) throw new HttpError(404, 'Colaborador não encontrado.');
        const cur = db.prepare('SELECT * FROM project_employees WHERE project_id=? AND employee_id=?').get(id, eid);
        const days = body.days ?? cur?.days ?? daysOf(p), rate = body.rate_cents ?? cur?.rate_cents ?? e.rate_day_cents, cost = body.cost_cents ?? cur?.cost_cents ?? e.cost_day_cents;
        const role = String(body.role ?? cur?.role ?? e.role).slice(0, 200), vehicle = String(body.vehicle ?? cur?.vehicle ?? '').slice(0, 200);
        const callT = String(body.call_time ?? cur?.call_time ?? ''), endT = String(body.end_time ?? cur?.end_time ?? '');
        need(int(days, 1, 366) && int(rate) && int(cost));
        need(isTime(callT) && isTime(endT), 'Hora inválida (use HH:MM).');
        const sigBefore = cur ? crewSig(id, eid) : '';
        db.prepare('INSERT INTO project_employees(project_id,employee_id,days,rate_cents,cost_cents,role,vehicle,call_time,end_time) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,employee_id) DO UPDATE SET days=excluded.days, rate_cents=excluded.rate_cents, cost_cents=excluded.cost_cents, role=excluded.role, vehicle=excluded.vehicle, call_time=excluded.call_time, end_time=excluded.end_time').run(id, eid, days, rate, cost, role, vehicle, callT, endT);
        if (['Pendente', 'Confirmado'].includes(p.status) && (!cur || (cur.ack_at && crewSig(id, eid) !== sigBefore))) {
          const uids = db.prepare('SELECT id FROM users WHERE employee_id=?').all(eid).map(r => r.id);
          pushUsers(uids, { title: cur ? 'Escala alterada' : 'Foi escalado', body: `${p.name} · ${p.start === p.end ? p.start : p.start + ' a ' + p.end}${callT ? ' · chamada ' + callT : ''}`, url: '/entrar' });
        }
        return send(res, 200, fullProject(getProject(id)));
      }
    }
    if (parts[2] === 'artists' && parts[3]) {
      const aid = +parts[3];
      if (method === 'DELETE') { db.prepare('DELETE FROM project_artists WHERE project_id=? AND artist_id=?').run(id, aid); return send(res, 200, fullProject(getProject(id))); }
      if (method === 'PUT') {
        const a = db.prepare('SELECT * FROM artists WHERE id=?').get(aid);
        if (!a) throw new HttpError(404, 'Artista não encontrado.');
        const fee = body.fee_cents ?? a.fee_cents;
        need(int(fee));
        const commission = commissionOf({ ...a, fee_cents: fee });
        db.prepare('INSERT INTO project_artists(project_id,artist_id,fee_cents,commission_cents) VALUES(?,?,?,?) ON CONFLICT(project_id,artist_id) DO UPDATE SET fee_cents=excluded.fee_cents, commission_cents=excluded.commission_cents').run(id, aid, fee, commission);
        return send(res, 200, fullProject(getProject(id)));
      }
    }
    if (parts[2] === 'add-kit' && method === 'POST') {
      need(int(body.item_id, 1) && int(body.n, 1, 1000));
      mutate(id, () => {
        const k = db.prepare("SELECT * FROM items WHERE id=? AND kind='kit'").get(body.item_id);
        if (!k) throw new HttpError(404, 'Kit não encontrado.');
        const wh = whOf(body.warehouse_id);
        for (const c of contentOf(k.id))
          db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty) VALUES(?,?,?,?) ON CONFLICT(project_id,item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(id, c.child_id, wh.id, c.qty * body.n);
      });
      return send(res, 200, fullProject(getProject(id)));
    }
    if (parts[2] === 'send-invites' && method === 'POST') {
      need(FIRM.includes(p.status), 'Os convites só se enviam com o projeto Confirmado ou Efetuado.');
      const summary = await syncInvites(id, { resend: true });
      return send(res, 200, { summary, project: fullProject(getProject(id)) });
    }
    if (parts[2] === 'ordem-servico.pdf' && method === 'GET') {
      need(p.sub_company_id, 'Este projeto não está subcontratado.');
      const pdf = await serviceOrderPdf(p);
      const fname = 'ordem-servico-' + p.name.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() + '.pdf';
      return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${fname}"`, 'Cache-Control': 'no-store' });
    }
    if (parts[2] === 'files') {
      const fid = +parts[3];
      if (method === 'GET' && !parts[3]) return send(res, 200, filesOf(id));
      if (method === 'POST' && !parts[3]) {
        need(str(body.name, 200), 'Indique o nome do ficheiro.');
        const name = body.name.trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_'), ext = extOfName(name);
        need(FILE_TYPES[ext], 'Tipo de ficheiro não permitido. Aceites: PDF, imagens, Word, Excel, PowerPoint, TXT, CSV, ZIP, DWG/DXF.');
        const m = /^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/.exec(body.data || ''); need(m, 'Ficheiro inválido.');
        const buf = Buffer.from(m[1], 'base64');
        need(buf.length > 0 && buf.length <= MAX_FILE, `O ficheiro é demasiado grande (máximo ${MAX_FILE / 1e6} MB).`);
        const magic = { pdf: b => b.slice(0, 4).toString() === '%PDF', png: b => b[0] === 0x89 && b[1] === 0x50, jpg: b => b[0] === 0xff && b[1] === 0xd8, jpeg: b => b[0] === 0xff && b[1] === 0xd8, gif: b => b.slice(0, 3).toString() === 'GIF' }[ext];
        need(!magic || magic(buf), 'O conteúdo do ficheiro não corresponde ao tipo.');
        need(db.prepare('SELECT COUNT(*) n FROM project_files WHERE project_id=?').get(id).n < 60, 'Este projeto já tem 60 ficheiros.');
        const r = db.prepare('INSERT INTO project_files(project_id,name,type,size,data,uploader,visible_crew,created_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(id, name.slice(0, 200), FILE_TYPES[ext], buf.length, buf, me.name, body.visible_crew === false ? 0 : 1, new Date().toISOString());
        return send(res, 201, { id: Number(r.lastInsertRowid), files: filesOf(id) });
      }
      if (method === 'PUT' && parts[3]) {
        need(db.prepare('SELECT 1 FROM project_files WHERE id=? AND project_id=?').get(fid, id), 'Ficheiro não encontrado.');
        if (body.visible_crew !== undefined) db.prepare('UPDATE project_files SET visible_crew=? WHERE id=?').run(body.visible_crew ? 1 : 0, fid);
        if (body.share !== undefined) db.prepare('UPDATE project_files SET share_token=? WHERE id=?').run(body.share ? crypto.randomBytes(18).toString('base64url') : '', fid);
        return send(res, 200, { files: filesOf(id) });
      }
      if (method === 'DELETE' && parts[3]) { db.prepare('DELETE FROM project_files WHERE id=? AND project_id=?').run(fid, id); return send(res, 200, { files: filesOf(id) }); }
    }
    if (parts[2] === 'export.csv' && method === 'GET') {
      const full = fullProject(p), rows = billingLines(full);
      const head = ['Secção', 'Descrição', 'Detalhe', 'Quantidade', 'Preço unitário (sem IVA)', 'Desconto %', 'Total da linha (sem IVA)'];
      const body2 = rows.map(l => { const gross = l.qty * l.unit_cents, net = Math.round(gross * (100 - l.discount) / 100);
        return [l.section, l.name, l.summary, l.qty, (l.unit_cents / 100).toFixed(2).replace('.', ','), l.discount, (net / 100).toFixed(2).replace('.', ',')]; });
      const csv = '\ufeff' + [head, ...body2].map(r => r.map(csvCell).join(';')).join('\r\n') + '\r\n';
      const fname = 'orcamento-' + p.name.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() + '.csv';
      return send(res, 200, Buffer.from(csv, 'utf8'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}"`, 'Cache-Control': 'no-store' });
    }
    if ((parts[2] === 'invoicing' || parts[2] === 'moloni') && method === 'POST') {   // exporta o orçamento para o programa de faturação escolhido (Moloni, InvoiceXpress ou Vendus)
      const prov = parts[2] === 'moloni' ? 'moloni' : invProvider(), pn = INV_NAMES[prov], ctx = invCtx(), api2 = ctx[prov];
      need(api2.connected(), `Ligue primeiro ao ${pn} em Administração.`);
      need(p.client_id, 'Escolha um cliente registado no projeto (com NIF) antes de exportar.');
      if (db.prepare('SELECT 1 FROM project_exports WHERE project_id=?').get(id) && !body.force) throw new HttpError(409, `Este projeto já foi exportado para o ${db.prepare('SELECT provider FROM project_exports WHERE project_id=?').get(id).provider === prov ? pn : 'programa de faturação'}. Exporte outra vez só se quiser criar um orçamento novo.`);
      const full = fullProject(p), lines = billingLines(full);
      need(lines.length, 'O projeto não tem linhas para exportar.');
      const client = db.prepare('SELECT * FROM clients WHERE id=?').get(p.client_id);
      try {
        const exp = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
        const notes = `Projeto: ${p.name}\nPeríodo: ${fmtDate(p.start)} a ${fmtDate(p.end)}${p.location ? '\nLocal: ' + p.location.split('\n')[0] : ''}`;
        const dl = lines.map(l => ({ kind: l.kind, name: l.name, summary: l.summary, qty: l.qty, price: (l.unit_cents / 100).toFixed(2), discount: l.discount }));
        let doc;
        if (prov === 'moloni') {
          const cust = await api2.customerId({ ...client });
          if (cust.id !== client.moloni_id) db.prepare('UPDATE clients SET moloni_id=? WHERE id=?').run(cust.id, client.id);
          doc = await api2.createEstimate({ customerId: cust.id, reference: p.name, expires: exp, notes, lines: dl });
        } else doc = await api2.createEstimate({ client: { ...client }, reference: p.name, expires: exp, notes, lines: dl });
        const ours = full.totals.total;
        const theirs = doc.total !== undefined && doc.total !== '' && !isNaN(+doc.total) ? Math.round(+doc.total * 100) : null;
        db.prepare('INSERT INTO project_exports(project_id,provider,doc_id,number,total_cents,at) VALUES(?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET provider=excluded.provider, doc_id=excluded.doc_id, number=excluded.number, total_cents=excluded.total_cents, at=excluded.at')
          .run(id, prov, doc.document_id, String(doc.number ?? ''), ours, new Date().toISOString());
        const warning = theirs !== null && Math.abs(theirs - ours) > 1 ? `O total no ${pn} (${eur(theirs)}) difere do da Rentcase (${eur(ours)}). Confirme o orçamento no ${pn} antes de o enviar.` : '';
        return send(res, 200, { doc_id: doc.document_id, number: doc.number ?? '', provider: prov, warning, project: fullProject(getProject(id)) });
      } catch (e) { if (e instanceof MoloniError || e instanceof InvoicingError) throw new HttpError(400, e.message); throw e; }
    }
    if (parts[2] === 'contract.pdf' && method === 'GET') {
      staff();
      return send(res, 200, await contractPdf(p), { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="contrato-${p.id}.pdf"`, 'Cache-Control': 'no-store' });
    }
    if (parts[2] === 'contract-sign') {   // assinatura do cliente no telemóvel da equipa (ou anulação, só admin)
      if (method === 'POST') { staff(); signContract(p, { name: body.name, signature: body.signature, ip: req.socket.remoteAddress, via: 'equipa' }); return send(res, 200, fullProject(getProject(id))); }
      if (method === 'DELETE') { admin(); db.prepare('DELETE FROM contract_signatures WHERE project_id=?').run(id); return send(res, 200, fullProject(getProject(id))); }
    }
    if (parts[2] === 'payments') {   // plano de pagamentos do cliente (sinal + restante ou prestações livres)
      admin();
      const pid = parts[3] === 'plan' ? 0 : +parts[3], today = new Date().toISOString().slice(0, 10);
      const chk = o => { need(typeof o.label === 'string' && o.label.trim() && o.label.length <= 60, 'Indique o nome do pagamento (ex.: Sinal).'); need(int(o.amount_cents, 1, 1e9), 'Indique o valor (com IVA).'); need(isDate(o.due_on), 'Indique a data limite.'); };
      if (parts[3] === 'plan' && method === 'POST') {
        need(!db.prepare('SELECT 1 FROM project_payments WHERE project_id=?').get(id), 'Este projeto já tem pagamentos. Apague-os para criar um novo plano.');
        const pct = body.deposit_pct ?? coInfo().deposit_pct; need(int(pct, 1, 99), 'O sinal tem de estar entre 1 e 99 %.');
        const total = fullProject(p).totals.total, dep = Math.round(total * pct / 100), days = coInfo().balance_days, due = new Date(Date.parse(p.end + 'T00:00:00Z') + days * 864e5).toISOString().slice(0, 10);
        need(total > 1, 'O projeto ainda não tem valor.');
        const ins = db.prepare('INSERT INTO project_payments(project_id,label,amount_cents,due_on,created_at) VALUES(?,?,?,?,?)'), now = new Date().toISOString();
        ins.run(id, `Sinal (${pct}%)`, dep, today, now); ins.run(id, 'Restante', total - dep, due < today ? today : due, now);
        return send(res, 200, fullProject(getProject(id)));
      }
      if (method === 'POST' && !parts[3]) { chk(body); db.prepare('INSERT INTO project_payments(project_id,label,amount_cents,due_on,created_at) VALUES(?,?,?,?,?)').run(id, body.label.trim(), body.amount_cents, body.due_on, new Date().toISOString()); return send(res, 200, fullProject(getProject(id))); }
      const pay = pid && db.prepare('SELECT * FROM project_payments WHERE id=? AND project_id=?').get(pid, id);
      if (!pay) throw new HttpError(404, 'Pagamento não encontrado.');
      if (parts[4] === 'remind' && method === 'POST') {
        const cfg = mailConfig(); if (!cfg.configured) throw new HttpError(409, 'O envio de email não está configurado no servidor.');
        const to = clientEmailOf(p); need(EMAIL_RE.test(to), 'O cliente não tem email na ficha.');
        const { subject, text } = payTextFor(p, pay);
        try { await sendText(cfg, to, subject, text); } catch (e) { throw new HttpError(502, 'Não foi possível enviar: ' + e.message); }
        db.prepare('UPDATE project_payments SET reminded_at=? WHERE id=?').run(new Date().toISOString(), pid);
        return send(res, 200, fullProject(getProject(id)));
      }
      if (method === 'PUT') {
        const m = { label: pay.label, amount_cents: pay.amount_cents, due_on: pay.due_on, ...Object.fromEntries(['label', 'amount_cents', 'due_on'].filter(k => body[k] !== undefined).map(k => [k, body[k]])) }; chk(m);
        let paid = pay.paid_at;
        if (body.paid !== undefined) { paid = body.paid ? (body.paid_at || today) : null; need(!paid || isDate(paid), 'Data de pagamento inválida.'); }
        const ref = body.paid_ref !== undefined ? String(body.paid_ref).slice(0, 60) : pay.paid_ref;
        db.prepare('UPDATE project_payments SET label=?, amount_cents=?, due_on=?, paid_at=?, paid_ref=? WHERE id=?').run(m.label.trim(), m.amount_cents, m.due_on, paid, ref, pid);
        syncPayStatus(id);
        if (paid && !pay.paid_at) emit('payment.paid', { project: projectBrief(getProject(id)), payment: { id: pay.id, label: m.label, amount_cents: m.amount_cents, paid_at: paid } });
        return send(res, 200, fullProject(getProject(id)));
      }
      if (method === 'DELETE') { db.prepare('DELETE FROM project_payments WHERE id=?').run(pid); syncPayStatus(id); return send(res, 200, fullProject(getProject(id))); }
    }
    if (parts[2] === 'load-sheet.pdf' && method === 'GET') {
      const pdf = await loadSheetPdf(p);
      return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="folha-de-carga-${p.id}.pdf"`, 'Cache-Control': 'no-store' });
    }
    if (parts[2] === 'processo.pdf' && method === 'GET') {
      const pdf = await crewSheetPdf(p);
      const fname = 'processo-' + p.name.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() + '.pdf';
      return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${fname}"`, 'Cache-Control': 'no-store' });
    }
    if (parts[2] === 'lines' && parts[3]) {
      const itemId = +parts[3];
      if (method === 'PUT') {
        need(int(body.qty ?? 0, 0, 100000) && (body.move_to === undefined || int(body.move_to, 1)));
        mutate(id, () => {
          const it = db.prepare('SELECT kind FROM items WHERE id=?').get(itemId);
          if (!it) throw new HttpError(404, 'Artigo não encontrado.');
          if (it.kind === 'kit') throw new HttpError(400, 'Os kits são adicionados com "Adicionar kit", que acrescenta o conteúdo ao projeto.');
          const wh = whOf(body.warehouse_id);
          const cur = db.prepare('SELECT * FROM lines WHERE project_id=? AND item_id=? AND warehouse_id=?').get(id, itemId, wh.id);
          if (body.move_to !== undefined) {   // passa a linha toda para outro armazém (junta se já existir lá)
            if (!cur) throw new HttpError(404, 'Linha não encontrada.');
            const to = whOf(body.move_to);
            if (to.id === wh.id) return;
            db.prepare('DELETE FROM lines WHERE id=?').run(cur.id);
            db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty,cost_override) VALUES(?,?,?,?,?) ON CONFLICT(project_id,item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(id, itemId, to.id, cur.qty, null);
            return;
          }
          if (body.qty === 0) return db.prepare('DELETE FROM lines WHERE project_id=? AND item_id=? AND warehouse_id=?').run(id, itemId, wh.id);
          /* custo por dia pago ao fornecedor (só em armazéns externos); sem valor usa o custo do artigo */
          const ov = null;
          db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty,cost_override) VALUES(?,?,?,?,?) ON CONFLICT(project_id,item_id,warehouse_id) DO UPDATE SET qty=excluded.qty, cost_override=excluded.cost_override').run(id, itemId, wh.id, body.qty, ov);
        });
        return send(res, 200, fullProject(getProject(id)));
      }
    }
    /* Passa para um fornecedor externo o que falta em stock (a quantidade em falta de cada linha) */
    if (parts[2] === 'request-missing' && method === 'POST') {
      const ext = whOf(body.warehouse_id);
      need(ext.external, 'Escolha uma empresa externa (armazém externo).');
      mutate(id, () => {
        for (const c of conflictsOf(p)) {
          const miss = c.need - c.free;
          if (c.free > 0) db.prepare('UPDATE lines SET qty=? WHERE project_id=? AND item_id=? AND warehouse_id=?').run(c.free, id, c.item_id, c.warehouse_id);
          else db.prepare('DELETE FROM lines WHERE project_id=? AND item_id=? AND warehouse_id=?').run(id, c.item_id, c.warehouse_id);
          db.prepare('INSERT INTO lines(project_id,item_id,warehouse_id,qty,cost_override) VALUES(?,?,?,?,?) ON CONFLICT(project_id,item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(id, c.item_id, ext.id, miss, null);
        }
      });
      return send(res, 200, fullProject(getProject(id)));
    }
    if (parts[2] === 'pedido.pdf' && method === 'GET') {
      const ext = whOf(+url.searchParams.get('warehouse'));
      need(ext.external, 'Escolha uma empresa externa.');
      const pdf = await requestPdf(p, ext);
      const fname = 'pedido-material-' + p.name.normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() + '.pdf';
      return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${fname}"`, 'Cache-Control': 'no-store' });
    }
    if (method === 'GET') return send(res, 200, fullProject(p));
    if (method === 'PUT') {
      let clientId = body.client_id === undefined ? p.client_id : body.client_id, clientName = body.client ?? p.client;
      if (clientId !== null && clientId !== undefined) {
        need(int(clientId, 1), 'Cliente inválido.');
        const c = db.prepare('SELECT name, discount FROM clients WHERE id=?').get(clientId); need(c, 'Cliente não encontrado.');
        clientName = c.name.slice(0, 200);
        if (clientId !== p.client_id && body.discount === undefined) body.discount = c.discount;   // ao associar o cliente, aplica o desconto dele
      } else clientId = null;
      const n = { name: body.name ?? p.name, client: clientName, start: body.start ?? p.start, end: body.end ?? p.end,
        status: body.status ?? p.status, discount: body.discount ?? p.discount,
        location: body.location ?? p.location, lodging: body.lodging ?? p.lodging, meals: body.meals ?? p.meals,
        sub_company_id: body.sub_company_id === undefined ? p.sub_company_id : body.sub_company_id, sub_cost_cents: body.sub_cost_cents ?? p.sub_cost_cents,
        sub_scope: body.sub_scope ?? p.sub_scope, sub_show_client: body.sub_show_client === undefined ? p.sub_show_client : (body.sub_show_client ? 1 : 0) };
      need(n.sub_company_id === null || (int(n.sub_company_id, 1) && db.prepare('SELECT 1 FROM warehouses WHERE id=? AND external=1').get(n.sub_company_id)), 'Escolha uma empresa externa.');
      need(int(n.sub_cost_cents) && typeof n.sub_scope === 'string' && n.sub_scope.length <= 2000, 'Valor ou descrição da subcontratação inválidos.');
      need(str(n.name) && typeof n.client === 'string' && n.client.length <= 200 && isDate(n.start) && isDate(n.end) && n.start <= n.end
        && STATUSES.includes(n.status) && int(n.discount, 0, 100)
        && typeof n.location === 'string' && n.location.length <= 1000 && typeof n.lodging === 'string' && n.lodging.length <= 1000 && typeof n.meals === 'string' && n.meals.length <= 1000);
      mutate(id, () => db.prepare('UPDATE projects SET client_id=?,name=?,client=?,start=?,end=?,status=?,discount=?,location=?,lodging=?,meals=?,sub_company_id=?,sub_cost_cents=?,sub_scope=?,sub_show_client=? WHERE id=?')
        .run(clientId, n.name.trim(), n.client, n.start, n.end, n.status, n.discount, n.location, n.lodging, n.meals, n.sub_company_id, n.sub_cost_cents, n.sub_scope, n.sub_show_client, id));
      /* ao confirmar (ou deixar de estar confirmado) segue o convite (ou o cancelamento), em segundo plano */
      if (FIRM.includes(n.status) !== FIRM.includes(p.status) && mailConfig().configured) syncInvites(id).catch(e => console.error('Convites:', e.message));
      if (n.status !== p.status) emit('project.status_changed', { project: projectBrief(getProject(id)), from: p.status, to: n.status });
      return send(res, 200, fullProject(getProject(id)));
    }
    if (method === 'DELETE') { db.prepare('DELETE FROM projects WHERE id=?').run(id); return send(res, 200, { ok: true }); }
  }
  if (parts[0] === 'purchases') {
    admin();
    const id = +parts[1];
    if (method === 'GET') return send(res, 200, db.prepare('SELECT p.id,p.supplier_id,p.item_id,p.item_name,p.warehouse_id,p.qty,p.unit_cents,p.bought_on,p.invoice_ref,p.notes,p.pay_status,p.paid_at,p.due_on,p.amortize_months,p.file_name,(p.file_data IS NOT NULL) AS has_file, w.name AS supplier FROM purchases p LEFT JOIN warehouses w ON w.id=p.supplier_id ORDER BY p.bought_on DESC, p.id DESC').all().map(r => ({ ...r })));
    if (method === 'PUT' && id) {   // estado de pagamento ao fornecedor
      const pu = db.prepare('SELECT * FROM purchases WHERE id=?').get(id); if (!pu) throw new HttpError(404, 'Compra não encontrada.');
      const st = body.pay_status ?? pu.pay_status; need(['por pagar', 'pago'].includes(st), 'Estado inválido.');
      const paid = st === 'pago' ? (body.paid_at || pu.paid_at || new Date().toISOString().slice(0, 10)) : null; if (paid) need(isDate(paid), 'Data inválida.');
      db.prepare('UPDATE purchases SET pay_status=?, paid_at=? WHERE id=?').run(st, paid, id);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST') {
      need(int(body.qty, 1, 1000000) && int(body.unit_cents, 0, 100000000), 'Indique a quantidade e o preço unitário.');
      need(isDate(body.bought_on), 'Data inválida.');
      const payst = body.pay_status ?? 'por pagar', am = body.amortize_months ?? 0;
      need(['por pagar', 'pago'].includes(payst) && int(am, 0, 120), 'Pagamento ou amortização inválidos.');
      need(!body.due_on || isDate(body.due_on), 'Data de vencimento inválida.');
      let fbuf = null, fname = '';
      if (body.file) {
        fname = String(body.file_name || 'fatura').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 200);
        need(FILE_TYPES[extOfName(fname)], 'Tipo de ficheiro não permitido para a fatura.');
        const m = /^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/.exec(body.file); need(m, 'Ficheiro inválido.');
        fbuf = Buffer.from(m[1], 'base64'); need(fbuf.length > 0 && fbuf.length <= MAX_FILE, `O ficheiro é demasiado grande (máximo ${MAX_FILE / 1e6} MB).`);
      }
      const ref = body.invoice_ref ?? '', notes = body.notes ?? '';
      need(typeof ref === 'string' && ref.length <= 60 && typeof notes === 'string' && notes.length <= 500, 'Texto demasiado longo.');
      if (body.supplier_id) need(db.prepare('SELECT 1 FROM warehouses WHERE id=? AND external=1').get(body.supplier_id), 'Fornecedor inválido.');
      const ints = internalIds(), wid = body.warehouse_id ?? ints[0];
      need(ints.includes(wid), 'Armazém inválido.');
      return send(res, 201, { id: mutate(0, () => {
        let itemId = body.item_id, name;
        if (itemId) {
          const it = db.prepare('SELECT * FROM items WHERE id=?').get(itemId);
          need(it && it.kind === 'simple', 'Só é possível comprar artigos simples.');
          name = it.name;
        } else {
          need(str(body.new_name, 120) && int(body.category_id, 1) && db.prepare('SELECT 1 FROM categories WHERE id=?').get(body.category_id), 'Escolha um artigo existente ou indique nome e categoria do novo artigo.');
          need(int(body.price_cents ?? 0, 0, 100000000), 'Preço de aluguer inválido.');
          name = body.new_name.trim();
          itemId = Number(db.prepare("INSERT INTO items(name,cat,category_id,qty,price_cents,kind,cost_cents,day_rule,day_extra) VALUES(?,?,?,0,?,'simple',?,'',1)").run(name, '', body.category_id, body.price_cents ?? 0, body.unit_cents).lastInsertRowid);
        }
        db.prepare('INSERT INTO item_stock(item_id,warehouse_id,qty) VALUES(?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty=qty+excluded.qty').run(itemId, wid, body.qty);
        db.prepare('UPDATE items SET qty=qty+? WHERE id=?').run(body.qty, itemId);
        return Number(db.prepare('INSERT INTO purchases(supplier_id,item_id,item_name,warehouse_id,qty,unit_cents,bought_on,invoice_ref,notes,pay_status,paid_at,due_on,amortize_months,file_name,file_data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(body.supplier_id || null, itemId, name, wid, body.qty, body.unit_cents, body.bought_on, ref.trim(), notes.trim(), payst, payst === 'pago' ? body.bought_on : null, body.due_on || null, am, fname, fbuf).lastInsertRowid);
      }) });
    }
    if (method === 'DELETE' && id) {
      const pu = db.prepare('SELECT * FROM purchases WHERE id=?').get(id);
      if (!pu) throw new HttpError(404, 'Compra não encontrada.');
      mutate(0, () => {   // reverte a entrada em stock, se o artigo ainda existir e houver unidades livres
        if (pu.item_id && db.prepare('SELECT 1 FROM items WHERE id=?').get(pu.item_id)) {
          const cur = stockIn(pu.item_id, pu.warehouse_id);
          if (cur < pu.qty) throw new HttpError(409, 'O stock deste artigo já foi reduzido; não é possível anular a compra.');
          if (cur === pu.qty) db.prepare('DELETE FROM item_stock WHERE item_id=? AND warehouse_id=?').run(pu.item_id, pu.warehouse_id);
          else db.prepare('UPDATE item_stock SET qty=qty-? WHERE item_id=? AND warehouse_id=?').run(pu.qty, pu.item_id, pu.warehouse_id);
          db.prepare('UPDATE items SET qty=qty-? WHERE id=?').run(pu.qty, pu.item_id);
          const it = db.prepare('SELECT * FROM items WHERE id=?').get(pu.item_id);
          if (usableIn(it, pu.warehouse_id) < 0) throw new HttpError(409, 'Há unidades deste artigo em caixas; não é possível anular a compra.');
          for (const p of db.prepare("SELECT * FROM projects WHERE status IN ('Confirmado','Efetuado')").all()) { const c = conflictsOf({ ...p }); if (c.length) throw new HttpError(409, `Anular a compra deixaria o projeto "${p.name}" sem material.`); }
        }
        db.prepare('DELETE FROM purchases WHERE id=?').run(id);
      });
      return send(res, 200, { ok: true });
    }
  }
  if (parts[0] === 'finance' && parts[1] === 'loans' && parts[2] && method === 'PUT') {   // estado de pagamento de uma saída avulsa com valor
      admin();
      const id = +parts[2], l = db.prepare('SELECT * FROM loans WHERE id=?').get(id); if (!l) throw new HttpError(404, 'Registo não encontrado.');
      const st = body.pay_status ?? l.pay_status, ref = body.invoice_ref ?? l.invoice_ref;
      need(['por faturar', 'faturado', 'pago'].includes(st) && typeof ref === 'string' && ref.length <= 60, 'Estado de pagamento inválido.');
      const paid = st === 'pago' ? (l.paid_at || new Date().toISOString().slice(0, 10)) : null;
      if (body.price_cents !== undefined) { need(int(body.price_cents, 0, 100000000), 'Valor inválido.'); db.prepare('UPDATE loans SET price_cents=? WHERE id=?').run(body.price_cents, id); }
      db.prepare('UPDATE loans SET pay_status=?, invoice_ref=?, paid_at=? WHERE id=?').run(st, ref.trim(), paid, id);
      return send(res, 200, { ok: true });
    }
    if (parts[0] === 'finance' && parts[1] === 'projects' && parts[2] && method === 'PUT') {   // estado do pagamento do cliente (só administradores)
    admin();
    const id = +parts[2], p = getProject(id); if (!p) throw new HttpError(404, 'Projeto não encontrado.');
    const st = body.pay_status ?? p.pay_status, ref = body.invoice_ref ?? p.invoice_ref;
    need(['por faturar', 'faturado', 'pago'].includes(st) && typeof ref === 'string' && ref.length <= 60, 'Estado de pagamento inválido.');
    let paid = body.paid_at === undefined ? p.paid_at : body.paid_at;
    if (st === 'pago') { paid = paid || new Date().toISOString().slice(0, 10); need(isDate(paid), 'Data de pagamento inválida.'); } else paid = null;
    db.prepare('UPDATE projects SET pay_status=?, invoice_ref=?, paid_at=? WHERE id=?').run(st, ref.trim(), paid, id);
    return send(res, 200, { ok: true });
  }

  if (parts[0] === 'users') {
    admin();
    if (method === 'GET') return send(res, 200, db.prepare('SELECT id,email,name,role,employee_id FROM users ORDER BY name').all());
    if (method === 'POST') {
      checkUserLimit();
      need(str(body.email) && /^\S+@\S+\.\S+$/.test(body.email) && str(body.name) && ['admin', 'comercial', 'funcionario'].includes(body.role)
        && typeof body.password === 'string' && body.password.length >= 8 && body.password.length <= 200, 'Verifique o email, nome, perfil e uma palavra-passe com 8 ou mais caracteres.');
      const empId = body.employee_id ?? null;
      need(empId === null || (int(empId, 1) && db.prepare('SELECT 1 FROM employees WHERE id=?').get(empId)), 'Colaborador inválido.');
      try { db.prepare('INSERT INTO users(email,name,role,pw,employee_id) VALUES(?,?,?,?,?)').run(body.email.trim().toLowerCase(), body.name.trim(), body.role, hashPw(body.password), empId); }
      catch { throw new HttpError(409, 'Já existe um utilizador com esse email.'); }
      return send(res, 201, { ok: true });
    }
    if (method === 'PUT' && parts[1]) {   // ligar o utilizador a uma ficha de colaborador
      const empId = body.employee_id ?? null;
      need(empId === null || (int(empId, 1) && db.prepare('SELECT 1 FROM employees WHERE id=?').get(empId)), 'Colaborador inválido.');
      const r = db.prepare('UPDATE users SET employee_id=? WHERE id=?').run(empId, +parts[1]);
      if (!r.changes) throw new HttpError(404, 'Utilizador não encontrado.');
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && parts[1]) {
      if (+parts[1] === me.id) throw new HttpError(400, 'Não pode apagar a sua própria conta.');
      db.prepare('DELETE FROM users WHERE id=?').run(+parts[1]);
      return send(res, 200, { ok: true });
    }
  }
  throw new HttpError(404, 'Não encontrado.');
}

/* ---------- Alertas (ecrã e resumo diário por email) ---------- */
function alertsOf(role) {
  const out = [], today = new Date().toISOString().slice(0, 10), plus = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10), minus = n => plus(-n);
  const projs = db.prepare("SELECT * FROM projects WHERE status<>'Cancelado'").all();
  if (role !== 'funcionario') {
    const sl = als.getStore()?.slug, nr = master.prepare("SELECT COUNT(*) n FROM partner_requests WHERE to_slug=? AND status='enviado'").get(sl).n, ni = master.prepare("SELECT COUNT(*) n FROM partner_links WHERE status='pendente' AND requested_by<>? AND (slug_a=? OR slug_b=?)").get(sl, sl, sl).n;
    if (nr) out.push({ level: 'info', view: 'parceiros', text: `${nr} pedido(s) de empresas parceiras por responder.` });
    if (ni) out.push({ level: 'info', view: 'parceiros', text: `${ni} convite(s) de ligação de empresas parceiras.` });
  }
  for (const p of projs) {
    if (['Confirmado'].includes(p.status) && p.start >= today && p.start <= plus(3)) out.push({ level: 'info', view: 'projetos', pid: p.id, text: `"${p.name}" começa em ${fmtDate(p.start)}.` });
    if (conflictsOf({ ...p }).length) out.push({ level: 'warn', view: 'projetos', pid: p.id, text: `Conflito de stock em "${p.name}".` });
    if (p.approved_at && p.status === 'Pendente') out.push({ level: 'info', view: 'projetos', pid: p.id, text: `O cliente aprovou online "${p.name}" (${p.approved_by}). Falta confirmar.` });
    if (role === 'admin' && FIRM.includes(p.status) && p.pay_status !== 'pago' && p.end < minus(30)) out.push({ level: 'warn', view: 'financeiro', text: `Pagamento em atraso (mais de 30 dias): "${p.name}" (${p.pay_status}).` });
    if (role === 'admin') for (const y of db.prepare('SELECT label, amount_cents, due_on FROM project_payments WHERE project_id=? AND paid_at IS NULL AND due_on<?').all(p.id, today)) out.push({ level: 'warn', view: 'projetos', pid: p.id, text: `Pagamento em atraso em "${p.name}": ${y.label} de ${(y.amount_cents / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' })} (venceu em ${fmtDate(y.due_on)}).` });
    if (role === 'admin' && p.status === 'Efetuado' && p.pay_status === 'por faturar') out.push({ level: 'info', view: 'financeiro', text: `"${p.name}" já foi efetuado e ainda não foi faturado.` });
    if (p.end >= today && !['Rascunho'].includes(p.status) && role !== 'funcionario') {
      for (const c of db.prepare('SELECT pe.employee_id, e.name FROM project_employees pe JOIN employees e ON e.id=pe.employee_id WHERE pe.project_id=?').all(p.id)) {
        const other = projs.find(o => o.id !== p.id && o.status !== 'Rascunho' && o.start <= p.end && o.end >= p.start && db.prepare('SELECT 1 FROM project_employees WHERE project_id=? AND employee_id=?').get(o.id, c.employee_id));
        const ab = db.prepare('SELECT reason FROM employee_absences WHERE employee_id=? AND from_date<=? AND to_date>=?').get(c.employee_id, p.end, p.start);
        if (other) out.push({ level: 'warn', view: 'projetos', pid: p.id, text: `${c.name} está em "${p.name}" e também em "${other.name}" nas mesmas datas.` });
        if (ab) out.push({ level: 'warn', view: 'projetos', pid: p.id, text: `${c.name} está em "${p.name}" mas tem uma ausência registada${ab.reason ? ' (' + ab.reason + ')' : ''} nessas datas.` });
      }
    }
    if (p.end < today && FIRM.includes(p.status)) {
      const miss = db.prepare('SELECT COUNT(*) n FROM project_checks WHERE project_id=? AND out_qty>in_qty').get(p.id).n;
      if (miss) out.push({ level: 'warn', view: 'saidas', pid: p.id, text: `Material de "${p.name}" ainda não devolvido (${miss} artigos).` });
    }
  }
  if (role === 'admin') {
    const ex = db.prepare("SELECT COUNT(*) n FROM expenses WHERE status='pendente'").get().n, rc = db.prepare("SELECT COUNT(*) n FROM payment_receipts WHERE status='enviado'").get().n;
    const od = db.prepare("SELECT COUNT(*) n FROM purchases WHERE pay_status='por pagar' AND due_on IS NOT NULL AND due_on<?").get(today).n;
    if (od) out.push({ level: 'warn', view: 'compras', text: `${od} compra(s) com pagamento ao fornecedor em atraso.` });
    if (ex) out.push({ level: 'info', view: 'despesas', text: `${ex} despesa(s) por aprovar.` });
    if (rc) out.push({ level: 'info', view: 'recibos', text: `${rc} recibo(s) por pagar.` });
  }
  const lo = db.prepare('SELECT COUNT(*) n FROM loans WHERE returned_qty<qty AND due_on IS NOT NULL AND due_on<?').get(today).n;
  if (lo) out.push({ level: 'warn', view: 'emprestimos', text: `${lo} saída(s) avulsa(s) com devolução em atraso.` });
  if (role !== 'funcionario') for (const m of db.prepare("SELECT m.title, m.unit, m.next_due, i.name FROM maintenance m JOIN items i ON i.id=m.item_id WHERE m.active=1 AND m.next_due IS NOT NULL AND m.next_due<=? ORDER BY m.next_due LIMIT 8").all(plus(7)))
    out.push({ level: m.next_due < today ? 'warn' : 'info', view: 'avarias', text: `${m.next_due < today ? 'Manutenção em atraso' : 'Manutenção a chegar'}: ${m.title} de "${m.name}"${m.unit ? ' (peça ' + m.unit + ')' : ''}, ${m.next_due < today ? 'devia ter sido feita em' : 'prevista para'} ${fmtDate(m.next_due)}.` });
  const fa = db.prepare("SELECT COUNT(*) n FROM faults WHERE status<>'resolvida' AND severity='alta'").get().n;
  if (fa) out.push({ level: 'warn', view: 'avarias', text: `${fa} avaria(s) graves por resolver.` });
  return out;
}
async function dailyDigest() {   // 1 email por dia (a partir das 7h UTC) aos administradores com email; e lembretes de pagamento aos clientes
  const cfg = mailConfig(); if (!cfg.configured || new Date().getUTCHours() < 7) return;
  const day = new Date().toISOString().slice(0, 10);
  for (const r of master.prepare('SELECT * FROM companies WHERE active=1').all()) {
    const c = openCompany(r);
    await als.run(c, async () => {
      await sendPaymentReminders(cfg);
      await sendPortalReminders(cfg);
      if (db.prepare("SELECT value FROM settings WHERE key='digest_day'").get()?.value === day) return;
      db.prepare("INSERT INTO settings(key,value) VALUES('digest_day',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(day);
      const al = alertsOf('admin'); if (!al.length) return;
      const text = `Resumo de ${c.name} (${fmtDate(day)})\r\n\r\n` + al.map(a => '- ' + a.text).join('\r\n');
      for (const u of db.prepare("SELECT name, email FROM users WHERE role='admin' AND email LIKE '%@%'").all()) {
        try { await smtpSend(cfg, u.email, [`From: "${encWord(hdr(cfg.fromName))}" <${cfg.from}>`, `To: <${u.email}>`, `Subject: ${encWord('Resumo diário - ' + c.name)}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text)].join('\r\n')); }
        catch (e) { console.error('Resumo diário falhou:', e.message); }
      }
    });
  }
}
if (process.env.DIGEST_AT_START === '1') setTimeout(() => dailyDigest().catch(e => console.error(e.message)), 3000);   // só para testes
if (process.env.DIGEST !== '0') setInterval(() => dailyDigest().catch(e => console.error(e.message)), 36e5).unref();
/* Feed iCal da empresa (Google/Apple Calendar): projetos não cancelados como eventos de dia inteiro */
/* Calendário pessoal: um evento por projeto (dias inteiros) e um por horário, com chamada, viatura e local. */
function icalEmp(emp) {
  const d = s => s.replace(/-/g, ''), nextDay = s => new Date(Date.parse(s + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10).replace(/-/g, ''), stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  const tm = (day, t) => `${d(day)}T${t.replace(':', '')}00`;
  const plus1h = t => { const [h, m] = t.split(':').map(Number); return `${String(Math.min(23, h + 1)).padStart(2, '0')}:${String(m).padStart(2, '0')}`; };
  const out = [];
  for (const p of db.prepare("SELECT p.* FROM project_employees pe JOIN projects p ON p.id=pe.project_id WHERE pe.employee_id=? AND p.status IN ('Pendente','Confirmado','Efetuado') ORDER BY p.start").all(emp)) {
    const me = db.prepare('SELECT vehicle, call_time, end_time FROM project_employees WHERE project_id=? AND employee_id=?').get(p.id, emp);
    const desc = [me.call_time && `Chamada: ${me.call_time}${me.end_time ? ' - ' + me.end_time : ''}`, me.vehicle && `Viatura: ${me.vehicle}`, p.lodging && `Dormidas: ${p.lodging}`, p.meals && `Refeições: ${p.meals}`].filter(Boolean).join('\n');
    out.push('BEGIN:VEVENT', `UID:emp${emp}-proj-${p.id}@rentme`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d(p.start)}`, `DTEND;VALUE=DATE:${nextDay(p.end)}`, `SUMMARY:${icsEsc(p.name)}`, p.location ? `LOCATION:${icsEsc(p.location)}` : '', desc ? `DESCRIPTION:${icsEsc(desc)}` : '', `STATUS:${FIRM.includes(p.status) ? 'CONFIRMED' : 'TENTATIVE'}`, 'END:VEVENT');
    for (const h of db.prepare("SELECT * FROM project_schedule WHERE project_id=? AND start_time<>'' ORDER BY day, start_time, id").all(p.id))
      out.push('BEGIN:VEVENT', `UID:emp${emp}-sch-${h.id}@rentme`, `DTSTAMP:${stamp}`, `DTSTART:${tm(h.day, h.start_time)}`, `DTEND:${tm(h.day, h.end_time || plus1h(h.start_time))}`, `SUMMARY:${icsEsc(h.label + ' · ' + p.name)}`, p.location ? `LOCATION:${icsEsc(p.location)}` : '', 'END:VEVENT');
  }
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Rentcase//PT', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icsEsc('O meu trabalho · ' + companyName())}`, ...out.filter(Boolean), 'END:VCALENDAR'].join('\r\n');
}
function icalOf() {
  const d = s => s.replace(/-/g, ''), nextDay = s => new Date(Date.parse(s + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const ev = db.prepare("SELECT * FROM projects WHERE status<>'Cancelado' ORDER BY start").all().flatMap(p => ['BEGIN:VEVENT', `UID:proj-${p.id}@rentme`, `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`, `DTSTART;VALUE=DATE:${d(p.start)}`, `DTEND;VALUE=DATE:${nextDay(p.end)}`,
    `SUMMARY:${icsEsc(p.name + (p.client ? ' (' + p.client + ')' : ''))}`, p.location ? `LOCATION:${icsEsc(p.location)}` : '', `STATUS:${FIRM.includes(p.status) ? 'CONFIRMED' : 'TENTATIVE'}`, `DESCRIPTION:${icsEsc('Estado: ' + p.status)}`, 'END:VEVENT'].filter(Boolean));
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Rentcase//PT', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icsEsc(companyName())}`, ...ev, 'END:VCALENDAR'].join('\r\n');
}
function readBodyRaw(req, max = 20e3) {
  return new Promise((resolve, reject) => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > max) { reject(new HttpError(413, 'Pedido demasiado grande.')); req.destroy(); } else ch.push(c); }); req.on('end', () => resolve(Buffer.concat(ch))); });
}
const hx = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* Tema do portal: igual ao orçamento em PDF (cor principal e cor do cabeçalho da empresa). */
function portalTheme(co) {
  const h = x => [1, 3, 5].map(i => parseInt(x.slice(i, i + 2), 16)), mix = (x, k) => '#' + h(x).map(v => Math.round(v + (255 - v) * k).toString(16).padStart(2, '0')).join('');
  const lum = (.299 * h(co.color)[0] + .587 * h(co.color)[1] + .114 * h(co.color)[2]) / 255, on = lum > .68 ? co.color_dark : '#fff';
  return `<style>body{background:${mix(co.color, .93)}}.c{border-radius:4px;border-left:4px solid ${co.color};box-shadow:0 1px 2px #0002}h2{color:${co.color}}.c.hero{background:${co.color_dark};color:#fff;border-left:0;border-bottom:4px solid ${co.color};padding:24px 20px}.hero .n{color:${mix(co.color, .72)}}.hero img{background:#fff;padding:8px 14px;border-radius:4px;display:block;margin:0 0 14px;max-height:56px;width:auto;max-width:200px}tr.tot td{background:${co.color};color:${on};padding:10px}.b{border-radius:4px}table tr:nth-child(even) td{background:${mix(co.color, .9)}}tr.tot td{background:${co.color}!important}</style>`;
}
function portalHtml(pr, here, err) {
  const brand = coInfo().color, full = fullProject(pr), t = full.totals, co = coInfo(), logo = db.prepare('SELECT 1 FROM company_logo').get();
  const E = c => (c / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
  const pay = { 'por faturar': 'Por faturar', faturado: 'Faturado, a aguardar pagamento', pago: 'Pago' }[pr.pay_status] || '';
  const canApprove = ['Rascunho', 'Orçamento enviado', 'Pendente'].includes(pr.status) && !pr.approved_at;
  return `<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${hx(pr.name)} · ${hx(companyName())}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f4f5f7;color:#1b2430;margin:0}main{max-width:640px;margin:0 auto;padding:24px 16px}.c{background:#fff;border-radius:12px;padding:20px;margin-bottom:16px;box-shadow:0 1px 3px #0001}h1{margin:0 0 4px;font-size:26px}h2{font-size:15px;text-transform:uppercase;letter-spacing:.05em;color:#667;margin:0 0 10px}.n{color:#667;font-size:14px}table{width:100%;border-collapse:collapse}td{padding:6px 0;border-bottom:1px solid #eee}td:last-child{text-align:right}.tot td{font-weight:700;font-size:18px;border:0}.b{display:inline-block;background:${brand};color:#fff;border:0;border-radius:8px;padding:12px 20px;font-size:16px;text-decoration:none;cursor:pointer}.g{background:#fff;color:#e8590c;border:1px solid #e8590c}.ok{background:#e6f6ea;color:#17692b;padding:12px;border-radius:8px}input{font:inherit;padding:10px;border:1px solid #ccd;border-radius:8px;width:100%;box-sizing:border-box;margin:8px 0}img{max-height:56px;margin-bottom:8px}.er{color:#b00020}</style>${portalTheme(co)}</head><body><main>
<div class="c hero">${logo ? `<img src="data:image/png;base64,${Buffer.from(db.prepare('SELECT data FROM company_logo').get().data).toString('base64')}" alt="">` : ''}<h1>${hx(pr.name)}</h1><div class="n">${hx(companyName())}${co.phone ? ' · ' + hx(co.phone) : ''}${co.email ? ' · ' + hx(co.email) : ''}</div></div>
<div class="c"><h2>Evento</h2><table><tr><td>Cliente</td><td>${hx(pr.client || '-')}</td></tr><tr><td>Datas</td><td>${fmtDate(pr.start)} – ${fmtDate(pr.end)}</td></tr>${pr.location ? `<tr><td>Local</td><td>${hx(pr.location)}</td></tr>` : ''}<tr><td>Estado</td><td>${hx(pr.status)}</td></tr>${pay && ['Confirmado', 'Efetuado'].includes(pr.status) ? `<tr><td>Pagamento</td><td>${pay}${pr.invoice_ref ? ' · ' + hx(pr.invoice_ref) : ''}</td></tr>` : ''}</table></div>
<div class="c"><h2>Valores</h2><table><tr><td>Base tributável</td><td>${E(t.base)}</td></tr><tr><td>IVA 23%</td><td>${E(t.vat)}</td></tr><tr class="tot"><td>Total</td><td>${E(t.total)}</td></tr></table>
<p><a class="b g" href="${here}/orcamento.pdf" target="_blank" rel="noopener">Ver orçamento completo (PDF)</a></p>${co.iban ? `<p class="n">Pagamento por transferência: IBAN ${hx(co.iban)}</p>` : ''}${co.terms ? `<p class="n">${hx(co.terms).replace(/\n/g, '<br>')}</p>` : ''}</div>
${full.payments.length ? `<div class="c"><h2>Pagamentos</h2><table>${full.payments.map(y => `<tr><td>${hx(y.label)}<br><span class="n">${y.paid_at ? 'Pago em ' + fmtDate(y.paid_at) : 'Até ' + fmtDate(y.due_on)}</span></td><td>${E(y.amount_cents)} ${y.paid_at ? '✔' : y.due_on < new Date().toISOString().slice(0, 10) ? '(em atraso)' : ''}</td></tr>`).join('')}</table></div>` : ''}
<div class="c">${pr.approved_at ? `<div class="ok">✔ Orçamento aprovado por ${hx(pr.approved_by)} em ${fmtDate(pr.approved_at.slice(0, 10))}. Obrigado!</div>` : canApprove ? `<h2>Aprovar orçamento</h2><form method="post" action="${here}/aprovar"><label>O seu nome<input name="name" required maxlength="100" autocomplete="name"></label>${err ? '<div class="er">Indique o seu nome.</div>' : ''}<button class="b" type="submit">Aprovar orçamento</button><p class="n">Ao aprovar, confirma que aceita o orçamento acima. Entraremos em contacto para confirmar a reserva.</p></form>` : `<p class="n">Este orçamento já não está disponível para aprovação online.</p>`}</div>
${pr.status === 'Cancelado' ? '' : `<div class="c"><h2>Contrato de aluguer</h2>${full.contract ? `<div class="ok">✔ Contrato assinado por ${hx(full.contract.signed_by)} em ${fmtDate(full.contract.signed_at.slice(0, 10))}.</div><p><a class="b g" href="${here}/contrato.pdf" target="_blank" rel="noopener">Ver contrato assinado (PDF)</a></p>`
  : `<p class="n">Leia o contrato e assine com o dedo ou o rato.</p><p><a class="b g" href="${here}/contrato.pdf" target="_blank" rel="noopener">Ler o contrato (PDF)</a></p>
<div data-signform data-url="${here}/assinar"><label>O seu nome<input name="name" maxlength="100" autocomplete="name"></label><canvas style="width:100%;height:160px;border:1px dashed #9aa5b5;border-radius:10px;background:#fff;display:block;margin:8px 0" aria-label="Quadro de assinatura"></canvas>
<div class="er" data-msg role="alert"></div><button class="b g" type="button" data-clear>Limpar</button> <button class="b" type="button" data-sign>Assinar contrato</button>
<p class="n">Ao assinar, aceita as condições do contrato. Ficam registados o nome, a data e hora e o endereço de rede.</p></div><script src="/sign.js"></script>`}</div>`}</main></body></html>`;
}

function clientPortalHtml(c, slug) {
  const brand = coInfo().color;
  const E = n => (n / 100).toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' }), co = coInfo(), logo = db.prepare('SELECT 1 FROM company_logo').get();
  const rows = db.prepare("SELECT * FROM projects WHERE client_id=? AND status NOT IN ('Rascunho','Cancelado') ORDER BY start DESC, id DESC").all(c.id).map(p => {
    if (!p.portal_token) { p.portal_token = crypto.randomBytes(18).toString('base64url'); db.prepare('UPDATE projects SET portal_token=? WHERE id=?').run(p.portal_token, p.id); }
    const f = fullProject(p), approved = !!p.approved_at, canApprove = ['Orçamento enviado', 'Pendente'].includes(p.status) && !approved, signed = !!f.contract;
    return { p, f, approved, canApprove, signed, todo: canApprove || !signed };
  });
  const todo = rows.filter(r => r.todo).length;
  const card = r => `<div class="c"><h2>${hx(r.p.name)}</h2><div class="n">${fmtDate(r.p.start)} – ${fmtDate(r.p.end)}${r.p.location ? ' · ' + hx(r.p.location) : ''}</div>
<p><span class="tag ${r.approved ? 'ok' : r.canApprove ? 'w' : ''}">${r.approved ? '✔ Orçamento aprovado' : r.canApprove ? 'Orçamento por aprovar' : hx(r.p.status)}</span> <span class="tag ${r.signed ? 'ok' : 'w'}">${r.signed ? '✔ Contrato assinado' : 'Contrato por assinar'}</span></p>
<p><b>${E(r.f.totals.total)}</b> <span class="n">com IVA</span></p><a class="b" href="/c/${slug}/${r.p.portal_token}">${r.canApprove || !r.signed ? 'Ver, aprovar e assinar' : 'Abrir'}</a></div>`;
  return `<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${hx(c.name)} · ${hx(companyName())}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f4f5f7;color:#1b2430;margin:0}main{max-width:640px;margin:0 auto;padding:24px 16px}.c{background:#fff;border-radius:12px;padding:20px;margin-bottom:16px;box-shadow:0 1px 3px #0001}h1{margin:0 0 4px;font-size:26px}h2{font-size:18px;margin:0 0 4px}.n{color:#667;font-size:14px}.b{display:inline-block;background:${brand};color:#fff;border-radius:8px;padding:12px 20px;font-size:16px;text-decoration:none}.tag{display:inline-block;background:#eef0f3;border-radius:99px;padding:3px 10px;font-size:13px;margin-right:4px}.tag.ok{background:#e6f6ea;color:#17692b}.tag.w{background:#fff1e0;color:#9a4b00}img{max-height:56px;margin-bottom:8px}.al{background:#fff1e0;color:#9a4b00;padding:12px;border-radius:8px;margin-bottom:16px}</style>${portalTheme(co)}</head><body><main>
<div class="c hero">${logo ? `<img src="data:image/png;base64,${Buffer.from(db.prepare('SELECT data FROM company_logo').get().data).toString('base64')}" alt="">` : ''}<h1>Olá, ${hx(c.name)}</h1><div class="n">${hx(companyName())}${co.phone ? ' · ' + hx(co.phone) : ''}${co.email ? ' · ' + hx(co.email) : ''}</div></div>
${todo ? `<div class="al">Tem ${todo} ${todo === 1 ? 'processo' : 'processos'} à espera de aprovação ou assinatura.</div>` : ''}
${rows.map(card).join('') || '<div class="c"><p class="n">Ainda não há orçamentos para mostrar.</p></div>'}</main></body></html>`;
}
/* ---------- Exportação completa (ZIP com um CSV por tabela, legível no Excel) ---------- */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = buf => { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function zipOf(files) {   // files: [{ name, data: Buffer }]
  const parts = [], cen = []; let off = 0; const now = new Date(), dt = ((now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate()) & 0xFFFF, tm = (now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1) & 0xFFFF;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'), raw = f.data, def = zlib.deflateRawSync(raw), crc = crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8); lh.writeUInt16LE(tm, 10); lh.writeUInt16LE(dt, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(def.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, def);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10); ch.writeUInt16LE(tm, 12); ch.writeUInt16LE(dt, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(def.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    cen.push(ch, name); off += 30 + name.length + def.length;
  }
  const cd = Buffer.concat(cen), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const EXPORT_SKIP_TABLES = new Set(['sessions', 'settings', 'webhooks', 'company_logo', 'alert_dismissals', 'sqlite_sequence', 'project_templates']);
const EXPORT_SKIP_COLS = /((^|_)pw($|_)|password|secret|token|hash|^data$|^png$|image|signature_png|clauses_hash)/i;
function exportAllZip(d, companyName) {
  const csv = v => { const x = v === null || v === undefined ? '' : String(v); return /[;"\n\r]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; };
  const files = [], summary = [];
  for (const t of d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name)) {
    if (EXPORT_SKIP_TABLES.has(t)) continue;
    const cols = d.prepare(`PRAGMA table_info("${t}")`).all().filter(c => c.type.toUpperCase() !== 'BLOB' && !EXPORT_SKIP_COLS.test(c.name)).map(c => c.name);
    if (!cols.length) continue;
    const rows = d.prepare(`SELECT ${cols.map(c => `"${c}"`).join(',')} FROM "${t}"`).all();
    files.push({ name: `${t}.csv`, data: Buffer.from('\ufeff' + cols.join(';') + '\r\n' + rows.map(r => cols.map(c => csv(r[c])).join(';')).join('\r\n') + (rows.length ? '\r\n' : ''), 'utf8') });
    summary.push(`${t}.csv: ${rows.length} linha(s)`);
  }
  files.unshift({ name: 'LEIA-ME.txt', data: Buffer.from(`Exportação completa dos dados de ${companyName}\r\nGerada em ${new Date().toISOString()}\r\n\r\nUm ficheiro CSV por tabela (separador ponto e vírgula, UTF-8), que abre no Excel.\r\nValores monetários em cêntimos. Não incluem palavras-passe, chaves nem imagens ou anexos (para esses, use a cópia de segurança completa).\r\n\r\n${summary.join('\r\n')}\r\n`, 'utf8') });
  return zipOf(files);
}
/* ---------- Notificações push (Web Push, VAPID + aes128gcm, só com node:crypto) ---------- */
const b64u = b => Buffer.from(b).toString('base64url');
function vapid() {
  const row = master.prepare("SELECT v FROM kv WHERE k='vapid'").get();
  if (row) { const o = JSON.parse(row.v); return { pub: o.pub, key: crypto.createPrivateKey({ key: o.jwk, format: 'jwk' }) }; }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' }), pubJ = publicKey.export({ format: 'jwk' });
  const pub = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(pubJ.x, 'base64url'), Buffer.from(pubJ.y, 'base64url')]));
  master.prepare("INSERT INTO kv(k,v) VALUES('vapid',?)").run(JSON.stringify({ pub, jwk }));
  return { pub, key: privateKey };
}
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const pushUrlOk = u => { try { const x = new URL(u); return (x.protocol === 'https:' && PUSH_HOSTS.test(x.hostname)) || (process.env.PUSH_ALLOW_ANY === '1' && ['http:', 'https:'].includes(x.protocol)); } catch { return false; } };
function pushEncrypt(sub, payload) {
  const ua = Buffer.from(sub.p256dh, 'base64url'), authS = Buffer.from(sub.auth, 'base64url');
  const eph = crypto.createECDH('prime256v1'); eph.generateKeys();
  const asPub = eph.getPublicKey(), secret = eph.computeSecret(ua), salt = crypto.randomBytes(16);
  const prk = Buffer.from(crypto.hkdfSync('sha256', secret, authS, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', prk, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', prk, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const enc = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const hdr = Buffer.alloc(21); salt.copy(hdr, 0); hdr.writeUInt32BE(4096, 16); hdr[20] = asPub.length;
  return Buffer.concat([hdr, asPub, enc]);
}
async function pushSend(sub, payloadObj) {   // devolve 'ok' | 'gone' | 'erro'
  if (!pushUrlOk(sub.endpoint)) return 'gone';
  const v = vapid(), aud = new URL(sub.endpoint).origin, now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), claims = b64u(JSON.stringify({ aud, exp: now + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'mailto:' + (process.env.SUPPORT_EMAIL || 'suporte@rentcase.pt') }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + claims), { key: v.key, dsaEncoding: 'ieee-p1363' });
  try {
    const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: `vapid t=${head}.${claims}.${b64u(sig)}, k=${v.pub}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' }, body: pushEncrypt(sub, JSON.stringify(payloadObj)), signal: AbortSignal.timeout(10000) });
    return r.status === 404 || r.status === 410 ? 'gone' : r.ok ? 'ok' : 'erro';
  } catch { return 'erro'; }
}
/* Envia a utilizadores da empresa atual (ids de users). Não bloqueia o pedido. Devolve a promessa para testes. */
function pushUsers(userIds, payload) {
  const co = als.getStore(); if (!co || !userIds.length) return Promise.resolve(0);
  const subs = als.run(co, () => db.prepare(`SELECT * FROM push_subs WHERE user_id IN (${userIds.map(() => '?').join(',')})`).all(...userIds));
  return Promise.all(subs.map(async sb => { const r = await pushSend(sb, payload); if (r === 'gone') als.run(co, () => db.prepare('DELETE FROM push_subs WHERE endpoint=?').run(sb.endpoint)); return r === 'ok' ? 1 : 0; })).then(a => a.reduce((x, y) => x + y, 0)).catch(() => 0);
}
const crewUserIds = (pid, onlyUnacked) => db.prepare(`SELECT u.id FROM project_employees pe JOIN users u ON u.employee_id=pe.employee_id WHERE pe.project_id=?${onlyUnacked ? ' AND pe.ack_at IS NULL' : ''}`).all(pid).map(r => r.id);
/* ---------- Cópias de segurança diárias (todas as empresas + master), guardadas 14 dias em <dados>/backups/AAAA-MM-DD ---------- */
function backupAll(force) {
  const day = new Date().toISOString().slice(0, 10), dir = path.join(DATA_DIR, 'backups', day);
  if (!force && fs.existsSync(path.join(dir, 'master.db'))) return;
  fs.mkdirSync(dir, { recursive: true });
  const q = f => { try { fs.rmSync(f, { force: true }); } catch { } return f.replace(/'/g, "''"); };
  try {
    master.exec(`VACUUM INTO '${q(path.join(dir, 'master.db'))}'`);
    for (const r of master.prepare('SELECT * FROM companies').all()) { try { openCompany(r).db.exec(`VACUUM INTO '${q(path.join(dir, r.slug + '.db'))}'`); } catch (e) { console.error('Backup falhou para', r.slug, e.message); } }
    const root = path.join(DATA_DIR, 'backups');
    for (const d of fs.readdirSync(root).sort().slice(0, -14)) fs.rmSync(path.join(root, d), { recursive: true, force: true });
    try { const qd = path.join(DATA_DIR, 'deleted'); for (const f of fs.readdirSync(qd)) if (Date.now() - fs.statSync(path.join(qd, f)).mtimeMs > 30 * 864e5) fs.rmSync(path.join(qd, f), { force: true }); } catch { }
    console.log('Backup diário feito:', day);
  } catch (e) { console.error('Backup falhou:', e.message); }
}
if (process.env.BACKUPS !== '0') { setTimeout(() => backupAll(), 5000); setInterval(() => backupAll(), 36e5).unref(); }

/* API pública só de leitura: Authorization: Bearer rc_<empresa>_<segredo>. Plano Empresa; 120 pedidos por minuto por chave. */
const v1Hits = new Map();
async function apiV1(req, res, url) {
  if (req.method !== 'GET') throw new HttpError(405, 'A API é só de leitura.');
  const m = /^Bearer (rc_([a-z0-9-]{2,30})_[a-f0-9]{40})$/.exec(req.headers.authorization || '');
  const row = m && master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').get(m[2]);
  if (!row) throw new HttpError(401, 'Chave de API inválida.');
  const now = Date.now(), hits = (v1Hits.get(m[2]) || []).filter(t => now - t < 60e3); if (hits.length >= 120) throw new HttpError(429, 'Demasiados pedidos. Tente novamente dentro de um minuto.');
  v1Hits.set(m[2], [...hits, now]);
  return als.run(openCompany(row), () => {
    const hash = db.prepare("SELECT value FROM settings WHERE key='api_key_hash'").get()?.value || '', a = Buffer.from(sha(m[1])), b = Buffer.from(hash);
    if (!hash || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'Chave de API inválida.');
    if (['essencial', 'profissional'].includes(row.plan)) throw new HttpError(403, 'A API está incluída no plano Empresa.');
    const parts = url.pathname.split('/').filter(Boolean).slice(2);   // sem "api" nem "v1"
    const brief = p => { const f = fullProject({ ...p }); return { id: p.id, name: p.name, client: p.client, client_id: p.client_id ?? null, start: p.start, end: p.end, status: p.status, location: p.location || '', total_cents: f.totals.total, base_cents: f.totals.base, vat_cents: f.totals.vat,
      pay_status: p.pay_status, invoice_ref: p.invoice_ref || '', approved_at: p.approved_at || null, contract_signed: !!db.prepare('SELECT 1 FROM contract_signatures WHERE project_id=?').get(p.id) }; };
    if (parts[0] === 'ping' && !parts[1]) return send(res, 200, { ok: true, company: row.name });
    if (parts[0] === 'projects' && !parts[1]) {
      const q = url.searchParams, st = q.get('status'), from = q.get('from'), to = q.get('to');
      return send(res, 200, { projects: db.prepare('SELECT * FROM projects ORDER BY start').all().filter(p => (!st || p.status === st) && (!from || p.end >= from) && (!to || p.start <= to)).map(brief) });
    }
    if (parts[0] === 'projects' && /^\d+$/.test(parts[1] || '') && !parts[2]) {
      const p = getProject(+parts[1]); if (!p) throw new HttpError(404, 'Projeto não encontrado.');
      const f = fullProject({ ...p });
      return send(res, 200, { ...brief(p), lines: f.lines.map(l => ({ name: l.name, category: l.cat, qty: l.qty, total_cents: l.line_total })), payments: f.payments.map(y => ({ label: y.label, amount_cents: y.amount_cents, due_on: y.due_on, paid_at: y.paid_at })), crew: f.crew.map(c => ({ name: c.name, role: c.role, days: c.days })) });
    }
    if (parts[0] === 'clients' && !parts[1]) return send(res, 200, { clients: db.prepare('SELECT id,name,vat,address,zip,city,contact,email,phone FROM clients ORDER BY name COLLATE NOCASE').all().map(r => ({ ...r })) });
    throw new HttpError(404, 'Pedido não encontrado.');
  });
}
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/stripe/webhook' && req.method === 'POST') {   // eventos do Stripe (pagamento confirmado, subscrição alterada)
      const raw = (await readBodyRaw(req, 1e6)).toString('utf8');
      if (!stripeVerify(raw, req.headers['stripe-signature'])) return send(res, 400, { error: 'Assinatura inválida.' });
      let ev; try { ev = JSON.parse(raw); } catch { return send(res, 400, { error: 'JSON inválido.' }); }
      try { await stripeEvent(ev); } catch (e) { console.error('Webhook Stripe:', e.message); return send(res, 500, { error: 'Erro ao processar.' }); }
      return send(res, 200, { received: true });
    }
    const md = /^\/media\/([a-z0-9][a-z0-9._-]{0,60}\.(?:mp4|webm|jpg|png|webp))$/.exec(url.pathname);   // imagens e vídeos da página de preços (com suporte a Range para vídeo)
    if (md && (req.method === 'GET' || req.method === 'HEAD')) {
      const fp = path.join(PUBLIC, 'media', md[1]);
      let st; try { st = fs.statSync(fp); } catch { return send(res, 404, 'Não encontrado', { 'Content-Type': 'text/plain; charset=utf-8' }); }
      const type = { mp4: 'video/mp4', webm: 'video/webm', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[md[1].split('.').pop()];
      const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || ''), h = { ...SEC, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' };
      let a = 0, b = st.size - 1, code = 200;
      if (rg && (rg[1] || rg[2])) { a = rg[1] === '' ? Math.max(0, st.size - +rg[2]) : +rg[1]; b = rg[1] !== '' && rg[2] !== '' ? Math.min(+rg[2], st.size - 1) : st.size - 1; if (a > b || a >= st.size) { res.writeHead(416, { ...h, 'Content-Range': `bytes */${st.size}` }); return res.end(); } code = 206; h['Content-Range'] = `bytes ${a}-${b}/${st.size}`; }
      h['Content-Length'] = b - a + 1; res.writeHead(code, h);
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(fp, { start: a, end: b }).pipe(res);
    }
    if (url.pathname.startsWith('/api/v1/')) return await apiV1(req, res, url);
    if (url.pathname.startsWith('/api/')) { const c = tenantOf(req); return await (c ? als.run(c, () => api(req, res, url)) : api(req, res, url)); }
    const sh = /^\/s\/([a-z0-9-]{2,30})\/([A-Za-z0-9_-]{20,40})$/.exec(url.pathname);   // link de partilha de um ficheiro (sem sessão)
    if (sh) {
      const row = master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').get(sh[1]);
      const f = row && als.run(openCompany(row), () => db.prepare("SELECT * FROM project_files WHERE share_token=? AND share_token<>''").get(sh[2]));
      if (!f) return send(res, 404, 'Ligação inválida ou revogada.', { 'Content-Type': 'text/plain; charset=utf-8' });
      return sendFile(res, f);
    }
    const ic = /^\/ical\/([a-z0-9-]{2,30})\/([A-Za-z0-9_-]{20,40})\.ics$/.exec(url.pathname);
    if (ic) {
      const row = master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').get(ic[1]);
      const body = row && als.run(openCompany(row), () => {
        if (db.prepare("SELECT value FROM settings WHERE key='ical_token'").get()?.value === ic[2]) return icalOf();
        const e = db.prepare("SELECT key FROM settings WHERE key LIKE 'ical_emp_%' AND value=?").get(ic[2]);
        return e ? icalEmp(+e.key.slice('ical_emp_'.length)) : null;
      });
      if (!body) return send(res, 404, 'Ligação inválida ou revogada.', { 'Content-Type': 'text/plain; charset=utf-8' });
      return send(res, 200, body, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    const pc = /^\/p\/([a-z0-9-]{2,30})\/([A-Za-z0-9_-]{20,40})$/.exec(url.pathname);   // portal do cliente: lista de todos os orçamentos (sem sessão)
    if (pc) {
      const row = master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').get(pc[1]);
      const html = row && als.run(openCompany(row), () => { const c = db.prepare("SELECT * FROM clients WHERE portal_token=? AND portal_token<>''").get(pc[2]); return c ? clientPortalHtml(c, pc[1]) : null; });
      if (!html) return send(res, 404, 'Ligação inválida ou revogada.', { 'Content-Type': 'text/plain; charset=utf-8' });
      return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    }
    const po = /^\/c\/([a-z0-9-]{2,30})\/([A-Za-z0-9_-]{20,40})(\/orcamento\.pdf|\/aprovar|\/contrato\.pdf|\/assinar)?$/.exec(url.pathname);   // portal do cliente (sem sessão)
    if (po) {
      const row = master.prepare('SELECT * FROM companies WHERE slug=? AND active=1').get(po[1]);
      const nf = () => send(res, 404, 'Ligação inválida ou revogada.', { 'Content-Type': 'text/plain; charset=utf-8' });
      if (!row) return nf();
      return await als.run(openCompany(row), async () => {
        const pr = db.prepare("SELECT * FROM projects WHERE portal_token=? AND portal_token<>''").get(po[2]);
        if (!pr) return nf();
        const here = `/c/${po[1]}/${po[2]}`;
        if (po[3] === '/orcamento.pdf') return send(res, 200, await quotePdf(pr), { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="orcamento.pdf"', 'Cache-Control': 'no-store' });
        if (po[3] === '/contrato.pdf') return send(res, 200, await contractPdf(pr), { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="contrato.pdf"', 'Cache-Control': 'no-store' });
        if (po[3] === '/assinar' && req.method === 'POST') {
          let b; try { b = JSON.parse((await readBodyRaw(req, 450e3)).toString('utf8')); } catch { return send(res, 400, { error: 'Pedido inválido.' }); }
          if (pr.status === 'Cancelado') return send(res, 400, { error: 'Este projeto foi cancelado.' });
          try { signContract(pr, { name: b.name, signature: b.signature, ip: req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress, via: 'portal' }); } catch (e) { if (e instanceof HttpError) return send(res, e.code, { error: e.message }); throw e; }
          return send(res, 200, { ok: true });
        }
        if (po[3] === '/aprovar' && req.method === 'POST') {
          const form = new URLSearchParams((await readBodyRaw(req)).toString()), nm = (form.get('name') || '').trim().slice(0, 100);
          if (!nm) return send(res, 303, '', { Location: here + '?e=1' });
          if (['Rascunho', 'Orçamento enviado', 'Pendente'].includes(pr.status) && !pr.approved_at) {
            db.prepare("UPDATE projects SET approved_at=?, approved_by=?, status=CASE WHEN status='Orçamento enviado' THEN 'Pendente' ELSE status END WHERE id=?").run(new Date().toISOString(), nm, pr.id);
            db.prepare('INSERT INTO audit(at,user_name,role,method,path,status) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(), nm, 'cliente', 'POST', `/projects/${pr.id}/aprovado-pelo-cliente`, 200);
            notifyCompany(pr, 'aprovou', nm);
            emit('quote.approved', { project: projectBrief(pr), approved_by: nm });
          }
          return send(res, 303, '', { Location: here });
        }
        return send(res, 200, portalHtml(db.prepare('SELECT * FROM projects WHERE id=?').get(pr.id), here, url.searchParams.get('e')), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      });
    }
    const appHost = /^app\./i.test(req.headers.host || '');
    const isApp = url.pathname === '/entrar' || (url.pathname === '/' && (appHost || ['c', 'i', 'u'].some(k => url.searchParams.has(k))));
    const name = isApp ? 'index.html' : url.pathname === '/' ? 'precos.html' : url.pathname === '/super' ? 'super.html' : url.pathname.slice(1);
    const f = files.get(name);
    if (!f) return send(res, 404, 'Não encontrado', { 'Content-Type': 'text/plain; charset=utf-8' });
    return send(res, 200, f, { 'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream', 'Cache-Control': /\.(js|css|html|webmanifest)$/.test(name) ? 'no-cache' : 'public, max-age=300' });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.code, { error: e.message, ...(e.extra || {}) });
    console.error(e); logErr(req.method + ' ' + String(req.url).split('?')[0], e && e.message || e); send(res, 500, { error: 'Erro interno.' });
  }
}).listen(PORT, () => console.log(`Rentcase em http://localhost:${PORT}`));
