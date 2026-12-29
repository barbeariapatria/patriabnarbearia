// Importação dos relatórios exportados do CashBarber (CSV). Reconhecidos pelo cabeçalho:
//   - Comandas:      "ID da comanda", "Profissional", "Cliente", "Tipo", "Valor comanda fechada / assinatura", "Data e hora"
//   - Agendamentos:  "Profissional", "Origem agendamento", "Acesso ao clube", "Status", "Status do cliente", "Data e hora"
//   - Serviços:      "Serviço", "Valor unitário", "Faturado", "Quantidade realizado"
//   - Assinantes:    "Cliente", "Plano", "Status", "Data de criação"
//   - Cancelamentos: "Plano", "Cliente", "Data assinatura", "Data de cancelamento", "Motivo"
//   - Equipe:        "ID", "Nome", "E-mail", "Status", "Tipo", "Criado em"
//   - Vendas:        "Item" (ou "Nome"), "Quantidade", "Valor" (produtos vendidos no mês — relatório Financeiro → Vendas)
// Os valores por dia vêm das comandas; a divisão entre serviços, SVA e produtos usa a proporção do relatório de serviços.
// Dados pessoais dos clientes (nome, telefone, e-mail) são lidos só para contar e nunca são gravados.
const crypto = require('node:crypto');
const { db, tx, getSetting, setSetting, ensureSecret } = require('./db');
const { iso, round2, daysInMonth, todayIso, MONTHS } = require('./metrics');
const { normalize, matchProfessional, displayName, directory } = require('./team');

function parseCSV(text) {
  const rows = [];
  let row = []; let field = ''; let quoted = false;
  const s = String(text).replace(/^﻿/, '');
  // o separador é o que aparece no cabeçalho: num CSV com ";", a vírgula de "100,00" não separa colunas
  const cabecalho = s.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, '');
  const seps = cabecalho.includes('\t') ? ['\t'] : cabecalho.includes(';') ? [';'] : [','];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c;
    } else if (c === '"') quoted = true;
    else if (seps.includes(c)) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);
  const [header = [], ...data] = rows;
  const keys = header.map((h) => normalize(h));
  return data.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

const money = (v) => {
  const s = String(v || '').replace(/[R$\s ]/g, '');
  if (!s) return 0;
  return Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s) || 0;
};
const brDate = (v) => {
  const m = String(v || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const iso = String(v || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})/); // alguns relatórios trazem AAAA-M-D
  return iso ? `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}` : null;
};

function detect(rows) {
  const k = Object.keys(rows[0] || {});
  if (k.includes('ID DA COMANDA') || (k.includes('ID COMANDA') && k.includes('VALOR'))) return 'comandas';
  // Assinaturas vendidas no período (plano, cliente, status, telefone, data de assinatura)
  if (k.includes('NOME DO PLANO') && k.includes('DATA DE ASSINATURA')) return 'novas_assinaturas';
  // Clientes cadastrados no período, com a data do agendamento (sem "como conheceu")
  if (k.includes('DATA DE CADASTRO') && k.includes('DATA DO AGENDAMENTO') && !k.includes('COMO CONHECEU')) return 'novos_clientes';
  // Gestão → Gerar comissões: o que cada profissional recebe no período
  if (k.includes('PROFISSIONAL') && k.includes('TOTAL LIQUIDO')) return 'comissoes';
  // Captação de clientes (como conheceu, data de cadastro, indicado por)
  if (k.includes('COMO CONHECEU') && k.includes('DATA DE CADASTRO')) return 'captacao';
  // Vendas por origem: planos vendidos e quem vendeu/indicou
  if (k.includes('QUEM INDICOU?') && k.includes('PLANO')) return 'vendas_planos';
  // Ticket médio por atendimento: faturamento de produto, serviço e assinatura de cada profissional (números do CashBarber)
  if (k.includes('PROFISSIONAL') && k.includes('FATURAMENTO PRODUTO') && k.includes('VALOR EM ASSINATURAS')) return 'ticket_pro';
  // Produtos vendidos (montado pelo robô com o que o CashBarber marca como produto): cosméticos + bar
  if (k.includes('PRODUTO') && k.includes('QUANTIDADE') && k.includes('VALOR') && !k.includes('PROFISSIONAL')) return 'cosmeticos';
  // serviços de cada barbeiro (relatório Serviços filtrado por barbeiro, montado pelo robô)
  if (k.includes('PROFISSIONAL') && k.includes('SERVICO') && k.includes('FATURADO')) return 'servicos_pro';
  if (k.includes('ORIGEM AGENDAMENTO')) return 'agendamentos';
  if (k.includes('QUANTIDADE REALIZADO')) return 'servicos';
  if (k.includes('DATA DE CANCELAMENTO')) return 'cancelamentos';
  if (k.includes('DATA DE CRIACAO') && k.includes('PLANO')) return 'assinantes';
  if (k.includes('ID') && k.includes('NOME') && k.includes('TIPO') && k.includes('CRIADO EM')) return 'equipe';
  // itens vendidos com o profissional de cada um (para tirar o bar do faturamento de cada barbeiro)
  if (k.includes('PROFISSIONAL') && ['ITEM', 'PRODUTO', 'DESCRICAO', 'NOME DO ITEM', 'SERVICO/PRODUTO'].some((c) => k.includes(c)) && k.some((c) => c.startsWith('VALOR'))) return 'itens';
  if ((k.includes('ITEM') || k.includes('NOME')) && k.includes('QUANTIDADE') && k.includes('VALOR') && k.length <= 4) return 'vendas';
  return null;
}

// Serviços principais (corte/barba); os demais contam como SVA (serviço de valor agregado)
const CORE_SERVICES = ['CABELO', 'BARBA', 'CABELO E BARBA', 'PEZINHO', 'BIGODE', 'CORTE'];
// "Barbearia" na comissão: os serviços base; o resto do avulso são os serviços extras (Admin → Metas pode mudar)
const BARBEARIA_DEFAULT = ['CABELO', 'BARBA', 'CABELO E BARBA', 'PEZINHO'];
// "N/A" são cobranças de assinatura sem profissional; a Recepção entra como os profissionais
const NOT_PROFESSIONAL = ['N/A', '', 'SEM PREFERENCIA'];
const NEW_CLIENT = /NOV[OA] CADASTRO|CADASTRO NOV[OA]|CLIENTE NOV[OA]/;

// Nomes do CashBarber x catálogo do painel (ex.: "Depilação de nariz" = "DEP. NARIZ")
const serviceKey = (n) => normalize(n).replace(/\bDEPILACAO( DE)?\b/g, 'DEP').replace(/\bHIDRATACAO( DE)?\b/g, 'HID')
  .replace(/\bPIGMENTACAO( DE)?\b/g, 'PIG').replace(/\s+/g, '');

// Bar: item do catálogo (contém a palavra) ou tipo/categoria "bar"/"bebida"
const isBarItem = (nome, catalog, tipo = '') => {
  const n = ` ${normalize(nome)} `; const t = normalize(tipo);
  return /\b(BAR|BEBIDA|BEBIDAS|CONSUMO)\b/.test(t) || catalog.some((c) => n.includes(` ${normalize(c)} `) || n.includes(` ${normalize(c)}`));
};

// Nome que é de serviço (e não de produto ou bar) quando não está no catálogo
const pareceServico = (n) => /^(CORTE|CABELO|BARBA|SOBRANCELHA|PEZINHO|BIGODE|LUZES|PLATINAD|SELAGEM|ALISAMENTO|HID|PIG|DEP|SPA|BARBOTERAPIA|LAVAGEM|CONE|RELAXAMENTO|PROGRESSIVA|MANICURE|PEDICURE|PACOTE|COMBO|LIMPEZA|TERAPIA|ESCOVA|TINTURA|COLORACAO|NEVOU|BOTOX|ESFOLIACAO|MASSAGEM|DESIGN|UNHA)/.test(normalize(n))
  || /^(MAO|PE|PE E MAO|MAO E PE|SPA DOS PES)$/.test(normalize(n));

// Situação da assinatura: em dia, fora do clube (cancelada) ou pendente (qualquer outra)
const emDia = (st) => /^(EM DIA|ATIV[OA]|PAG[OA]|ADIMPLENTE)$/.test(normalize(st));
const foraDoClube = (st) => /CANCELAD|INATIV|ENCERRAD/.test(normalize(st));
// O mesmo cliente aparece como "Nome - telefone - e-mail" num relatório e com o telefone em outra coluna no outro:
// a comparação usa o telefone e, na falta dele, o nome
const idsCliente = (campo, telefone = '') => {
  const nome = normalize(String(campo || '').split(/\s+-\s+/)[0]);
  const fone = String(telefone || String(campo || '').replace(/\S+@\S+/g, '')).replace(/\D/g, '').slice(-11);
  return { fone: fone.length >= 10 ? `t:${fone}` : null, nome: nome ? `n:${nome}` : null };
};
const mesmoCliente = (a, b) => (a.fone && b.fone ? a.fone === b.fone : !!a.nome && a.nome === b.nome);
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

