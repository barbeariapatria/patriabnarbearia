// Robô do CashBarber → Painel Pátria
// Entra no CashBarber com o usuário do robô, exporta os relatórios do mês e envia para POST /api/robo/importar.
//
// Variáveis:
//   CASHBARBER_EMAIL, CASHBARBER_PASSWORD   login do usuário "Robô Painel" (só leitura de relatórios)
//   CASHBARBER_URL                          endereço do sistema (padrão: https://painel.cashbarber.com.br)
//   PAINEL_URL, IMPORT_TOKEN                painel na Vercel e o token cadastrado lá
//   MODO      sincronizar (padrão) | testar (exporta e confere, sem enviar) | mapear (só levanta as páginas)
//             | clientes (só os agendamentos dos últimos MESES_CLIENTES meses, padrão 5, para o Radar de clientes)
//   MES       AAAA-MM para forçar um mês (padrão: mês corrente; no dia 1º também o mês anterior)
//
// O repositório é público: este script NUNCA imprime nem salva dados de clientes. Os logs mostram só nomes de
// relatórios, cabeçalhos de colunas e contagem de linhas; o mapa (modo mapear) guarda só a estrutura das páginas.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SAIDA = process.env.SAIDA || path.join(DIR, 'saida');
const BASE = (process.env.CASHBARBER_URL || 'https://painel.cashbarber.com.br').replace(/\/+$/, '');
const MODO = (process.env.MODO || 'sincronizar').toLowerCase();
const CONF = JSON.parse(fs.readFileSync(path.join(DIR, 'relatorios.json'), 'utf8'));
const PAGINAS = CONF.paginas;
const TZ = 'America/Sao_Paulo';

fs.mkdirSync(SAIDA, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------- período
function hojeBrasilia() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { ano: Number(p.year), mes: Number(p.month), dia: Number(p.day) };
}
function mesesParaImportar() {
  // modo clientes: os últimos meses (radar de clientes), MESES_CLIENTES contando o atual
  if (MODO === 'clientes' && !process.env.MES) {
    const h = hojeBrasilia(); const n = Math.min(12, Math.max(1, Number(process.env.MESES_CLIENTES) || 5));
    return Array.from({ length: n }, (_, i) => { let ano = h.ano; let mes = h.mes - (n - 1 - i); while (mes < 1) { mes += 12; ano--; } return { ano, mes }; });
  }
  if (process.env.MES) {
    const [ano, mes] = process.env.MES.split('-').map(Number);
    if (!ano || !mes || mes > 12) throw new Error(`MES inválido: ${process.env.MES} (use AAAA-MM)`);
    return [{ ano, mes }];
  }
  const h = hojeBrasilia();
  const lista = [{ ano: h.ano, mes: h.mes }];
  if (h.dia === 1) lista.unshift(h.mes === 1 ? { ano: h.ano - 1, mes: 12 } : { ano: h.ano, mes: h.mes - 1 });
  return lista;
}
function periodo({ ano, mes }) {
  const h = hojeBrasilia();
  const corrente = h.ano === ano && h.mes === mes;
  const anterior = (h.mes === 1 ? h.ano - 1 === ano && mes === 12 : h.ano === ano && h.mes - 1 === mes);
  const ultimo = corrente ? h.dia : new Date(Date.UTC(ano, mes, 0)).getUTCDate(); // o CashBarber não aceita data futura
  return {
    atalho: corrente ? 'Mês atual' : anterior ? 'Mês passado' : null,
    deIso: `${ano}-${pad(mes)}-01`, ateIso: `${ano}-${pad(mes)}-${pad(ultimo)}`,
    deBr: `01/${pad(mes)}/${ano}`, ateBr: `${pad(ultimo)}/${pad(mes)}/${ano}`,
  };
}

