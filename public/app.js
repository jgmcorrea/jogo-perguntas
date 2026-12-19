(() => {
  const app = document.getElementById("app");
  const infoSala = document.getElementById("info-sala");
  const avisoEl = document.getElementById("aviso");

  // ---------- identidade guardada no celular ----------
  let meuId = localStorage.getItem("pi_id");
  if (!meuId) {
    meuId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    localStorage.setItem("pi_id", meuId);
  }
  let meuNome = localStorage.getItem("pi_nome") || "";
  let salaAtual = null;
  let ws = null;
  let estado = null;
  let tentativas = 0;
  let pingTimer = null;
  let reconTimer = null;
  let rascunho = "";
  let escolha = null; // marcação escolhida antes de confirmar
  let rodadaEscolha = null;
  let saiu = false;
  let modo = "ws"; // "ws" (tempo real) ou "http" (plano B, consulta a cada 1,5 s)
  let pollTimer = null;
  let ultimoJson = "";
  let httpOk = false;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function aviso(msg, ms = 3200) {
    avisoEl.textContent = msg;
    avisoEl.hidden = false;
    clearTimeout(aviso.t);
    aviso.t = setTimeout(() => (avisoEl.hidden = true), ms);
  }

  function enviar(obj) {
    if (modo === "http") {
      postar(obj).then(tratarHttp).catch(() => aviso("Sem conexão. Tente de novo."));
      return;
    }
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
    else aviso("Sem conexão. Tentando reconectar…");
  }

  // ---------- timer ----------
  let difRelogio = 0; // diferença entre o relógio do servidor e o do celular
  let timerId = null;
  function restante() {
    if (!estado || !estado.prazo) return null;
    return Math.max(0, estado.prazo - (Date.now() + difRelogio));
  }
  function atualizarTimer() {
    const el = document.getElementById("timer");
    const ms = restante();
    if (!el || ms === null) return;
    const seg = Math.ceil(ms / 1000);
    el.querySelector(".seg").textContent = seg;
    el.querySelector(".barra-tempo > div").style.width = (ms / estado.tempoResposta) * 100 + "%";
    el.classList.toggle("urgente", seg <= 5);
    if (ms <= 0 && estado.minhaResposta === null && !el.dataset.fim) {
      el.dataset.fim = "1";
      const inp = document.getElementById("resposta");
      const btn = document.getElementById("btn-responder");
      if (inp) inp.disabled = true;
      if (btn) { btn.disabled = true; btn.textContent = "Tempo esgotado"; }
    }
  }
  setInterval(atualizarTimer, 200);

  function receberEstado(novo) {
    if (novo.agora) difRelogio = novo.agora - Date.now();
    delete novo.agora;
    const j = JSON.stringify(novo);
    if (j === ultimoJson && estado) return;
    ultimoJson = j;
    estado = novo;
    render();
  }

  function receberErro(msg, fatal) {
    aviso(msg);
    if (fatal || !estado) {
      if (fatal) { localStorage.removeItem("pi_sala"); salaAtual = null; saiu = true; }
      pararPolling();
      estado = null;
      ultimoJson = "";
      renderInicio(fatal ? "" : codigoDigitado);
    }
  }

  // ---------- plano B: sem WebSocket ----------
  function postar(msg) {
    return fetch(`/api/sala/${salaAtual}/acao`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: meuId, msg }),
    }).then((r) => r.json());
  }
  function tratarHttp(r) {
    httpOk = true;
    if (r.estado) receberEstado(r.estado);
    else if (r.fora && estado) { estado = null; ultimoJson = ""; pararPolling(); localStorage.removeItem("pi_sala"); salaAtual = null; saiu = true; renderInicio(); }
    else if (r.erro) receberErro(r.erro, r.fatal);
    renderInfo();
  }
  function pararPolling() { clearInterval(pollTimer); pollTimer = null; }
  async function iniciarPolling() {
    pararPolling();
    try { tratarHttp(await postar({ tipo: "entrar", id: meuId, nome: meuNome })); }
    catch { httpOk = false; renderInfo(); }
    if (saiu || !salaAtual) return;
    pollTimer = setInterval(async () => {
      if (!salaAtual || saiu) return pararPolling();
      try {
        tratarHttp(await fetch(`/api/sala/${salaAtual}/estado?id=${encodeURIComponent(meuId)}`).then((r) => r.json()));
      } catch { httpOk = false; renderInfo(); }
    }, 1500);
  }
  function trocarParaHttp() {
    if (modo === "http") return;
    modo = "http";
    if (ws) { try { ws.onclose = null; ws.close(); } catch {} ws = null; }
    clearInterval(pingTimer);
    iniciarPolling();
  }

  // ---------- conexão ----------
  function conectar(codigo) {
    salaAtual = codigo;
    saiu = false;
    localStorage.setItem("pi_sala", codigo);
    history.replaceState(null, "", "/?sala=" + codigo);
    if (modo === "http") { iniciarPolling(); return; }
    if (ws) { try { ws.onclose = null; ws.close(); } catch {} }
    let abriu = false;
    const limite = setTimeout(() => { if (!abriu) trocarParaHttp(); }, 5000);
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/sala/${codigo}/ws`);
    ws.onopen = () => {
      abriu = true;
      clearTimeout(limite);
      tentativas = 0;
      ws.send(JSON.stringify({ tipo: "entrar", id: meuId, nome: meuNome }));
      clearInterval(pingTimer);
      pingTimer = setInterval(() => ws && ws.readyState === 1 && ws.send("ping"), 25000);
      renderInfo();
    };
    ws.onmessage = (ev) => {
      if (ev.data === "pong") return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.tipo === "estado") receberEstado(m.estado);
      else if (m.tipo === "erro") receberErro(m.msg, m.fatal);
    };
    ws.onclose = (ev) => {
      clearInterval(pingTimer);
      if (!abriu && ev.code !== 4004) { clearTimeout(limite); trocarParaHttp(); return; }
      renderInfo();
      if (saiu || ev.code === 4004 || ev.code === 4000) {
        if (ev.code === 4000) aviso("Você entrou na sala em outra aba ou aparelho.");
        return;
      }
      if (!salaAtual) return;
      tentativas++;
      clearTimeout(reconTimer);
      reconTimer = setTimeout(() => conectar(salaAtual), Math.min(1000 * tentativas, 5000));
    };
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && salaAtual && !saiu && modo === "ws" && (!ws || ws.readyState > 1)) {
      tentativas = 0;
      conectar(salaAtual);
    }
  });

  function renderInfo() {
    if (!salaAtual || !estado) { infoSala.innerHTML = ""; return; }
    const on = modo === "http" ? httpOk : ws && ws.readyState === 1;
    infoSala.innerHTML = `Sala <b>${esc(salaAtual)}</b><br><span class="status-con">${on ? "● conectado" : "○ reconectando…"}</span>`;
  }

  // ---------- tela inicial ----------
  let codigoDigitado = "";
  function renderInicio(codigoPre = "") {
    estado = null;
    ultimoJson = "";
    pararPolling();
    renderInfo();
    app.innerHTML = `
      <div class="cartao">
        <h1>Pense como a maioria</h1>
        <p class="suave">Uma pergunta aparece e cada um responde no celular o que acha que a maioria vai responder.</p>
        <label for="nome">Seu nome</label>
        <input id="nome" type="text" maxlength="20" autocomplete="nickname" placeholder="Como quer aparecer" value="${esc(meuNome)}">
      </div>
      <div class="cartao">
        <h2>Entrar numa sala</h2>
        <input id="codigo" class="codigo" type="text" maxlength="4" autocomplete="off" autocapitalize="characters" placeholder="ABCD" value="${esc(codigoPre)}">
        <button id="btn-entrar">Entrar</button>
        <div class="ou">ou</div>
        <button id="btn-criar" class="sec">Criar uma sala nova</button>
      </div>
      <div class="cartao">
        <h2>Como funciona</h2>
        <ul class="regras suave">
          <li>Precisa de pelo menos 3 pessoas, cada uma no seu celular.</li>
          <li>Cada pergunta tem 30 segundos. Quem não responder a tempo perde 1 ponto.</li>
          <li>Respondeu igual a pelo menos mais uma pessoa: ganha 1 ponto.</li>
          <li>Se todos os outros responderam a mesma coisa e só você foi diferente: perde 1 ponto.</li>
          <li>Depois de ver as respostas, cada um marca o próprio ponto (o jogo já sugere).</li>
          <li>Ganha quem chegar a 8 pontos primeiro.</li>
        </ul>
      </div>`;
    const nomeEl = document.getElementById("nome");
    const codEl = document.getElementById("codigo");
    codEl.addEventListener("input", () => { codEl.value = codEl.value.toUpperCase().replace(/[^A-Z]/g, ""); });
    const pegarNome = () => {
      const n = nomeEl.value.trim().replace(/\s+/g, " ");
      if (!n) { aviso("Digite seu nome."); nomeEl.focus(); return null; }
      meuNome = n;
      localStorage.setItem("pi_nome", n);
      return n;
    };
    document.getElementById("btn-entrar").onclick = async () => {
      if (!pegarNome()) return;
      const c = codEl.value.trim().toUpperCase();
      if (c.length !== 4) { aviso("O código da sala tem 4 letras."); codEl.focus(); return; }
      try {
        const r = await fetch(`/api/sala/${c}/existe`).then((r) => r.json());
        if (!r.existe) { aviso("Não achei essa sala. Confira o código."); return; }
      } catch { aviso("Sem internet. Tente de novo."); return; }
      codigoDigitado = c;
      carregando();
      conectar(c);
    };
    document.getElementById("btn-criar").onclick = async (ev) => {
      if (!pegarNome()) return;
      ev.target.disabled = true;
      try {
        const r = await fetch("/api/criar", { method: "POST" }).then((r) => r.json());
        if (!r.codigo) throw new Error(r.erro);
        carregando();
        conectar(r.codigo);
      } catch (e) {
        aviso((e && e.message) || "Não consegui criar a sala.");
        ev.target.disabled = false;
      }
    };
  }

  function carregando() {
    app.innerHTML = `<div class="cartao"><p class="suave">Entrando na sala…</p></div>`;
  }

  // ---------- jogo ----------
  const eu = () => estado.jogadores.find((j) => j.id === meuId);
  const souHost = () => estado.host === meuId;

  function placarHtml(titulo = "Placar", mostrarDelta = false) {
    const js = [...estado.jogadores].sort((a, b) => b.pontos - a.pontos || a.nome.localeCompare(b.nome));
    const alvo = estado.pontosParaVencer;
    return `
      <div class="cartao">
        <h2>${titulo}</h2>
        <ul class="lista placar">
          ${js.map((j) => {
            let d = "";
            if (mostrarDelta && j.ultima !== null) {
              const cls = j.ultima > 0 ? "mais" : j.ultima < 0 ? "menos" : "zero";
              d = `<span class="delta ${cls}">${j.ultima > 0 ? "+1" : j.ultima < 0 ? "−1" : "0"}</span>`;
            }
            const pct = Math.max(0, Math.min(100, (j.pontos / alvo) * 100));
            return `<li>
              <div style="flex:1">
                <span class="nome">${esc(j.nome)}${j.id === meuId ? " (você)" : ""}</span>${d}
                ${j.conectado ? "" : ' <span class="tag off">saiu</span>'}
                <div class="barra"><div style="width:${pct}%"></div></div>
              </div>
              <span class="pts">${j.pontos}</span>
            </li>`;
          }).join("")}
        </ul>
        <p class="suave" style="margin:10px 0 0">Ganha quem chegar a ${alvo} pontos.</p>
      </div>`;
  }

  function perguntaHtml() {
    const p = estado.pergunta;
    return `<div class="pergunta">
      <div class="tema">${esc(p.tema)}</div>
      <div class="texto">${esc(p.texto)}</div>
      <div class="rodada">Rodada ${estado.rodada}</div>
    </div>`;
  }

  function render() {
    renderInfo();
    if (!estado) return;
    if (!eu()) { localStorage.removeItem("pi_sala"); salaAtual = null; saiu = true; try { ws.close(); } catch {} renderInicio(); return; }
    const f = estado.fase;
    const ativo = document.activeElement && document.activeElement.id;
    if (f === "lobby") renderLobby();
    else if (f === "respondendo") renderRespondendo();
    else if (f === "revelado") renderRevelado();
    else if (f === "placar") renderPlacar();
    else if (f === "fim") renderFim();
    const bt = document.getElementById("btn-tirar");
    if (bt) bt.onclick = () => {
      if (!window.confirm(`Tirar "${estado.pergunta.texto}" do jogo? Ela não volta em nenhuma partida. Dá para devolver depois na tela de espera da sala.`)) return;
      enviar({ tipo: "tirarPergunta" });
    };
    app.insertAdjacentHTML("beforeend", `<button id="btn-sair" class="link">Sair da sala</button>`);
    document.getElementById("btn-sair").onclick = () => {
      if (!confirmarSaida()) return;
      enviar({ tipo: "sair" });
      saiu = true;
      pararPolling();
      ultimoJson = "";
      localStorage.removeItem("pi_sala");
      salaAtual = null;
      setTimeout(() => { try { ws.close(); } catch {} }, 300);
      history.replaceState(null, "", "/");
      renderInicio();
    };
    if (ativo === "resposta") {
      const r = document.getElementById("resposta");
      if (r) { r.focus(); r.setSelectionRange(r.value.length, r.value.length); }
    }
  }

  function confirmarSaida() {
    return window.confirm("Sair da sala? Seus pontos desta partida serão apagados.");
  }

  function renderLobby() {
    const n = estado.jogadores.length;
    const falta = Math.max(0, estado.minJogadores - n);
    const link = `${location.origin}/?sala=${estado.codigo}`;
    app.innerHTML = `
      <div class="cartao" style="text-align:center">
        <p class="suave">Código da sala</p>
        <div class="codigo-grande">${esc(estado.codigo)}</div>
        <p class="suave">Os outros abrem este site no celular e digitam o código.</p>
        <button id="btn-compartilhar" class="sec">Compartilhar o link da sala</button>
      </div>
      <div class="cartao">
        <h2>Jogadores (${n})</h2>
        <ul class="lista">
          ${estado.jogadores.map((j) => `<li>
            <span class="nome">${esc(j.nome)}${j.id === meuId ? " (você)" : ""}</span>
            <span>
              ${j.id === estado.host ? '<span class="tag">comanda</span>' : ""}
              ${j.conectado ? "" : '<span class="tag off">saiu</span>'}
              ${souHost() && !j.conectado && j.id !== meuId ? `<button class="sec pequeno" data-remover="${esc(j.id)}">Tirar</button>` : ""}
            </span>
          </li>`).join("")}
        </ul>
      </div>
      ${temasHtml()}
      ${removidasHtml()}
      <div class="cartao">
        ${souHost()
          ? `<button id="btn-iniciar" ${falta || !estado.temas.length ? "disabled" : ""}>Começar o jogo</button>
             ${!estado.temas.length ? `<p class="suave" style="margin-top:8px">Escolha pelo menos um tema.</p>` : ""}
             ${falta ? `<p class="suave" style="margin-top:8px">Falta${falta > 1 ? "m" : ""} ${falta} pessoa${falta > 1 ? "s" : ""} para começar.</p>` : ""}`
          : `<p class="suave">Esperando quem comanda a sala começar o jogo.${falta ? ` Faltam pelo menos ${falta} pessoa${falta > 1 ? "s" : ""}.` : ""}</p>`}
      </div>`;
    document.getElementById("btn-compartilhar").onclick = async () => {
      const texto = `Bora jogar Efeito Manada! Sala ${estado.codigo}`;
      try {
        if (navigator.share) await navigator.share({ title: "Efeito Manada", text: texto, url: link });
        else { await navigator.clipboard.writeText(link); aviso("Link copiado."); }
      } catch {}
    };
    ligarTemas();
    app.querySelectorAll("[data-devolver]").forEach((b) => {
      b.onclick = () => enviar({ tipo: "devolverPergunta", texto: estado.removidas[Number(b.dataset.devolver)].texto });
    });
    const bi = document.getElementById("btn-iniciar");
    if (bi) bi.onclick = () => enviar({ tipo: "iniciar" });
    ligarRemover();
  }

  function tirarHtml(lado = false) {
    if (!souHost() || !estado.pergunta) return "";
    if (lado) return `<button id="btn-tirar" class="sec perigo">Tirar do jogo</button>`;
    if (estado.perguntaRemovida) return `<p class="suave" style="margin-top:10px">Esta pergunta foi tirada do jogo e não volta mais.</p>`;
    return `<button id="btn-tirar" class="link perigo">Tirar esta pergunta do jogo</button>`;
  }

  function removidasHtml() {
    const r = estado.removidas || [];
    if (!souHost() || !r.length) return "";
    return `<div class="cartao">
      <details>
        <summary><b>Perguntas tiradas do jogo (${r.length})</b></summary>
        <ul class="lista">
          ${r.map((q, i) => `<li><span><span class="suave">${esc(q.tema)}</span><br>${esc(q.texto)}</span>
            <button class="sec pequeno" data-devolver="${i}">Devolver</button></li>`).join("")}
        </ul>
      </details>
    </div>`;
  }

  function temasHtml() {
    const disp = estado.temasDisponiveis || [];
    const sel = new Set(estado.temas || []);
    if (!souHost()) {
      return `<div class="cartao"><h2>Temas da partida</h2>
        <p class="suave">${sel.size === disp.length ? "Todos os temas" : sel.size ? [...sel].map(esc).join(", ") : "Nenhum tema escolhido ainda"}</p></div>`;
    }
    const total = disp.filter((t) => sel.has(t.tema)).reduce((a, t) => a + t.qtd, 0);
    return `<div class="cartao">
      <h2>Quais temas vão ter?</h2>
      <div class="temas">
        ${disp.map((t) => `<label class="tema-op ${sel.has(t.tema) ? "on" : ""}">
          <input type="checkbox" data-tema="${esc(t.tema)}" ${sel.has(t.tema) ? "checked" : ""}>
          <span>${esc(t.tema)}</span><span class="qtd">${t.qtd}</span>
        </label>`).join("")}
      </div>
      <div class="linha">
        <button id="btn-todos" class="sec pequeno">Marcar todos</button>
        <button id="btn-nenhum" class="sec pequeno">Desmarcar todos</button>
      </div>
      <p class="suave" style="margin-top:10px">${total} pergunta${total === 1 ? "" : "s"} nos temas escolhidos.</p>
    </div>`;
  }

  function ligarTemas() {
    const caixas = [...app.querySelectorAll("[data-tema]")];
    const mandar = (lista) => enviar({ tipo: "temas", temas: lista });
    caixas.forEach((c) => {
      c.onchange = () => mandar(caixas.filter((x) => x.checked).map((x) => x.dataset.tema));
    });
    const bt = document.getElementById("btn-todos");
    if (bt) bt.onclick = () => mandar(caixas.map((x) => x.dataset.tema));
    const bn = document.getElementById("btn-nenhum");
    if (bn) bn.onclick = () => mandar([]);
  }

  function ligarRemover() {
    app.querySelectorAll("[data-remover]").forEach((b) => {
      b.onclick = () => enviar({ tipo: "remover", id: b.dataset.remover });
    });
  }

  function renderRespondendo() {
    const minha = estado.minhaResposta;
    const resp = estado.jogadores.filter((j) => j.respondeu).length;
    const total = estado.jogadores.filter((j) => j.conectado || j.respondeu).length;
    if (rodadaEscolha !== estado.rodada + ":" + estado.pergunta.texto) {
      rodadaEscolha = estado.rodada + ":" + estado.pergunta.texto;
      rascunho = "";
      escolha = null;
    }
    app.innerHTML = `
      ${perguntaHtml()}
      <div id="timer" class="timer">
        <div class="linha-tempo"><span>⏱</span> <span class="seg">${Math.ceil((restante() ?? 0) / 1000)}</span> s</div>
        <div class="barra-tempo"><div></div></div>
      </div>
      <div class="cartao">
        ${minha === null
          ? `<label for="resposta">O que a maioria vai responder?</label>
             <input id="resposta" type="text" maxlength="60" autocomplete="off" enterkeyhint="send" placeholder="Sua resposta" value="${esc(rascunho)}">
             <button id="btn-responder">Enviar resposta</button>`
          : `<p class="suave">Sua resposta</p>
             <p style="font-size:22px;font-weight:800">${esc(minha)}</p>
             <button id="btn-alterar" class="sec">Mudar a resposta</button>`}
      </div>
      <div class="cartao">
        <h2>Responderam: ${resp} de ${total}</h2>
        <ul class="lista">
          ${estado.jogadores.filter((j) => j.conectado || j.respondeu).map((j) => `<li>
            <span class="nome">${esc(j.nome)}</span>
            ${j.respondeu ? '<span class="tag ok">respondeu</span>' : '<span class="tag off">pensando…</span>'}
          </li>`).join("")}
        </ul>
        ${souHost() ? `<div class="host-tools">
          <div class="linha">
            <button id="btn-pular" class="sec">Pular pergunta</button>
            ${tirarHtml(true)}
          </div>
          <p class="suave" style="margin-top:8px">As respostas aparecem sozinhas quando todos responderem ou quando o tempo acabar.</p>
        </div>` : ""}
      </div>
      ${placarHtml()}`;
    const inp = document.getElementById("resposta");
    if (inp) {
      inp.addEventListener("input", () => (rascunho = inp.value));
      const mandar = () => {
        const t = inp.value.trim();
        if (!t) { aviso("Escreva uma resposta."); return; }
        rascunho = t;
        enviar({ tipo: "responder", texto: t });
      };
      document.getElementById("btn-responder").onclick = mandar;
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") mandar(); });
    }
    const ba = document.getElementById("btn-alterar");
    if (ba) ba.onclick = () => {
      rascunho = minha;
      estado.minhaResposta = null;
      render();
      const r = document.getElementById("resposta");
      if (r) r.focus();
    };
    const bp = document.getElementById("btn-pular");
    if (bp) bp.onclick = () => enviar({ tipo: "pular" });
  }

  function renderRevelado() {
    const respondi = estado.minhaResposta !== null && estado.minhaResposta !== undefined;
    const sug = estado.minhaSugestao;
    const marca = estado.minhaMarca;
    const chave = "r" + estado.rodada + ":" + estado.pergunta.texto;
    if (rodadaEscolha !== chave) { rodadaEscolha = chave; escolha = null; }
    const atual = marca !== null && marca !== undefined ? marca : escolha !== null ? escolha : sug;
    const respondentes = estado.jogadores.filter((j) => j.respondeu);
    const marcaram = respondentes.filter((j) => j.marcou).length;
    const opc = (v, cls, num, desc) => `
      <button class="opcao ${cls} ${atual === v ? "escolhida" : ""}" data-v="${v}">
        <span class="num">${num}</span>
        <span><span class="desc">${desc}</span>${sug === v ? '<span class="sug">o jogo sugere</span>' : ""}</span>
      </button>`;
    app.innerHTML = `
      ${perguntaHtml()}
      <div class="cartao">
        <h2>Respostas</h2>
        ${estado.grupos.map((g) => `<div class="grupo ${g.nomes.length > 1 ? "multi" : ""}">
          <div class="resp">${esc(g.texto)}</div>
          <div class="quem">${g.nomes.map(esc).join(", ")}</div>
        </div>`).join("")}
        ${estado.semResposta && estado.semResposta.length ? `<div class="grupo sem"><div class="resp">Não responderam (−1)</div><div class="quem">${estado.semResposta.map(esc).join(", ")}</div></div>` : ""}
        <p class="suave">O jogo junta respostas escritas do mesmo jeito. Se duas forem parecidas (como "refri" e "refrigerante"), quem respondeu marca o ponto.</p>
      </div>
      ${respondi ? `<div class="cartao">
        <h2>Seu ponto nesta rodada</h2>
        <p class="suave">Você respondeu <b>${esc(estado.minhaResposta)}</b>.</p>
        <div class="opcoes">
          ${opc(1, "mais", "+1", "Respondi igual a outra pessoa")}
          ${opc(0, "zero", "0", "Ninguém respondeu igual a mim")}
          ${opc(-1, "menos", "−1", "Todos os outros responderam igual e só eu fui diferente")}
        </div>
        <button id="btn-confirmar">${marca !== null && marca !== undefined ? "Marcação confirmada ✓" : "Confirmar"}</button>
      </div>` : `<div class="cartao"><p class="suave">${(estado.semResposta || []).includes((eu() || {}).nome) ? "Você não respondeu a tempo e perde 1 ponto nesta rodada." : "Você não participou desta rodada. Espere a próxima pergunta."}</p></div>`}
      <div class="cartao">
        <h2>Confirmaram: ${marcaram} de ${respondentes.length}</h2>
        <ul class="lista">
          ${respondentes.map((j) => `<li><span class="nome">${esc(j.nome)}</span>${j.marcou ? '<span class="tag ok">confirmou</span>' : '<span class="tag off">escolhendo…</span>'}</li>`).join("")}
        </ul>
        ${tirarHtml()}
        ${souHost() ? `<button id="btn-fechar" class="sec">Fechar a rodada agora</button>
          <p class="suave" style="margin-top:8px">Quem não confirmar fica com o ponto que o jogo sugeriu.</p>` : ""}
      </div>`;
    app.querySelectorAll(".opcao").forEach((b) => {
      b.onclick = () => {
        escolha = Number(b.dataset.v);
        if (marca !== null && marca !== undefined) enviar({ tipo: "marcar", valor: escolha });
        else render();
      };
    });
    const bc = document.getElementById("btn-confirmar");
    if (bc) bc.onclick = () => enviar({ tipo: "marcar", valor: atual });
    const bf = document.getElementById("btn-fechar");
    if (bf) bf.onclick = () => enviar({ tipo: "fechar" });
  }

  function renderPlacar() {
    app.innerHTML = `
      ${perguntaHtml()}
      <div class="cartao">
        <h2>Respostas</h2>
        ${estado.grupos.map((g) => `<div class="grupo ${g.nomes.length > 1 ? "multi" : ""}">
          <div class="resp">${esc(g.texto)}</div>
          <div class="quem">${g.nomes.map(esc).join(", ")}</div>
        </div>`).join("")}
        ${estado.semResposta && estado.semResposta.length ? `<div class="grupo sem"><div class="resp">Não responderam (−1)</div><div class="quem">${estado.semResposta.map(esc).join(", ")}</div></div>` : ""}
      </div>
      ${placarHtml("Placar da rodada " + estado.rodada, true)}
      <div class="cartao">
        ${souHost() ? `<button id="btn-proxima">Próxima pergunta</button>` : `<p class="suave">Esperando quem comanda a sala chamar a próxima pergunta.</p>`}
        ${tirarHtml()}
      </div>`;
    const b = document.getElementById("btn-proxima");
    if (b) b.onclick = () => enviar({ tipo: "proxima" });
  }

  function renderFim() {
    const v = estado.vencedores;
    app.innerHTML = `
      <div class="cartao">
        <div class="trofeu">🏆</div>
        <div class="vencedor">${v.map(esc).join(" e ")}</div>
        <p class="suave" style="text-align:center">${v.length > 1 ? "empataram e venceram" : "venceu"} a partida em ${estado.rodada} rodadas!</p>
      </div>
      ${placarHtml("Placar final", true)}
      <div class="cartao">
        ${souHost() ? `<button id="btn-nova">Jogar de novo com a mesma turma</button>` : `<p class="suave">Quem comanda a sala pode começar uma nova partida.</p>`}
        ${tirarHtml()}
      </div>`;
    const b = document.getElementById("btn-nova");
    if (b) b.onclick = () => enviar({ tipo: "novaPartida" });
  }

  // ---------- início ----------
  const params = new URLSearchParams(location.search);
  const codUrl = (params.get("sala") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  const salva = localStorage.getItem("pi_sala");
  if (codUrl && codUrl === salva && meuNome) {
    carregando();
    conectar(codUrl);
  } else if (!codUrl && salva && meuNome) {
    carregando();
    conectar(salva);
  } else {
    renderInicio(codUrl);
  }
})();
