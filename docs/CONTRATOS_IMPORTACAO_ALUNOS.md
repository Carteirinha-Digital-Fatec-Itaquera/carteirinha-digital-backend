# Contratos funcionais e importação segura de alunos

Entrega para revisão, sem merge, deploy, migração ou escrita em produção. Base backend: d010d0130b7d02dad1b4d7e2a111652af0cd5cf0. Issues #110, #111 e #112. Dependência da Secretaria #96. O PR #101 de CORS permanece independente.

## Matrícula funcional

O modelo oficial passa a aceitar de 1 a 40 dígitos, em vez de exatamente cinco. O contrato manual já aceita identificadores textuais de até 40 caracteres e não foi reduzido. Primeiro acesso, pesquisa, atualização e unicidade usam a mesma string; não há geração ou preenchimento automático de matrícula. Exemplos testados: 123, 1234, 12345, 123456 e 0012345.

Texto do Excel/CSV mantém zeros à esquerda. Uma máscara numérica composta exclusivamente de zeros, até 40 posições, permite recuperar a representação efetivamente salva. Célula numérica sem máscara é ambígua: pode já ter perdido zeros no Excel. A linha fica inválida com instrução para confirmar o identificador e salvar como texto; não completamos zeros. Números fracionários, negativos ou sem precisão segura também são recusados. As mesmas proteções de representação são aplicadas à coluna de matrícula do XLSX anterior. Fórmulas, macros, limites e detecção de duplicidades existentes são preservados.

## Regras encontradas e decisões de contrato

Employee mantém a conta; EmployeeAssignment mantém cada vínculo. active/archivedAt/startsOn/validUntil/validityPending determinam elegibilidade em America/Sao_Paulo. A data de banco é civil (DATE), não um instante local. A credencial usa os vínculos efetivamente vigentes e exige fotografia aprovada. Um vínculo expirado não torna válido um vínculo inexistente e não bloqueia os demais vínculos vigentes. Contas bloqueadas/arquivadas continuam inelegíveis.

A referência da renovação é validUntil já cadastrado, nunca admissão ou data do clique. Não há cálculo automático de vencimento a partir da admissão nesta entrega. Adiciona-se um ano-calendário; 29/02 se torna 28/02 no ano seguinte. Comparações usam dias civis de São Paulo e não intervalos de 24 horas de um relógio local. Se um ano adicional ainda terminar no passado, a renovação é bloqueada: um novo vínculo ou outra regularização exige edição administrativa própria. Nenhuma conta é restaurada por renovação.

Contratos com contractType DETERMINADO e vencimento confirmado entram no fluxo. Vínculos legados com contractType nulo e validUntil confirmado também são tratados como vínculos datados, sem regravar seu tipo. INDETERMINADO, validade pendente de prorrogação, encerrados, arquivados e datas ausentes não entram na renovação anual. Não inventamos data para pendentes.

## Endpoints e concorrência

GET /funcionarios/contratos/atencao retorna checkedOn, totalEmployees, expiredEmployees, dueSoonEmployees e os vínculos ordenados por vencimento. São consultados todos os candidatos no banco, independentemente da página da tabela. O total conta funcionários únicos; os grupos do resumo priorizam expirados, evitando somar a mesma pessoa nas duas categorias. O detalhe mantém todos os vínculos em atenção. Vencimento hoje e até três dias corridos à frente gera alerta; expirados sem decisão continuam na fila. A conta inteira não é arquivada pelo relógio.

POST /funcionarios/:id/funcoes/:assignmentId/decisao recebe requestId UUID, expectedVersion do funcionário, expectedValidUntil, action RENEW ou END e reason (3–500 caracteres). AuthGuard e SecretaryActiveGuard exigem sessão válida de Secretaria com senha no prazo. A transação bloqueia Employee FOR UPDATE, verifica titularidade do vínculo, data, janela e versão e altera somente o vínculo selecionado. EmployeeContractDecision armazena hash e resultado da operação por funcionário/requestId. Repetição idêntica pelo mesmo responsável retorna o resultado, sem renovar duas vezes; dados/chave conflitantes geram 409. EmployeeAudit registra responsável, data, motivo, antes/depois, vínculo e decisão.