// ---------------------------------------------------------------- login
async function entrar(page) {
  const email = process.env.CASHBARBER_EMAIL; const senha = process.env.CASHBARBER_PASSWORD;
  if (!email || !senha) throw new Error('Faltam CASHBARBER_EMAIL e/ou CASHBARBER_PASSWORD.');
  log(`Abrindo ${BASE}`);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const campoSenha = page.locator('input[type="password"]:visible').first();
  await campoSenha.waitFor({ timeout: 30000 }).catch(() => { throw new Error('Não achei a tela de login do CashBarber.'); });
  // procura o campo de e-mail e o botão dentro do mesmo formulário da senha
  const form = page.locator('form').filter({ has: campoSenha }).first();
  const escopo = (await form.count()) ? form : page;
  const campoEmail = escopo.locator([
    'input[type="email"]:visible', 'input[name*="mail" i]:visible', 'input[id*="mail" i]:visible',
    'input[name*="login" i]:visible', 'input[name*="usuario" i]:visible', 'input[name*="user" i]:visible', 'input[type="text"]:visible',
  ].join(', ')).first();
  await campoEmail.click();
  await campoEmail.fill('');
  await campoEmail.pressSequentially(email.trim(), { delay: 20 });
  await campoSenha.click();
  await campoSenha.fill('');
  await campoSenha.pressSequentially(senha, { delay: 20 });
  const botao = escopo.locator('button[type="submit"]:visible, input[type="submit"]:visible')
    .or(escopo.getByRole('button', { name: /entrar|acessar|login|logar/i })).first();
  // alguns formulários só liberam o botão depois que o campo perde o foco
  await campoSenha.press('Tab').catch(() => {});
  await page.waitForTimeout(500);
  let enviado = false;
  if (await botao.count()) {
    enviado = await botao.click({ timeout: 10000 }).then(() => true).catch(() => false);
  }
  if (!enviado) {
    const desativado = await botao.isDisabled().catch(() => null);
    if (desativado) log('Botão de entrar continua desativado; tentando com Enter.');
    await campoSenha.press('Enter').catch(() => {});
  }
  // espera sair da tela de login (até 25 s)
  await page.waitForFunction(() => ![...document.querySelectorAll('input[type="password"]')]
    .some((e) => e.offsetWidth || e.offsetHeight), null, { timeout: 25000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await fecharPropaganda(page);
  const aindaNoLogin = await page.locator('input[type="password"]:visible').count();
  const texto = norm(await page.locator('body').innerText().catch(() => ''));
  if (aindaNoLogin) {
    // diagnóstico sem dados pessoais: endereço, campos do formulário e mensagens de aviso da tela
    const diag = await page.evaluate(() => {
      const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
      return {
        campos: [...document.querySelectorAll('input')].filter(vis).map((e) => `${e.type}:${e.name || e.id || '?'}`),
        botoes: [...document.querySelectorAll('button, input[type="submit"]')].filter(vis).map((e) => `${(e.innerText || e.value || '').trim()}${e.disabled ? ' (desativado)' : ''}`).filter((t) => t.trim() && t !== ' (desativado)'),
        avisos: [...document.querySelectorAll('.alert, .error, .erro, .invalid-feedback, .text-danger, .help-block, [role="alert"], .toast, .swal2-popup, .notification')]
          .filter(vis).map((e) => e.innerText.trim()).filter(Boolean).slice(0, 5),
        textoDoFormulario: (document.querySelector('input[type="password"]')?.closest('form, .card, .login, main, body')?.innerText || '')
          .split('\n').map((t) => t.trim()).filter((t) => t && t.length < 100).slice(0, 8),
      };
    });
    log(`Tela de login: ${new URL(page.url()).pathname} · campos ${diag.campos.join(', ')} · botões ${diag.botoes.join(', ')}`);
    if (!diag.avisos.length) diag.avisos = diag.textoDoFormulario;
    log(`Aviso do CashBarber: ${diag.avisos.join(' | ').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[e-mail]') || '(nenhuma mensagem visível)'}`);
  }
  if (/captcha|nao sou um robo|recaptcha/.test(texto) || await page.locator('iframe[src*="captcha"]').count()) {
    throw new Error('O CashBarber pediu captcha no login. O robô não resolve captcha; use a importação manual.');
  }
  if (/codigo de (verificacao|seguranca|acesso)|enviamos um codigo|autenticacao em dois/.test(texto)) {
    throw new Error('O CashBarber pediu código de verificação (SMS/e-mail). Desative a verificação para o usuário do robô.');
  }
  if (aindaNoLogin) throw new Error('Login recusado: confira CASHBARBER_EMAIL e CASHBARBER_PASSWORD.');
  log(`Login ok → ${new URL(page.url()).pathname}`);
}

// ---------------------------------------------------------------- descobrir páginas de relatório
async function tituloDaPagina(page) {
  return page.evaluate(() => {
    const fora = (el) => !el.closest('nav, aside, header, .sidebar, .menu, .navbar, [class*="sidebar"], [class*="menu"]');
    const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const els = [...document.querySelectorAll('h1, h2, h3, h4, .page-title, .card-title, .breadcrumb .active, .breadcrumb li:last-child')]
      .filter((el) => fora(el) && vis(el)).map((el) => el.innerText.trim()).filter((t) => t && t.length < 120);
    return [...new Set(els)].slice(0, 4).join(' | ') || document.title;
  });
}

// links de relatório: pelo endereço (relatorio…) ou pelo texto (nome de um dos relatórios da configuração)
const NOMES = [];
async function linksDeRelatorio(page) {
  const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
    .map((a) => ({ href: a.getAttribute('href'), texto: (a.innerText || a.textContent || a.title || '').replace(/\s+/g, ' ').trim() }))
    .filter((l) => l.href && !/^(javascript|#|mailto|tel)/i.test(l.href)));
  return links.filter((l) => /relat|report/i.test(l.href) || NOMES.some((n) => norm(l.texto) === n || norm(l.texto).includes(n)));
}

async function catalogo(page) {
  const vistos = new Map(); // caminho → { url, nomes:Set, titulo }
  const add = (href, texto) => {
    let u; try { u = new URL(href, BASE); } catch { return; }
    if (u.origin !== new URL(BASE).origin) return;
    if (!/\/relatorio/i.test(u.pathname)) return; // só páginas de relatório (nada de telas de cadastro/alteração)
    const key = u.pathname + u.search;
    if (!vistos.has(key)) vistos.set(key, { url: key, nomes: new Set(), titulo: '' });
    if (texto) vistos.get(key).nomes.add(texto);
  };
  for (const l of await linksDeRelatorio(page)) add(l.href, l.texto);
  // páginas-índice de relatórios costumam listar todos
  for (const idx of ['/relatorio', '/relatorios']) {
    const r = await page.goto(BASE + idx, { waitUntil: 'domcontentloaded' }).catch(() => null);
    if (r && r.ok()) for (const l of await linksDeRelatorio(page)) add(l.href, l.texto);
  }
  // padrão conhecido do CashBarber: /relatorio/relatorioN
  if (!vistos.size) for (let n = 1; n <= 40; n++) add(`/relatorio/relatorio${pad(n)}`, '');
  const lista = [];
  for (const item of vistos.values()) {
    const r = await page.goto(BASE + item.url, { waitUntil: 'domcontentloaded' }).catch(() => null);
    if (!r || r.status() >= 400 || await page.locator('input[type="password"]:visible').count()) continue;
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    item.titulo = await tituloDaPagina(page);
    const pagina = { url: new URL(page.url()).pathname + new URL(page.url()).search, pedido: item.url, nomes: [...item.nomes], titulo: item.titulo };
    if (MODO !== 'mapear') log(`  ${pagina.url} · ${[...item.nomes][0] || ''} · ${item.titulo}`);
    if (MODO === 'mapear') {
      Object.assign(pagina, await estrutura(page));
      const datas = pagina.campos.filter((c) => c.type === 'date' || /data|date|inicio|fim|periodo/i.test(`${c.name} ${c.id} ${c.placeholder}`)).length;
      log(`  ${pagina.url} · ${[...item.nomes][0] || ''} · ${item.titulo} · ${datas} campo(s) de data · botões: ${pagina.botoes.slice(0, 12).join(', ')}`);
    }
    lista.push(pagina);
  }
  log(`Páginas de relatório encontradas: ${lista.length}`);
  return lista;
}

// ---------------------------------------------------------------- filtro de datas
// preenche os campos de data visíveis (na tela ou na janela do filtro); devolve como fez ou null
async function preencherDatas(page, per) {
  return page.evaluate((per) => {
    const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const set = (el, v) => {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      el.removeAttribute('readonly'); el.focus(); d.set.call(el, v);
      for (const ev of ['input', 'change', 'blur']) el.dispatchEvent(new Event(ev, { bubbles: true }));
      if (window.jQuery) { try { window.jQuery(el).trigger('change'); } catch {} }
    };
    const inputs = [...document.querySelectorAll('input')].filter(vis);
    const datas = inputs.filter((el) => el.type === 'date');
    if (datas.length >= 2) { set(datas[0], per.deIso); set(datas[1], per.ateIso); return 'campos de data (AAAA-MM-DD)'; }
    const desc = (el) => `${el.name} ${el.id} ${el.placeholder} ${el.className} ${el.getAttribute('data-mask') || ''}`.toLowerCase();
    const textos = inputs.filter((el) => ['text', 'search', 'tel', ''].includes(el.type)
      && (/data|date|inicio|início|fim|final|periodo|período|dd\/mm|range|calend/.test(desc(el)) || /^\d{2}\/\d{2}\/\d{4}/.test(el.value)));
    const range = textos.find((el) => /range|periodo|período/.test(desc(el)) || / - /.test(el.value) || / - /.test(el.placeholder));
    if (range) { set(range, `${per.deBr} - ${per.ateBr}`); return 'campo de período (DD/MM/AAAA - DD/MM/AAAA)'; }
    if (textos.length >= 2) { set(textos[0], per.deBr); set(textos[1], per.ateBr); return 'campos de data (DD/MM/AAAA)'; }
    if (textos.length === 1) { set(textos[0], `${per.deBr} - ${per.ateBr}`); return 'campo único de data (intervalo)'; }
    return null;
  }, per);
}

// No CashBarber: clicar no filtro de data, escolher o período e, na janela que abre, baixar o CSV.
async function definirPeriodo(page, per) {
  if (per.atalho) {
    const b = (await clicaveis(page)).find((c) => norm(c.texto) === norm(per.atalho));
    // atalho que já está ativo não é clicado de novo (em algumas telas o clique desliga o atalho)
    if (b && /\b(is-active|active|selected)\b/.test(b.desc)) return `atalho "${per.atalho}" (já ativo)`;
    if (b) {
      await alvo(page, b.i).click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(1000);
      return `atalho "${per.atalho}"`;
    }
  }
  let feito = await preencherDatas(page, per);
  if (!feito) {
    // abre o filtro de data (botão com "filtro", "data", "período" ou com uma data escrita)
    const alvos = page.locator('button, a, [role="button"], .btn').filter({ visible: true });
    const n = await alvos.count();
    for (let i = 0; i < n && !feito; i++) {
      const el = alvos.nth(i);
      const info = await el.evaluate((e) => ({
        t: `${e.innerText || ''} ${e.title || ''} ${e.getAttribute('aria-label') || ''}`.replace(/\s+/g, ' ').trim(),
        menu: !!e.closest('nav, aside, .aside, #kt_aside, .sidebar, .menu, header'),
      })).catch(() => null);
      if (!info || info.menu || info.t.length > 60) continue;
      if (!/filtr|\bdata\b|per[ií]odo|calend|\d{2}\/\d{2}\/\d{4}/i.test(info.t) || /excluir|apagar|remover|limpar/i.test(info.t)) continue;
      await el.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(1500);
      feito = await preencherDatas(page, per);
      if (feito) feito += ` após clicar em "${info.t}"`;
    }
  }
  if (!feito) feito = await abrirFiltro(page, per); // filtro aberto por um ícone (funil, calendário)
  await page.keyboard.press('Tab').catch(() => {}); // fecha o calendário sem fechar a janela do filtro
  await page.waitForTimeout(500);
  return feito;
}

// lê e fecha o aviso do CashBarber (SweetAlert), se houver; devolve o texto (e-mails mascarados)
// Avisos de propaganda/novidade do CashBarber que cobrem a tela (ex.: "Quero me Inscrever" / "Entendi"):
// fecha pelo botão de dispensar, nunca pelo de aceitar
// (só "Entendi"/"Agora não": "Fechar" ou "×" poderiam fechar a janela do próprio filtro)
const RE_DISPENSAR = /^\s*(entendi|ok,? entendi|agora n[aã]o|n[aã]o,? obrigad[oa])\s*$/i;
async function fecharPropaganda(page) {
  let fechou = 0;
  for (let t = 0; t < 3; t++) {
    const b = page.locator('.ga-actions__secondary:visible').or(page.locator('button:visible, a:visible').filter({ hasText: RE_DISPENSAR })).first();
    if (!(await b.count())) break;
    await b.click({ timeout: 3000 }).catch(() => {});
    fechou++;
    await page.waitForTimeout(500);
  }
  return fechou;
}
async function lerAviso(page) {
  const pop = page.locator('.swal2-popup:visible').first();
  if (!(await pop.count())) {
    // outros tipos de aviso (toast, alerta) e o resumo "N registros" dos Resultados, quando houver
    const outros = await page.evaluate(() => {
      const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
      const avisos = [...document.querySelectorAll('.Toastify__toast, .MuiAlert-message, .toast-message, .toast-body, .alert-danger, .alert-warning, .notistack-Snackbar, [role="alert"]')]
        .filter(vis).map((e) => e.innerText.trim()).filter(Boolean);
      const reg = [...document.querySelectorAll('body *')].filter((e) => e.children.length === 0 && /\d+\s+registros?/i.test(e.innerText || '')).map((e) => e.innerText.trim()).slice(0, 1);
      return [...avisos, ...reg].join(' · ').replace(/\s+/g, ' ').slice(0, 200);
    }).catch(() => '');
    return outros ? { texto: outros.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[e-mail]') } : null;
  }
  const texto = (await pop.locator('.swal2-title, .swal2-html-container, .swal2-content').allInnerTexts().catch(() => []))
    .join(' — ').replace(/\s+/g, ' ').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[e-mail]').trim().slice(0, 200);
  const ok = pop.locator('.swal2-confirm:visible').first();
  if (/csv|export|baixar|download|planilha/i.test(texto) && (await ok.count())) {
    const d = await tentarDownload(page, ok);
    if (d) return { texto, download: await salvarDownload(d) };
  }
  if ((await ok.count()) && /^\s*ok\s*$/i.test(await ok.innerText().catch(() => ''))) await ok.click().catch(() => {});
  else await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(500);
  return { texto };
}

// Escolhe a filial nos filtros do relatório. Vazio, o CashBarber entende "todas as filiais" e o usuário do robô
// recebe "Você não possui acesso a todas as filiais". Acha o campo pelo rótulo "Filial"/"Unidade" e escolhe a opção
// da Pátria (CASHBARBER_FILIAL muda o nome procurado) ou a única opção real. Nunca mexe em profissional, cliente etc.
const RE_PATRIA = new RegExp(process.env.CASHBARBER_FILIAL || 'village|rio das ostras', 'i');
const RE_OPCAO_GERAL = /^(todas?|todos|selecione|nenhum|--)/i;
async function escolherFilial(page) {
  // 1) acha a caixinha de cada campo "Filial" (o menor bloco em volta do rótulo que tem um controle)
  const campos = await page.evaluate(() => {
    document.querySelectorAll('[data-robo-filial]').forEach((e) => e.removeAttribute('data-robo-filial'));
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const ctrl = 'select, input:not([type="checkbox"]):not([type="hidden"]), [role="combobox"], [role="button"], button, .dropdown-toggle, [class*="-control"], .select2-selection';
    return [...document.querySelectorAll('label, .MuiInputLabel-root, .form-label, span, p')]
      .filter((l) => vis(l) && l.children.length === 0 && /^\s*(filial|filiais|unidade|unidades)\s*\*?\s*$/i.test(l.innerText))
      .map((l, i) => {
        let box = l.parentElement;
        while (box && box !== document.body && !box.querySelector(ctrl)) box = box.parentElement;
        if (!box || box === document.body) return null;
        const rotulos = [...box.querySelectorAll('label, .MuiInputLabel-root, .form-label')].filter(vis).length;
        if (rotulos > 2) return null; // bloco com vários campos: não arrisca
        box.setAttribute('data-robo-filial', String(i));
        return { i };
      }).filter(Boolean);
  });
  // código da filial também pode estar nas opções da própria tela
  if (!FILIAL_ID) {
    const v = await page.evaluate((re) => {
      const r = new RegExp(re, 'i');
      const o = [...document.querySelectorAll('option, [data-value], [data-id]')].find((e) => r.test(e.textContent || '') && (e.value || e.dataset.value || e.dataset.id));
      return o ? (o.value || o.dataset.value || o.dataset.id) : null;
    }, RE_PATRIA.source).catch(() => null);
    if (v && !/^(todas?|0|-1)$/i.test(v)) { FILIAL_ID = /^\d+$/.test(v) ? Number(v) : v; FILIAL_ORIGEM = 'opções da tela'; log(`  Filial Village encontrada: código ${FILIAL_ID} (nas opções da tela)`); }
  }
  if (!campos.length) return [];
  const mostra = (box) => box.evaluate((b) => {
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const partes = [];
    for (const sel of b.querySelectorAll('select')) partes.push([...sel.selectedOptions].map((o) => o.text.trim()).join(','));
    for (const e of b.querySelectorAll('.filter-option-inner-inner, .filter-option, [class*="singleValue"], [class*="multiValue__label"], .select2-selection__rendered, .select2-selection__choice, .MuiSelect-select, .MuiChip-label, [role="combobox"]')) if (vis(e)) partes.push((e.innerText || '').trim());
    for (const i of b.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"])')) if (vis(i)) partes.push(i.value);
    return partes.filter(Boolean).join(' | ');
  }).catch(() => '');
  const feitos = [];
  for (const c of campos) {
    const box = page.locator(`[data-robo-filial="${c.i}"]`);
    if (RE_PATRIA.test(await mostra(box))) { feitos.push('botão Filial mostra Village'); continue; }

    // a lista de filiais chega depois que a página abre: espera a Village aparecer (até 15 s)
    if (await box.locator('select').count()) {
      await box.locator('select option').filter({ hasText: RE_PATRIA }).first().waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
    }
    // 2a) bootstrap-select / select2 (o <select> fica escondido e o botão é desenhado por cima)
    const escondido = box.locator('select').first();
    if (await escondido.count()) {
      const r = await escondido.evaluate((sel, re) => {
        const rx = new RegExp(re, 'i');
        const op = [...sel.options].find((o) => rx.test(o.text));
        if (!op) return null;
        const $ = window.jQuery;
        if ($ && $(sel).data('selectpicker')) { $(sel).selectpicker('val', sel.multiple ? [op.value] : op.value); $(sel).trigger('change'); return 'bootstrap-select'; }
        if ($ && $(sel).data('select2')) { $(sel).val(sel.multiple ? [op.value] : op.value).trigger('change'); return 'select2'; }
        return null;
      }, RE_PATRIA.source).catch(() => null);
      if (r) await page.waitForTimeout(500);
    }
    // 2) <select> visível comum: escolhe pela opção
    const selVis = box.locator('select:visible').first();
    if (await selVis.count()) {
      const ops = await selVis.locator('option').evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.text.trim() })));
      const op = ops.find((o) => RE_PATRIA.test(o.t));
      if (op) await selVis.selectOption(op.v).catch(() => {});
      else log(`    (lista de filiais: ${ops.map((o) => o.t).filter(Boolean).slice(0, 6).join(' / ') || 'vazia'})`);
    } else {
      // 3) botão/lista como o de uma pessoa: clica no botão Filial e escolhe a Village na lista que abrir
      const botao = box.locator('[role="combobox"]:visible, .MuiSelect-select:visible, .MuiAutocomplete-root input:visible, .dropdown-toggle:visible, [class*="-control"]:visible, .select2-selection:visible, button:visible, input:visible').first();
      for (let tentativa = 0; tentativa < 2 && !RE_PATRIA.test(await mostra(box)); tentativa++) {
        await botao.click({ timeout: 5000 }).catch(() => {});
        await page.locator('[role="option"], .MuiAutocomplete-option, .select2-results__option, [class*="-option"], .dropdown-menu.show li').filter({ visible: true }).filter({ hasText: RE_PATRIA })
          .first().waitFor({ timeout: 8000 }).catch(() => {});
        const opcoes = page.locator('[role="option"], [role="menuitem"], [role="listbox"] li, .MuiAutocomplete-option, .dropdown-menu.show li, .dropdown-menu.show a, .select2-results__option, [class*="-option"], ul[class*="menu"] li')
          .filter({ visible: true }).filter({ hasText: RE_PATRIA });
        if (await opcoes.count()) {
          await opcoes.first().click().catch(() => {});
          await page.waitForTimeout(700);
        } else if (tentativa === 0) {
          // lista com busca: digita o nome
          await page.keyboard.type('Village', { delay: 40 }).catch(() => {});
          await page.waitForTimeout(1200);
          const achou = page.locator('[role="option"], .MuiAutocomplete-option, [class*="-option"], .select2-results__option, .dropdown-menu.show li').filter({ visible: true }).filter({ hasText: RE_PATRIA });
          if (await achou.count()) { await achou.first().click().catch(() => {}); await page.waitForTimeout(700); }
        }
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
    // 4) confere o que o botão mostra agora
    const agora = (await mostra(box)).slice(0, 80);
    if (RE_PATRIA.test(agora)) feitos.push('botão Filial mostra Village');
    else {
      feitos.push(`botão Filial mostra "${agora.slice(0, 30) || 'vazio'}"`);
      const html = await box.evaluate((b) => {
        const c = b.cloneNode(true);
        c.querySelectorAll('svg, path, script, style').forEach((x) => x.remove());
        return c.outerHTML.replace(/\s+/g, ' ').replace(/ (style|d|viewBox|xmlns)="[^"]*"/g, '');
      }).catch(() => '');
      log(`    campo Filial (estrutura): ${html.slice(0, 1500)}`);
    }
  }
  return feitos;
}

// Depois de Filtrar: espera o resultado (até 25 s). O CSV pode vir como download direto, abrir em outra aba, ou
// aparecer como botão quando a tabela carrega.
const FILA = []; const NOVAS = [];
async function aguardarResultado(page, f0, n0) {
  for (let t = 0; t < 25; t++) {
    if (FILA.length > f0) return salvarDownload(FILA[FILA.length - 1]);
    if (NOVAS.length > n0) {
      const nova = NOVAS[NOVAS.length - 1];
      await nova.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(2000);
      if (FILA.length > f0) return salvarDownload(FILA[FILA.length - 1]);
      const ex = await exportar(nova).catch(() => null);
      if (ex) return { ...ex, origem: `${ex.origem} (outra aba)` };
      n0 = NOVAS.length;
    }
    if (await page.locator('.swal2-popup:visible').count()) return null;
    if ((await clicaveis(page)).some((c) => RE_EXPORT.test(c.desc) && !RE_PERIGO.test(c.desc))) return null;
    await page.waitForTimeout(1000);
  }
  return null;
}

// Confere as datas da tela depois do atalho; se não forem as do mês, digita uma a uma (como uma pessoa)
async function conferirDatas(page, per) {
  const campos = page.locator('input:visible').filter({ hasNot: page.locator('[type="checkbox"]') });
  const n = await campos.count();
  const datas = [];
  for (let i = 0; i < n; i++) {
    const c = campos.nth(i);
    const v = await c.inputValue().catch(() => '');
    const t = await c.getAttribute('type').catch(() => '');
    if (t === 'date' || /^\d{2}\/\d{2}\/\d{4}$/.test(v.trim()) || /dd\/mm|data/i.test(`${await c.getAttribute('placeholder').catch(() => '')}`)) datas.push({ c, v: v.trim(), t });
    if (datas.length === 2) break;
  }
  if (datas.length < 2 || datas[0].t !== datas[1].t) return null;
  const quer = datas[0].t === 'date' ? [per.deIso, per.ateIso] : [per.deBr, per.ateBr];
  if (datas[0].v === quer[0] && datas[1].v === quer[1]) return 'datas conferidas';
  for (const [k, d] of datas.entries()) {
    if (d.t === 'date') { await d.c.fill(quer[k]).catch(() => {}); continue; }
    await d.c.click({ timeout: 5000 }).catch(() => {});
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await d.c.pressSequentially(quer[k], { delay: 40 }).catch(() => {});
    // máscara que não aceita "/": digita só os números
    if ((await d.c.inputValue().catch(() => '')).replace(/\D/g, '') !== quer[k].replace(/\D/g, '')) {
      await page.keyboard.press('Control+A').catch(() => {}); await page.keyboard.press('Backspace').catch(() => {});
      await d.c.pressSequentially(quer[k].replace(/\D/g, ''), { delay: 40 }).catch(() => {});
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.keyboard.press('Tab').catch(() => {});
  }
  await page.waitForTimeout(500);
  const depois = [await datas[0].c.inputValue().catch(() => ''), await datas[1].c.inputValue().catch(() => '')];
  return `datas digitadas (antes ${datas[0].v || 'vazio'} a ${datas[1].v || 'vazio'}, agora ${depois.join(' a ')})`;
}

// ---- filial por código: a página recebe do CashBarber a lista de filiais (com o código de cada uma). O robô
// guarda o código da Village e, quando o pedido do filtro sai sem filial (id_filial=null = "todas"), coloca esse
// código — o mesmo que escolher a Village no botão Filial.
let FILIAL_ID = process.env.CASHBARBER_FILIAL_ID || null;
let FILIAL_ORIGEM = FILIAL_ID ? 'CASHBARBER_FILIAL_ID' : null;
function procurarFilial(obj, caminho) {
  if (FILIAL_ID || !obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { for (const x of obj) procurarFilial(x, caminho); return; }
  const nome = Object.entries(obj).find(([k, v]) => typeof v === 'string' && /^(nome|name|nome_fantasia|fantasia|razao_social|label|titulo|filial|nome_filial|descricao)$/i.test(k) && RE_PATRIA.test(v) && v.length < 80);
  if (nome) {
    const id = obj.id_filial ?? obj.filial_id ?? obj.idFilial ?? obj.id ?? obj.value ?? obj.codigo;
    if (id != null && typeof id !== 'object') { FILIAL_ID = id; FILIAL_ORIGEM = `${caminho} ("${nome[1].slice(0, 40)}")`; return; }
  }
  for (const v of Object.values(obj)) if (v && typeof v === 'object') procurarFilial(v, caminho);
}
async function observarRespostas(resp) {
  if (FILIAL_ID) return;
  try {
    const req = resp.request();
    if (!['xhr', 'fetch'].includes(req.resourceType())) return;
    if (!/json/i.test(resp.headers()['content-type'] || '')) return;
    const u = new URL(resp.url());
    if (u.origin !== new URL(BASE).origin && !/cashbarber/i.test(u.hostname)) return;
    const texto = await resp.text();
    if (texto.length > 3_000_000 || !RE_PATRIA.test(texto)) return;
    procurarFilial(JSON.parse(texto), u.pathname);
    if (FILIAL_ID) log(`  Filial Village encontrada: código ${FILIAL_ID} (em ${FILIAL_ORIGEM})`);
  } catch {}
}
// coloca a filial nos pedidos de relatório que saem sem ela (só campos de filial vazios; o resto fica igual)
// modelos dos pedidos de Serviços (10) e Vendas (15), para repetir filtrando por barbeiro
const MODELOS = {};
async function ajustarPedido(route) {
  const req = route.request();
  try {
    const m = new URL(req.url()).pathname.match(/\/relatorios\/(10|15)$/);
    if (m && req.method() === 'POST' && req.postData()) {
      (MODELOS[m[1]] ||= []);
      if (!MODELOS[m[1]].some((x) => x.corpo === req.postData())) MODELOS[m[1]].push({ url: req.url(), headers: req.headers(), corpo: req.postData() });
    }
  } catch {}
  if (!FILIAL_ID || req.method() !== 'POST') return route.continue();
  const corpo = req.postData() || '';
  let obj; try { obj = JSON.parse(corpo); } catch { return route.continue(); }
  let mudou = false;
  const vazio = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
  for (const k of Object.keys(obj)) {
    if (/filia/i.test(k) && vazio(obj[k])) { obj[k] = Array.isArray(obj[k]) || /filiais|ids/i.test(k) ? [FILIAL_ID] : FILIAL_ID; mudou = true; }
  }
  if (!mudou) return route.continue();
  return route.continue({ postData: JSON.stringify(obj), headers: { ...req.headers(), 'content-type': 'application/json' } });
}

// O que a página manda ao CashBarber ao filtrar: só endereço e parâmetros de data/filial (nada de clientes)
const RE_PARAM = /data|date|inicio|fim|final|periodo|filia|unidade|empresa|estabelecimento|loja/i;
function resumoPedido(req) {
  try {
    const u = new URL(req.url());
    const params = [];
    for (const [k, v] of u.searchParams) if (RE_PARAM.test(k)) params.push(`${k}=${v.slice(0, 40)}`);
    const corpo = req.postData() || '';
    if (corpo) {
      let obj = null;
      try { obj = JSON.parse(corpo); } catch { obj = Object.fromEntries(new URLSearchParams(corpo)); }
      const walk = (o, pre = '') => { if (!o || typeof o !== 'object') return; for (const [k, v] of Object.entries(o)) {
        if (v && typeof v === 'object') walk(v, `${pre}${k}.`); else if (RE_PARAM.test(k)) params.push(`${pre}${k}=${String(v).slice(0, 40)}`);
      } };
      walk(obj);
    }
    let chaves = '';
    if (MODO === 'testar' && corpo && /relatorios|comiss/i.test(u.pathname)) { try { chaves = ` {campos: ${Object.keys(JSON.parse(corpo)).join(', ')}}`; } catch {} }
    return `${req.method()} ${u.pathname}${params.length ? ` [${params.join(', ')}]` : ''}${chaves}`;
  } catch { return null; }
}

// botão de aplicar o filtro, para quando o CSV só aparece depois de filtrar
async function aplicarFiltro(page, { soFiltrar = false } = {}) {
  const re = soFiltrar ? /^\s*filtrar\s*$/i : /^\s*(filtrar|buscar|pesquisar|gerar|aplicar|consultar|atualizar|ok|confirmar)\s*$/i;
  await fecharPropaganda(page);
  const filtrar = page.locator('button:visible, input[type="submit"]:visible, a.btn:visible').filter({ hasText: re }).first();
  if (!(await filtrar.count())) return false;
  await filtrar.click().catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return true;
}

// ---------------------------------------------------------------- exportação
// Botões e links da área do relatório (fora dos menus), com texto, dicas e classes dos ícones — muitos botões
// do CashBarber são só um ícone, sem texto. Cada um recebe data-robo-idx para o robô clicar depois.
async function clicaveis(page) {
  return page.evaluate(() => {
    document.querySelectorAll('[data-robo-idx]').forEach((e) => e.removeAttribute('data-robo-idx'));
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const menu = 'nav, aside, header, #kt_header, #kt_header_menu, #kt_aside, .aside, .sidebar, .header-menu, .menu-nav, .topbar';
    const els = [...document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], .btn, .dt-button, [onclick], [class*="download"], [class*="export"]')]
      .filter((e) => vis(e) && !e.closest(menu));
    const unicos = els.filter((e) => !els.some((o) => o !== e && o.contains(e) && o.matches('button, a, [role="button"]')));
    return unicos.map((e, i) => {
      e.setAttribute('data-robo-idx', String(i));
      const icones = [...e.querySelectorAll('i, svg, img, span[class*="icon"], span[class*="svg"]')]
        .map((x) => `${x.getAttribute('class') || ''} ${x.getAttribute('alt') || ''} ${(x.getAttribute('src') || '').split('/').pop()} ${x.getAttribute('data-icon') || ''}`).join(' ');
      const texto = (e.innerText || e.value || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const desc = [texto, e.title, e.getAttribute('aria-label'), e.getAttribute('data-original-title'), e.getAttribute('data-bs-original-title'),
        e.getAttribute('data-tip'), `classe:${(e.getAttribute('class') || '').slice(0, 60)}`, icones.trim() && `ícone:${icones.trim().slice(0, 80)}`,
        e.getAttribute('href') && !/^(#|javascript)/.test(e.getAttribute('href')) ? `link:${e.getAttribute('href').slice(0, 60)}` : '',
        e.disabled ? '(desativado)' : ''].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      return { i, desc, texto };
    });
  });
}
const RE_EXPORT = /exportar|export|csv|excel|xlsx|\bxls\b|planilha|baixar|download|file-?(csv|excel|export|download|arrow)|sheet/i;
const RE_PERIGO = /sair|logout|importar|excluir|apagar|deletar|remover|cancelar|enviar|trash|delete|lixeira|editar|\bedit\b|salvar|novo|adicionar|\bplus\b/i;
const alvo = (page, i) => page.locator(`[data-robo-idx="${i}"]`).first();

async function tentarDownload(page, el, ms = 12000) {
  const espera = page.waitForEvent('download', { timeout: ms }).catch(() => null);
  // clique normal; se o Playwright não conseguir (ícone sem tamanho, sobreposto), clica pelo próprio elemento
  const clicou = await el.click({ timeout: 5000 }).then(() => true)
    .catch(() => el.evaluate((e) => { e.click(); return true; }).catch(() => false));
  return clicou ? espera : null;
}

async function salvarDownload(d) {
  const destino = path.join(SAIDA, `tmp-${Date.now()}-${d.suggestedFilename()}`);
  await d.saveAs(destino);
  const buf = fs.readFileSync(destino); fs.rmSync(destino);
  return { origem: 'download', arquivo: d.suggestedFilename(), csv: await paraCsv(buf, d.suggestedFilename()) };
}

async function exportar(page, { tabela = true } = {}) {
  let primeiro = null;
  const lista = (await clicaveis(page)).filter((c) => RE_EXPORT.test(c.desc) && !RE_PERIGO.test(c.desc))
    .map((c) => ({ ...c, peso: /csv/i.test(c.desc) ? 2 : /excel|xls|sheet/i.test(c.desc) ? 1 : 0 }))
    .sort((a, b) => b.peso - a.peso);
  for (const c of lista) {
    let d = await tentarDownload(page, alvo(page, c.i));
    if (!d) {
      // o botão pode ter aberto um menu ou uma janela com as opções (CSV primeiro)
      await page.waitForTimeout(800);
      const opcoes = (await clicaveis(page)).filter((o) => !RE_PERIGO.test(o.desc));
      for (const re of [/csv/i, /excel|xlsx|xls|sheet/i, /baixar|download|exportar/i]) {
        const o = opcoes.find((x) => re.test(x.desc));
        if (o) { d = await tentarDownload(page, alvo(page, o.i)); if (d) break; }
      }
    }
    if (d) {
      const ex = await salvarDownload(d);
      if (tipoDoCsv(ex.csv)) return ex;
      primeiro ||= ex; // baixou, mas não é um formato que o painel conhece: tenta os outros botões
    }
  }
  if (primeiro) return primeiro;
  if (!tabela) return null;
  // sem arquivo: usa a resposta completa do CashBarber; se não der, lê a tabela da tela página por página
  for (let t = 0; t < 10 && RESP_REL.length === REL_DESDE; t++) await page.waitForTimeout(500);
  const resp = relatorioDaResposta();
  const csv = await tabelaDaTela(page);
  const tela = csv && tipoDoCsv(csv) ? { origem: 'tabela da tela', arquivo: 'tabela.csv', csv } : null;
  if (resp && tela && tipoDoCsv(tela.csv) === tipoDoCsv(resp.csv)) {
    const nTela = tela.csv.split('\n').length - 1;
    return nTela > resp.linhas ? tela : resp;
  }
  return resp || tela;
}

// abre o filtro pelo botão da área do relatório (muitas vezes só um ícone de funil) e preenche as datas na janela
async function abrirFiltro(page, per) {
  const lista = (await clicaveis(page)).filter((c) => /filtr|filter|funnel|calend|per[ií]odo/i.test(c.desc) && !RE_PERIGO.test(c.desc));
  for (const c of lista) {
    const b = alvo(page, c.i);
    await b.click({ timeout: 5000 }).catch(() => b.evaluate((e) => e.click()).catch(() => {}));
    await page.waitForTimeout(1500);
    const feito = await preencherDatas(page, per);
    if (feito) { await page.keyboard.press('Tab').catch(() => {}); return `${feito} na janela do filtro`; }
  }
  return null;
}

// Lê a maior tabela da tela, passando por todas as páginas dela. Só devolve se tiver certeza de que leu tudo:
// comandas pela metade dariam um faturamento errado (o painel ainda tem a trava de segurança).
async function tabelaDaTela(page) {
  // DataTables: mostrar todas as linhas
  const tamanho = page.locator('select[name$="_length"]:visible, .dataTables_length select:visible').first();
  if (await tamanho.count()) {
    const valores = await tamanho.locator('option').evaluateAll((os) => os.map((o) => o.value));
    const maior = valores.includes('-1') ? '-1' : valores.sort((a, b) => Number(b) - Number(a))[0];
    if (maior) { await tamanho.selectOption(maior).catch(() => {}); await page.waitForTimeout(1500); }
  }
  const ler = () => page.evaluate(() => {
    const tabs = [...document.querySelectorAll('table')].map((t) => ({ t, n: t.querySelectorAll('tbody tr').length })).sort((a, b) => b.n - a.n);
    if (!tabs.length) return null;
    const t = tabs[0].t;
    const cab = [...(t.querySelector('thead tr:last-child') || t.querySelector('tr')).querySelectorAll('th, td')].map((c) => c.innerText.trim());
    const linhas = [...t.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((c) => c.innerText.trim()))
      .filter((r) => r.length === cab.length);
    // "Mostrando 1 a 10 de 1.712 registros" / "1-10 de 1712" / "Total: 1712"
    const txt = document.body.innerText;
    const m = txt.match(/(?:mostrando|exibindo|showing)[^\n]{0,40}?\d+\s*(?:a|até|-|to)\s*\d+\s*(?:de|of)\s*([\d.]+)/i)
      || txt.match(/\b\d+\s*[-–]\s*\d+\s+de\s+([\d.]+)/i);
    return { cab, linhas, total: m ? Number(m[1].replace(/\./g, '')) : null };
  });
  const primeira = await ler();
  if (!primeira || primeira.cab.length < 3) return null;
  const vistas = new Set(); const linhas = [];
  const somar = (ls) => { let novas = 0; for (const r of ls) { const k = r.join('\u0001'); if (!vistas.has(k)) { vistas.add(k); linhas.push(r); novas++; } } return novas; };
  somar(primeira.linhas);
  const total = primeira.total;
  // botão "próxima página" (DataTables, Bootstrap, Material/Vuetify ou só a setinha)
  const proxima = () => page.locator([
    '.paginate_button.next:not(.disabled):visible', 'li.next:not(.disabled) a:visible', 'li.page-item.next:not(.disabled) > *:visible',
    'button[aria-label*="next" i]:not([disabled]):visible', 'button[aria-label*="próxima" i]:not([disabled]):visible', 'a[aria-label*="next" i]:visible', 'a[aria-label*="próxima" i]:visible',
    '.pagination-next:not(.disabled):visible', '.v-pagination__next button:not([disabled]):visible', '.mat-paginator-navigation-next:not([disabled]):visible',
  ].join(', ')).first();
  const textual = () => page.locator('a:visible, button:visible').filter({ hasText: /^\s*(próxim[ao]|proxim[ao]|next|›|»|>)\s*$/i }).first();
  for (let pag = 0; pag < 400 && (!total || linhas.length < total); pag++) {
    let b = proxima();
    if (!(await b.count())) b = textual();
    if (!(await b.count())) break;
    const cls = `${await b.getAttribute('class').catch(() => '')} ${await b.locator('xpath=..').getAttribute('class').catch(() => '')}`;
    if (/disabled/.test(cls) || (await b.isDisabled().catch(() => false))) break;
    await b.click({ timeout: 5000 }).catch(() => {});
    let novas = 0;
    for (let t = 0; t < 10 && !novas; t++) { await page.waitForTimeout(500); const r = await ler(); novas = r ? somar(r.linhas) : 0; }
    if (!novas) break; // a página não mudou: acabou
  }
  if (total && linhas.length < total) {
    log(`    tabela da tela: li ${linhas.length} de ${total} linhas — incompleta, não vou usar`);
    return null;
  }
  if (!total && linhas.length && linhas.length % 10 === 0 && linhas.length <= 100) {
    log(`    tabela da tela: ${linhas.length} linhas e não achei o total do relatório — pode estar cortada, não vou usar`);
    return null;
  }
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  return [primeira.cab, ...linhas].map((r) => r.map(q).join(';')).join('\n');
}

// ---------------------------------------------------------------- comissões (Gestão → Gerar comissões)
// Abre uma tela pelo menu lateral (para telas fora de /relatorio, cujo endereço pode mudar)
async function abrirPeloMenu(page, caminho) {
  await page.goto(BASE + '/dashboard-operacional', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  const ultimo = caminho[caminho.length - 1];
  const link = () => page.locator('a, [role="menuitem"], li, span').filter({ hasText: new RegExp(`^\\s*${ultimo}\\s*$`, 'i') });
  for (const grupo of [null, ...caminho.slice(0, -1)]) {
    if (grupo) {
      const g = page.locator('a:visible, button:visible, [role="button"]:visible, li:visible > span, span:visible').filter({ hasText: new RegExp(`^\\s*${grupo}\\s*$`, 'i') }).first();
      if (await g.count()) { await g.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(800); }
    }
    const href = await page.locator('a').filter({ hasText: new RegExp(`^\\s*${ultimo}\\s*$`, 'i') }).first().getAttribute('href', { timeout: 2000 }).catch(() => null);
    if (href && !/^(#|javascript:)/i.test(href)) {
      await page.goto(new URL(href, BASE).href, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      return new URL(page.url()).pathname;
    }
    const v = link().filter({ visible: true }).first();
    if (await v.count()) {
      await v.click({ timeout: 5000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1000);
      return new URL(page.url()).pathname;
    }
  }
  return null;
}
// Botões que só mostram a prévia. "Gerar comissões", "Salvar", "Confirmar" ou "Pagar" gravariam o fechamento: nunca são clicados.
const RE_FILTRO_SEGURO = /^\s*(filtrar|buscar|pesquisar|consultar|visualizar|calcular|aplicar)\s*$/i;
async function filtrarComissoes(page) {
  await fecharPropaganda(page);
  const b = page.locator('button:visible, input[type="submit"]:visible, a.btn:visible').filter({ hasText: RE_FILTRO_SEGURO }).first();
  if (!(await b.count())) return false;
  await b.click({ timeout: 5000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  // o cálculo demora: o botão fica girando (fa-spin, desativado) até a tabela sair; espera até 3 min
  for (let t = 0; t < 180; t++) {
    const carregando = await page.evaluate(() => !![...document.querySelectorAll('button .fa-spin, button:disabled .fa-sync, .spinner-border, .kt-spinner, .blockUI, .loading')]
      .find((e) => e.offsetWidth || e.offsetHeight || e.getClientRects().length)).catch(() => false);
    const linhas = await page.locator('table tbody tr').count().catch(() => 0);
    if (!carregando && (linhas || t >= 10)) break;
    if (t && t % 30 === 0) log(`    comissões: ainda calculando (${t}s)`);
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(1500);
  return true;
}
// A tabela traz em cada célula "Valor bruto: R$ … / Data de venc: … / Valor líquido: R$ …": vira colunas BRUTO e LIQUIDO
const COLUNAS_COMISSAO = [
  [/avuls/i, 'SERVICOS AVULSO'], [/assinat/i, 'SERVICOS ASSINATURA'], [/produt/i, 'PRODUTOS'], [/b[oô]nus/i, 'BONUS'], [/vale/i, 'VALES'],
  [/total.*bruto/i, 'TOTAL BRUTO'], [/total.*l[ií]q/i, 'TOTAL LIQUIDO'], [/profiss|colaborador|barbeiro|^nome$/i, 'PROFISSIONAL'],
];
async function comissoesDaTela(page) {
  const t = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('table')].map((t) => ({ t, n: t.querySelectorAll('tbody tr').length })).sort((a, b) => b.n - a.n);
    if (!tabs.length) return null;
    const tb = tabs[0].t;
    const cab = [...(tb.querySelector('thead tr:last-child') || tb.querySelector('tr')).querySelectorAll('th, td')].map((c) => c.innerText.trim());
    const linhas = [...tb.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((c) => c.innerText.trim())).filter((r) => r.length === cab.length);
    const m = document.body.innerText.match(/(?:mostrando|exibindo|showing)[^\n]{0,40}?\d+\s*(?:a|até|-|to)\s*\d+\s*(?:de|of)\s*([\d.]+)/i);
    return { cab, linhas, total: m ? Number(m[1].replace(/\./g, '')) : null };
  });
  if (!t || !t.linhas.length) { log(`    comissões: ${t ? `tabela sem linhas (colunas: ${t.cab.join(' | ')})` : 'nenhuma tabela na tela'}`); return null; }
  const mapa = t.cab.map((h) => COLUNAS_COMISSAO.find(([re]) => re.test(h))?.[1] || null);
  if (!mapa.includes('PROFISSIONAL') || !mapa.includes('TOTAL LIQUIDO')) { log(`    comissões: colunas da tela ${t.cab.join(' | ')} — não reconhecidas`); return null; }
  if (t.total && t.linhas.length < t.total) { log(`    comissões: li ${t.linhas.length} de ${t.total} linhas — incompleta, não vou usar`); return null; }
  const valor = (txt, re) => { const m = String(txt).match(re); return m ? m[1].trim() : ''; };
  const cab = []; const idx = [];
  mapa.forEach((nome, i) => {
    if (!nome) return;
    const ex = t.linhas.find((r) => /bruto/i.test(r[i]));
    if (ex && /l[ií]quido/i.test(ex)) { cab.push(`${nome} BRUTO`, `${nome} LIQUIDO`); idx.push([i, 'bruto'], [i, 'liquido']); } else { cab.push(nome); idx.push([i, 'simples']); }
  });
  const linhas = t.linhas.map((r) => idx.map(([i, tipo]) => {
    const c = r[i] || '';
    if (tipo === 'bruto') return valor(c, /valor\s*bruto:?\s*(R?\$?\s*-?[\d.,]+)/i);
    if (tipo === 'liquido') return valor(c, /valor\s*l[ií]quido:?\s*(R?\$?\s*-?[\d.,]+)/i);
    if (mapa[i] === 'PROFISSIONAL') return c.split('\n').map((x) => x.trim()).find(Boolean) || '';
    return valor(c, /(R?\$?\s*-?[\d.]*\d,\d{2})/) || c;
  }));
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  return [cab, ...linhas].map((r) => r.map(q).join(';')).join('\n');
}

// Modo testar: compara as partes da tela de comissões com o faturamento das comandas, só em proporções
// (o log do GitHub é público: nada de nomes nem valores)
function diagnosticoComissoes(csv, comandasCsv) {
  try {
    const ler = (txt) => { const ls = txt.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, '').replace(/""/g, '"').trim()));
      const cab = ls[0].map((h) => norm(h).toUpperCase()); return ls.slice(1).map((r) => Object.fromEntries(cab.map((h, i) => [h, r[i] ?? ''])));
    };
    const din = (v) => { const t = String(v || '').replace(/[R$\s]/g, ''); return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t) || 0; };
    const pct = (a, b) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '-');
    const primeiro = (n) => norm(n).split(' ')[0];
    const com = ler(csv);
    const porPro = {};
    if (comandasCsv) for (const r of ler(comandasCsv)) {
      const k = primeiro(r.PROFISSIONAL); if (!k) continue;
      const tipo = norm(r.TIPO); const v = din(r['VALOR COMANDA FECHADA / ASSINATURA'] ?? r.VALOR);
      porPro[k] ||= { comanda: 0, assinatura: 0 }; porPro[k][/assinat/.test(tipo) ? 'assinatura' : 'comanda'] += v;
    }
    com.forEach((r, i) => {
      const k = primeiro(r.PROFISSIONAL);
      const j = (COMISSOES_JSON || []).find((x) => primeiro(valorJson(x.nome_barbeiro)) === k) || {};
      const b = (c) => din(r[`${c} BRUTO`]); const l = (c) => din(r[`${c} LIQUIDO`]);
      const cm = porPro[k]?.comanda || 0;
      log(`    diag #${i + 1}: líquido/bruto avulso ${pct(l('SERVICOS AVULSO'), b('SERVICOS AVULSO'))} · assinatura ${pct(l('SERVICOS ASSINATURA'), b('SERVICOS ASSINATURA'))} · produtos ${pct(l('PRODUTOS'), b('PRODUTOS'))}`
        + ` · avulso bruto / comandas dele ${pct(b('SERVICOS AVULSO'), cm)} · (avulso+produtos) / comandas ${pct(b('SERVICOS AVULSO') + b('PRODUTOS'), cm)}`
        + ` · json padrão/avulso ${pct(Number(j.comissao_padrao) || 0, b('SERVICOS AVULSO'))} · pote/assinatura ${pct(Number(j.comissao_pote) || 0, b('SERVICOS ASSINATURA'))}`
        + ` · produtos/produtos ${pct(Number(j.comissao_produtos) || 0, b('PRODUTOS'))} · total json/total tela ${pct(Number(j.total_liquido) || 0, din(r['TOTAL LIQUIDO']))}`
        + ` · diferenciada=${typeof j.diferenciada === 'object' ? 'obj' : j.diferenciada} lider=${typeof j.lider === 'object' ? 'obj' : j.lider} fichas=${Array.isArray(j.fichas_geradas) ? `lista(${j.fichas_geradas.length}): ${Object.keys(j.fichas_geradas[0] || {}).join(',')}` : typeof j.fichas_geradas}`);
    });
  } catch (e) { log(`    diag: falhou (${e.message})`); }
}

// ---------------------------------------------------------------- por barbeiro (Serviços e Vendas)
// Repete os pedidos de Serviços (10) e Vendas (15) que a própria tela fez, trocando só o campo "barbeiro".
// Serviços por barbeiro separa Barbearia (cabelo, barba…) de serviços extras; Vendas por barbeiro dá os produtos
// de cada um (e tira o bar do faturamento dele).
function equipeDoCsv(txt) {
  const ls = String(txt || '').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(/[;,](?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, '').trim()));
  if (!ls.length) return [];
  const cab = ls[0].map((h) => norm(h));
  const i = (n) => cab.indexOf(n);
  return ls.slice(1).filter((r) => norm(r[i('tipo')]) === 'profissional' && r[i('status')] === '1' && !/^recep/i.test(norm(r[i('nome')])))
    .map((r) => ({ id: r[i('id')], nome: r[i('nome')] })).filter((x) => x.id && x.nome);
}
// Captação a partir da resposta do relatório 11: o CSV do CashBarber traz a data de cadastro quebrada (só o ano
// é confiável); a resposta tem created_at certo. Cliente no mesmo formato das visitas (nome - telefone - e-mail).
function captacaoDoJson(desde) {
  const linhas = new Map();
  for (const r of RESP_REL.slice(desde).filter((x) => /\/relatorios\/11$/.test(x.caminho))) {
    for (const x of todasListas(r.json)) {
      if (!x.cli_name || !x.created_at) continue;
      const cliente = [x.cli_name, x.cli_telefone, x.email].filter(Boolean).join(' - ');
      const data = String(x.created_at).slice(0, 10);
      const indic = typeof x.cli_quem_indicou === 'object' && x.cli_quem_indicou ? valorJson(x.cli_quem_indicou) : (x.cli_quem_indicou ?? '');
      linhas.set(x.id ?? cliente, [cliente, x.cli_como_conheceu ?? '', data, indic]);
    }
  }
  if (!linhas.size) return null;
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return [['Cliente', 'Como conheceu', 'Data de cadastro', 'Indicado por'], ...linhas.values()].map((l) => l.map(q).join(';')).join('\n');
}
// todas as listas de objetos da resposta (Vendas pode trazer produtos e serviços em listas separadas)
function todasListas(o, prof = 0, out = []) {
  if (!o || typeof o !== 'object' || prof > 4) return out;
  if (Array.isArray(o)) { if (o.every((x) => x && typeof x === 'object' && !Array.isArray(x))) out.push(...o); else for (const v of o) todasListas(v, prof + 1, out); return out; }
  for (const v of Object.values(o)) todasListas(v, prof + 1, out);
  return out;
}
async function porBarbeiro(ctx, equipe, filialId) {
  const saida = { servicos: [], itens: [] };
  const linhasDe = async (modelo, campo, valor) => {
    let corpo; try { corpo = JSON.parse(modelo.corpo); } catch { return null; }
    corpo[campo] = valor;
    if (filialId) for (const k of Object.keys(corpo)) if (/filia/i.test(k) && (corpo[k] == null || corpo[k] === '' || (Array.isArray(corpo[k]) && !corpo[k].length))) corpo[k] = Array.isArray(corpo[k]) ? [filialId] : filialId;
    const r = await ctx.request.post(modelo.url, { headers: { ...modelo.headers, 'content-type': 'application/json' }, data: JSON.stringify(corpo), timeout: 60000 }).catch(() => null);
    if (!r || !r.ok()) return null;
    const j = await r.json().catch(() => null);
    return j ? todasListas(j) : null;
  };
  // só as linhas do tipo certo: Serviços traz ser_nome; Vendas traz produtos (pro_nome) e às vezes serviços
  const util = (tipo) => (x) => (tipo === 'servicos' ? !!x.ser_nome : !!x.pro_nome);
  const soma = (l, tipo) => (l || []).filter(util(tipo)).reduce((t, x) => t + (Number(x.ags_valor ?? x.total ?? x.sum ?? 0) || 0), 0);
  for (const [rel, tipo] of [['10', 'servicos'], ['15', 'itens']]) {
    // a tela pode fazer o mesmo pedido mais de uma vez: vale só o último (já com a filial)
    let usado = false;
    for (const modelo of [...(MODELOS[rel] || [])].reverse()) {
      if (usado) break;
      let base; try { base = JSON.parse(modelo.corpo); } catch { continue; }
      if (!('barbeiro' in base)) { log(`    por barbeiro: o pedido do relatório ${rel} não tem o campo "barbeiro"`); continue; }
      const totalGeral = soma(await linhasDe(modelo, 'barbeiro', base.barbeiro), tipo);
      if (!totalGeral) continue; // este pedido não traz o tipo procurado (ex.: Vendas de serviços)
      // o formato do campo não é conhecido de antemão: lista de ids, id número ou id texto
      let formato = null;
      for (const f of [(id) => [Number(id)], (id) => Number(id), (id) => String(id), (id) => [String(id)]]) {
        for (const b of equipe.slice(0, 4)) {
          const v = soma(await linhasDe(modelo, 'barbeiro', f(b.id)), tipo);
          if (v > 0 && v < totalGeral - 0.01) { formato = f; break; }
        }
        if (formato) break;
      }
      if (!formato) { log(`    por barbeiro: relatório ${rel} não aceitou o filtro de barbeiro (fica sem a divisão)`); continue; }
      const linhas = []; let somaBarbeiros = 0; let n = 0;
      for (const b of equipe) {
        const l = await linhasDe(modelo, 'barbeiro', formato(b.id));
        if (!l) continue;
        for (const x of l.filter(util(tipo))) {
          if (tipo === 'servicos') linhas.push([b.nome, x.ser_nome, Number(x.ags_qtd_servico ?? x.count ?? 0) || 0, Number(x.ags_valor ?? x.sum ?? 0) || 0]);
          else linhas.push([b.nome, x.pro_nome, 'PRODUTO', Number(x.count ?? 0) || 0, Number(x.total ?? x.sum ?? 0) || 0]);
        }
        somaBarbeiros += soma(l, tipo); n++;
      }
      const pctTotal = Math.round((somaBarbeiros / totalGeral) * 1000) / 10;
      log(`    por barbeiro: relatório ${rel} · ${n} barbeiros · soma dos barbeiros ${pctTotal}% do total`);
      usado = true;
      // mais que o total = o filtro não separou direito: não envia (evita bruto ou bar em dobro)
      if (pctTotal > 101) { log(`    por barbeiro: relatório ${rel} passou do total — não vou usar`); continue; }
      saida[tipo].push(...linhas);
    }
  }
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const csv = (cab, ls) => [cab, ...ls].map((r) => r.map(q).join(';')).join('\n');
  return {
    servicos_pro: saida.servicos.length ? csv(['PROFISSIONAL', 'SERVICO', 'QUANTIDADE', 'FATURADO'], saida.servicos) : null,
    itens: saida.itens.length ? csv(['PROFISSIONAL', 'ITEM', 'TIPO', 'QUANTIDADE', 'VALOR TOTAL'], saida.itens) : null,
  };
}

// ---------------------------------------------------------------- respostas JSON dos relatórios
// O CashBarber monta a tabela a partir da resposta de /api/painel/relatorios/N. Ela traz TODAS as linhas
// do período (a tela mostra só 10 por página), então serve de fonte quando o botão de exportar não baixa nada.
const RESP_REL = [];
let COMISSOES_JSON = null;
async function guardarRelatorio(resp) {
  try {
    if (/comiss/i.test(new URL(resp.url()).pathname) && /json/i.test(resp.headers()['content-type'] || '')) {
      const j = await resp.json().catch(() => null);
      const l = j && maiorLista(j);
      if (l) COMISSOES_JSON = l;
      log(`    resposta ${new URL(resp.url()).pathname} (${resp.status()}): ${l ? `${l.length} linhas · campos: ${camposDoJson(l)}` : `campos: ${j && typeof j === 'object' ? Object.keys(j).slice(0, 20).join(', ') : '-'}`}`);
    }
    if (!/\/api\/painel\/relatorios\//.test(resp.url()) || resp.status() !== 200) return;
    if (!/json/i.test(resp.headers()['content-type'] || '')) return;
    const texto = await resp.text();
    if (texto.length > 40_000_000) return;
    RESP_REL.push({ caminho: new URL(resp.url()).pathname, json: JSON.parse(texto) });
  } catch {}
}
// maior lista de objetos dentro da resposta (data, data.data, itens, registros...)
function maiorLista(o, prof = 0) {
  if (!o || typeof o !== 'object' || prof > 5) return null;
  let melhor = Array.isArray(o) && o.length && o.every((x) => x && typeof x === 'object' && !Array.isArray(x)) ? o : null;
  for (const v of Array.isArray(o) ? o.slice(0, 3) : Object.values(o)) {
    const l = maiorLista(v, prof + 1);
    if (l && (!melhor || l.length > melhor.length)) melhor = l;
  }
  return melhor;
}
// nomes de campos da API → nomes de coluna do CSV do CashBarber
const COLUNA_JSON = [
  [/^(id_?da_?comanda|id_?comanda|comanda_?id|cod(igo)?_?comanda)$/i, 'ID COMANDA'],
  [/^(profissional|nome_?profissional|profissional_?nome|barbeiro|colaborador)$/i, 'PROFISSIONAL'],
  [/^(cliente|nome_?cliente|cliente_?nome)$/i, 'CLIENTE'],
  [/^(tipo|tipo_?comanda)$/i, 'TIPO'],
  [/^(valor|valor_?total|total|valor_?comanda)$/i, 'VALOR'],
  [/^(data_?e_?hora|data_?hora|data|created_?at|data_?fechamento|fechada_?em|data_?comanda)$/i, 'DATA E HORA'],
  [/^(filial|nome_?filial)$/i, 'FILIAL'],
];
function valorJson(v) {
  if (v == null) return '';
  if (typeof v === 'object') return v.nome ?? v.name ?? v.descricao ?? v.titulo ?? '';
  if (typeof v === 'number') return String(v);
  const iso = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}${iso[4] ? ` ${iso[4]}:${iso[5]}` : ''}` : String(v);
}
function csvDoJson(json) {
  const lista = maiorLista(json);
  if (!lista) return null;
  const chaves = [...new Set(lista.slice(0, 50).flatMap((x) => Object.keys(x)))];
  const usadas = new Set();
  const cab = chaves.map((k) => {
    const m = COLUNA_JSON.find(([re, nome]) => re.test(k) && !usadas.has(nome));
    if (m) { usadas.add(m[1]); return m[1]; }
    return k.replace(/_/g, ' ').toUpperCase();
  });
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  return { csv: [cab, ...lista.map((x) => chaves.map((k) => valorJson(x[k])))].map((r) => r.map(q).join(';')).join('\n'), linhas: lista.length, chaves };
}
let REL_DESDE = 0; // respostas guardadas a partir do filtro do relatório atual
// Itens de cada comanda, quando a resposta traz (ex.: comanda.itens = [{nome, valor, ...}]).
// Vira o relatório "itens por profissional": é o que permite tirar o bar do faturamento de cada barbeiro.
const RE_LISTA_ITENS = /^(itens|items|produtos|servicos|servicos_?produtos|comanda_?itens|detalhes|vendas)$/i;
function itensDoJson(lista) {
  const linhas = [];
  const prof = (o) => valorJson(o.profissional ?? o.nome_profissional ?? o.profissional_nome ?? o.barbeiro ?? o.colaborador ?? '');
  const nome = (o) => valorJson(o.nome ?? o.descricao ?? o.item ?? o.produto ?? o.servico ?? o.nome_item ?? o.titulo ?? '');
  const valor = (o) => o.valor_total ?? o.total ?? o.valor ?? o.preco_total ?? o.subtotal ?? (Number(o.valor_unitario ?? o.preco ?? 0) * Number(o.quantidade ?? o.qtd ?? 1));
  const data = (o) => valorJson(o.data_e_hora ?? o.data_hora ?? o.data ?? o.created_at ?? o.data_fechamento ?? '');
  for (const c of lista) {
    for (const [k, v] of Object.entries(c)) {
      if (!RE_LISTA_ITENS.test(k) || !Array.isArray(v)) continue;
      for (const it of v) {
        if (!it || typeof it !== 'object' || !nome(it)) continue;
        linhas.push([prof(it) || prof(c), nome(it), valorJson(it.tipo ?? it.categoria ?? k), valorJson(it.quantidade ?? it.qtd ?? 1), valorJson(valor(it)), data(c)]);
      }
    }
  }
  if (!linhas.length) return null;
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  return [['PROFISSIONAL', 'ITEM', 'TIPO', 'QUANTIDADE', 'VALOR TOTAL', 'DATA E HORA'], ...linhas].map((r) => r.map(q).join(';')).join('\n');
}
// estrutura da resposta (só nomes de campos, inclusive das listas internas; nunca os valores)
function camposDoJson(lista) {
  const fora = [...new Set(lista.slice(0, 30).flatMap((x) => Object.keys(x)))];
  const dentro = fora.flatMap((k) => { const v = lista.find((x) => Array.isArray(x[k]) && x[k][0] && typeof x[k][0] === 'object')?.[k]; return v ? [`${k}[]: ${Object.keys(v[0]).slice(0, 15).join(', ')}`] : []; });
  return `${fora.slice(0, 30).join(', ')}${dentro.length ? ` · ${dentro.join(' · ')}` : ''}`;
}
let RESP_LIDA = false;
const EXTRAS = []; // relatórios a mais tirados das respostas (ex.: itens das comandas)
function relatorioDaResposta() {
  RESP_LIDA = true;
  const recentes = RESP_REL.slice(REL_DESDE).reverse();
  for (const r of recentes) {
    const x = csvDoJson(r.json);
    if (!x) continue;
    const lista = maiorLista(r.json);
    log(`    resposta ${r.caminho}: ${x.linhas} linhas · campos: ${camposDoJson(lista)}`);
    const itens = itensDoJson(lista);
    if (itens && tipoDoCsv(itens) === 'itens') { EXTRAS.push({ tipo: 'itens', csv: itens }); log(`    itens das comandas: ${itens.split('\n').length - 1} itens (para separar o bar de cada barbeiro)`); }
    if (tipoDoCsv(x.csv)) return { origem: `resposta do CashBarber (${r.caminho})`, arquivo: 'resposta.csv', csv: x.csv, linhas: x.linhas };
  }
  return null;
}

async function paraCsv(buf, nome) {
  if (/\.(xlsx|xls|ods)$/i.test(nome) || (buf[0] === 0x50 && buf[1] === 0x4b) || (buf[0] === 0xd0 && buf[1] === 0xcf)) {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
    const sh = wb.Sheets[wb.SheetNames[0]];
    const linhas = XLSX.utils.sheet_to_json(sh, { header: 1, raw: false, defval: '' });
    // pula linhas de título acima do cabeçalho
    const ini = Math.max(0, linhas.findIndex((r) => r.filter((v) => String(v).trim()).length >= 3));
    const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
    return linhas.slice(ini).map((r) => r.map(q).join(';')).join('\n');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }
}

// tipo do relatório pelas colunas — mesma regra de detect() em src/importer.js
function tipoDoCsv(csv) {
  const linha = (String(csv).replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.trim()) || '');
  const k = linha.split(/[;,](?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((c) => c.replace(/"/g, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[.\-_]/g, ' ').replace(/\s+/g, ' ').trim());
  if (k.includes('ID DA COMANDA') || (k.includes('ID COMANDA') && k.includes('VALOR'))) return 'comandas';
  if (k.includes('PROFISSIONAL') && k.includes('TOTAL LIQUIDO')) return 'comissoes';
  if (k.includes('ORIGEM AGENDAMENTO')) return 'agendamentos';
  if (k.includes('COMO CONHECEU') && k.includes('DATA DE CADASTRO')) return 'captacao';
  if (k.includes('QUEM INDICOU?') && k.includes('PLANO')) return 'vendas_planos';
  if (k.includes('PROFISSIONAL') && k.includes('FATURAMENTO PRODUTO') && k.includes('VALOR EM ASSINATURAS')) return 'ticket_pro';
  if (k.includes('PRODUTO') && k.includes('QUANTIDADE') && k.includes('VALOR') && !k.includes('PROFISSIONAL')) return 'cosmeticos';
  if (k.includes('QUANTIDADE REALIZADO')) return 'servicos';
  if (k.includes('DATA DE CANCELAMENTO')) return 'cancelamentos';
  if (k.includes('DATA DE CRIACAO') && k.includes('PLANO')) return 'assinantes';
  if (k.includes('ID') && k.includes('NOME') && k.includes('TIPO') && k.includes('CRIADO EM')) return 'equipe';
  if (k.includes('PROFISSIONAL') && ['ITEM', 'PRODUTO', 'DESCRICAO', 'NOME DO ITEM'].some((c) => k.includes(c)) && k.some((c) => c.startsWith('VALOR'))) return 'itens';
  if ((k.includes('ITEM') || k.includes('NOME')) && k.includes('QUANTIDADE') && k.includes('VALOR') && k.length <= 4) return 'vendas';
  return null;
}

// cabeçalho e nº de linhas, só para o log (sem dados)
function resumoCsv(csv) {
  const linhas = csv.split(/\r?\n/).filter((l) => l.trim());
  const cab = (linhas[0] || '').replace(/^﻿/, '').split(/[;,](?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/"/g, '').trim()).slice(0, 8);
  return `${linhas.length - 1} linhas · colunas: ${cab.join(', ')}${cab.length === 8 ? '…' : ''}`;
}

// ---------------------------------------------------------------- envio ao painel
// explica uma resposta de erro do painel (ou de quem respondeu no lugar dele, como a proteção da Vercel)
async function explicarErro(r) {
  const texto = await r.text().catch(() => '');
  let msg = '';
  try {
    const j = JSON.parse(texto);
    const e = j.error ?? j.message ?? j;
    msg = typeof e === 'string' ? e : [e.code, e.message].filter(Boolean).join(': ') || JSON.stringify(e).slice(0, 200);
  } catch { msg = /<html|<!doctype/i.test(texto) ? `página HTML (${(texto.match(/<title>([^<]*)/i) || [])[1] || 'sem título'})` : texto.slice(0, 200); }
  const quem = r.headers.get('x-vercel-id') ? 'Vercel' : (r.headers.get('server') || 'servidor');
  let dica = '';
  if (r.status === 401 && msg === 'Token do robô inválido') dica = ' → o IMPORT_TOKEN do GitHub é diferente do cadastrado na Vercel, ou a Vercel ainda não foi reimplantada (Redeploy) depois de cadastrar.';
  else if (r.status === 401 || r.status === 403) dica = ' → quem recusou não foi o painel: confira se PAINEL_URL é o endereço de produção (ex.: https://patriabnarbearia.vercel.app) e se a "Deployment Protection" da Vercel está desligada para ele.';
  else if (r.status === 404) dica = ' → o endereço em PAINEL_URL não tem o painel (confira o domínio) ou a versão no ar ainda não tem a entrada do robô.';
  return `Painel respondeu ${r.status} (${quem}): ${msg || 'sem mensagem'}${dica}`;
}

async function enviar(mes, files) {
  const url = (process.env.PAINEL_URL || '').replace(/\/+$/, '');
  if (!url || !process.env.IMPORT_TOKEN) throw new Error('Faltam PAINEL_URL e/ou IMPORT_TOKEN.');
  // SUBSTITUIR=1: troca o mês mesmo com total bem diferente do atual · MANTER_ASSINANTES=1: não mexe na base de assinantes
  const corpo = JSON.stringify({ ano: mes.ano, mes: mes.mes, files, somente: MODO === 'clientes' ? 'clientes' : undefined, forcar: process.env.SUBSTITUIR === '1' || process.env.SUBSTITUIR === 'true', manter_assinantes: process.env.MANTER_ASSINANTES === '1' || process.env.MANTER_ASSINANTES === 'true' });
  if (corpo.length > 4 * 1024 * 1024) throw new Error(`Os relatórios somam ${(corpo.length / 1048576).toFixed(1)} MB; o painel aceita até 4 MB por envio.`);
  const r = await fetch(`${url}/api/robo/importar`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-import-token': process.env.IMPORT_TOKEN.trim() }, body: corpo,
  });
  if (!r.ok) throw new Error(await explicarErro(r));
  return r.json();
}

// confere logo no começo se o painel aceita o robô (sem enviar dados), para não perder a execução inteira
async function verificarPainel() {
  const url = (process.env.PAINEL_URL || '').replace(/\/+$/, '');
  if (!url || !process.env.IMPORT_TOKEN) throw new Error('Faltam PAINEL_URL e/ou IMPORT_TOKEN.');
  if (!/^https?:\/\//.test(url)) throw new Error('PAINEL_URL precisa começar com https:// (ex.: https://patriabnarbearia.vercel.app).');
  const r = await fetch(`${url}/api/robo/importar`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-import-token': process.env.IMPORT_TOKEN.trim() }, body: '{"files":[]}',
  }).catch((e) => { throw new Error(`Não consegui falar com o painel em PAINEL_URL: ${e.message}`); });
  // com o token certo o painel responde "Nenhum arquivo recebido" (nada é gravado)
  if (r.status === 401 || r.status === 403 || r.status === 404) throw new Error(await explicarErro(r));
  log('Painel ok: aceitou o token do robô.');
}

// ---------------------------------------------------------------- mapa (modo mapear)
async function estrutura(page) {
  return page.evaluate(() => {
    const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    return {
      campos: [...document.querySelectorAll('input, select')].filter(vis).filter((e) => e.type !== 'hidden' && e.type !== 'password')
        .map((e) => ({ tag: e.tagName.toLowerCase(), type: e.type, name: e.name, id: e.id, placeholder: e.placeholder, classe: e.className })),
      botoes: [...new Set([...document.querySelectorAll('button, a.btn, [role="button"], input[type="submit"], .dt-button')].filter(vis)
        .map((e) => (e.innerText || e.value || e.title || '').trim()).filter((t) => t && t.length < 60))],
      colunas: [...document.querySelectorAll('table thead th')].map((th) => th.innerText.trim()).filter(Boolean).slice(0, 30),
    };
  });
}

// ---------------------------------------------------------------- principal
async function main() {
  log(`Modo: ${MODO}`);
  // NAVEGADOR=chrome usa o Chrome já instalado na máquina (no GitHub não precisa baixar nada);
  // se ele não abrir, tenta o Chromium do Playwright
  let browser;
  if (process.env.NAVEGADOR) {
    browser = await chromium.launch({ channel: process.env.NAVEGADOR }).catch((e) => { log(`Chrome do sistema não abriu (${e.message.split('\n')[0]}); usando o Chromium do Playwright.`); return null; });
  }
  browser ||= await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true, locale: 'pt-BR', timezoneId: TZ, viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.on('download', (d) => FILA.push(d));
  ctx.on('response', observarRespostas);
  ctx.on('response', guardarRelatorio);
  await ctx.route(/\/api\/painel\/relatorios\//, ajustarPedido);
  ctx.on('page', (p) => { p.on('download', (d) => FILA.push(d)); NOVAS.push(p); });
  page.setDefaultTimeout(20000);
  // se o aviso de propaganda aparecer no meio de um clique, o Playwright fecha e repete o clique
  await page.addLocatorHandler(page.locator('.ga-actions__secondary:visible').first(), async (b) => { await b.click({ timeout: 3000 }).catch(() => {}); log('  (aviso do CashBarber fechado: "Entendi")'); }, { noWaitAfter: true });
  page.on('dialog', (d) => d.dismiss().catch(() => {})); // nunca confirma diálogos (exclusões etc.)
  const relatorioFinal = { quando: new Date().toISOString(), modo: MODO, meses: [], erros: [] };
  try {
    if (MODO === 'sincronizar' || MODO === 'clientes') await verificarPainel();
    await entrar(page);
    if (MODO === 'mapear') {
      const paginas = await catalogo(page);
      fs.writeFileSync(path.join(SAIDA, 'mapa.json'), JSON.stringify({ base: BASE, paginas }, null, 2));
      log('Mapa salvo em mapa.json (só estrutura das páginas, sem dados).');
      return;
    }

    for (const mes of mesesParaImportar()) {
      const per = periodo(mes);
      log(`== ${pad(mes.mes)}/${mes.ano} (${per.deBr} a ${per.ateBr})`);
      if (process.env.SUBSTITUIR === 'true' || process.env.SUBSTITUIR === '1') log('  Opção: substituir os dados do mês');
      if (process.env.MANTER_ASSINANTES === 'true' || process.env.MANTER_ASSINANTES === '1') log('  Opção: não mexer na base de assinantes');
      const porTipo = {}; const resumo = { mes: `${mes.ano}-${pad(mes.mes)}`, relatorios: {} };
      // modo clientes: só o Histórico de agendamentos (o resto do painel não muda)
      // EXPLORAR=30,11,22 (modo testar): abre só esses relatórios e mostra todas as colunas (nada é enviado)
      const explorar = MODO === 'testar' && process.env.EXPLORAR ? process.env.EXPLORAR.split(/[,\s]+/).filter(Boolean).map((n) => ({ url: /^\//.test(n) ? n : `/relatorio/relatorio${n.padStart(2, '0')}`, nome: `explorar ${n}`, periodo: true })) : null;
      for (const pg of explorar || (MODO === 'clientes' ? PAGINAS.filter((x) => /relatorio(03|30|21|20)$/.test(x.url || '')) : PAGINAS)) {
        const nome = pg.nome || pg.url;
        try {
          if (pg.comissoes) {
            const onde = (pg.url && (await page.goto(BASE + pg.url, { waitUntil: 'domcontentloaded' }).then((r) => r && r.ok()).catch(() => false)) && new URL(page.url()).pathname) || await abrirPeloMenu(page, pg.menu);
            if (!onde) throw new Error(`não achei ${pg.menu.join(' → ')} no menu do CashBarber`);
            await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
            if (await fecharPropaganda(page)) log(`  ${nome}: aviso do CashBarber fechado`);
            const como = await definirPeriodo(page, per);
            const filial = await escolherFilial(page);
            const datas = await conferirDatas(page, per);
            const pedidosCom = [];
            const ouvirCom = (r) => { if (/comiss/i.test(r.url()) && r.method() === 'POST') pedidosCom.push(resumoPedido(r)); };
            page.on('request', ouvirCom);
            const filtrou = await filtrarComissoes(page);
            page.off('request', ouvirCom);
            if (MODO === 'testar') for (const x of pedidosCom.slice(0, 4)) log(`    → ${x}`);
            log(`  ${nome}: ${onde} · período ${como || 'não achei o filtro de datas'}${datas ? ` (${datas})` : ''}${filial.length ? ` + ${filial.join(', ')}` : ''}${filtrou ? ' + Filtrar' : ' (sem botão de filtrar seguro)'}`);
            const csv = await comissoesDaTela(page);
            if (!csv) {
              const lista = (await clicaveis(page)).map((x) => `[${x.desc}]`).slice(0, 25);
              throw new Error(`não consegui ler a tabela de comissões · botões: ${lista.join(' ') || '(nenhum)'}`);
            }
            if (!como) throw new Error('não consegui escolher o período; a tabela não foi usada');
            log(`  ${nome}: tabela da tela → comissoes · ${resumoCsv(csv)}`);
            resumo.relatorios[nome] = 'comissoes';
            porTipo.comissoes = { name: 'comissoes.csv', text: csv };
            if (MODO === 'testar') diagnosticoComissoes(csv, porTipo.comandas?.text);
            continue;
          }
          await page.goto(BASE + pg.url, { waitUntil: 'domcontentloaded' });
          await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
          if (await fecharPropaganda(page)) log(`  ${nome}: aviso do CashBarber fechado`);
          let ex = null;
          REL_DESDE = RESP_REL.length;
          if (pg.periodo) {
            const como = await definirPeriodo(page, per);
            if (!como) throw new Error('não achei o filtro de datas');
            const filial = await escolherFilial(page);
            const datas = await conferirDatas(page, per);
            // no CashBarber o arquivo só sai depois de clicar em Filtrar; registra o que a página envia
            const pedidos = [];
            const ouvir = (r) => { if (['xhr', 'fetch', 'document'].includes(r.resourceType())) { const x = resumoPedido(r); if (x && !/woot|chatwoot|analytics|sentry|hotjar|google/i.test(x)) pedidos.push({ r, x }); } };
            page.on('request', ouvir);
            const f0 = FILA.length; const n0 = NOVAS.length;
            let filtrou = await aplicarFiltro(page);
            ex = filtrou ? await aguardarResultado(page, f0, n0) : null;
            // o clique não disparou o relatório (lista da filial aberta por cima, botão ainda carregando): tenta de novo
            for (let t = 0; t < 2 && filtrou && !ex && !pedidos.some((p) => /\/relatorios\//.test(p.x)); t++) {
              await page.keyboard.press('Escape').catch(() => {});
              await page.waitForTimeout(800);
              const b = page.locator('button:visible').filter({ hasText: /^\s*filtrar\s*$/i }).first();
              await b.scrollIntoViewIfNeeded().catch(() => {});
              await b.click({ timeout: 5000, force: true }).catch(() => {});
              log(`  ${nome}: Filtrar de novo (o pedido não tinha saído)`);
              ex = await aguardarResultado(page, FILA.length, NOVAS.length);
            }
            page.off('request', ouvir);
            log(`  ${nome}: período por ${como}${datas ? ` (${datas})` : ''}${filial.length ? ` + ${filial.join(', ')}` : ''}${filtrou ? ' + Filtrar' : ''}`);
            for (const { r, x } of pedidos.slice(0, 4)) {
              const resp = await r.response().catch(() => null);
              const ajust = FILIAL_ID && /filia[^=]*=(null|undefined|)(,|\])/i.test(x) ? ` (filial ajustada para ${FILIAL_ID})` : '';
              log(`    → ${x}${ajust} · resposta ${resp ? resp.status() : '?'}`);
            }
            const aviso = await lerAviso(page);
            if (aviso) { log(`  ${nome}: aviso do CashBarber: "${aviso.texto || '(sem texto)'}"`); ex ||= aviso.download || null; }
          }
          if (!pg.periodo && !ex) {
            // telas sem data (ex.: Quantidade de assinantes): o CSV só aparece depois de clicar em Filtrar
            const f0 = FILA.length; const n0 = NOVAS.length;
            if (await aplicarFiltro(page, { soFiltrar: true })) {
              log(`  ${nome}: Filtrar (sem período)`);
              ex = await aguardarResultado(page, f0, n0);
            }
          }
          EXTRAS.length = 0; RESP_LIDA = false;
          ex ||= await exportar(page);
          if (!RESP_LIDA && RESP_REL.length > REL_DESDE) relatorioDaResposta(); // o arquivo veio, mas os itens só vêm na resposta
          for (const e of EXTRAS) if (!porTipo[e.tipo]) { porTipo[e.tipo] = { name: `${e.tipo}.csv`, text: e.csv }; log(`  ${nome}: + ${e.tipo} (da resposta do CashBarber)`); }
          if (!ex || !ex.csv?.trim()) {
            const aviso = await lerAviso(page);
            const lista = (await clicaveis(page)).map((x) => `[${x.desc}]`).slice(0, 25);
            const rotulos = await page.evaluate(() => [...document.querySelectorAll('label')].map((l) => l.innerText.trim()).filter((t) => t && t.length < 40).slice(0, 12));
            if (rotulos.length) lista.unshift(`campos: ${rotulos.join(' / ')} ·`);
            throw new Error(`não consegui exportar${aviso?.texto ? ` · aviso: "${aviso.texto}"` : ''} · botões do relatório: ${lista.join(' ') || '(nenhum)'}`);
          }
          const tipo = tipoDoCsv(ex.csv);
          log(`  ${nome}: ${ex.origem} (${ex.arquivo}) → ${tipo || 'formato não usado pelo painel'} · ${resumoCsv(ex.csv)}`);
          if (pg.nome?.startsWith('explorar')) log(`    todas as colunas: ${(ex.csv.replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '').replace(/"/g, '')}`);
          resumo.relatorios[nome] = tipo || 'não reconhecido';
          if (tipo && !porTipo[tipo]) porTipo[tipo] = { name: `${tipo}.csv`, text: ex.csv };
          if (tipo === 'captacao') { const j = captacaoDoJson(REL_DESDE); if (j) { porTipo.captacao = { name: 'captacao.csv', text: j }; log(`  ${nome}: captação pela resposta do CashBarber (datas certas)`); } }
          // Vendas: o CashBarber separa produto (pro_nome) de serviço (ser_nome) na resposta; vira a lista exata de produtos
          if (/relatorio15$/.test(pg.url || '') && !porTipo.cosmeticos) {
            const prods = new Map();
            for (const r of RESP_REL.slice(REL_DESDE).filter((x) => /\/relatorios\/15$/.test(x.caminho))) {
              for (const x of todasListas(r.json)) if (x.pro_nome) prods.set(`${x.cop_id_produto ?? x.pro_nome}`, [x.pro_nome, Number(x.count ?? 0) || 0, Number(x.total ?? x.sum ?? 0) || 0]);
            }
            if (prods.size) {
              const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
              porTipo.cosmeticos = { name: 'cosmeticos.csv', text: [['PRODUTO', 'QUANTIDADE', 'VALOR'], ...prods.values()].map((l) => l.map(q).join(';')).join('\n') };
              log(`  ${nome}: + cosméticos e bar (só produtos, da resposta do CashBarber) · ${prods.size} produtos`);
            }
          }
        } catch (e) {
          resumo.relatorios[nome] = `erro: ${e.message.slice(0, 300)}`;
          log(`  ${nome}: ERRO — ${e.message}`);
        }
        for (const p of ctx.pages()) if (p !== page) await p.close().catch(() => {});
      }
      // Serviços e produtos de cada barbeiro (precisa da equipe, que é a última página)
      const equipeAtiva = MODO === 'clientes' ? [] : equipeDoCsv(porTipo.equipe?.text);
      if (equipeAtiva.length && (MODELOS['10'] || MODELOS['15'])) {
        try {
          const pb = await porBarbeiro(ctx, equipeAtiva, FILIAL_ID);
          if (pb.servicos_pro) { porTipo.servicos_pro = { name: 'servicos_pro.csv', text: pb.servicos_pro }; log(`  Serviços por barbeiro: ${resumoCsv(pb.servicos_pro)}`); }
          if (pb.itens && !porTipo.itens) { porTipo.itens = { name: 'itens.csv', text: pb.itens }; log(`  Produtos por barbeiro: ${resumoCsv(pb.itens)}`); }
        } catch (e) { log(`  Por barbeiro: ERRO — ${e.message}`); }
      }
      for (const k of Object.keys(MODELOS)) delete MODELOS[k];
      const tipos = Object.keys(porTipo);
      if (!FILIAL_ID) log('  Código da filial Village não apareceu nas respostas do CashBarber (relatórios que pedem filial podem falhar).');
      log(`  Arquivos para o painel: ${tipos.join(', ') || '(nenhum)'}`);
      // envia o que conseguiu; o que faltou fica relatado (cada relatório só substitui a sua parte no painel)
      const faltam = (MODO === 'clientes' ? ['comandas', 'agendamentos', 'vendas_planos', 'cancelamentos'] : ['comandas', 'vendas', 'agendamentos', 'servicos', 'assinantes', 'cancelamentos', 'equipe', ...(PAGINAS.some((p) => p.comissoes) ? ['comissoes'] : [])]).filter((t) => !porTipo[t]);
      if (faltam.length) log(`  Não veio desta vez: ${faltam.join(', ')} — essas partes do painel ficam como estavam.`);
      resumo.faltaram = faltam;
      if (!tipos.length) {
        resumo.envio = 'nada para enviar';
        relatorioFinal.erros.push(`${resumo.mes}: nenhum relatório foi baixado`);
        log('  Nenhum relatório baixado: nada enviado ao painel.');
      } else if (MODO === 'testar') {
        resumo.envio = 'modo testar: nada enviado';
        log(`  Modo testar: enviaria ${tipos.join(', ')}.`);
      } else {
        try {
          const r = await enviar(mes, Object.values(porTipo));
          resumo.envio = { reconhecidos: r.relatorios, ignorados: r.ignorados };
          log(`  Painel atualizado com: ${(r.relatorios || []).join(', ')}${r.ignorados?.length ? ` · ignorados: ${r.ignorados.join(', ')}` : ''}`);
          if (r.ignorados_por_seguranca?.length) {
            log(`  TRAVA DE SEGURANÇA — o painel NÃO alterou: ${r.ignorados_por_seguranca.join('; ')}`);
            relatorioFinal.erros.push(`${resumo.mes}: trava de segurança barrou ${r.ignorados_por_seguranca.join('; ')}`);
          }
          if (r.conferencia) log(`  Conferência: ${r.conferencia.dias_com_movimento} dias com movimento · ${r.conferencia.comandas ?? '-'} comandas · ${r.conferencia.cobrancas_assinatura ?? '-'} cobranças de assinatura · ${r.conferencia.profissionais} profissionais`);
        } catch (e) { resumo.envio = `erro: ${e.message}`; relatorioFinal.erros.push(`${resumo.mes} envio: ${e.message}`); log(`  ENVIO FALHOU — ${e.message}`); }
      }
      relatorioFinal.meses.push(resumo);
    }
    // modo clientes: a captação de todos os clientes (como conheceram e desde quando são clientes)
    if (MODO === 'clientes') {
      try {
        const h = hojeBrasilia();
        const desde = process.env.CAPTACAO_DESDE || '2015-01-01';
        const per = { atalho: null, deIso: desde, ateIso: `${h.ano}-${pad(h.mes)}-${pad(h.dia)}`, deBr: desde.split('-').reverse().join('/'), ateBr: `${pad(h.dia)}/${pad(h.mes)}/${h.ano}` };
        await page.goto(BASE + '/relatorio/relatorio11', { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await fecharPropaganda(page);
        const como = await definirPeriodo(page, per);
        await conferirDatas(page, per);
        const f0 = FILA.length; const n0 = NOVAS.length;
        REL_DESDE = RESP_REL.length;
        let ex = (await aplicarFiltro(page) ? await aguardarResultado(page, f0, n0) : null) || await exportar(page);
        for (let t = 0; t < 10 && !RESP_REL.slice(REL_DESDE).some((x) => /\/relatorios\/11$/.test(x.caminho)); t++) await page.waitForTimeout(500);
        const doJson = captacaoDoJson(REL_DESDE);
        if (doJson) { ex = { origem: 'resposta do CashBarber', arquivo: 'captacao.csv', csv: doJson }; log('  Captação montada pela resposta do CashBarber (datas de cadastro certas)'); }
        if (!ex || tipoDoCsv(ex.csv) !== 'captacao') throw new Error(`não consegui exportar a captação (período ${como || '?'})`);
        log(`== Captação de clientes desde ${per.deBr}: ${resumoCsv(ex.csv)}`);
        // formatos da data de cadastro (só o desenho: dígitos viram 9; mês > 12 marcado), para conferir a leitura
        { const ls = ex.csv.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim()); const sep = (l) => l.split(/[;,](?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, ''));
          const cab = sep(ls[0]).map((c) => norm(c)); const i = cab.indexOf('data de cadastro'); const formas = {};
          for (const l of ls.slice(1)) { const v = sep(l)[i] || ''; const m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); const k = `${v.replace(/\d/g, '9')}${m ? (Number(m[2]) > 12 ? ' (2º>12)' : '') + (Number(m[3]) > 12 ? ' (3º>12)' : '') : ''} · colunas ${sep(l).length}`; formas[k] = (formas[k] || 0) + 1; }
          log(`  formatos da data: ${Object.entries(formas).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k}: ${n}`).join(' | ')}`); }
        const r = await enviar({ ano: h.ano, mes: h.mes }, [{ name: 'captacao.csv', text: ex.csv }]);
        log(`  Painel atualizado com: ${(r.relatorios || []).join(', ')}`);
      } catch (e) { relatorioFinal.erros.push(`captação: ${e.message}`); log(`  Captação: ERRO — ${e.message}`); }
    }
  } catch (e) {
    relatorioFinal.erros.push(e.message);
    log(`FALHA — ${e.message}`);
  } finally {
    fs.writeFileSync(path.join(SAIDA, 'resultado.json'), JSON.stringify(relatorioFinal, null, 2));
    await browser.close();
  }
  if (relatorioFinal.erros.length) { console.error(`\n${relatorioFinal.erros.length} erro(s):\n- ${relatorioFinal.erros.join('\n- ')}`); process.exit(1); }
  log('Concluído.');
}

main();
