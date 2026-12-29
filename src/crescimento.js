// Ticket e crescimento: ticket por cliente distinto (assinante x avulso), geração de demanda, crescimento e tempo de
// empresa de cada barbeiro que está na equipe hoje, e há quanto tempo os clientes estão na casa e no clube.
const { db, getSetting } = require('./db');
const { todayIso, round2, MONTHS } = require('./metrics');
const { normalize, directory, aplicarSaidas } = require('./team');
const { foraDoClube } = require('./importer');
const radar = require('./radar');

const GENERICO = /\b(CLIENTE|AVULSO|CONSUMIDOR|BALCAO|TESTE|ENCAIXE|SEM NOME|SEM CADASTRO)\b/;
const num = (y, m) => y * 12 + (m - 1);
const deNum = (n) => ({ y: Math.floor(n / 12), m: (n % 12) + 1 });
const isoMes = (n) => { const { y, m } = deNum(n); return `${y}-${String(m).padStart(2, '0')}`; };
const rotulo = (n) => { const { y, m } = deNum(n); return `${MONTHS[m - 1].slice(0, 3)}/${String(y).slice(2)}`; };
const mesesEntre = (a, b) => (a && b ? Math.max(0, Math.floor((Date.parse(b) - Date.parse(a)) / 864e5 / 30.4375)) : null);
const media = (l) => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : null);
const mediana = (l) => { if (!l.length) return null; const s = [...l].sort((a, b) => a - b); const i = s.length >> 1; return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
const variacao = (de, para) => (de > 0 && para != null ? round2(((para - de) / de) * 100) : null);
const FAIXAS = [['Menos de 3 meses', 0, 2], ['3 a 6 meses', 3, 5], ['6 meses a 1 ano', 6, 11], ['1 a 2 anos', 12, 23], ['Mais de 2 anos', 24, Infinity]];
const emFaixas = (l) => FAIXAS.map(([nome, a, b]) => ({ nome, clientes: l.filter((x) => x >= a && x <= b).length }));

// Um cliente por pessoa: comandas e agendamentos podem trazer códigos diferentes (com e sem telefone); sem o código
// igual, junta pelo nome quando só existe uma pessoa com aquele nome
function indice() {
  const porK = new Map(); const porNome = new Map(); const todos = [];
  return {
    todos,
    achar(k, nome) {
      if (k && porK.has(k)) return porK.get(k);
      const l = porNome.get(normalize(nome));
      return l?.length === 1 ? l[0] : null;
    },
    criar(k, nome) {
      const c = { k, nome, comandas: 0, valor: 0, clube: 0, assinante: false, visitou: false };
      todos.push(c); if (k) porK.set(k, c);
      const n = normalize(nome); if (n) porNome.set(n, [...(porNome.get(n) || []), c]);
      return c;
    },
  };
}

function ticketDoMes(rep, anuais, n) {
  const gasto = rep('gasto_clientes', n); const visitas = rep('visitas', n);
  if (!gasto && !visitas) return null;
  const idx = indice(); let semNome = 0; let semNomeN = 0;
  for (const [k, nome, qtd, valor, clube] of gasto || []) {
    if (GENERICO.test(normalize(nome))) { semNome = round2(semNome + valor); semNomeN += qtd; continue; }
    const c = idx.criar(k, nome);
    c.comandas += qtd; c.valor += valor; c.clube += clube; if (clube > 0) c.assinante = true;
  }
  for (const [k, nome, , , noClube] of visitas || []) {
    if (GENERICO.test(normalize(nome))) continue;
    const c = idx.achar(k, nome) || idx.criar(k, nome);
    c.visitou = true; if (noClube) c.assinante = true;
  }
  for (const a of rep('assinantes_lista', n) || []) if (a.status && !foraDoClube(a.status)) { const c = idx.achar(a.k, a.nome); if (c) c.assinante = true; }
  // clube anual (lançado à mão): assinante por 12 meses, mesmo sem cobrança no mês
  for (const a of anuais) if (a.n <= n && n - a.n < 12) { const c = idx.achar(null, a.nome); if (c) c.assinante = true; }
  const grupo = (l) => {
    const comandas = l.reduce((t, c) => t + c.comandas, 0);
    const valor = round2(l.reduce((t, c) => t + c.valor, 0)); const clube = round2(l.reduce((t, c) => t + c.clube, 0));
    return { clientes: l.length, comandas, valor_comandas: valor, valor_clube: clube, total: round2(valor + clube),
      ticket_cliente: gasto && l.length ? round2((valor + clube) / l.length) : null, ticket_comanda: comandas ? round2(valor / comandas) : null };
  };
  // "AVULSO" (sem cadastro) não diz quantas pessoas são: fora do ticket por cliente, mas entra no valor por comanda do avulso
  const avulsos = grupo(idx.todos.filter((c) => !c.assinante));
  avulsos.ticket_comanda = avulsos.comandas + semNomeN ? round2((avulsos.valor_comandas + semNome) / (avulsos.comandas + semNomeN)) : null;
  return { tem_gasto: !!gasto, sem_identificacao: semNome, distintos: grupo(idx.todos), assinantes: grupo(idx.todos.filter((c) => c.assinante)), avulsos };
}

async function calcular(y, m) {
  const hoje = todayIso(); const [hy, hm] = hoje.split('-').map(Number);
  const alvo = Math.min(num(y, m), num(hy, hm));
  const parcial = alvo === num(hy, hm);
  const fechado = parcial ? alvo - 1 : alvo; // último mês completo: é ele que entra no cálculo do crescimento
  const inicio = alvo - 12;
  const fimMes = parcial ? hoje : new Date(Date.UTC(deNum(alvo).y, deNum(alvo).m, 0)).toISOString().slice(0, 10);

  const rows = await db.all(`SELECT year, month, kind, data FROM monthly_reports
    WHERE kind IN ('gasto_clientes', 'visitas', 'assinantes_lista', 'captacao', 'cancelamentos_lista', 'clube_anual') AND year * 12 + month - 1 BETWEEN ? AND ?`, inicio - 11, alvo + 1);
  const dados = new Map();
  for (const r of rows) { try { const l = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)?.lista; if (l?.length) dados.set(`${r.kind}|${num(r.year, r.month)}`, l); } catch {} }
  const rep = (kind, n) => dados.get(`${kind}|${n}`) || null;
  const eixo = Array.from({ length: 13 }, (_, i) => inicio + i);
  const anuais = []; for (let n = inicio - 11; n <= alvo; n++) for (const v of rep('clube_anual', n) || []) if (v.cliente) anuais.push({ n, nome: v.cliente });

  // ---- ticket por cliente
  const ticket = eixo.map((n) => ({ mes: isoMes(n), nome: rotulo(n), parcial: parcial && n === alvo, ...(ticketDoMes(rep, anuais, n) || { vazio: true }) }));

  const saidas = await aplicarSaidas(hoje);
  // ---- equipe de hoje: quem saiu (inativo, ou sem movimento há 2 meses) fica fora
  const pros = await db.all('SELECT * FROM professionals ORDER BY id');
  const pm = await db.all('SELECT * FROM professional_monthly WHERE year * 12 + month - 1 <= ? ORDER BY year, month', alvo);
  const admissoes = (await getSetting('equipe_admissao')) || {};
  const dir = await directory();
  const bar = ((await getSetting('bar_profissionais')) || []).map(normalize);
  const comDados = pm.filter((r) => r.faturamento_total > 0 || r.clientes_atendidos > 0);
  const ultimoGeral = Math.max(-1, ...comDados.map((r) => num(r.year, r.month)));

  // geração de demanda: cliente cadastrado no mês, contado para o barbeiro que fez a primeira visita dele,
  // mais o cliente que marcou sem preferência de barbeiro, contado para quem atendeu (cada cliente uma vez no mês)
  const demanda = new Map(); // `${n}|${pid}` → { novos, voltaram }
  const demandaMes = eixo.map((n) => {
    const cap = rep('captacao', n);
    const sp = new Map(); // cliente → barbeiro da primeira visita sem preferência no mês
    for (const [k, nome, pid, , , s] of [...(rep('visitas', n) || [])].sort((a, b) => a[3].localeCompare(b[3]))) if (s && !GENERICO.test(normalize(nome)) && !sp.has(k)) sp.set(k, pid);
    const somarSp = (jaNovos) => { let t = 0; for (const [k, pid] of sp) { if (jaNovos.has(k)) continue; t++; const ch = `${n}|${pid}`; const x = demanda.get(ch) || { novos: 0, voltaram: 0, sem_pref: 0 }; x.sem_pref++; demanda.set(ch, x); } return sp.size ? t : null; };
    const base = { mes: isoMes(n), nome: rotulo(n), parcial: parcial && n === alvo };
    // a "geração de demanda" das planilhas antigas mede outra coisa: sem o relatório de cadastros o mês fica vazio
    if (!cap) return { ...base, novos: null, atendidos: null, voltaram: null, sem_pref: somarSp(new Set()) };
    if (!rep('visitas', n)) return { ...base, cadastros: new Set(cap.map((c) => c.k || normalize(c.nome))).size, novos: null, atendidos: null, voltaram: null };
    const vis = new Map(); const visNome = new Map();
    for (let i = n; i <= alvo; i++) for (const [k, nome, pid, d] of rep('visitas', i) || []) {
      const nn = normalize(nome);
      if (!vis.has(k)) vis.set(k, []); vis.get(k).push({ d, pid });
      if (!visNome.has(nn)) visNome.set(nn, new Set()); visNome.get(nn).add(k);
    }
    const novosK = new Set(); const vistos = new Set(); let atendidos = 0; let voltaram = 0;
    for (const c of cap) {
      const id = c.k || normalize(c.nome); if (vistos.has(id)) continue; vistos.add(id);
      const ks = visNome.get(normalize(c.nome));
      const kv = vis.has(c.k) ? c.k : ks?.size === 1 ? [...ks][0] : null;
      const vs = (vis.get(kv) || []).filter((v) => v.d >= c.cadastro && Date.parse(v.d) - Date.parse(c.cadastro) <= 60 * 864e5).sort((a, b) => a.d.localeCompare(b.d));
      if (!vs.length) continue;
      const voltou = vs.some((v) => v.d > vs[0].d);
      novosK.add(kv); atendidos++; if (voltou) voltaram++;
      const chave = `${n}|${vs[0].pid}`; const x = demanda.get(chave) || { novos: 0, voltaram: 0, sem_pref: 0 };
      x.novos++; if (voltou) x.voltaram++; demanda.set(chave, x);
    }
    return { ...base, cadastros: vistos.size, novos: atendidos, atendidos, voltaram, sem_pref: somarSp(novosK) };
  });

  const equipe = []; const sairam = [];
  for (const p of pros) {
    const nn = normalize(p.name);
    if (/^RECEPCAO/.test(nn) || bar.includes(nn)) continue;
    const meus = comDados.filter((r) => r.professional_id === p.id);
    const ultimo = meus.length ? num(meus[meus.length - 1].year, meus[meus.length - 1].month) : null;
    if (!p.active || ultimo == null || ultimoGeral - ultimo >= 2) { if (meus.length) sairam.push({ nome: p.name, ultimo_mes: rotulo(ultimo) }); continue; }
    const val = (n, k = 'faturamento_total') => { const r = meus.find((x) => num(x.year, x.month) === n); return r ? r[k] || 0 : null; };
    const mediaDe = (ns) => { const v = ns.map((n) => val(n)).filter((x) => x != null); return v.length >= 2 ? media(v) : null; };
    const primeiro = meus.length ? num(meus[0].year, meus[0].month) : null;
    // o primeiro mês costuma ser incompleto: a comparação "desde o início" parte do segundo
    const inicioCheio = meus.map((r) => num(r.year, r.month)).find((n) => n > primeiro) ?? null;
    const cb = dir.find((d) => p.external_id && String(d.id) === String(p.external_id))?.desde || null;
    const dado1 = primeiro != null ? `${isoMes(primeiro)}-01` : null;
    const manual = admissoes[p.id] || null;
    const desde = manual || (cb && (!dado1 || cb.slice(0, 7) <= dado1.slice(0, 7)) ? cb : dado1) || null;
    const serie = eixo.map((n) => ({ mes: isoMes(n), nome: rotulo(n), faturamento: val(n), atendimentos: val(n, 'clientes_atendidos'), novos: demanda.get(`${n}|${p.id}`)?.novos ?? null }));
    const dem = demanda.get(`${alvo}|${p.id}`) || (rep('captacao', alvo) && rep('visitas', alvo) ? { novos: 0, voltaram: 0, sem_pref: 0 } : null);
    equipe.push({
      professional_id: p.id, nome: p.name, desde, desde_fonte: manual ? 'manual' : !desde ? null : desde === cb ? 'cashbarber' : 'primeiro_mes',
      meses_de_casa: mesesEntre(desde, fimMes),
      faturamento: val(alvo), ultimo_fechado: val(fechado),
      vs_mes_anterior: variacao(val(fechado - 1), val(fechado)),
      trimestre: variacao(mediaDe([fechado - 5, fechado - 4, fechado - 3]), mediaDe([fechado - 2, fechado - 1, fechado])),
      desde_inicio: inicioCheio != null && inicioCheio < fechado ? variacao(val(inicioCheio), val(fechado)) : null,
      inicio_ref: inicioCheio != null ? rotulo(inicioCheio) : null,
      saida: saidas[p.id] || null, sem_pref: dem?.sem_pref ?? null,
      novos: dem?.novos ?? null, novos_voltaram: dem?.voltaram ?? null,
      novos_12m: eixo.slice(1).reduce((t, n) => t + (demanda.get(`${n}|${p.id}`)?.novos || 0) + (demanda.get(`${n}|${p.id}`)?.sem_pref || 0), 0),
      serie,
    });
  }
  equipe.sort((a, b) => (b.faturamento ?? b.ultimo_fechado ?? 0) - (a.faturamento ?? a.ultimo_fechado ?? 0));

  // ---- tempo de casa dos clientes (cadastro no CashBarber) e do clube
  const rad = await radar.calcular({ meses: 4, ate: fimMes });
  const casa = rad.clientes.map((c) => c.meses_de_casa).filter((x) => x != null);
  let foto = null; let fotoN = null;
  for (let n = alvo; n >= inicio && !foto; n--) if (rep('assinantes_lista', n)) { foto = rep('assinantes_lista', n); fotoN = n; }
  const noClube = (foto || []).filter((a) => a.status && !foraDoClube(a.status) && a.criado).map((a) => mesesEntre(a.criado, fimMes));
  const ficaram = [];
  for (const n of eixo.slice(1)) for (const c of rep('cancelamentos_lista', n) || []) if (c.assinatura && !/UPGRADE|DOWNGRADE/i.test(c.motivo || '')) ficaram.push(mesesEntre(c.assinatura, c.cancelamento));
  const resumo = (l) => (l.length ? { clientes: l.length, media: round2(media(l)), mediana: mediana(l), faixas: emFaixas(l) } : null);

  // o que ainda falta importar para a tela ficar completa
  const faltam = (kind) => eixo.slice(1).filter((n) => !rep(kind, n)).map(rotulo);
  return {
    ano: deNum(alvo).y, mes: deNum(alvo).m, nome: rotulo(alvo), parcial, fechado: rotulo(fechado), anterior: rotulo(fechado - 1), ate: fimMes,
    ticket, demanda: demandaMes, equipe, sairam,
    clientes: { ...(resumo(casa) || {}), tem_dados: casa.length > 0, sem_cadastro: rad.clientes.length - casa.length },
    clube: { atuais: resumo(noClube), referencia: fotoN != null ? rotulo(fotoN) : null, cancelados: resumo(ficaram) },
    faltam: { gasto_clientes: faltam('gasto_clientes'), visitas: faltam('visitas'), captacao: faltam('captacao'), cancelamentos: faltam('cancelamentos_lista'), assinantes: !foto },
  };
}

module.exports = { calcular };