RENEW incrementa validUntil pelo ano-calendário e a versão global, preservando foto, matrícula, QR e dados pessoais. END encerra o vínculo (active=false e endedAt) e remove sua pendência. Apenas se não houver outros vínculos administrativamente abertos a conta é arquivada com archiveReason CONTRACT_NOT_RENEWED, authVersion incrementado, tokens de acesso consumidos e sessões offline revogadas. Outros vínculos, inclusive futuros ou com validade pendente, impedem arquivamento automático; vínculos expirados ainda sem decisão também são preservados. Isso não os transforma em elegíveis. Restaurar a conta permanece uma operação separada e não reabre o vínculo encerrado.

A listagem preserva situação da conta e acrescenta contractStatus CURRENT, DUE_SOON, EXPIRED, ENDED ou PENDING_EXTENSION. ENDED só identifica arquivamento efetivo por não renovação; arquivamentos manuais mantêm sua identificação. Nenhuma alteração visual na carteirinha e nenhum código do Portal foi necessário: seus endpoints usam a avaliação existente, agora refletindo a data renovada.

## Alunos: compatibilidade e leitura

POST /secretaria/upload-alunos continua disponível para consumidores legados, com cadastro direto e o mesmo envelope total/sucesso/erros. A nova tela não o utiliza. Todos os novos endpoints abaixo exigem Secretaria ativa. Leitura e mapeamento foram extraídos para student-import.parser.ts e são reutilizados pelo legado e pelo fluxo novo: XLSX e XLS (primeira aba, SheetJS), CSV (vírgula), TXT (ponto e vírgula), PDF textual no layout legado de oito campos separados por ponto e vírgula. PDF de imagem/OCR não era suportado e não foi acrescentado.

O mesmo pdf-parse é utilizado. Foi necessária uma adaptação de fronteira para Uint8Array: o runtime atual produzia bad XRef entry ao receber Buffer, mesmo para um PDF textual válido. Não houve troca do parser PDF nem do modelo dos dados. XLSX passa pela verificação de segurança de arquivo ZIP já existente; o novo fluxo aceita até 10 MB e 1.000 registros. Demais limites de lote e expiração são explícitos.

Aliases de RA, nome, curso, turno, situação, ingresso, e-mail, CPF e nascimento são preservados. Os status legados continuam normalizados (por exemplo Ativo → Em curso). O novo preview valida os campos obrigatórios antes de confirmar. O campo Ciclo/admission precisa conter o ingresso real (ano ou ano/semestre); não se inventa um ano a partir de um ciclo isolado. O e-mail do novo fluxo é normalizado em minúsculas e a busca de duplicidade é insensível a caixa. RA e CPF respeitam suas chaves atuais. Registros repetidos dentro do arquivo ficam como problemas; cadastros existentes nunca são sobrescritos.

O cadastro compartilha a preparação e o mapeamento de StudentService: hash da credencial inicial pela regra já existente, QR opaco e validade acadêmica pelo ingresso. Foi corrigida a omissão de birthDate no StudentMapper, que descartava a data já lida. O fallback de nascimento 2000-01-01 continua sendo o comportamento legado quando o arquivo não informa a data; não é extraído da matrícula nem apresentado como uma data oficial na prévia. Nesta etapa não há envio de e-mail no método de cadastro existente; nenhuma nova entrega de credencial foi criada.

## Alunos: protocolo seguro

- POST /secretaria/importacoes-alunos/analisar: multipart file; lê, valida e verifica duplicidades. Persiste somente StudentImportBatch/Row para revisão, sem Student, hash de senha, QR ou e-mail. Retorna contagens reais e linhas da prévia.
- GET /secretaria/importacoes-alunos/:id: lote apenas da Secretaria proprietária, estado e progresso real. A análise expira após 24 horas; acompanhamento de lote confirmado continua disponível.
- POST /secretaria/importacoes-alunos/:id/confirmar: requestId, revision, reviewDigest e selectedRowIds aptos, não vazios e sem duplicidade. Trava o lote, valida revisão e seleção, marca as demais linhas como ignoradas e muda para RUNNING. Retorna 202. Mesma chave/payload reapresenta a confirmação; outra confirmação ou seleção conflita.
- GET /secretaria/importacoes-alunos/:id/relatorio: CSV privado com validações e resultados, neutralizando fórmulas de planilha.

O worker durável consulta lotes RUNNING a cada cinco segundos, com lease de 60 segundos e até 25 registros por tick. Confirmação não depende de manter navegador aberto. Cada registro trava StudentImportRow e grava Student e SUCCEEDED na mesma transação. Uma falha antes do commit desfaz ambos. Um worker concorrente/reiniciado encontra o estado já confirmado e não cadastra novamente. Restrições únicas e nova consulta de duplicidades protegem cadastros criados depois da análise; são ignorados com motivo e resultado parcial, sem atualização de dados.

