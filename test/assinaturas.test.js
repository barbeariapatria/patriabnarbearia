// npm test — contagem de assinaturas, tickets e equipe a partir dos CSVs do CashBarber (dados fictícios)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'patria-'));
const { db, migrate } = require('../src/db');
const importer = require('../src/importer');
const metrics = require('../src/metrics');
const crescimento = require('../src/crescimento');

// mês passado (sempre completo) no formato dos relatórios
const [hy, hm] = metrics.todayIso().split('-').map(Number);
const ano = hm === 1 ? hy - 1 : hy; const mes = hm === 1 ? 12 : hm - 1;
const D = (d) => `${String(d).padStart(2, '0')}/${String(mes).padStart(2, '0')}/${ano}`;
const f = (name, text) => ({ name, text });
const novas = f('novas', `Nome do plano;Cliente;Status;Telefone;Data de assinatura
Clube;Ana Um;Em dia;(11) 90000-0001;${D(5)}
Clube;Bia Dois;Em dia;(11) 90000-0002;${D(6)}
Clube Plus;Eva Cinco;Em dia;(11) 90000-0005;${D(8)}
Clube;Gil Sete;not_authorized;(11) 90000-0007;${D(8)}`);
const canc = f('canc', `Plano;Cliente;Telefone;Data assinatura;Data de cancelamento;Motivo
Clube;Caio Tres;(11) 90000-0003;01/01/2025;${D(7)};Preço
Clube;Eva Cinco;(11) 90000-0005;01/01/2025;${D(8)};Upgrade / Downgrade`);
const comandas = f('com', `ID da comanda;Profissional;Cliente;Tipo;Valor;Data e hora
1;N/A;Ana Um - (11) 90000-0001 - a@x.com;Assinatura;100,00;${D(5)} 10:00
2;N/A;Bia Dois - (11) 90000-0002;Assinatura;100,00;${D(7)} 10:00
3;N/A;Eva Cinco - (11) 90000-0005;Assinatura;150,00;${D(8)} 10:00
4;Diogo;Davi Quatro - (11) 90000-0004;Comanda;50,00;${D(7)} 10:00
5;Diogo;Davi Quatro - (11) 90000-0004;Comanda;70,00;${D(20)} 10:00
6;Lucas;Ana Um - (11) 90000-0001;Comanda;30,00;${D(9)} 10:00`);
const agenda = f('ag', `Profissional;Cliente;Origem agendamento;Acesso ao clube;Status;Status do cliente;Data e hora;Sem preferência
Diogo;Davi Quatro;App;Não;Finalizado;Compareceu;${D(7)} 10:00;Sim
Diogo;Davi Quatro;App;Não;Finalizado;Compareceu;${D(20)} 10:00
Lucas;Ana Um;App;Sim;Finalizado;Compareceu;${D(9)} 10:00
Lucas;Bia Dois;App;Sim;Finalizado;Compareceu;${D(10)} 10:00;Sim`);
const novosCli = f('cli', `Nome;Telefone;Data de cadastro;Data do agendamento
Davi Quatro;(11) 90000-0004;${D(6)};${D(7)}`);

test.before(migrate);

test('assinaturas e cancelamentos contam mesmo sem as comandas no envio', async () => {
  const { assinaturas: a } = await importer.analyze([novas, canc], { ano, mes });
  assert.deepEqual([a.novas_no_mes, a.cancelamentos, a.trocas], [2, 1, 1]);
});

test('quem assinou e já saiu continua contando como assinatura nova do mês', async () => {
  const hoje = f('novas', novas.text.replace('Bia Dois;Em dia', 'Bia Dois;inactive'));
  for (const extra of [[], [comandas]]) {
    const { assinaturas: a } = await importer.analyze([hoje, canc, ...extra], { ano, mes });
    assert.deepEqual([a.novas_no_mes, a.cancelamentos], [2, 1]);
  }
});

test('relatório de outro mês é recusado', async () => {
  await assert.rejects(importer.analyze([novas], { ano: ano - 1, mes }), /mês escolhido/);
});

test('assinatura nova x recorrência: telefone em outra coluna, cobrança no dia seguinte e troca de plano', async () => {
  const { financeiro } = await importer.analyze([novas, canc, comandas], { ano, mes });
  assert.equal(financeiro.resumo.novas_assinaturas, 200);
  assert.equal(financeiro.resumo.recorrencia, 150);
});

test('tickets, geração de demanda e equipe', async () => {
  await importer.apply(await importer.analyze([novas, canc, comandas, agenda, novosCli], { ano, mes }));
  const r = await crescimento.calcular(ano, mes);
  const t = r.ticket.at(-1);
  // distintos: Ana, Bia, Eva, Davi = R$ 500 ÷ 4 · assinantes: Ana, Bia, Eva = 380 ÷ 3 · avulso: Davi = 120
  assert.deepEqual([t.distintos.clientes, t.distintos.ticket_cliente], [4, 125]);
  assert.deepEqual([t.assinantes.clientes, t.assinantes.ticket_cliente], [3, 126.67]);
  assert.deepEqual([t.avulsos.clientes, t.avulsos.ticket_cliente, t.avulsos.ticket_comanda], [1, 120, 60]);
  assert.deepEqual([r.demanda.at(-1).novos, r.demanda.at(-1).voltaram], [1, 1]);
  assert.equal(r.equipe.find((b) => b.nome === 'Diogo').novos, 1);
  // Davi é novo e sem preferência: conta uma vez só. Bia marcou sem preferência e foi atendida pelo Lucas
  assert.equal(r.equipe.find((b) => b.nome === 'Diogo').sem_pref, 0);
  assert.equal(r.equipe.find((b) => b.nome === 'Lucas').sem_pref, 1);
  assert.equal(r.demanda.at(-1).sem_pref, 1);
  assert.equal(r.equipe.length, 2);
});

test('quem saiu não volta para a equipe ao reimportar um mês', async () => {
  await db.run("UPDATE professionals SET active = 0 WHERE name = 'Lucas'");
  await importer.apply(await importer.analyze([comandas], { ano, mes }));
  const r = await crescimento.calcular(ano, mes);
  assert.deepEqual(r.equipe.map((b) => b.nome), ['Diogo']);
  assert.deepEqual(r.sairam.map((b) => b.nome), ['Lucas']);
});

test('último dia na empresa: ativo até a data e inativo depois', async () => {
  const { setSetting } = require('../src/db'); const { aplicarSaidas } = require('../src/team');
  const { id } = await db.get("SELECT id FROM professionals WHERE name = 'Diogo'");
  await setSetting('equipe_saida', { [id]: '2026-12-31' });
  await aplicarSaidas('2026-12-31');
  assert.equal((await db.get('SELECT active FROM professionals WHERE id = ?', id)).active, 1);
  await aplicarSaidas('2027-01-01');
  assert.equal((await db.get('SELECT active FROM professionals WHERE id = ?', id)).active, 0);
});

test('Assinaturas vendidas não apaga quem vendeu', async () => {
  const origem = f('vp', `Plano;Valor;Cliente;Data da compra;Quem indicou?
Clube;100,00;Ana Um - (11) 90000-0001;${D(5)};Diogo`);
  await importer.apply(await importer.analyze([origem], { ano, mes }));
  await importer.apply(await importer.analyze([novas, canc], { ano, mes }));
  const row = await db.get("SELECT data FROM monthly_reports WHERE kind = 'vendas_planos' AND year = ? AND month = ?", ano, mes);
  assert.equal(JSON.parse(row.data).lista.find((v) => v.cliente === 'Ana Um').vendedor, 'Diogo');
});
