// Fidelização: clientes sumidos, cancelamentos do clube e inadimplentes, cada um ligado ao barbeiro que atendeu
// o cliente por último (pelas visitas do Radar), e a taxa de fidelização de cada barbeiro — para achar o gargalo.
const { db } = require('./db');
const { todayIso, round2 } = require('./metrics');
const radar = require('./radar');

const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
const dias = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const menosDias = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };

async function listas(kind, de) {
  const [y, m] = de.split('-').map(Number);
  const rows = await db.all('SELECT year, month, data FROM monthly_reports WHERE kind = ? AND year * 100 + month >= ? ORDER BY year, month', kind, y * 100 + m);
  return rows.map((r) => { try { return { ano: r.year, mes: r.month, lista: (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)?.lista || [], em: (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)?.em || null }; } catch { return { lista: [] }; } });
}

async function calcular({ janela = 90 } = {}) {
  const hoje = todayIso();
  const de = menosDias(hoje, janela);
  // 6 meses de visitas: o suficiente para saber quem atendeu cada cliente antes de sumir ou cancelar
  const rad = await radar.calcular({ meses: 6, comVisitas: true });
  const porK = new Map(); const porNome = new Map();
  for (const c of rad.clientes) { if (c.k) porK.set(c.k, c); porNome.set(semAcento(c.nome), c); }
  const achar = (x) => (x.k && porK.get(x.k)) || porNome.get(semAcento(x.nome)) || null;
  // barbeiro que atendeu o cliente por último antes de uma data
  const ultimoAntes = (cli, data) => { const vs = (cli?.historico || []).filter((v) => v.d <= data); return vs.length ? vs[vs.length - 1] : null; };

  // gasto de cada cliente (últimos 4 meses): ticket médio das comandas e quanto deixava por mês (com o clube)
  const gastos = new Map(); const gastosNome = new Map();
  for (const r of await listas('gasto_clientes', menosDias(hoje, 125))) {
    for (const [k, nome, n, valor, clube] of r.lista) {
      const g = gastos.get(k) || { n: 0, valor: 0, clube: 0, meses: 0 };
      g.n += n; g.valor += valor; g.clube += clube; g.meses++;
      gastos.set(k, g); gastosNome.set(semAcento(nome), g);
    }
  }
  const gastoDe = (x) => {
    const g = (x.k && gastos.get(x.k)) || gastosNome.get(semAcento(x.nome));
    if (!g) return { ticket_medio: null, gasto_mensal: null };
    return { ticket_medio: g.n ? round2(g.valor / g.n) : null, gasto_mensal: round2((g.valor + g.clube) / Math.max(1, g.meses)) };
  };
  const temGasto = gastos.size > 0;

  const pros = new Map();
  const pegar = (id, nome) => {
    if (!pros.has(id)) pros.set(id, { professional_id: id, nome, clientes_90d: 0, voltaram: 0, retornos: 0, retornos_mesmo: 0, sumidos: 0, risco: 0, clube_atendidos: 0, cancelamentos: 0, inadimplentes: 0,
      perdido_mes_sumidos: 0, risco_mes: 0, perdido_mes_cancelados: 0, inadimplente_mes: 0 });
    return pros.get(id);
  };

  // ---- sumidos: atendidos nos últimos 90 dias e sem vir há mais de 30 (31–60 em risco, 61+ sumido)
  const sumidos = [];
  for (const c of rad.clientes) {
    const nos90 = (c.historico || []).filter((v) => v.d >= de);
    if (!nos90.length) continue;
    const ult = c.historico[c.historico.length - 1];
    const p = pegar(ult.p, ult.nome);
    if (c.dias_sem_vir > 30) {
      const g = gastoDe(c);
      if (c.dias_sem_vir > 60) p.perdido_mes_sumidos += g.gasto_mensal || 0; else p.risco_mes += g.gasto_mensal || 0;
      sumidos.push({ ...g, nome: c.nome, clube: c.clube, ultimo_barbeiro: ult.nome, ultimo_barbeiro_id: ult.p, ultima: c.ultima, dias_sem_vir: c.dias_sem_vir, visitas: c.visitas, intervalo_medio: c.intervalo_medio, situacao: c.dias_sem_vir > 60 ? 'sumido' : 'risco', origem: c.origem || null });
      if (c.dias_sem_vir > 60) p.sumidos++; else p.risco++;
    }
  }
  // taxa de fidelização: dos clientes que cada barbeiro atendeu nos 90 dias, quantos voltaram (e com ele)
  for (const c of rad.clientes) {
    const vs = c.historico || [];
    const meus = new Set(vs.filter((v) => v.d >= de).map((v) => v.p));
    for (const pid of meus) {
      const v0 = vs.find((v) => v.p === pid && v.d >= de);
      const p = pegar(pid, v0.nome);
      p.clientes_90d++;
      if (c.clube) p.clube_atendidos++;
      const depois = vs.filter((v) => v.d > v0.d);
      if (depois.length) p.voltaram++;
    }
    for (let i = 0; i < vs.length - 1; i++) {
      if (vs[i].d < de) continue;
      const p = pegar(vs[i].p, vs[i].nome);
      p.retornos++; if (vs[i + 1].p === vs[i].p) p.retornos_mesmo++;
    }
  }

  // ---- cancelamentos do clube nos 90 dias
  const cancelamentos = [];
  for (const r of await listas('cancelamentos_lista', de)) {
    for (const x of r.lista) {
      if (x.cancelamento < de || x.cancelamento > hoje) continue;
      const cli = achar(x);
      const ult = ultimoAntes(cli, x.cancelamento);
      const g = gastoDe(x.k ? x : cli || x);
      const troca = /UPGRADE|DOWNGRADE/i.test(x.motivo || '');
      if (ult && !troca) { pegar(ult.p, ult.nome).cancelamentos++; pegar(ult.p, ult.nome).perdido_mes_cancelados += g.gasto_mensal || 0; }
      cancelamentos.push({ ...g, troca_de_plano: troca,
        nome: x.nome, plano: x.plano, motivo: x.motivo || 'Não informado', cancelamento: x.cancelamento, assinatura: x.assinatura,
        meses_de_clube: x.assinatura ? Math.max(0, Math.round(dias(x.assinatura, x.cancelamento) / 30.4)) : null,
        ultimo_barbeiro: ult?.nome || null, ultimo_barbeiro_id: ult?.p || null, ultima_visita: ult?.d || null,
        dias_sem_vir_ao_cancelar: ult ? dias(ult.d, x.cancelamento) : null, visitas_90d: cli ? (cli.historico || []).filter((v) => v.d >= de).length : 0,
      });
    }
  }
  cancelamentos.sort((a, b) => b.cancelamento.localeCompare(a.cancelamento));

  // ---- inadimplentes: a foto mais recente dos assinantes (status diferente de "em dia")
  const fotos = await listas('assinantes_lista', menosDias(hoje, 62));
  const foto = fotos[fotos.length - 1] || null;
  const inadimplentes = [];
  for (const x of foto?.lista || []) {
    if (!x.status || x.status === 'EM DIA' || /CANCELAD|INATIV|ENCERRAD/.test(x.status)) continue;
    const cli = achar(x);
    const ult = cli?.historico?.length ? cli.historico[cli.historico.length - 1] : null;
    const g = gastoDe(x);
    if (ult) { pegar(ult.p, ult.nome).inadimplentes++; pegar(ult.p, ult.nome).inadimplente_mes += g.gasto_mensal || 0; }
    inadimplentes.push({ ...g, nome: x.nome, plano: x.plano, status: x.status, assinante_desde: x.criado, ultimo_barbeiro: ult?.nome || null, ultimo_barbeiro_id: ult?.p || null, ultima_visita: ult?.d || null, dias_sem_vir: ult ? dias(ult.d, hoje) : null, veio_nos_90d: !!ult && ult.d >= de });
  }
  inadimplentes.sort((a, b) => (b.dias_sem_vir ?? 9999) - (a.dias_sem_vir ?? 9999));

  const conta = (arr, f) => { const m = new Map(); for (const x of arr) { const k = f(x) || 'Sem barbeiro'; m.set(k, (m.get(k) || 0) + 1); } return [...m.entries()].map(([nome, n]) => ({ nome, n })).sort((a, b) => b.n - a.n); };
  const barbeiros = [...pros.values()].filter((p) => p.clientes_90d >= 10).map((p) => ({
    ...p,
    taxa_retorno: p.clientes_90d ? round2((p.voltaram / p.clientes_90d) * 100) : 0,
    fidelidade: p.retornos ? round2((p.retornos_mesmo / p.retornos) * 100) : null,
    taxa_sumidos: p.clientes_90d ? round2((p.sumidos / p.clientes_90d) * 100) : 0,
    taxa_cancelamento: p.clube_atendidos ? round2((p.cancelamentos / p.clube_atendidos) * 100) : null,
    perdido_mes_sumidos: round2(p.perdido_mes_sumidos), risco_mes: round2(p.risco_mes), perdido_mes_cancelados: round2(p.perdido_mes_cancelados), inadimplente_mes: round2(p.inadimplente_mes),
    perdido_mes_total: round2(p.perdido_mes_sumidos + p.perdido_mes_cancelados),
  })).sort((a, b) => b.clientes_90d - a.clientes_90d);

  return {
    de, ate: hoje, janela,
    resumo: {
      clientes_90d: rad.clientes.filter((c) => (c.historico || []).some((v) => v.d >= de)).length,
      sumidos: sumidos.filter((s) => s.situacao === 'sumido').length, risco: sumidos.filter((s) => s.situacao === 'risco').length,
      sumidos_clube: sumidos.filter((s) => s.clube).length,
      cancelamentos: cancelamentos.length, inadimplentes: inadimplentes.length,
      inadimplentes_foto: foto ? `${String(foto.mes).padStart(2, '0')}/${foto.ano}` : null,
      cancelamentos_sem_visita: cancelamentos.filter((c) => !c.ultimo_barbeiro).length,
      cancelamentos_reais: cancelamentos.filter((c) => !c.troca_de_plano).length, tem_gasto: temGasto,
      perdido_mes_sumidos: round2(sumidos.filter((x) => x.situacao === 'sumido').reduce((t, x) => t + (x.gasto_mensal || 0), 0)),
      risco_mes: round2(sumidos.filter((x) => x.situacao === 'risco').reduce((t, x) => t + (x.gasto_mensal || 0), 0)),
      perdido_mes_cancelados: round2(cancelamentos.filter((c) => !c.troca_de_plano).reduce((t, x) => t + (x.gasto_mensal || 0), 0)),
      inadimplente_mes: round2(inadimplentes.reduce((t, x) => t + (x.gasto_mensal || 0), 0)),
    },
    barbeiros, sumidos, cancelamentos, inadimplentes,
    motivos: conta(cancelamentos, (c) => c.motivo),
    cancel_por_barbeiro: conta(cancelamentos.filter((c) => !c.troca_de_plano), (c) => c.ultimo_barbeiro),
    inad_por_barbeiro: conta(inadimplentes, (c) => c.ultimo_barbeiro),
  };
}

module.exports = { calcular };