Falhas transitórias de conexão/transação mantêm o registro pendente para outro tick, com aviso real de retomada; falhas permanentes são FAILED. O progresso deriva de estados persistidos, sem timer de percentual. COMPLETED representa todos os selecionados cadastrados; PARTIAL inclui falhas ou conflitos supervenientes. Invalidos/existentes da prévia permanecem ignorados e discriminados no resultado. O lote registra Secretaria, arquivo/hash, revisão, confirmação, datas e resultados por linha, sem armazenar o arquivo bruto.

## Testes e execução local

Os testes usam somente dados fictícios e PostgreSQL local descartável. O runner exige EMPLOYEE_TEST_DATABASE_URL com host 127.0.0.1 e nome disposable_employee_*. Configure DIRECT_URL e DATABASE_URL para a mesma URL; nunca use a URL de produção. Aplique prisma migrate deploy somente nesse banco de teste. Execute npm run build; depois npx jest --runInBand --runTestsByPath src/employee/employee-contract.dates.spec.ts src/employee/employee-import.official.spec.ts src/secretary/contracts-student-import.integration.spec.ts. O relatório final registra também as regressões e a comparação com a main.

Para o roteiro visual real, scripts/serve-contract-student-fixtures.ts exige NODE_ENV=test, o mesmo banco local isolado e FIXTURE_STATE_FILE apontando para um JSON temporário fora do repositório. Execute com node -r ts-node/register -r tsconfig-paths/register e TS_NODE_FILES=true. Ele cria apenas dados fictícios, substitui entregas externas, escuta 127.0.0.1:3099 e gera uma sessão temporária no arquivo. Nunca publique esse JSON. O arquivo .pause ao lado dele apenas pausa o worker da fixture durante a captura do progresso real; não faz parte do backend de produção.

A migração é aditiva: archiveReason e tabelas de decisões/lotes/linhas com índices e chaves estrangeiras. Não foi aplicada em produção. Ordem futura recomendada: revisar e integrar backend, aplicar sua migração controlada, verificar saúde/contratos e só então integrar Secretaria. Esta entrega permanece Draft aguardando validação visual e funcional.

## Resultados técnicos desta entrega

Backend: build de produção aprovado; lint dos arquivos alterados sem erros/avisos; 461 testes unitários/HTTP sem PostgreSQL em 56 suítes aprovados, contra 437 testes/55 suítes na main. PostgreSQL isolado: 25 testes novos de integração/HTTP e 15 regressões HTTP existentes aprovados. As duas migrações aditivas foram aplicadas em banco novo; migrate diff confirmou ausência de diferenças em relação ao schema.

Secretaria: TypeScript/build aprovados; suíte completa com 489 testes/73 arquivos aprovada; 11 testes da importação reexecutados após refinamento das mensagens, aprovados. Lint dos arquivos alterados sem erros/avisos. Playwright com API e PostgreSQL locais reais em 320/390/768/1440; capturas e relatório da execução final acompanham a entrega. Testes de componentes usam mocks; a suíte HTTP e esse Playwright não usam mock da API de negócio.

O tsc --noEmit global do backend ainda apresenta 21 diagnósticos em testes legados. A execução contra a main reproduziu os mesmos 21 diagnósticos (mesmos arquivos/códigos/mensagens), sem novos erros. O build de produção, que exclui esses testes legados, passa. Essa pendência não foi escondida nem corrigida fora do escopo. A execução inicial da suíte ampla também identificou ausência de JWT_SECRET no ambiente de teste; um segredo efêmero foi gerado em memória, e as suítes completas da main e da branch passaram na reexecução.

Avisos herdados do build frontend: chunk acima de 500 kB e base Browserslist antiga. Não foram alterados lockfiles, dependências, configurações de hospedagem ou dados de produção. A validação visual final permanece com a equipe.

As migrações foram separadas por funcionalidade: 20261207235000_employee_contract_decisions e 20261207235100_student_import_batches. Os limites do novo analisador não alteram os limites do endpoint legado. XLS binário e XLSX foram exercitados também no legado, além de CSV/TXT/PDF. As 40 capturas finais estão na documentação da Secretaria e foram inspecionadas tecnicamente; aprovação visual permanece pendente da equipe.