// Agendamento sem preferência de barbeiro: marcado em alguma coluna do relatório ("Sem preferência", ou "Preferência: Não")
const semPreferencia = (r) => Object.entries(r).some(([k, v]) => {
  const val = normalize(v);
  if (/SEM PREFERENCIA/.test(val)) return true;
  if (/SEM PREFERENCIA/.test(k)) return /^(SIM|S|1|TRUE|X)$/.test(val);
  return /PREFERENCIA/.test(k) && /^(NAO|N|0|FALSE)$/.test(val);
});

const monthsOf = (dates) => [...new Set(dates.map((d) => d.slice(0, 7)))].sort();

/** Analisa os arquivos e devolve o plano de importação (nada é gravado aqui). */
async function analyze(files, escolhido = {}) {
  const reports = {};
  const ignored = [];
  for (const f of files) {
    let rows;
    try { rows = parseCSV(f.text); } catch { ignored.push(f.name); continue; }
    const type = rows.length ? detect(rows) : null;
    if (!type) { ignored.push(f.name); continue; }
    reports[type] = rows;
  }
  if (!Object.keys(reports).length) throw new Error('Nenhum relatório do CashBarber reconhecido nos arquivos enviados.');

  // Cadastros em série: o mesmo telefone repetido muitas vezes num relatório é robô (contas falsas, teste de cartão),
  // não cliente. Essas linhas ficam de fora e só a contagem aparece no resultado da importação.
  const suspeitos = {};
  const foneDe = (r) => String(r.TELEFONE || '').replace(/\D/g, '').slice(-11);
  for (const kind of ['novas_assinaturas', 'novos_clientes', 'captacao', 'cancelamentos']) {
    if (!reports[kind]) continue;
    const conta = new Map();
    for (const r of reports[kind]) { const f = foneDe(r); if (f.length >= 10) conta.set(f, (conta.get(f) || 0) + 1); }
    const repetidos = new Set([...conta].filter(([, n]) => n >= 5).map(([f]) => f));
    if (!repetidos.size) continue;
    const antes = reports[kind].length;
    reports[kind] = reports[kind].filter((r) => !repetidos.has(foneDe(r)));
    suspeitos[kind] = antes - reports[kind].length;
  }
  // Troca de plano (motivo "Upgrade / Downgrade"): o cliente continua no clube, então não é cancelamento nem assinatura nova
  const ehTroca = (r) => /UPGRADE|DOWNGRADE/.test(normalize(r.MOTIVO));
  // A venda é troca quando o cliente tinha uma assinatura anterior cancelada no período (o plano novo entra no lugar)
  const antesDaVenda = (c, data) => { const d = brDate(c['DATA ASSINATURA']) || brDate(c['DATA DE CANCELAMENTO']); return !!d && d < data; };
  const vendaETroca = (r) => {
    const id = idsCliente(r.CLIENTE, r.TELEFONE); const data = brDate(r['DATA DE ASSINATURA']);
    return (reports.cancelamentos || []).some((c) => antesDaVenda(c, data) && mesmoCliente(idsCliente(c.CLIENTE, c.TELEFONE), id));
  };
  // O status do relatório é o de hoje, não o do dia da venda: quem assinou em março e já saiu aparece como "inactive",
  // e continua sendo uma assinatura nova de março. Só fica de fora o cartão que nunca passou.
  const pagouClube = (reports.comandas || []).filter((c) => normalize(c.TIPO) === 'ASSINATURA' && c.CLIENTE).map((c) => idsCliente(c.CLIENTE));
  const vendaValida = (r) => {
    if (!r.CLIENTE || !brDate(r['DATA DE ASSINATURA'])) return false;
    if (emDia(r.STATUS)) return true;
    if (pagouClube.length) { const id = idsCliente(r.CLIENTE, r.TELEFONE); return pagouClube.some((c) => mesmoCliente(c, id)); }
    return !/NOT AUTHORIZED|NAO AUTORIZAD/.test(normalize(r.STATUS)) && !!normalize(r.STATUS);
  };
  const vendasValidas = (reports.novas_assinaturas || []).filter(vendaValida);
  const novasReais = vendasValidas.filter((r) => !vendaETroca(r));

  // ---- mês do relatório (pelas comandas e/ou agendamentos)
  const comandas = (reports.comandas || []).map((r) => ({
    // o relatório antigo chama a coluna de "Valor comanda fechada / assinatura"; o de Faturamento, só de "Valor"
    pro: r.PROFISSIONAL, cliente: r.CLIENTE, tipo: normalize(r.TIPO),
    valor: money(r['VALOR COMANDA FECHADA / ASSINATURA'] ?? r['VALOR COMANDA FECHADA'] ?? r.VALOR ?? r['VALOR TOTAL']), date: brDate(r['DATA E HORA'] ?? r.DATA),
  })).filter((c) => c.date);
  const agendamentos = (reports.agendamentos || []).map((r) => ({
    pro: r.PROFISSIONAL, origem: normalize(r['ORIGEM AGENDAMENTO']), clube: normalize(r['ACESSO AO CLUBE']) === 'SIM',
    status: normalize(r.STATUS), cliente_status: normalize(r['STATUS DO CLIENTE']), date: brDate(r['DATA E HORA']),
    cliente: r.CLIENTE, sp: semPreferencia(r),
  })).filter((a) => a.date);
  // Período dos arquivos: as datas de comandas/agendamentos definem o mês; sem elas, vale o mês escolhido na tela
  const fmt = (d) => d.split('-').reverse().join('/');
  const periodos = {};
  for (const [k, list] of [['comandas', comandas], ['agendamentos', agendamentos]]) {
    if (!list.length) continue;
    const ds = list.map((x) => x.date).sort();
    periodos[k] = { de: ds[0], ate: ds[ds.length - 1], texto: `${fmt(ds[0])} a ${fmt(ds[ds.length - 1])}` };
  }
  const itensPro = (reports.itens || []).map((r) => {
    const valorKey = Object.keys(r).find((c) => c === 'VALOR TOTAL') || Object.keys(r).find((c) => c.startsWith('VALOR'));
    return {
      pro: r.PROFISSIONAL, nome: r.ITEM ?? r.PRODUTO ?? r.DESCRICAO ?? r['NOME DO ITEM'] ?? r['SERVICO/PRODUTO'],
      tipo: r.TIPO ?? r.CATEGORIA ?? '', valor: money(r[valorKey]), date: brDate(r['DATA E HORA'] ?? r.DATA),
    };
  }).filter((i) => i.nome && i.valor);
  const months = monthsOf([...comandas, ...agendamentos, ...itensPro.filter((i) => i.date)].map((x) => x.date));
  if (months.length > 1) {
    throw new Error(`Os arquivos cobrem mais de um mês (${months.map((k) => `${MONTHS[Number(k.slice(5)) - 1]}/${k.slice(0, 4)}`).join(', ')}). No CashBarber, exporte um mês por vez (do dia 1 ao último dia do mês).`);
  }
  const ey = Number(escolhido.ano) || null; const em = Number(escolhido.mes) || null;
  if (months.length && ey && em && months[0] !== `${ey}-${String(em).padStart(2, '0')}`) {
    const [dy, dm] = months[0].split('-').map(Number);
    throw new Error(`Os arquivos são de ${MONTHS[dm - 1]}/${dy}, mas o mês escolhido é ${MONTHS[em - 1]}/${ey}. Escolha ${MONTHS[dm - 1]}/${dy} ou envie os arquivos do mês certo.`);
  }
  const needsMonth = ['novas_assinaturas', 'vendas_planos', 'servicos', 'assinantes', 'cancelamentos', 'vendas', 'itens', 'comissoes', 'servicos_pro', 'cosmeticos', 'ticket_pro'].some((k) => reports[k]);
  if (!months.length && needsMonth && !(ey && em)) throw new Error('Escolha o mês dos relatórios: Serviços, Vendas, Assinantes, Cancelamentos, Assinaturas vendidas e Comissões não confirmam o mês sozinhos.');
  const [y, m] = months.length ? months[0].split('-').map(Number) : (needsMonth || reports.equipe ? [ey, em] : [null, null]);
  if (y && m) periodos.mes = { de: iso(y, m, 1), ate: iso(y, m, daysInMonth(y, m)), texto: `${MONTHS[m - 1]}/${y}` };

  const mesIso = y && m ? `${y}-${String(m).padStart(2, '0')}` : null;
  // assinaturas vendidas de outro mês: avisa em vez de gravar zero
  const mesesVendidas = monthsOf((reports.novas_assinaturas || []).map((r) => brDate(r['DATA DE ASSINATURA'])).filter(Boolean));
  if (mesIso && mesesVendidas.length && !mesesVendidas.includes(mesIso)) {
    throw new Error(`O relatório de Assinaturas vendidas é de ${mesesVendidas.map((k) => k.split('-').reverse().join('/')).join(', ')}, mas o mês escolhido é ${MONTHS[m - 1]}/${y}.`);
  }
  // A lista de assinantes é a situação de hoje: só vale como base do mês corrente (ou do anterior, até o dia 10)
  const [hy, hm, hd] = todayIso().split('-').map(Number);
  const atraso = y && m ? (hy - y) * 12 + (hm - m) : 0;
  const baseValida = atraso <= 0 || (atraso === 1 && hd <= 10);
  const avisos = [];
  if (reports.assinantes && !baseValida) avisos.push(`A lista de assinantes mostra a situação de hoje, por isso não foi usada como base de ${MONTHS[m - 1]}/${y}. Para atualizar os assinantes em dia, envie a lista no mês atual.`);

  // ---- equipe: liga IDs e nomes completos do CashBarber aos profissionais do painel
  const existing = await db.all('SELECT * FROM professionals');
  let dir = await directory();
  const pros = existing.map((p) => ({ ...p })); // cópia que recebe as mudanças previstas (IDs, novos)
  let equipe = null;
  if (reports.equipe) {
    const entries = reports.equipe
      .map((r) => ({ id: r.ID, nome: r.NOME, tipo: normalize(r.TIPO), ativo: r.STATUS === '1', desde: brDate(r['CRIADO EM']) }))
      .filter((e) => e.id && e.nome);
    dir = entries.map(({ id, nome, tipo, ativo, desde }) => ({ id, nome, tipo, ativo, desde }));
    const team = entries.filter((e) => e.tipo === 'PROFISSIONAL' && !NOT_PROFESSIONAL.includes(normalize(e.nome)));
    const linked = [];
    const profissionais = team.map((e) => {
      const match = matchProfessional(e.nome, pros.filter((p) => !linked.includes(p)), dir, e.id);
      let target = match;
      if (!target) {
        target = { id: null, name: displayName(e.nome, pros), external_id: e.id, active: e.ativo ? 1 : 0, _novo: true };
        pros.push(target);
      } else {
        target.external_id = e.id; target.active = e.ativo ? 1 : 0;
      }
      linked.push(target);
      return { id_cashbarber: e.id, nome_completo: e.nome, nome: target.name, id: target.id, existente: !target._novo, ativo: e.ativo, desde: e.desde };
    });
    const fora = pros.filter((p) => !p._novo && !linked.includes(p) && p.active);
    for (const p of fora) p.active = 0;
    equipe = {
      profissionais,
      inativar: fora.map((p) => ({ id: p.id, nome: p.name })),
      outros_usuarios: entries.filter((e) => !team.includes(e)).map((e) => `${e.nome} (${e.tipo === 'ADMIN' ? 'admin' : e.tipo.toLowerCase()})`),
    };
  }
  const resolve = (fullName) => {
    const p = matchProfessional(fullName, pros, dir);
    if (p) return { id: p.id, nome: p.name, existente: !p._novo };
    const novo = { id: null, name: displayName(fullName, pros), external_id: null, active: 1, _novo: true };
    pros.push(novo);
    return { id: null, nome: novo.name, existente: false };
  };

  // ---- serviços do mês (SVA x principais)
  const extrasCatalog = (await getSetting('extras_catalog')) || [];
  const servicos = [];
  let svaTotal = 0; let servTotal = 0;
  // Sem o relatório de Serviços, os serviços saem do relatório de itens vendidos (que traz serviços, produtos e bar juntos)
  const coreKeys = CORE_SERVICES.map(serviceKey);
  const servRows = reports.servicos || (reports.vendas || []).map((r) => ({ SERVICO: r.ITEM ?? r.NOME, 'QUANTIDADE REALIZADO': r.QUANTIDADE, FATURADO: r.VALOR }))
    .filter((r) => r.SERVICO && normalize(r.SERVICO) !== 'TOTAL'
      && (extrasCatalog.some((c) => serviceKey(c) === serviceKey(r.SERVICO)) || coreKeys.includes(serviceKey(r.SERVICO)) || pareceServico(r.SERVICO)));
  for (const r of servRows) {
    const nome = r.SERVICO; if (!nome || normalize(nome) === 'TOTAL') continue;
    // SVA = os serviços do catálogo de SVA (Metas e configurações); estética, manicure etc. ficam em serviços
    const cat = extrasCatalog.find((n) => serviceKey(n) === serviceKey(nome));
    const item = { nome, quantidade: money(r['QUANTIDADE REALIZADO']), faturado: money(r.FATURADO), sva: !!cat };
    if (cat) item.catalogo = cat;
    servicos.push(item);
    servTotal += item.faturado;
    if (item.sva) svaTotal += item.faturado;
  }

  // ---- bar: catálogo de itens e usuários do CashBarber usados só para consumo
  const barCatalog = (await getSetting('bar_catalog')) || [];
  const barUsers = ((await getSetting('bar_profissionais')) || []).map(normalize);
  const isBarUser = (nome) => barUsers.includes(normalize(nome));
  let barVendas = null;
  // bar por profissional (relatório de itens): sai do faturamento de cada barbeiro
  const barPorPro = new Map(); let barItensTotal = 0;
  for (const i of itensPro) {
    if (!isBarItem(i.nome, barCatalog, i.tipo)) continue;
    barPorPro.set(i.pro, (barPorPro.get(i.pro) || 0) + i.valor);
    barItensTotal += i.valor;
  }

  // ---- produtos vendidos no mês (relatório Vendas): valor real de produtos, que já está dentro das comandas
  let produtos = null;
  if (reports.cosmeticos) {
    // lista exata do CashBarber (só o que ele marca como produto): o que é do bar sai para o bar
    const itens = reports.cosmeticos.map((r) => ({ nome: r.PRODUTO, quantidade: money(r.QUANTIDADE), valor: money(r.VALOR) })).filter((i) => i.nome && (i.valor || i.quantidade));
    const barItens = itens.filter((i) => isBarItem(i.nome, barCatalog));
    const prodItens = itens.filter((i) => !barItens.includes(i)).sort((a, b) => b.valor - a.valor);
    produtos = { total: round2(prodItens.reduce((s, i) => s + i.valor, 0)), quantidade: prodItens.reduce((s, i) => s + i.quantidade, 0), itens: prodItens, fonte: 'cashbarber' };
    barVendas = { total: round2(barItens.reduce((s, i) => s + i.valor, 0)), quantidade: barItens.reduce((s, i) => s + i.quantidade, 0), itens: barItens };
  } else if (reports.vendas) {
    // o relatório Vendas pode trazer serviços junto: produto é só o que não é serviço (relatório de Serviços do
    // mês, serviços já gravados no painel, catálogo de SVA e serviços principais)
    const salvos = await db.get("SELECT data FROM monthly_reports WHERE year = ? AND month = ? AND kind = 'servicos'", y, m).catch(() => null);
    let listaSalva = []; try { listaSalva = salvos ? ((typeof salvos.data === 'string' ? JSON.parse(salvos.data) : salvos.data)?.lista || []) : []; } catch {}
    const nomesServico = new Set([...servicos.map((x) => x.nome), ...listaSalva.map((x) => x.nome), ...extrasCatalog, ...CORE_SERVICES].map(serviceKey));
    const ehServico = (n) => nomesServico.has(serviceKey(n)) || pareceServico(n);
    const itens = reports.vendas
      .map((r) => ({ nome: r.ITEM ?? r.NOME, quantidade: money(r.QUANTIDADE), valor: money(r.VALOR) }))
      .filter((i) => i.nome && normalize(i.nome) !== 'TOTAL' && (i.valor || i.quantidade) && !ehServico(i.nome));
    const barItens = itens.filter((i) => isBarItem(i.nome, barCatalog));
    const prodItens = itens.filter((i) => !barItens.includes(i));
    produtos = { total: round2(prodItens.reduce((s, i) => s + i.valor, 0)), quantidade: prodItens.reduce((s, i) => s + i.quantidade, 0), itens: prodItens };
    barVendas = { total: round2(barItens.reduce((s, i) => s + i.valor, 0)), quantidade: barItens.reduce((s, i) => s + i.quantidade, 0), itens: barItens };
  }

  // ---- financeiro (comandas)
  let financeiro = null;
  if (comandas.length) {
    const comandaTotal = comandas.filter((c) => c.tipo !== 'ASSINATURA').reduce((s, c) => s + c.valor, 0);
    let svaShare = 0; let prodShare = 0;
    if (servicos.length && comandaTotal > 0) {
      svaShare = Math.min(1, svaTotal / comandaTotal);
      prodShare = Math.max(0, Math.min(1 - svaShare, (comandaTotal - servTotal) / comandaTotal));
    }
    // com o relatório Vendas, a parte de produtos é o valor real vendido (distribuído na proporção das comandas do dia)
    if (produtos && comandaTotal > 0) prodShare = Math.max(0, Math.min(1 - svaShare, produtos.total / comandaTotal));
    // Assinaturas: nova é a primeira cobrança do cliente no mês em que ele assinou; o resto é recorrência.
    // Troca de plano não é assinatura nova.
    const assinou = [
      ...(reports.novas_assinaturas ? novasReais.map((r) => [r, 'DATA DE ASSINATURA']) : (reports.assinantes || []).map((r) => [r, 'DATA DE CRIACAO'])),
      ...(reports.novas_assinaturas ? [] : reports.cancelamentos || []).filter((r) => !ehTroca(r)).map((r) => [r, 'DATA ASSINATURA']),
    ].map(([r, col]) => ({ ...idsCliente(r.CLIENTE, r.TELEFONE), data: brDate(r[col]) })).filter((x) => x.data?.startsWith(mesIso) && (x.fone || x.nome));
    const canceladas = (reports.cancelamentos || []).map((r) => ({ ...idsCliente(r.CLIENTE, r.TELEFONE), data: brDate(r['DATA DE CANCELAMENTO']), troca: ehTroca(r) }));
    // (as assinaturas vendidas já vêm sem as trocas; a data de criação da lista de assinantes, não)
    const novosClube = reports.novas_assinaturas ? assinou : assinou.filter((x) => !canceladas.some((c) => mesmoCliente(c, x) && (c.troca || (c.data && c.data <= x.data))));
    const usadas = new Set();
    const cobrancaNova = new Set();
    for (const c of [...comandas].filter((x) => x.tipo === 'ASSINATURA' && x.valor > 0).sort((p, q) => p.date.localeCompare(q.date))) {
      const id = idsCliente(c.cliente);
      const n = novosClube.find((x) => !usadas.has(x) && mesmoCliente(x, id) && diasEntre(x.data, c.date) >= -1);
      if (n) { usadas.add(n); cobrancaNova.add(c); }
    }

    const days = {};
    for (let d = 1; d <= daysInMonth(y, m); d++) days[iso(y, m, d)] = { comandas: 0, bar: 0, novas_assinaturas: 0, recorrencia: 0 };
    let novas = 0; let recorrentes = 0; let barConsumo = 0;
    for (const c of comandas) {
      const day = days[c.date];
      if (c.tipo === 'ASSINATURA') {
        if (cobrancaNova.has(c)) { day.novas_assinaturas += c.valor; novas++; } else { day.recorrencia += c.valor; recorrentes++; }
      } else if (isBarUser(c.pro)) { day.bar += c.valor; barConsumo += c.valor; } else day.comandas += c.valor;
    }
    // Bar dentro das comandas comuns (cliente/barbeiro): pelo relatório Vendas (total do mês) ou de itens por profissional
    const barTotalMes = barVendas ? Math.max(barVendas.total, barConsumo) : barConsumo + barItensTotal;
    const barNasComandas = Math.max(0, barTotalMes - barConsumo);
    const comandasComuns = Object.values(days).reduce((t, d) => t + d.comandas, 0);
    const barShare = comandasComuns > 0 ? Math.min(1, barNasComandas / comandasComuns) : 0;
    // SVA e produtos passam a ser proporções do que sobra sem o bar
    const baseSemBar = comandasComuns - barNasComandas;
    if (servicos.length && baseSemBar > 0) {
      svaShare = Math.min(1, svaTotal / baseSemBar);
      prodShare = Math.max(0, Math.min(1 - svaShare, (baseSemBar - servTotal) / baseSemBar));
    }
    if (produtos && baseSemBar > 0) prodShare = Math.max(0, Math.min(1 - svaShare, produtos.total / baseSemBar));
    const diario = Object.entries(days)
      .filter(([, v]) => v.comandas || v.bar || v.novas_assinaturas || v.recorrencia)
      .map(([date, v]) => {
        const barDia = round2(v.bar + v.comandas * barShare);
        const resto = v.comandas - (barDia - v.bar);
        const sva = round2(resto * svaShare);
        const produtos = round2(resto * prodShare);
        return { date, servicos: round2(resto - sva - produtos), produtos, sva, novas_assinaturas: round2(v.novas_assinaturas), recorrencia: round2(v.recorrencia), bar: barDia };
      });
    // centavos do arredondamento por dia: acerta no dia de maior bar, sem mudar o total do dia
    const difBar = round2(barTotalMes - diario.reduce((t, d) => t + d.bar, 0));
    const maiorBar = diario.reduce((a, d) => (!a || d.bar > a.bar ? d : a), null);
    if (difBar && maiorBar && Math.abs(difBar) < 1) { maiorBar.bar = round2(maiorBar.bar + difBar); maiorBar.servicos = round2(maiorBar.servicos - difBar); }

    const byPro = new Map();
    for (const c of comandas) {
      if (c.tipo === 'ASSINATURA' || NOT_PROFESSIONAL.includes(normalize(c.pro)) || isBarUser(c.pro)) continue;
      const p = byPro.get(c.pro) || { nome_cashbarber: c.pro, faturamento_total: 0, atendimentos: 0, pagas: 0, clientes: new Set(), novos: new Set() };
      p.faturamento_total += c.valor; p.atendimentos++;
      if (c.valor > 0) p.pagas++;
      p.clientes.add(normalize(c.cliente));
      if (NEW_CLIENT.test(normalize(c.cliente))) p.novos.add(normalize(c.cliente));
      byPro.set(c.pro, p);
    }
    // geração de demanda = clientes novos + clientes sem preferência de barbeiro (cada cliente uma vez)
    const spPro = new Map();
    for (const a of agendamentos) if (a.sp && a.status === 'FINALIZADO' && a.cliente) { if (!spPro.has(a.pro)) spPro.set(a.pro, new Set()); spPro.get(a.pro).add(idsCliente(a.cliente).nome); }
    const demandaDe = (p) => new Set([...[...p.novos].map((n) => idsCliente(n).nome), ...(spPro.get(p.nome_cashbarber) || [])]).size;
    const profissionais = [...byPro.values()].map((p) => {
      const bar = round2(Math.min(p.faturamento_total, barPorPro.get(p.nome_cashbarber) || 0));
      const liquido = round2(p.faturamento_total - bar);
      return {
        nome_cashbarber: p.nome_cashbarber, ...resolve(p.nome_cashbarber),
        faturamento_total: liquido, bar, clientes_atendidos: p.atendimentos, clientes_unicos: p.clientes.size,
        geracao_demanda: demandaDe(p), ticket_medio: p.pagas ? round2(liquido / p.pagas) : 0,
      };
    }).sort((a, b) => b.faturamento_total - a.faturamento_total);
    const barDescontado = round2(profissionais.reduce((t, p) => t + p.bar, 0));

    const sum = (k) => round2(diario.reduce((s, d) => s + d[k], 0));
    financeiro = {
      resumo: {
        dias_com_movimento: diario.length,
        comandas: comandas.filter((c) => c.tipo !== 'ASSINATURA').length,
        cobrancas_assinatura: novas + recorrentes, novas_assinaturas_qtd: novas,
        faturamento_total: round2(comandas.reduce((s, c) => s + c.valor, 0)),
        servicos: sum('servicos'), produtos: sum('produtos'), sva: sum('sva'), bar: sum('bar'),
        novas_assinaturas: sum('novas_assinaturas'), recorrencia: sum('recorrencia'),
        sva_proporcional: servicos.length > 0,
      },
      diario,
      profissionais,
      bar: {
        total: sum('bar'), consumo: round2(barConsumo), nas_comandas: round2(barNasComandas),
        descontado_dos_profissionais: barDescontado,
        // bar que está em comandas de barbeiros e ainda não pôde ser atribuído a cada um (falta o relatório de itens)
        sem_atribuicao: round2(Math.max(0, barNasComandas - barDescontado)),
      },
    };
  }

  // ---- agenda (agendamentos): só contagens, sem dados dos clientes
  let agenda = null;
  if (agendamentos.length) {
    const hoje = todayIso();
    const blank = () => ({ total: 0, finalizados: 0, cancelados: 0, agendados: 0, futuros: 0, faltas: 0, app: 0, clube: 0 });
    const add = (acc, a) => {
      acc.total++;
      if (a.status === 'FINALIZADO') acc.finalizados++;
      else if (a.status === 'CANCELADO') acc.cancelados++;
      else if (a.date >= hoje) acc.futuros++;
      else acc.agendados++; // ficou como "agendado" num dia que já passou
      if (a.cliente_status === 'FALTOU') acc.faltas++;
      if (a.origem === 'APP') acc.app++;
      if (a.clube) acc.clube++;
    };
    const totais = blank();
    const porPro = new Map();
    const porDia = new Map();
    for (const a of agendamentos) {
      add(totais, a);
      if (!NOT_PROFESSIONAL.includes(normalize(a.pro))) {
        if (!porPro.has(a.pro)) porPro.set(a.pro, { nome_cashbarber: a.pro, ...blank() });
        add(porPro.get(a.pro), a);
      }
      if (!porDia.has(a.date)) porDia.set(a.date, { date: a.date, ...blank() });
      add(porDia.get(a.date), a);
    }
    agenda = {
      totais,
      profissionais: [...porPro.values()].map((p) => ({ ...p, ...resolve(p.nome_cashbarber) })).sort((a, b) => b.total - a.total),
      por_dia: [...porDia.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  // ---- base de assinantes e cancelamentos do mês
  let assinaturas = null;
  if (reports.assinantes || reports.cancelamentos || reports.novas_assinaturas) {
    const planos = {};
    for (const r of reports.assinantes || []) if (r.CLIENTE && r.PLANO && emDia(r.STATUS) && baseValida) planos[r.PLANO] = (planos[r.PLANO] || 0) + 1;
    const cancelTodos = (reports.cancelamentos || []).filter((r) => r.CLIENTE && brDate(r['DATA DE CANCELAMENTO'])?.startsWith(mesIso));
    // quem cancelou e assinou de novo no mesmo período também é troca, não cancelamento
    const cancelMes = cancelTodos.filter((c) => !ehTroca(c) && !vendasValidas.some((v) => antesDaVenda(c, brDate(v['DATA DE ASSINATURA']))
      && brDate(v['DATA DE ASSINATURA']) >= brDate(c['DATA DE CANCELAMENTO']) && mesmoCliente(idsCliente(v.CLIENTE, v.TELEFONE), idsCliente(c.CLIENTE, c.TELEFONE))));
    const novasMes = new Set(novasReais.filter((r) => brDate(r['DATA DE ASSINATURA'])?.startsWith(mesIso)).map((r) => foneDe(r) || normalize(r.CLIENTE)));
    assinaturas = {
      trocas: reports.cancelamentos ? new Set(cancelTodos.filter((r) => !cancelMes.includes(r)).map((r) => foneDe(r) || normalize(r.CLIENTE))).size : null,
      total: reports.assinantes && baseValida ? reports.assinantes.filter((r) => r.CLIENTE && normalize(r.STATUS) && !foraDoClube(r.STATUS)).length : null,
      ativos: reports.assinantes && baseValida ? reports.assinantes.filter((r) => r.CLIENTE && emDia(r.STATUS)).length : null,
      inadimplentes: reports.assinantes && baseValida ? reports.assinantes.filter((r) => r.CLIENTE && normalize(r.STATUS) && !emDia(r.STATUS) && !foraDoClube(r.STATUS)).length : null,
      novas_no_mes: reports.novas_assinaturas ? novasMes.size
        : reports.assinantes ? reports.assinantes.filter((r) => brDate(r['DATA DE CRIACAO'])?.startsWith(mesIso)).length : null,
      planos: Object.entries(planos).sort((a, b) => b[1] - a[1]),
      cancelamentos: reports.cancelamentos ? cancelMes.length : null,
      motivos: reports.cancelamentos
        ? Object.entries(cancelMes.reduce((acc, r) => { const k = r.MOTIVO || 'Não informado'; acc[k] = (acc[k] || 0) + 1; return acc; }, {})).sort((a, b) => b[1] - a[1])
        : null,
    };
  }

  // ---- indicadores da unidade (planilha "Análise de Unidade"): só contagens, sem nomes de clientes
  const unidade = {};
  if (comandas.length) {
    const visitas = new Set(comandas.filter((c) => c.tipo !== 'ASSINATURA' && c.cliente).map((c) => normalize(c.cliente.split(/\s+-\s+/)[0])));
    const assinantesSet = new Set([
      ...(reports.assinantes || []).filter((r) => r.CLIENTE && !foraDoClube(r.STATUS)).map((r) => idsCliente(r.CLIENTE).nome),
      ...comandas.filter((c) => c.tipo === 'ASSINATURA' && c.cliente).map((c) => idsCliente(c.cliente).nome),
    ]);
    let assinantesAtendidos = 0; let novos = 0;
    for (const c of visitas) { if (assinantesSet.has(`n:${c}`)) assinantesAtendidos++; if (NEW_CLIENT.test(c)) novos++; }
    Object.assign(unidade, { clientes_atendidos: visitas.size, clientes_assinantes_atendidos: assinantesAtendidos, clientes_avulsos: visitas.size - assinantesAtendidos, clientes_novos: novos });
  }
  if (servicos.length) {
    unidade.servicos_realizados = servicos.reduce((t, x) => t + x.quantidade, 0);
    unidade.servicos_extras = servicos.filter((x) => x.sva).reduce((t, x) => t + x.quantidade, 0);
  }
  if (agendamentos.length) unidade.atendimentos_clube = agendamentos.filter((a) => a.clube && a.status === 'FINALIZADO').length;

  // ---- comissões (Gestão → Gerar comissões): bruto e líquido de cada parte, bônus, vales e o total a receber
  let comissoes = null;
  if (reports.comissoes) {
    const v = (r, k) => money(r[k]);
    const lista = reports.comissoes.filter((r) => r.PROFISSIONAL && !/^TOTA(L|IS)$/.test(normalize(r.PROFISSIONAL))).map((r) => ({
      nome_cashbarber: r.PROFISSIONAL, ...resolve(r.PROFISSIONAL),
      avulso_bruto: v(r, 'SERVICOS AVULSO BRUTO'), avulso_liquido: v(r, 'SERVICOS AVULSO LIQUIDO'),
      assinatura_bruto: v(r, 'SERVICOS ASSINATURA BRUTO'), assinatura_liquido: v(r, 'SERVICOS ASSINATURA LIQUIDO'),
      produtos_bruto: v(r, 'PRODUTOS BRUTO'), produtos_liquido: v(r, 'PRODUTOS LIQUIDO'),
      bonus: v(r, 'BONUS'), vales: v(r, 'VALES'), total_bruto: v(r, 'TOTAL BRUTO'), total_liquido: v(r, 'TOTAL LIQUIDO'),
    }));
    const soma = (k) => round2(lista.reduce((t, x) => t + x[k], 0));
    comissoes = { lista, total_bruto: soma('total_bruto'), total_liquido: soma('total_liquido'), vales: soma('vales'), bonus: soma('bonus') };
  }

  // ---- bruto de cada barbeiro: Barbearia (cabelo, barba, cabelo e barba, pezinho) x serviços extras, e produtos
  let brutoPro = null;
  if (reports.servicos_pro || itensPro.length) {
    const barbearia = new Set(((await getSetting('servicos_barbearia')) || BARBEARIA_DEFAULT).map(serviceKey));
    const map = new Map();
    const get = (nome) => { if (!map.has(nome)) map.set(nome, { nome_cashbarber: nome, ...resolve(nome), barbearia: 0, extras: 0, produtos: 0, servicos: [] }); return map.get(nome); };
    for (const r of reports.servicos_pro || []) {
      if (!r.PROFISSIONAL || !r.SERVICO) continue;
      const p = get(r.PROFISSIONAL); const v = money(r.FATURADO); const qtd = money(r.QUANTIDADE);
      const ehBarbearia = barbearia.has(serviceKey(r.SERVICO));
      p[ehBarbearia ? 'barbearia' : 'extras'] = round2(p[ehBarbearia ? 'barbearia' : 'extras'] + v);
      p.servicos.push({ nome: r.SERVICO, quantidade: qtd, faturado: v, barbearia: ehBarbearia });
    }
    for (const i of itensPro) if (!isBarItem(i.nome, barCatalog, i.tipo)) { const p = get(i.pro); p.produtos = round2(p.produtos + i.valor); }
    brutoPro = { servicos: !!reports.servicos_pro, produtos: itensPro.length > 0, por_profissional: [...map.values()] };
  }

  // ---- visitas (agendamentos finalizados) para o Radar de clientes: só o nome do cliente e um código
  // embaralhado do telefone/e-mail (para não misturar homônimos); telefone e e-mail não são guardados
  let visitas = null;
  const finalizados = agendamentos.filter((a) => a.status === 'FINALIZADO' && a.cliente && !NOT_PROFESSIONAL.includes(normalize(a.pro)));
  if (finalizados.length) {
    const segredo = await ensureSecret('radar_secret');
    const lista = [];
    for (const a of finalizados) {
      const { nome, chave } = clienteDe(a.cliente, segredo);
      if (!chave) continue;
      const pro = resolve(a.pro);
      lista.push({ k: chave, n: nome, pro_nome: pro.nome, pro_id: pro.id, d: a.date, c: a.clube ? 1 : 0, s: a.sp ? 1 : 0 });
    }
    visitas = lista;
  }

  // ---- faturamento por profissional do CashBarber (produto, serviço, assinatura)
  const ticketPro = reports.ticket_pro ? reports.ticket_pro.filter((r) => r.PROFISSIONAL && !/^TOTA/.test(normalize(r.PROFISSIONAL))).map((r) => ({
    nome_cashbarber: r.PROFISSIONAL, ...resolve(r.PROFISSIONAL),
    produtos: money(r['FATURAMENTO PRODUTO']), servicos: money(r['FATURAMENTO SERVICO']), assinaturas: money(r['VALOR EM ASSINATURAS']),
    total: money(r['FATURAMENTO TOTAL']), comandas: money(r['QTDE COMANDAS TOTAL']),
  })) : null;
  // ---- planos vendidos (Vendas por origem): plano, valor, data e quem vendeu/indicou
  const segredoCli = reports.vendas_planos || reports.captacao || reports.novas_assinaturas || reports.novos_clientes ? await ensureSecret('radar_secret') : null;
  let vendasPlanos = reports.vendas_planos ? reports.vendas_planos.filter((r) => r.PLANO).map((r) => {
    const quem = String(r['QUEM INDICOU?'] || '').trim();
    const pro = quem ? matchProfessional(quem, pros, dir) : null;
    const cli = clienteDe(r.CLIENTE, segredoCli);
    return { vendedor: pro ? pro.name : (quem || null), professional_id: pro?.id || null, cliente: cli.nome, k: cli.chave, plano: r.PLANO, valor: money(r.VALOR), data: brDate(r['DATA DA COMPRA']) };
  }) : null;
  // Assinaturas vendidas (sem trocas de plano): o valor é a primeira cobrança do cliente no faturamento, quando houver
  if (!vendasPlanos && reports.novas_assinaturas) {
    const cobrancas = comandas.filter((c) => c.tipo === 'ASSINATURA' && c.cliente && c.valor > 0).map((c) => ({ ...idsCliente(c.cliente), valor: c.valor }));
    vendasPlanos = novasReais.map((r) => {
      const cli = clienteDe(`${r.CLIENTE} - ${r.TELEFONE || ''}`, segredoCli);
      return { vendedor: null, professional_id: null, cliente: cli.nome, k: cli.chave, plano: r['NOME DO PLANO'], valor: cobrancas.find((c) => mesmoCliente(c, idsCliente(r.CLIENTE, r.TELEFONE)))?.valor || 0, data: brDate(r['DATA DE ASSINATURA']) };
    }).filter((v) => v.data);
  }
  // ---- captação: como o cliente conheceu a barbearia, quando se cadastrou e quem indicou
  const captacao = reports.captacao ? reports.captacao.filter((r) => r.CLIENTE).map((r) => {
    const cli = clienteDe(r.CLIENTE, segredoCli);
    return { k: cli.chave, nk: chaveNome(cli.nome, segredoCli), nome: cli.nome, como: String(r['COMO CONHECEU'] || '').trim() || null, cadastro: brDate(r['DATA DE CADASTRO']), indicado: String(r['INDICADO POR'] || '').replace(/\s+-\s+.*$/, '').trim() || null };
  }).filter((c) => c.cadastro) : reports.novos_clientes ? (() => {
    // Clientes cadastrados no período: um por telefone (o mesmo cliente aparece uma vez por agendamento)
    const mp = new Map();
    for (const r of reports.novos_clientes) {
      if (!r.NOME) continue;
      const cli = clienteDe(`${r.NOME} - ${r.TELEFONE || ''}`, segredoCli);
      const cadastro = brDate(r['DATA DE CADASTRO']);
      if (!cli.chave || !cadastro || mp.has(cli.chave)) continue;
      mp.set(cli.chave, { k: cli.chave, nk: chaveNome(cli.nome, segredoCli), nome: cli.nome, como: null, cadastro, indicado: null });
    }
    return [...mp.values()];
  })() : null;

  // ---- listas de assinantes (situação de hoje) e de cancelamentos, para cruzar com quem atendeu o cliente
  const segredoLista = reports.assinantes || reports.cancelamentos ? await ensureSecret('radar_secret') : null;
  const assinantesLista = reports.assinantes && baseValida ? reports.assinantes.filter((r) => r.CLIENTE).map((r) => {
    const cli = clienteDe(r.CLIENTE, segredoLista);
    return { k: cli.chave, nk: chaveNome(cli.nome, segredoLista), nome: cli.nome, plano: r.PLANO || null, status: emDia(r.STATUS) ? 'EM DIA' : normalize(r.STATUS) || null, criado: brDate(r['DATA DE CRIACAO']) };
  }) : null;
  const cancelamentosLista = reports.cancelamentos ? reports.cancelamentos.filter((r) => r.CLIENTE).map((r) => {
    const cli = clienteDe(r.TELEFONE ? `${r.CLIENTE} - ${r.TELEFONE}` : r.CLIENTE, segredoLista);
    return { k: cli.chave, nk: chaveNome(cli.nome, segredoLista), nome: cli.nome, plano: r.PLANO || null, assinatura: brDate(r['DATA ASSINATURA']), cancelamento: brDate(r['DATA DE CANCELAMENTO']), motivo: String(r.MOTIVO || '').trim() || null, usuario: String(r.USUARIO || '').trim() || null };
  }).filter((c) => c.cancelamento) : null;

  // ---- gasto de cada cliente no mês (comandas e cobranças do clube), para o ticket médio de quem sumiu
  let gastoClientes = null;
  if (comandas.length) {
    const seg = await ensureSecret('radar_secret');
    const mp = new Map();
    for (const c of comandas) {
      if (!c.cliente || !(c.valor > 0)) continue;
      const cli = clienteDe(c.cliente, seg);
      if (!cli.chave) continue;
      const g = mp.get(cli.chave) || [cli.chave, cli.nome, 0, 0, 0];
      if (c.tipo === 'ASSINATURA') g[4] = round2(g[4] + c.valor); else { g[2]++; g[3] = round2(g[3] + c.valor); }
      mp.set(cli.chave, g);
    }
    gastoClientes = [...mp.values()];
  }

  return {
    gasto_clientes: gastoClientes,
    assinantes_lista: assinantesLista, cancelamentos_lista: cancelamentosLista,
    ticket_pro: ticketPro, vendas_planos: vendasPlanos, captacao,
    comissoes, bruto_pro: brutoPro, visitas,
    unidade: Object.keys(unidade).length ? unidade : null,
    ano: y, mes: m, mes_nome: m ? `${MONTHS[m - 1]}/${y}` : null,
    mes_detectado: months.length > 0, periodos,
    relatorios: Object.keys(reports), ignorados: ignored,
    avisos, vendas_planos_sem_vendedor: !reports.vendas_planos,
    suspeitos: Object.keys(suspeitos).length ? suspeitos : null,
    equipe, financeiro, agenda, assinaturas, produtos,
    bar: barVendas || financeiro?.bar || itensPro.length ? {
      ...(financeiro?.bar || {}), itens: barVendas?.itens || [], quantidade: barVendas?.quantidade ?? null,
      total: financeiro?.bar?.total ?? barVendas?.total ?? round2(barItensTotal),
      por_profissional: [...barPorPro.entries()].map(([nome, valor]) => ({ nome_cashbarber: nome, ...resolve(nome), valor: round2(valor) })),
      usuarios_consumo: barUsers.length ? (await getSetting('bar_profissionais')) : [],
    } : null,
    servicos: servicos.length ? { lista: servicos, sva_total: round2(svaTotal), total: round2(servTotal) } : null,
  };
}

// "Nome - (11) 99999-9999 - email@x.com" → nome e um código (HMAC do telefone, ou do e-mail, ou do nome)
function clienteDe(campo, segredo) {
  const partes = String(campo || '').split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
  const nome = (partes[0] || '').replace(/\s+/g, ' ').trim();
  const fone = String(campo).replace(/\S+@\S+/g, '').replace(/\D/g, '').slice(-11);
  const email = (String(campo).match(/[^\s@]+@[^\s@]+\.[^\s@]+/) || [''])[0].toLowerCase();
  const base = fone.length >= 10 ? `t:${fone}` : email ? `e:${email}` : nome ? `n:${normalize(nome)}` : '';
  if (!base) return { nome, chave: null };
  return { nome, chave: crypto.createHmac('sha256', segredo).update(base).digest('base64url').slice(0, 16) };
}

// código pelo nome (para ligar a captação às visitas quando o relatório não traz telefone)
function chaveNome(nome, segredo) {
  const n = normalize(nome);
  return n ? crypto.createHmac('sha256', segredo).update(`n:${n}`).digest('base64url').slice(0, 16) : null;
}

async function saveReport(q, y, m, kind, data) {
  await q.run(`INSERT INTO monthly_reports(year, month, kind, data, updated_at) VALUES(?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(year, month, kind) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP`, y, m, kind, JSON.stringify(data));
}

/** Grava o plano. Cada relatório substitui só a parte que ele cobre. */
async function apply(plan) {
  const { ano: y, mes: m } = plan;
  const inativosCB = new Set((await directory()).filter((d) => d.ativo === false).map((d) => normalize(d.nome)));
  await tx(async (q) => {
    // garante o profissional (já existente ou novo) e devolve o id
    const ensurePro = async (p, externalId = null) => {
      if (p.id) return p.id;
      const found = await q.get('SELECT id FROM professionals WHERE lower(name) = lower(?)', p.nome);
      if (found) return found.id;
      await q.run('INSERT INTO professionals(name, external_id) VALUES(?, ?) ON CONFLICT DO NOTHING', p.nome, externalId);
      return (await q.get('SELECT id FROM professionals WHERE lower(name) = lower(?)', p.nome)).id;
    };

    if (plan.equipe) {
      for (const p of plan.equipe.profissionais) {
        const id = await ensurePro(p, p.id_cashbarber);
        await q.run('UPDATE professionals SET external_id = ?, active = ? WHERE id = ?', p.id_cashbarber, p.ativo ? 1 : 0, id);
      }
      for (const p of plan.equipe.inativar) await q.run('UPDATE professionals SET active = 0 WHERE id = ?', p.id);
    }

    if (plan.financeiro) {
      await q.run('DELETE FROM daily_revenue WHERE date >= ? AND date <= ?', iso(y, m, 1), iso(y, m, daysInMonth(y, m)));
      for (const d of plan.financeiro.diario) {
        await q.run(`INSERT INTO daily_revenue(date, servicos, produtos, novas_assinaturas, sva, recorrencia, bar, status, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, 'REALIZADO', CURRENT_TIMESTAMP)`, d.date, d.servicos, d.produtos, d.novas_assinaturas, d.sva, d.recorrencia, d.bar || 0);
      }
      // o relatório é a fonte da verdade do mês: quem não aparece nele sai daquele mês
      const keep = [];
      for (const p of plan.financeiro.profissionais) {
        const id = await ensurePro(p);
        // sem o relatório de itens por profissional, mantém o bar já descontado deste barbeiro numa importação anterior do mês
        if (!p.bar) {
          const antes = await q.get('SELECT bar FROM professional_monthly WHERE professional_id = ? AND year = ? AND month = ?', id, y, m);
          if (antes?.bar > 0) {
            const pagos = p.ticket_medio ? p.faturamento_total / p.ticket_medio : 0;
            p.bar = round2(Math.min(antes.bar, p.faturamento_total)); p.faturamento_total = round2(p.faturamento_total - p.bar);
            if (pagos) p.ticket_medio = round2(p.faturamento_total / pagos);
          }
        }
        // quem foi desativado continua fora (importar um mês antigo não traz de volta quem já saiu);
        // um nome novo que o CashBarber já marca como inativo também entra como inativo
        if (!p.id && inativosCB.has(normalize(p.nome_cashbarber))) await q.run('UPDATE professionals SET active = 0 WHERE id = ?', id);
        await q.run('INSERT INTO professional_monthly(professional_id, year, month) VALUES(?, ?, ?) ON CONFLICT DO NOTHING', id, y, m);
        await q.run(`UPDATE professional_monthly SET faturamento_total = ?, bar = ?, clientes_atendidos = ?, geracao_demanda = ?, ticket_medio = ?, updated_at = CURRENT_TIMESTAMP
          WHERE professional_id = ? AND year = ? AND month = ?`, p.faturamento_total, p.bar || 0, p.clientes_atendidos, p.geracao_demanda, p.ticket_medio, id, y, m);
        keep.push(id);
      }
      for (const o of await q.all('SELECT professional_id FROM professional_monthly WHERE year = ? AND month = ?', y, m)) {
        if (!keep.includes(o.professional_id)) await q.run('DELETE FROM professional_monthly WHERE professional_id = ? AND year = ? AND month = ?', o.professional_id, y, m);
      }
    }

    // Vendas sem comandas no mesmo envio: reparte o total de produtos nos dias já gravados do mês, tirando de serviços
    // (o total de cada dia não muda; produtos já estavam dentro das comandas)
    if (plan.produtos && !plan.financeiro && y && m) {
      const dias = await q.all('SELECT * FROM daily_revenue WHERE date >= ? AND date <= ?', iso(y, m, 1), iso(y, m, daysInMonth(y, m)));
      const base = (d) => (Number(d.servicos) || 0) + (Number(d.produtos) || 0) + (Number(d.bar) || 0);
      const soma = dias.reduce((s, d) => s + base(d), 0);
      if (soma > 0) {
        const barShare = Math.min(1, (plan.bar?.total || 0) / soma);
        const share = Math.min(1 - barShare, plan.produtos.total / soma);
        for (const d of dias) {
          const prod = round2(base(d) * share);
          const bar = round2(base(d) * barShare);
          await q.run('UPDATE daily_revenue SET servicos = ?, produtos = ?, bar = ?, updated_at = CURRENT_TIMESTAMP WHERE date = ?', round2(base(d) - prod - bar), prod, bar, d.date);
        }
      }
    }
    // Itens por profissional sem comandas no mesmo envio: tira o bar do faturamento já gravado de cada barbeiro
    // (o valor bruto é refeito somando o bar descontado antes, então reimportar não desconta duas vezes)
    if (plan.bar?.por_profissional?.length && !plan.financeiro && y && m) {
      for (const p of plan.bar.por_profissional) {
        const id = p.id || (await q.get('SELECT id FROM professionals WHERE lower(name) = lower(?)', p.nome))?.id;
        const row = id && (await q.get('SELECT * FROM professional_monthly WHERE professional_id = ? AND year = ? AND month = ?', id, y, m));
        if (!row) continue;
        const bruto = (row.faturamento_total || 0) + (row.bar || 0);
        const bar = round2(Math.min(bruto, p.valor));
        const liquido = round2(bruto - bar);
        const pagos = row.ticket_medio ? (row.faturamento_total || 0) / row.ticket_medio : 0;
        await q.run('UPDATE professional_monthly SET faturamento_total = ?, bar = ?, ticket_medio = ?, updated_at = CURRENT_TIMESTAMP WHERE professional_id = ? AND year = ? AND month = ?',
          liquido, bar, pagos ? round2(liquido / pagos) : row.ticket_medio, id, y, m);
      }
    }
    if (plan.bar && y && m) {
      const { por_profissional, ...resto } = plan.bar;
      await saveReport(q, y, m, 'bar', { ...resto, por_profissional: (por_profissional || []).map(({ nome, valor }) => ({ nome, valor })) });
    }
    if (plan.produtos && y && m) await saveReport(q, y, m, 'produtos', plan.produtos);
    // bruto por barbeiro: junta com o que já existe (serviços e produtos podem vir em envios diferentes)
    if (plan.bruto_pro && y && m) {
      const atual = await q.get("SELECT data FROM monthly_reports WHERE year = ? AND month = ? AND kind = 'bruto_pro'", y, m);
      let antigo = []; try { antigo = atual ? ((typeof atual.data === 'string' ? JSON.parse(atual.data) : atual.data)?.por_profissional || []) : []; } catch {}
      const lista = [];
      for (const p of plan.bruto_pro.por_profissional) {
        const pid = await ensurePro(p);
        const old = antigo.find((x) => x.professional_id === pid) || {};
        lista.push({
          professional_id: pid, nome: p.nome,
          ...(plan.bruto_pro.servicos ? { barbearia: p.barbearia, extras: p.extras, servicos: p.servicos } : { barbearia: old.barbearia ?? null, extras: old.extras ?? null, servicos: old.servicos || [] }),
          // o robô manda serviços e produtos juntos: serviços sem produtos = produtos por barbeiro não confiáveis nesta vez
          produtos: plan.bruto_pro.produtos ? p.produtos : plan.bruto_pro.servicos ? null : (old.produtos ?? null),
        });
      }
      for (const o of antigo) if (!lista.some((x) => x.professional_id === o.professional_id)) lista.push(plan.bruto_pro.servicos ? { ...o, barbearia: null, extras: null, servicos: [], produtos: plan.bruto_pro.produtos ? null : o.produtos } : o);
      await saveReport(q, y, m, 'bruto_pro', { por_profissional: lista, atualizado: new Date().toISOString() });
    }
    // comissões: o total líquido vira a comissão do mês de cada profissional
    if (plan.comissoes && y && m) {
      const lista = [];
      for (const c of plan.comissoes.lista) {
        const { nome_cashbarber, existente, id, ...valores } = c;
        const pid = await ensurePro(c);
        await q.run('INSERT INTO professional_monthly(professional_id, year, month) VALUES(?, ?, ?) ON CONFLICT DO NOTHING', pid, y, m);
        await q.run('UPDATE professional_monthly SET comissao = ?, updated_at = CURRENT_TIMESTAMP WHERE professional_id = ? AND year = ? AND month = ?', c.total_liquido, pid, y, m);
        lista.push({ professional_id: pid, ...valores });
      }
      await saveReport(q, y, m, 'comissoes', { ...plan.comissoes, lista, atualizado: new Date().toISOString() });
    }

    // [código, nome, nº de comandas, valor das comandas, valor do clube] de cada cliente no mês
    if (plan.gasto_clientes?.length && y && m) await saveReport(q, y, m, 'gasto_clientes', { lista: plan.gasto_clientes });
    // situação dos assinantes (foto do dia da importação) e cancelamentos guardados pelo mês do cancelamento
    if (plan.assinantes_lista?.length && y && m) await saveReport(q, y, m, 'assinantes_lista', { em: new Date().toISOString(), lista: plan.assinantes_lista });
    if (plan.cancelamentos_lista?.length) {
      const porMes = new Map();
      for (const c of plan.cancelamentos_lista) { const km = c.cancelamento.slice(0, 7); const mm = Number(km.slice(5)); if (!(mm >= 1 && mm <= 12)) continue; if (!porMes.has(km)) porMes.set(km, []); porMes.get(km).push(c); }
      for (const [km, lista] of porMes) await saveReport(q, Number(km.slice(0, 4)), Number(km.slice(5, 7)), 'cancelamentos_lista', { lista });
    }
    if (plan.ticket_pro && y && m) {
      const lista = [];
      for (const t of plan.ticket_pro) { const { nome_cashbarber, existente, id, ...v } = t; lista.push({ professional_id: await ensurePro(t), ...v }); }
      await saveReport(q, y, m, 'ticket_pro', { lista });
    }
    if (plan.vendas_planos && y && m) {
      let lista = plan.vendas_planos;
      // "Assinaturas vendidas" não diz quem vendeu: mantém o vendedor (e o valor) já gravados pelo "Vendas por origem"
      if (plan.vendas_planos_sem_vendedor) {
        const atual = await q.get("SELECT data FROM monthly_reports WHERE year = ? AND month = ? AND kind = 'vendas_planos'", y, m);
        let antiga = []; try { antiga = atual ? (typeof atual.data === 'string' ? JSON.parse(atual.data) : atual.data)?.lista || [] : []; } catch {}
        const nomeDe = (v) => normalize(v.cliente);
        lista = lista.map((v) => {
          const o = antiga.find((x) => x.k && x.k === v.k) || antiga.find((x) => nomeDe(x) && nomeDe(x) === nomeDe(v));
          return o ? { ...v, vendedor: v.vendedor || o.vendedor || null, professional_id: v.professional_id || o.professional_id || null, valor: v.valor || o.valor || 0 } : v;
        });
      }
      await saveReport(q, y, m, 'vendas_planos', { lista });
    }
    // captação: guardada pelo mês do cadastro (um envio com vários meses atualiza cada um)
    if (plan.captacao?.length) {
      // captação completa (robô no modo clientes): substitui toda a captação guardada
      if (plan.somente_visitas) await q.run("DELETE FROM monthly_reports WHERE kind = 'captacao'");
      const porMes = new Map();
      for (const c of plan.captacao) {
        const mm = Number(c.cadastro.slice(5, 7));
        if (!(mm >= 1 && mm <= 12)) continue; // data inválida
        const km = c.cadastro.slice(0, 7); if (!porMes.has(km)) porMes.set(km, []); porMes.get(km).push(c);
      }
      for (const [km, lista] of porMes) await saveReport(q, Number(km.slice(0, 4)), Number(km.slice(5, 7)), 'captacao', { lista });
    }
    // visitas do mês para o Radar de clientes (o relatório do mês substitui as visitas daquele mês)
    if (plan.visitas?.length && y && m) {
      const lista = [];
      for (const v of plan.visitas) {
        const pid = v.pro_id || (await ensurePro({ id: null, nome: v.pro_nome }));
        lista.push([v.k, v.n, pid, v.d, v.c, v.s]);
      }
      await saveReport(q, y, m, 'visitas', { lista });
    }
    if (plan.agenda) {
      const profissionais = [];
      for (const p of plan.agenda.profissionais) {
        const { nome_cashbarber, existente, id, ...counts } = p;
        profissionais.push({ ...counts, professional_id: await ensurePro(p) });
      }
      await saveReport(q, y, m, 'agenda', { totais: plan.agenda.totais, profissionais, por_dia: plan.agenda.por_dia });
    }
    if (y && m && !plan.somente_visitas) await saveReport(q, y, m, 'importacao', { em: new Date().toISOString(), relatorios: plan.relatorios, periodos: plan.periodos });
    if (plan.assinaturas) {
      // cada relatório traz uma parte (base de assinantes, vendas, cancelamentos): o que não veio fica como estava
      const atual = await q.get('SELECT data FROM monthly_reports WHERE year = ? AND month = ? AND kind = ?', y, m, 'assinaturas');
      let antigo = {}; try { antigo = atual ? (typeof atual.data === 'string' ? JSON.parse(atual.data) : atual.data) || {} : {}; } catch {}
      const novo = { ...antigo };
      for (const [k, v] of Object.entries(plan.assinaturas)) if (v != null && !(k === 'planos' && Array.isArray(v) && !v.length)) novo[k] = v;
      await saveReport(q, y, m, 'assinaturas', novo);
    }
    if (plan.servicos) await saveReport(q, y, m, 'servicos', plan.servicos);
    // indicadores da unidade: junta com o que já existe (cada relatório traz uma parte)
    if (plan.unidade && y && m) {
      const atual = await q.get('SELECT data FROM monthly_reports WHERE year = ? AND month = ? AND kind = ?', y, m, 'unidade');
      let antigo = {}; try { antigo = atual ? (typeof atual.data === 'string' ? JSON.parse(atual.data) : atual.data) || {} : {}; } catch {}
      await saveReport(q, y, m, 'unidade', { ...antigo, ...plan.unidade });
    }
  });
  if (plan.equipe) {
    const dirRows = (await db.all('SELECT id, name, external_id FROM professionals')).filter((p) => p.external_id);
    await setSetting('cashbarber_equipe', plan.equipe.profissionais.map((p) => ({ id: p.id_cashbarber, nome: p.nome_completo, tipo: 'PROFISSIONAL', ativo: p.ativo, desde: p.desde, profissional: dirRows.find((d) => d.external_id === p.id_cashbarber)?.name })));
  }
  return {
    ok: true, ano: y, mes: m,
    dias: plan.financeiro?.diario.length || 0,
    profissionais: plan.financeiro?.profissionais.length || 0,
    agenda: !!plan.agenda, equipe: plan.equipe?.profissionais.length || 0, produtos: plan.produtos?.total ?? null,
  };
}

module.exports = { analyze, apply, parseCSV, foraDoClube };
