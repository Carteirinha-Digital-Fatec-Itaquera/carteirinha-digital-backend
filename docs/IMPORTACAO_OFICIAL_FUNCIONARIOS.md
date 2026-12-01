# Importação oficial de funcionários

Issue #108. Branch feature/issue-108-importacao-oficial. Entrega para revisão em Draft; não executar importação real antes da homologação e da integração coordenada.

## Modelo e mapeamento

A análise do arquivo fornecido identificou a aba `Dados Carteirinha Digital`, sete colunas e três registros. As demais linhas estão apenas formatadas. O arquivo original foi lido sem alteração e nenhum registro pessoal foi incorporado aos testes.

| Coluna | Campo interno | Regra |
|---|---|---|
| Matr | registrationNumber | Texto com cinco dígitos; zeros somente quando presentes no texto ou formato numérico 00000 |
| Nome | name | Espaços normalizados, até 160 caracteres |
| Contrato | assignments[].contractType | INDETERMINADO ou DETERMINADO; separado do cargo |
| Emprego | assignments[].title | Cargo original, espaços normalizados, até 120 caracteres |
| Admissão | admissionDate e assignments[].startsOn | Data civil sem conversão UTC |
| Validade máxima | assignments[].validUntil / validityPending | Data, pendente prorrogação ou ausência legítima |
| e-mail institucional | email | Sintaxe válida, minúsculas, domínio cps.sp.gov.br, até 254 caracteres |

**Regra de início do vínculo:** como o modelo oficial não possui outra data de início, a admissão é usada em startsOn. Não há data arbitrária. Datas numéricas são lidas do serial original da célula, inclusive quando SheetJS apresenta uma data formatada como objeto Date; épocas 1900/1904 são respeitadas. Texto aceita ISO ou dia/mês/ano válidos. Serial 60 e datas impossíveis são rejeitados.

## Contrato e elegibilidade

A migração aditiva 20261201210000_employee_import_official acrescenta contractType opcional e validityPending=false ao vínculo. As linhas legadas permanecem compatíveis. Uma restrição SQL impede combinações incoerentes.

- INDETERMINADO com validade vazia: vínculo sem data final, conforme regra anterior.
- DETERMINADO com data: conserva a data final.
- DETERMINADO com pendente prorrogação: validUntil=null, validityPending=true, status PENDING_EXTENSION. Esse vínculo não concede elegibilidade ilimitada. Sem outro vínculo vigente, carteirinha e QR ficam indisponíveis mesmo com foto aprovada. Outro vínculo legitimamente ativo segue as regras existentes. Verificação pública inválida continua sem dados pessoais.

O Portal e a Secretaria passam a apresentar a situação pendente explicitamente. Não há alteração de dimensões, cores, flip ou organização da carteirinha.

## Infraestrutura reaproveitada

O parser reconhece o modelo oficial (schemaVersion 2.0-fatec) e conserva CSV/XLSX legados da aba Funcionarios (1.0). O mesmo EmployeeImportBatch, EmployeeImportRow, worker, auditoria e endpoints continuam em uso:

1. POST /funcionarios/importacoes/analisar: multipart file e mode=CREATE_ONLY; apenas análise.
2. GET /funcionarios/importacoes/:batchId e /linhas: revisão e acompanhamento; acesso restrito à Secretaria criadora.
3. POST /funcionarios/importacoes/:batchId/confirmar: requestId UUID, revision, reviewDigest e selectedGroupIds revisados.
4. GET /funcionarios/importacoes/:batchId/relatorio?format=csv: relatório autenticado.

Duplicidades de matrícula/e-mail no modelo oficial invalidam os registros envolvidos. Existentes são ignorados em CREATE_ONLY; conflitos surgidos após a prévia viram falhas do grupo, sem sobrescrever o cadastro. Grupos legados com múltiplos vínculos continuam representando um único funcionário.

O GET do lote calcula progress por grupos únicos selecionados, usando estados persistidos. RUNNING fica limitado a 99%; 100% exige estado terminal do backend. A quantidade de linhas não é usada como quantidade de funcionários. Falha parcial não equivale a sucesso integral.

## Segurança e primeiro acesso

Limites: 2 MB de arquivo, 1000 registros e 30 colunas; inspeção ZIP limitada a 2048 entradas/32 MB descompactados; rejeição de macros, fórmulas, links externos, arquivo criptografado e cabeçalhos incompatíveis. SheetJS atualizado para 0.20.3, distribuição oficial, para eliminar as vulnerabilidades da versão antiga do parser. A análise síncrona também tem orçamento de tempo; não constitui isolamento de CPU em um processo separado.

RG, nome social e foto ausentes não são inventados. Cadastro não envia convite, não define matrícula como senha definitiva e mantém o primeiro acesso existente com e-mail/matrícula, seguido de criação obrigatória de senha pessoal. Harness local substitui serviços externos para impedir envio de e-mail/foto.

## Testar no VS Code

Use diretório curto no Windows, Node compatível com o lockfile e PostgreSQL descartável. Execute npm ci, configure DIRECT_URL/DATABASE_URL somente para seu banco local, npx prisma generate e npx prisma migrate deploy. Nunca aponte os runners de teste para produção.

- npm run build
- npx eslint nos arquivos alterados (não usar lint --fix indiscriminadamente)
- npx jest --runInBand src/employee --testPathIgnorePatterns=integration
- EMPLOYEE_TEST_DATABASE_URL com host 127.0.0.1 e banco disposable_employee_*: npm run test:employees:integration -- src/employee/employee-import.official.integration.spec.ts
- node scripts/verify-employee-import-sample.cjs caminho/do/arquivo.xlsx (somente parser, sem banco)

Para testes visuais integrados: configure a URL descartável em EMPLOYEE_TEST_DATABASE_URL e um arquivo temporário em IMPORT_TEST_SESSION_FILE; execute node scripts/serve-employee-import-local.cjs. O servidor expõe apenas localhost:3099, cria sessão sintética e não envia e-mails. O helper aquece conexões no banco local de teste sem alterar os limites de transação de produção. Os testes HTTP utilizam exclusivamente fixtures fictícias e limpam apenas o banco protegido pelo runner.

Integração futura: backend/migração primeiro, Secretaria depois e Portal compatível em seguida. Não há merge ou publicação de produção autorizados nesta etapa. Consulte o relatório da entrega para resultados exatos, evidências e limitações.

## Resultado da validação local em 01/12/2026

69 testes unitários do domínio passaram (nove arquivos) e seis cenários HTTP com PostgreSQL real passaram. O harness compartilha uma única instância do Prisma em todos os módulos e mantém conexões aquecidas do banco descartável, sem modificar os limites de transação de produção. Build de produção aprovado. A checagem TypeScript completa conserva exatamente os mesmos 21 diagnósticos da main em testes legados de outros domínios.

npm audit --omit=dev: 70 pacotes apontados contra 71 da main; removido o alerta xlsx. Permanecem 4 críticos, 24 altos e 42 moderados herdados. Nenhum novo pacote vulnerável identificado na comparação; a entrega não declara aprovação de segurança para produção.
