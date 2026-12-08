# Restauração contratual e suporte — revisão de 08/12/2026

Issues: #114 e #115. Branch: fix/issue-114-restauracao-suporte. Base: main 31d71e989b07842925027595cafa07fc5e762bb2. Entrega somente Draft, sem merge/deploy.

## Causa e correção

END desativava o vínculo e arquivava a conta; restore reativava somente a conta. A fila procura vínculos ativos com vencimento confirmado, então o contrato encerrado desaparecia.

GET /funcionarios/:id/restauracao fornece contexto sem cache: versão, necessidade de revisão e vínculo/decisão/data exatos. POST /funcionarios/:id/restaurar exige esse contexto quando archiveReason=CONTRACT_NOT_RENEWED. Dentro da transação, bloqueia a linha de Employee e revalida versão, última decisão do vínculo, estado e vencimento. Não identifica contratos por título nem escolhe arbitrariamente um entre vários.

O vínculo relacionado volta ativo apenas administrativamente: contractReviewPending=true, endedAt=null, vencimento original intacto. Não fica elegível enquanto em revisão, mesmo se o vencimento original ainda estiver nos próximos três dias. Vencido continua EXPIRED; prazo ainda futuro em revisão fica REVIEW_REQUIRED. Conta ACTIVE, situação contratual e elegibilidade são conceitos distintos. Nenhuma decisão anterior é apagada. Auditorias CONTRACT_REVIEW_REOPENED e EMPLOYEE_RESTORED registram contexto, autor e motivo.

Restauração manual não modifica vínculos. Vínculos de outros contratos ficam intactos. Contexto ausente/alterado impede restauração e pede revisão do histórico. Concorrência usa o bloqueio existente e expectedVersion, sem duplicar auditorias.

A fila volta a contabilizar contratos reabertos. Renovação explícita conserva a regra de acrescentar exatamente um ano e a proteção contra nova data ainda passada. Para casos muito antigos, editar o vínculo com data válida e motivo (ou criar outro vínculo) é o caminho administrativo; a edição explícita válida remove a revisão e registra a mudança em auditoria. Encerrar novamente conserva ambas as decisões. QR usa a elegibilidade existente e continua inválido sem vínculo regularizado/fotografia aprovada.

## Suporte

Somente listagem administrativa: createdAt DESC, id DESC. Cursor mantém a âncora de data/id e busca registros estritamente anteriores ao par, com todos os filtros no banco. Novo chamado acima da âncora aparece no próximo refresh, sem deslocar/duplicar a página seguinte. Cursor removido/inacessível exige atualização. Não é um snapshot histórico: alterações de filtros ou dos próprios chamados requerem atualizar a lista. A listagem dos titulares conserva createdAt DESC/id ASC; mensagens, auditorias, estados e permissões permanecem nas regras anteriores.

## Migração

20261208040000_contract_review_pending adiciona Boolean NOT NULL DEFAULT false, sem alterar vencimentos nem atualizar dados reais. Não foi executada em produção. Todas as migrations SQL foram aplicadas a banco novo descartável em 127.0.0.1:55449/disposable_employee_restore, seguido dos testes HTTP reais. O Prisma migrate deploy sofreu timeout de conexão neste PostgreSQL nativo Windows; a aplicação SQL isolada foi o fallback documentado. Avaliar a migration no pipeline habitual antes de integrar.

## Validação

- Build TypeScript de produção: aprovado.
- Suíte existente: 56 suites / 461 testes aprovados.
- Novos unitários: 16 aprovados, incluindo -1/-3/-180/-800/0/+3 dias, revisão sem elegibilidade, decisão posterior, vínculo incompatível, restauração manual/repetida e outro vínculo vigente.
- HTTP + PostgreSQL isolado: 13 aprovados; autorização, versão obsoleta, concorrência entre duas Secretarias, histórico, QR inválido, renovação/regularização/nova não renovação, indeterminado, validade pendente, múltiplos vínculos e suporte em todos os status com filtros/empates/páginas/novos chamados.
- Lint dos arquivos alterados: aprovado.
- TypeScript global incluindo testes: 21 diagnósticos preexistentes, em testes de attendance/certificate/public-events/support não modificados; nenhum nas alterações novas. Não confundir com o build de produção, aprovado.

## Validação local no VS Code

Abra esta pasta na branch indicada, instale dependências com npm ci e configure somente PostgreSQL local descartável. Gere um JWT_SECRET efêmero (não versionar). Use NODE_ENV=test e DIRECT_URL, DATABASE_URL, EMPLOYEE_TEST_DATABASE_URL apontando ao mesmo banco local disposable_employee_*. Execute npx prisma generate, npx prisma migrate deploy e npm run build. Execute npx jest --runInBand --testPathIgnorePatterns=integration e npx jest --runInBand employee-restoration.integration.spec.ts. Não use URL/credenciais de produção.

Para Playwright integrado com Secretaria, execute scripts/serve-restoration-fixtures.ts com ts-node/register e tsconfig-paths/register, FIXTURE_STATE_FILE fora do repositório; o helper recusa banco externo. O servidor escuta 127.0.0.1:3099 e não envia e-mail nem fotos. O script do frontend consome esse arquivo. Finalize servidor/banco depois dos testes.

Playwright da Secretaria: aprovado em 320/390/768/1440 com esta API e PostgreSQL reais locais: cancelar, confirmar restauração, badge expirado, fila/contador atualizados sem refresh manual e renovação explícita.

## Dependências

Integrar futuramente backend/migration primeiro; depois Secretaria (novo preview obrigatório nas restaurações por não renovação). Portal usa o contrato de elegibilidade preservado e reconhece REVIEW_REQUIRED. Alunos são somente referência visual, sem PR. Issues permanecem abertas para validação do solicitante.
