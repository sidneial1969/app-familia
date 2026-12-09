# App Família — regras do projeto

- **Antes de qualquer commit neste clone:** `git config core.hooksPath .githooks`.
  O hook `.githooks/pre-commit` carimba sozinho a versão (`APP_VERSION`), a data/hora (`APP_BUILD`, horário de Cuiabá),
  uma linha em Novidades (`CHANGELOG`) e o cache do `sw.js`. Assim toda atualização aparece no rodapé "atualizado em …".
- Mudança visível para o usuário: aumente a versão à mão e escreva os itens de Novidades (em português) no topo do `CHANGELOG`
  com `d: APP_BUILD`; o hook só carimba a data. Adicione a tradução dos itens novos em `i18n.js`.
- Toda funcionalidade nova entra nos **dois tutoriais**: `tutorial.html` (português) e `tutorial-en.html` (inglês).
- Textos da tela são escritos em português; a tradução para inglês fica em `i18n.js` (chave = texto em português).
- `avisos-worker.js` é o código do Cloudflare Worker `app-familia-avisos` (Telegram e notificações). Depois de mudar,
  publique no Cloudflare (Workers → app-familia-avisos → Edit code → colar → Deploy). Os segredos `SA_JSON` e `TG_TOKEN`
  ficam só no Cloudflare: nunca no repositório.
- Autor exibido em todas as telas: "Desenvolvido por Sidnei de Almeida".
