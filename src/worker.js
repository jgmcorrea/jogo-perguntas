import { DurableObject } from "cloudflare:workers";
import { PERGUNTAS } from "./perguntas.js";

const MIN_JOGADORES = 3;
const PONTOS_PARA_VENCER = 8;
const LETRAS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // sem I e O, que confundem
const EXPIRA_MS = 48 * 60 * 60 * 1000; // sala some 48 h depois da última jogada
const TEMPO_RESPOSTA_MS = 30 * 1000; // tempo para responder cada pergunta

function gerarCodigo() {
  let c = "";
  const r = crypto.getRandomValues(new Uint8Array(4));
  for (const b of r) c += LETRAS[b % LETRAS.length];
  return c;
}

function json(dados, status = 200) {
  return new Response(JSON.stringify(dados), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// Deixa a resposta comparável: minúsculas, sem acento, sem pontuação, sem artigo no começo.
export function normalizar(texto) {
  return String(texto || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(o|a|os|as|um|uma|uns|umas) /, "")
    .replace(/s$/, ""); // "pizzas" = "pizza"
}

// Sugestão de pontos de cada um, pela regra do jogo:
// +1 se a resposta é igual à de pelo menos mais uma pessoa;
// -1 se todos os outros responderam a mesma coisa e só ele foi diferente;
// 0 nos outros casos.
export function sugerirPontos(respostas) {
  const ids = Object.keys(respostas);
  const norm = {};
  for (const id of ids) norm[id] = normalizar(respostas[id]);
  const sug = {};
  for (const id of ids) {
    const outros = ids.filter((o) => o !== id);
    if (outros.some((o) => norm[o] === norm[id] && norm[id] !== "")) {
      sug[id] = 1;
    } else if (outros.length >= 2 && outros.every((o) => norm[o] === norm[outros[0]] && norm[o] !== "")) {
      sug[id] = -1;
    } else {
      sug[id] = 0;
    }
  }
  return sug;
}

// Temas na ordem em que aparecem no banco, com quantas perguntas cada um tem.
const TEMAS = [];
for (const p of PERGUNTAS) {
  const t = TEMAS.find((x) => x.tema === p.tema);
  if (t) t.qtd += 1;
  else TEMAS.push({ tema: p.tema, qtd: 1 });
}
const TODOS_TEMAS = TEMAS.map((t) => t.tema);

// Marca da versão do banco: quando as perguntas mudam, as salas abertas sorteiam de novo
// (a ordem guardada nelas usa a posição das perguntas na lista).
let h = 0;
for (const c of PERGUNTAS.map((p) => p.tema + "|" + p.texto).join("\n")) h = (h * 31 + c.charCodeAt(0)) | 0;
const BANCO_ID = PERGUNTAS.length + ":" + h;

// Índices das perguntas dos temas escolhidos, embaralhados.
// Perguntas tiradas do jogo valem para todas as salas: ficam guardadas num objeto à parte.
const REGISTRO = "_perguntas_tiradas";

function sortearPerguntas(temas, removidas = []) {
  const ok = new Set(temas && temas.length ? temas : TODOS_TEMAS);
  const fora = new Set(removidas);
  const a = PERGUNTAS.map((p, i) => (ok.has(p.tema) && !fora.has(p.texto) ? i : -1)).filter((i) => i >= 0);
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === "/api/criar" && req.method === "POST") {
      for (let i = 0; i < 8; i++) {
        const codigo = gerarCodigo();
        const sala = env.SALAS.get(env.SALAS.idFromName(codigo));
        if (await sala.criar(codigo)) return json({ codigo });
      }
      return json({ erro: "Não consegui criar a sala. Tente de novo." }, 500);
    }

    const m = url.pathname.match(/^\/api\/sala\/([A-Za-z]{4})\/(ws|existe|estado|acao)$/);
    if (m) {
      const codigo = m[1].toUpperCase();
      const sala = env.SALAS.get(env.SALAS.idFromName(codigo));
      if (m[2] === "existe") return json({ existe: await sala.existe() });
      // Plano B sem WebSocket (redes que bloqueiam): o celular consulta o estado a cada segundo e meio.
      if (m[2] === "estado") return json(await sala.estadoHttp(String(url.searchParams.get("id") || "")));
      if (m[2] === "acao" && req.method === "POST") {
        let corpo = {};
        try { corpo = await req.json(); } catch {}
        return json(await sala.acaoHttp(String(corpo.id || ""), corpo.msg || {}));
      }
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Use WebSocket", { status: 426 });
      return sala.fetch(req);
    }

    if (url.pathname.startsWith("/api/")) return json({ erro: "Não encontrado" }, 404);
    return env.ASSETS.fetch(req);
  },
};

