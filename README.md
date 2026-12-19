# Efeito Manada · jogo de perguntas

Jogo para celular: aparece uma pergunta e cada um responde o que acha que a maioria vai responder.

- Mínimo de 3 jogadores para começar, cada um no seu celular, sem cadastro (nome + código da sala de 4 letras).
- Respondeu igual a pelo menos mais uma pessoa: +1. Não respondeu a tempo: −1. Todos os outros responderam a mesma coisa e só você foi diferente: −1. Os outros casos: 0.
- O jogo sugere o ponto de cada um comparando as respostas (sem acento, maiúsculas, artigo ou plural). Cada jogador confirma ou troca, porque respostas parecidas ("refri" e "refrigerante") só as pessoas sabem julgar.
- Cada pergunta tem 30 segundos (`TEMPO_RESPOSTA_MS` em `src/worker.js`). Quando o tempo acaba, as respostas aparecem e quem estava na rodada e não respondeu perde 1 ponto.
- Quando todos respondem, as respostas aparecem sozinhas; quando todos confirmam, a rodada fecha sozinha. Quem criou a sala pode trocar a pergunta e fechar a rodada.
- Ganha quem chegar a 8 pontos primeiro (empate no mesmo número: os dois vencem).

## Como é feito
- `public/`: HTML, CSS e JavaScript puros, sem build.
- `src/worker.js`: Cloudflare Worker. Cada sala é um Durable Object com WebSocket (tempo real). A sala some 48 h depois da última jogada.
- `src/perguntas.js`: banco com 152 perguntas abertas em 13 temas (pelo menos 10 por tema), escolhidas para dividir a turma. Antes de começar, quem criou a sala escolhe os temas da partida. Durante o jogo, quem criou a sala pode tirar uma pergunta ruim de vez (vale para todas as salas; a lista fica no Durable Object `_perguntas_tiradas`) e devolver depois pela tela de espera. Para incluir mais, é só acrescentar linhas.
- Se a rede do celular bloquear WebSocket, o jogo passa sozinho para um plano B: consulta a sala a cada 1,5 s (`/api/sala/CODIGO/estado` e `/acao`).
- Não usa Supabase nem segredos.

## Publicar
Conectar este repositório a um Worker no Cloudflare (Workers & Pages > Create > Import a repository). Cada push na `main` publica (o app do Cloudflare precisa estar autorizado no GitHub para este repositório).

## Testar no computador
`npm install` e `npx wrangler dev`.
