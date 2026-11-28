// Clube anual: vendas lançadas à mão (o CashBarber não registra). Cada venda entra no faturamento do dia
// (série "Clube anual"), na meta do mês e, com o vendedor marcado, nas assinaturas vendidas pelo barbeiro.
// Fica guardado à parte: as importações do robô não apagam.
const crypto = require('node:crypto');
const { db } = require('./db');

const KIND = 'clube_anual';
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

async function listar(y, m) {
  const row = await db.get('SELECT data FROM monthly_reports WHERE year = ? AND month = ? AND kind = ?', y, m, KIND);
  try { return row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data)?.lista || [] : []; } catch { return []; }
}
async function gravar(y, m, lista) {
  await db.run(`INSERT INTO monthly_reports(year, month, kind, data, updated_at) VALUES(?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(year, month, kind) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP`, y, m, KIND, JSON.stringify({ lista }));
}

// valor do clube anual por dia, num intervalo de datas
async function porDia(de, ate) {
  const [y1, m1] = de.split('-').map(Number); const [y2, m2] = ate.split('-').map(Number);
  const rows = await db.all('SELECT data FROM monthly_reports WHERE kind = ? AND year * 100 + month BETWEEN ? AND ?', KIND, y1 * 100 + m1, y2 * 100 + m2);
  const out = {};
  for (const r of rows) {
    let l = []; try { l = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)?.lista || []; } catch {}
    for (const v of l) if (v.data >= de && v.data <= ate) out[v.data] = round2((out[v.data] || 0) + (Number(v.valor) || 0));
  }
  return out;
}

async function adicionar(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.data || '')) throw new Error('Informe a data da venda');
  const valor = round2(v.valor);
  if (!(valor > 0)) throw new Error('Informe o valor da venda');
  const [y, m] = v.data.split('-').map(Number);
  const lista = await listar(y, m);
  const item = {
    id: crypto.randomUUID(), data: v.data, cliente: String(v.cliente || '').trim().slice(0, 120) || null,
    plano: String(v.plano || 'Clube anual').trim().slice(0, 80), valor, pagamento: String(v.pagamento || '').trim().slice(0, 40) || null,
    professional_id: v.professional_id ? Number(v.professional_id) : null, obs: String(v.obs || '').trim().slice(0, 200) || null, criado_em: new Date().toISOString(),
  };
  lista.push(item);
  await gravar(y, m, lista);
  return item;
}

async function remover(y, m, id) {
  const lista = await listar(y, m);
  if (!lista.some((x) => x.id === id)) throw new Error('Venda não encontrada');
  await gravar(y, m, lista.filter((x) => x.id !== id));
}

module.exports = { listar, porDia, adicionar, remover, KIND };