export class Sala extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.estado = null;
    this.vistos = new Map(); // id -> último contato pelo plano B
    this.removidas = []; // cópia da lista global de perguntas tiradas
    ctx.blockConcurrencyWhile(async () => {
      this.estado = (await ctx.storage.get("estado")) || null;
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- criação ----------
  async criar(codigo) {
    if (this.estado) return false; // código já em uso
    this.estado = {
      codigo,
      criadaEm: Date.now(),
      hostId: null,
      fase: "lobby", // lobby | respondendo | revelado | placar | fim
      jogadores: [], // {id, nome, pontos}
      temas: [...TODOS_TEMAS],
      banco: BANCO_ID,
      ordem: sortearPerguntas(TODOS_TEMAS),
      pos: -1,
      rodada: 0,
      pergunta: null,
      respostas: {},
      sugestoes: {},
      marcas: {},
      ultimaRodada: {},
      vencedores: [],
    };
    await this.salvar();
    return true;
  }

  async existe() {
    return !!this.estado;
  }

  async salvar() {
    const e = this.estado;
    e.ultimaAtividade = Date.now();
    await this.ctx.storage.put("estado", e);
    // um alarme só: o fim do tempo da pergunta ou a limpeza da sala parada
    const quando = e.fase === "respondendo" && e.prazo ? e.prazo : Date.now() + EXPIRA_MS;
    await this.ctx.storage.setAlarm(quando);
  }

  async alarm() {
    const e = this.estado;
    if (e && e.fase === "respondendo" && e.prazo && Date.now() >= e.prazo - 300) {
      // acabou o tempo: quem não respondeu fica sem resposta nesta rodada
      this.revelar();
      await this.salvar();
      this.difundir();
      return;
    }
    if (e && e.ultimaAtividade && Date.now() < e.ultimaAtividade + EXPIRA_MS - 1000) {
      await this.ctx.storage.setAlarm(e.ultimaAtividade + EXPIRA_MS);
      return;
    }
    // sala parada há 48 h: apaga tudo
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, "Sala encerrada"); } catch {}
    }
    await this.ctx.storage.deleteAll();
    this.estado = null;
  }

  // ---------- conexões ----------
  async fetch(req) {
    const par = new WebSocketPair();
    const [cliente, servidor] = Object.values(par);
    this.ctx.acceptWebSocket(servidor);
    servidor.serializeAttachment({ id: null });
    if (!this.estado) {
      servidor.send(JSON.stringify({ tipo: "erro", fatal: true, msg: "Essa sala não existe ou já foi encerrada." }));
      servidor.close(4004, "sala inexistente");
    }
    return new Response(null, { status: 101, webSocket: cliente });
  }

  idsConectados(excluir) {
    const ids = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (a && a.id) ids.add(a.id);
    }
    const limite = Date.now() - 10000;
    for (const [id, t] of this.vistos) if (t > limite) ids.add(id);
    return ids;
  }

  // Quem comanda: o criador, ou o primeiro jogador conectado se o criador saiu.
  hostEfetivo(conectados) {
    const e = this.estado;
    if (e.hostId && conectados.has(e.hostId)) return e.hostId;
    const j = e.jogadores.find((p) => conectados.has(p.id));
    return j ? j.id : e.hostId;
  }

  visao(paraId, conectados, host) {
    const e = this.estado;
    const nome = (id) => (e.jogadores.find((p) => p.id === id) || {}).nome || "?";
    const v = {
      codigo: e.codigo,
      fase: e.fase,
      rodada: e.rodada,
      minJogadores: MIN_JOGADORES,
      pontosParaVencer: PONTOS_PARA_VENCER,
      totalPerguntas: PERGUNTAS.length,
      host,
      eu: paraId,
      jogadores: e.jogadores.map((p) => ({
        id: p.id,
        nome: p.nome,
        pontos: p.pontos,
        conectado: conectados.has(p.id),
        respondeu: p.id in e.respostas,
        marcou: p.id in e.marcas,
        ultima: e.ultimaRodada[p.id] ?? null,
      })),
      pergunta: e.pergunta,
      temas: (e.temas || TODOS_TEMAS).filter((t) => TODOS_TEMAS.includes(t)),
      temasDisponiveis: TEMAS.map((t) => ({
        tema: t.tema,
        qtd: PERGUNTAS.filter((p) => p.tema === t.tema && !this.removidas.includes(p.texto)).length,
      })),
      removidas: this.removidas
        .filter((texto) => PERGUNTAS.some((p) => p.texto === texto))
        .map((texto) => ({ texto, tema: PERGUNTAS.find((p) => p.texto === texto).tema })),
      perguntaRemovida: !!(e.pergunta && this.removidas.includes(e.pergunta.texto)),
      vencedores: e.vencedores.map(nome),
      prazo: e.fase === "respondendo" ? e.prazo || null : null,
      tempoResposta: TEMPO_RESPOSTA_MS,
      agora: Date.now(),
    };
    if (e.fase === "respondendo") {
      v.minhaResposta = e.respostas[paraId] ?? null;
    }
    if (e.fase === "revelado" || e.fase === "placar" || e.fase === "fim") {
      // agrupa respostas iguais
      const grupos = new Map();
      for (const [id, texto] of Object.entries(e.respostas)) {
        const k = normalizar(texto) || "(vazio)";
        if (!grupos.has(k)) grupos.set(k, { texto, nomes: [] });
        grupos.get(k).nomes.push(nome(id));
      }
      v.grupos = [...grupos.values()].sort((a, b) => b.nomes.length - a.nomes.length);
      v.minhaResposta = e.respostas[paraId] ?? null;
      v.minhaSugestao = e.sugestoes[paraId] ?? null;
      v.minhaMarca = e.marcas[paraId] ?? null;
      v.semResposta = (e.participantes || []).filter((id) => !(id in e.respostas) && e.jogadores.some((p) => p.id === id)).map(nome);
    }
    return v;
  }

  difundir(excluir) {
    if (!this.estado) return;
    const conectados = this.idsConectados(excluir);
    const host = this.hostEfetivo(conectados);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excluir) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.id) continue;
      try {
        ws.send(JSON.stringify({ tipo: "estado", estado: this.visao(a.id, conectados, host) }));
      } catch {}
    }
  }

  erro(ws, msg) {
    try { ws.send(JSON.stringify({ tipo: "erro", msg })); } catch {}
  }

  // ---------- lista global de perguntas tiradas ----------
  // Estes três métodos rodam no objeto REGISTRO, que só guarda a lista.
  async listarRemovidas() {
    return (await this.ctx.storage.get("removidas")) || [];
  }
  async removerPergunta(texto) {
    const l = (await this.ctx.storage.get("removidas")) || [];
    if (!l.includes(texto)) l.push(texto);
    await this.ctx.storage.put("removidas", l);
    return l;
  }
  async devolverPergunta(texto) {
    const l = ((await this.ctx.storage.get("removidas")) || []).filter((t) => t !== texto);
    await this.ctx.storage.put("removidas", l);
    return l;
  }
  registro() {
    return this.env.SALAS.get(this.env.SALAS.idFromName(REGISTRO));
  }
  async carregarRemovidas() {
    try { this.removidas = await this.registro().listarRemovidas(); } catch {}
  }

  // ---------- plano B (HTTP) ----------
  falso(id, saida) {
    let anexo = { id };
    return {
      deserializeAttachment: () => anexo,
      serializeAttachment: (a) => { anexo = a; },
      send: (t) => saida.push(t),
      close: () => {},
    };
  }

  async estadoHttp(id) {
    const e = this.estado;
    if (!e) return { erro: "Essa sala não existe ou já foi encerrada.", fatal: true };
    if (!e.jogadores.some((p) => p.id === id)) return { erro: "Entre na sala primeiro.", fora: true };
    const novo = !this.vistos.has(id) || this.vistos.get(id) < Date.now() - 10000;
    this.vistos.set(id, Date.now());
    if (novo) this.difundir();
    const conectados = this.idsConectados();
    return { estado: this.visao(id, conectados, this.hostEfetivo(conectados)) };
  }

  async acaoHttp(id, msg) {
    if (!this.estado) return { erro: "Essa sala não existe ou já foi encerrada.", fatal: true };
    if (!id) return { erro: "Erro ao entrar. Recarregue a página." };
    this.vistos.set(id, Date.now());
    const saida = [];
    await this.webSocketMessage(this.falso(id, saida), JSON.stringify(msg));
    if (msg.tipo === "sair") { this.vistos.delete(id); return { ok: true }; }
    const erros = saida.map((t) => JSON.parse(t)).filter((x) => x.tipo === "erro").map((x) => x.msg);
    if (erros.length) return { erro: erros[0] };
    return this.estadoHttp(id);
  }

  async webSocketMessage(ws, bruto) {
    const e = this.estado;
    if (!e) return this.erro(ws, "Essa sala não existe mais.");
    let m;
    try { m = JSON.parse(bruto); } catch { return; }
    const a = ws.deserializeAttachment() || {};

    if (m.tipo === "entrar") {
      const id = String(m.id || "").slice(0, 40);
      const nomeLimpo = String(m.nome || "").trim().replace(/\s+/g, " ").slice(0, 20);
      if (!id) return this.erro(ws, "Erro ao entrar. Recarregue a página.");
      let j = e.jogadores.find((p) => p.id === id);
      if (!j) {
        if (!nomeLimpo) return this.erro(ws, "Digite seu nome.");
        if (e.jogadores.some((p) => p.nome.toLowerCase() === nomeLimpo.toLowerCase())) {
          return this.erro(ws, "Já tem alguém com esse nome na sala. Use outro.");
        }
        if (e.jogadores.length >= 20) return this.erro(ws, "A sala está cheia (20 pessoas).");
        j = { id, nome: nomeLimpo, pontos: 0 };
        e.jogadores.push(j);
        if (!e.hostId) e.hostId = id;
      }
      // fecha conexões antigas da mesma pessoa
      for (const outro of this.ctx.getWebSockets()) {
        if (outro !== ws && (outro.deserializeAttachment() || {}).id === id) {
          outro.serializeAttachment({ id: null });
          try { outro.close(4000, "Entrou em outro aparelho"); } catch {}
        }
      }
      ws.serializeAttachment({ id });
      await this.carregarRemovidas();
      await this.salvar();
      return this.difundir();
    }

    const eu = a.id;
    if (!eu || !e.jogadores.some((p) => p.id === eu)) return this.erro(ws, "Entre na sala primeiro.");
    const conectados = this.idsConectados();
    const souHost = this.hostEfetivo(conectados) === eu;
    const soHost = () => {
      if (!souHost) { this.erro(ws, "Só quem criou a sala pode fazer isso."); return false; }
      return true;
    };

    switch (m.tipo) {
      case "iniciar": {
        if (!soHost()) return;
        if (e.fase !== "lobby") return;
        if (e.jogadores.length < MIN_JOGADORES) return this.erro(ws, `Precisa de pelo menos ${MIN_JOGADORES} jogadores.`);
        if (e.temas) e.temas = e.temas.filter((t) => TODOS_TEMAS.includes(t));
        if (e.temas && e.temas.length === 0) return this.erro(ws, "Escolha pelo menos um tema.");
        await this.carregarRemovidas();
        e.ordem = sortearPerguntas(e.temas, this.removidas);
        e.banco = BANCO_ID;
        if (!e.ordem.length) return this.erro(ws, "Não sobrou nenhuma pergunta nos temas escolhidos.");
        e.pos = -1;
        this.novaPergunta();
        break;
      }
      case "responder": {
        if (e.fase !== "respondendo") return;
        if (e.prazo && Date.now() > e.prazo + 1500) return this.erro(ws, "O tempo acabou.");
        const t = String(m.texto || "").trim().replace(/\s+/g, " ").slice(0, 60);
        if (!t) return this.erro(ws, "Escreva uma resposta.");
        e.respostas[eu] = t;
        // todos que estão conectados responderam? revela sozinho
        const faltam = e.jogadores.filter((p) => conectados.has(p.id) && !(p.id in e.respostas));
        if (faltam.length === 0) this.revelar();
        break;
      }
      case "temas": {
        if (!soHost()) return;
        if (e.fase !== "lobby") return;
        const lista = Array.isArray(m.temas) ? m.temas.filter((t) => TODOS_TEMAS.includes(t)) : [];
        e.temas = TODOS_TEMAS.filter((t) => lista.includes(t));
        break;
      }
      case "tirarPergunta": {
        // tira de vez (todas as salas); se a rodada ainda está aberta, troca a pergunta
        if (!soHost()) return;
        if (!e.pergunta || !["respondendo", "revelado", "placar", "fim"].includes(e.fase)) return;
        const texto = e.pergunta.texto;
        this.removidas = await this.registro().removerPergunta(texto);
        if (e.banco !== BANCO_ID) { e.ordem = []; e.pos = -1; e.banco = BANCO_ID; }
        e.ordem = (e.ordem || []).filter((i, k) => k <= e.pos || (PERGUNTAS[i] && PERGUNTAS[i].texto !== texto));
        if (e.fase === "respondendo") {
          const restantes = (e.ordem || []).slice(e.pos + 1).length;
          if (restantes === 0) {
            e.ordem = sortearPerguntas(e.temas, this.removidas);
            e.pos = -1;
          }
          if (e.ordem.length) this.novaPergunta(true);
        }
        break;
      }
      case "devolverPergunta": {
        if (!soHost()) return;
        if (e.fase !== "lobby") return;
        const texto = String(m.texto || "");
        if (!PERGUNTAS.some((p) => p.texto === texto)) return;
        this.removidas = await this.registro().devolverPergunta(texto);
        break;
      }
      case "pular": {
        if (!soHost()) return;
        if (e.fase !== "respondendo") return;
        this.novaPergunta(true);
        break;
      }
      case "marcar": {
        if (e.fase !== "revelado") return;
        if (!(eu in e.respostas)) return this.erro(ws, "Você não respondeu nesta rodada.");
        const v = Number(m.valor);
        if (![1, 0, -1].includes(v)) return;
        e.marcas[eu] = v;
        const faltam = Object.keys(e.respostas).filter((id) => conectados.has(id) && !(id in e.marcas));
        if (faltam.length === 0) this.fecharRodada();
        break;
      }
      case "fechar": {
        if (!soHost()) return;
        if (e.fase !== "revelado") return;
        this.fecharRodada();
        break;
      }
      case "proxima": {
        if (!soHost()) return;
        if (e.fase !== "placar") return;
        this.novaPergunta();
        break;
      }
      case "novaPartida": {
        if (!soHost()) return;
        if (e.fase !== "fim") return;
        for (const p of e.jogadores) p.pontos = 0;
        e.rodada = 0;
        e.ultimaRodada = {};
        e.vencedores = [];
        e.fase = "lobby";
        e.respostas = {};
        e.marcas = {};
        e.sugestoes = {};
        e.pergunta = null;
        e.participantes = [];
        break;
      }
      case "remover": {
        if (!soHost()) return;
        const alvo = String(m.id || "");
        if (alvo === eu) return;
        if (conectados.has(alvo)) return this.erro(ws, "Só dá para tirar quem saiu da sala.");
        e.jogadores = e.jogadores.filter((p) => p.id !== alvo);
        delete e.respostas[alvo];
        delete e.marcas[alvo];
        delete e.sugestoes[alvo];
        if (e.hostId === alvo) e.hostId = eu;
        break;
      }
      case "sair": {
        // sai de vez da sala
        e.jogadores = e.jogadores.filter((p) => p.id !== eu);
        delete e.respostas[eu];
        delete e.marcas[eu];
        delete e.sugestoes[eu];
        if (e.hostId === eu) e.hostId = (e.jogadores[0] || {}).id || null;
        ws.serializeAttachment({ id: null });
        await this.salvar();
        this.difundir(ws);
        try { ws.close(1000, "Saiu"); } catch {}
        return;
      }
      default:
        return;
    }
    await this.salvar();
    this.difundir();
  }

  novaPergunta(pulando = false) {
    const e = this.estado;
    if (e.banco !== BANCO_ID) {
      // o banco de perguntas mudou desde que a sala sorteou: sorteia de novo
      e.ordem = sortearPerguntas(e.temas, this.removidas);
      e.pos = -1;
      e.banco = BANCO_ID;
    }
    if (!e.ordem || !e.ordem.length) e.ordem = sortearPerguntas(e.temas, this.removidas);
    e.pos += 1;
    if (e.pos >= e.ordem.length) {
      // acabaram as perguntas dos temas escolhidos: embaralha de novo
      e.ordem = sortearPerguntas(e.temas, this.removidas);
      if (!e.ordem.length) e.ordem = sortearPerguntas(e.temas);
      if (!e.ordem.length) e.ordem = sortearPerguntas(TODOS_TEMAS);
      e.pos = 0;
    }
    e.pergunta = PERGUNTAS[e.ordem[e.pos]];
    if (!pulando) e.rodada += 1;
    e.fase = "respondendo";
    e.prazo = Date.now() + TEMPO_RESPOSTA_MS;
    const on = this.idsConectados();
    e.participantes = e.jogadores.filter((p) => on.has(p.id)).map((p) => p.id);
    e.respostas = {};
    e.marcas = {};
    e.sugestoes = {};
  }

  revelar() {
    const e = this.estado;
    e.sugestoes = sugerirPontos(e.respostas);
    e.marcas = {};
    e.prazo = null;
    e.fase = "revelado";
    // ninguém respondeu: vai direto para o placar
    if (Object.keys(e.respostas).length === 0) this.fecharRodada();
  }

  fecharRodada() {
    const e = this.estado;
    e.ultimaRodada = {};
    const participantes = new Set(e.participantes || []);
    for (const p of e.jogadores) {
      if (!(p.id in e.respostas)) {
        // estava na rodada e não respondeu a tempo: perde 1 ponto
        if (participantes.has(p.id)) { p.pontos -= 1; e.ultimaRodada[p.id] = -1; }
        continue;
      }
      const v = p.id in e.marcas ? e.marcas[p.id] : e.sugestoes[p.id] ?? 0;
      p.pontos += v;
      e.ultimaRodada[p.id] = v;
    }
    const chegaram = e.jogadores.filter((p) => p.pontos >= PONTOS_PARA_VENCER);
    if (chegaram.length) {
      const max = Math.max(...chegaram.map((p) => p.pontos));
      e.vencedores = chegaram.filter((p) => p.pontos === max).map((p) => p.id);
      e.fase = "fim";
    } else {
      e.fase = "placar";
    }
  }

  async webSocketClose(ws) {
    try { ws.close(1000); } catch {}
    this.difundir(ws);
    await this.verificarAvanco(ws);
  }

  async webSocketError(ws) {
    this.difundir(ws);
    await this.verificarAvanco(ws);
  }

  // Se quem faltava saiu, a rodada segue sozinha.
  async verificarAvanco(excluir) {
    const e = this.estado;
    if (!e) return;
    const conectados = this.idsConectados(excluir);
    let mudou = false;
    if (e.fase === "respondendo" && Object.keys(e.respostas).length >= 2) {
      const faltam = e.jogadores.filter((p) => conectados.has(p.id) && !(p.id in e.respostas));
      if (faltam.length === 0) { this.revelar(); mudou = true; }
    } else if (e.fase === "revelado") {
      const faltam = Object.keys(e.respostas).filter((id) => conectados.has(id) && !(id in e.marcas));
      if (faltam.length === 0 && Object.keys(e.marcas).length > 0) { this.fecharRodada(); mudou = true; }
    }
    if (mudou) {
      await this.salvar();
      this.difundir(excluir);
    }
  }
}
