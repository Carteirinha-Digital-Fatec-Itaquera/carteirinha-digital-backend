import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, StudentImportBatch, StudentImportRow } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../database/prisma.service';
import { StudentService } from '../student/student.service';
import {
  readStudentImportFile,
  studentImportDto,
  StudentImportInput,
  validateStudentImportInput,
} from './student-import.parser';
export const STUDENT_IMPORT_MAX_BYTES = 10 * 1024 * 1024;
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface StudentConfirmInput {
  requestId: string;
  revision: number;
  reviewDigest: string;
  selectedRowIds: string[];
}
@Injectable()
export class StudentImportService {
  private readonly logger = new Logger(StudentImportService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly students: StudentService,
  ) {}
  async analyze(file: Express.Multer.File | undefined, secretaryId: number) {
    if (!file?.buffer?.length)
      throw new BadRequestException('Arquivo não enviado ou vazio.');
    if (
      file.size > STUDENT_IMPORT_MAX_BYTES ||
      file.buffer.length > STUDENT_IMPORT_MAX_BYTES
    )
      throw new BadRequestException('Arquivo excede o limite de 10 MB.');
    let parsed: Awaited<ReturnType<typeof readStudentImportFile>>;
    try {
      parsed = await readStudentImportFile(file.buffer, file.originalname, {
        maxRows: 1000,
        safeArchive: true,
      });
    } catch (e: unknown) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(
        'Não foi possível interpretar o arquivo. Confira o modelo e o formato.',
      );
    }
    if (!parsed.length || parsed.length > 1000)
      throw new BadRequestException(
        'A análise aceita de 1 a 1.000 registros por arquivo.',
      );
    for (const row of parsed)
      row.input.email = row.input.email.trim().toLowerCase();
    const seen = {
      ra: new Map<string, number>(),
      email: new Map<string, number>(),
      cpf: new Map<string, number>(),
    };
    for (const r of parsed)
      for (const k of ['ra', 'email', 'cpf'] as const) {
        const v = r.input[k];
        if (v) seen[k].set(v, (seen[k].get(v) ?? 0) + 1);
      }
    const existing = await this.prisma.student.findMany({
      where: {
        OR: [
          { ra: { in: [...seen.ra.keys()] } },
          { email: { in: [...seen.email.keys()], mode: 'insensitive' } },
          { cpf: { in: [...seen.cpf.keys()] } },
        ],
      },
      select: { ra: true, email: true, cpf: true },
    });
    const rows = parsed.map((r) => {
      let error = r.error ?? validateStudentImportInput(r.input);
      let decision = error ? 'INVALID' : 'READY_CREATE';
      if (
        !error &&
        (['ra', 'email', 'cpf'] as const).some(
          (k) => r.input[k] && (seen[k].get(r.input[k]) ?? 0) > 1,
        )
      ) {
        decision = 'PROBLEM';
        error =
          'Identificador duplicado no arquivo (RA, e-mail ou CPF). Revise as linhas antes de importar.';
      }
      if (!error) {
        const matches = existing.filter(
          (s) =>
            s.ra === r.input.ra ||
            s.email.toLowerCase() === r.input.email ||
            (!!r.input.cpf && s.cpf === r.input.cpf),
        );
        if (matches.length) {
          decision = matches.some(
            (s) =>
              s.ra === r.input.ra &&
              s.email.toLowerCase() === r.input.email &&
              (!r.input.cpf || s.cpf === r.input.cpf),
          )
            ? 'EXISTS'
            : 'PROBLEM';
          error =
            decision === 'EXISTS'
              ? 'Aluno já cadastrado. Seus dados serão preservados.'
              : 'RA, e-mail ou CPF já associado a outro cadastro.';
        }
      }
      return {
        rowNumber: r.rowNumber,
        input: r.input as unknown as Prisma.InputJsonValue,
        decision,
        errorMessage: error,
      };
    });
    const reviewDigest = digest(rows);
    const batch = await this.prisma.studentImportBatch.create({
      data: {
        secretaryId,
        fileName: [...file.originalname]
          .filter((c) => c.charCodeAt(0) >= 32 && c !== '/' && c !== '\\')
          .join('')
          .slice(0, 200),
        fileHash: createHash('sha256').update(file.buffer).digest('hex'),
        reviewDigest,
        expiresAt: new Date(Date.now() + 24 * 3600000),
        rows: { create: rows },
      },
    });
    return this.status(batch.id, secretaryId);
  }
  private async owned(
    id: string,
    secretaryId: number,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const b = await db.studentImportBatch.findFirst({
      where: { id, secretaryId },
    });
    if (!b)
      throw new NotFoundException('Lote não encontrado para esta sessão.');
    return b;
  }
  private view(batch: StudentImportBatch, rows: StudentImportRow[]) {
    const count = (decision: string) =>
      rows.filter((r) => r.decision === decision).length;
    const selected = rows.filter(
      (r) => r.decision === 'READY_CREATE' && r.state !== 'IGNORED',
    );
    const succeeded = selected.filter((r) => r.state === 'SUCCEEDED').length,
      failed = selected.filter((r) => r.state === 'FAILED').length,
      skipped = selected.filter((r) => r.state === 'SKIPPED').length;
    return {
      batchId: batch.id,
      fileName: batch.fileName,
      state: batch.state,
      revision: batch.revision,
      reviewDigest: batch.reviewDigest,
      expiresAt: batch.expiresAt.toISOString(),
      counts: {
        totalRows: rows.length,
        readyCreate: count('READY_CREATE'),
        exists: count('EXISTS'),
        invalid: count('INVALID'),
        problems: count('PROBLEM'),
        succeeded,
        failed,
        ignored: rows.length - selected.length + skipped,
      },
      progress: {
        total: selected.length,
        processed: succeeded + failed + skipped,
        percent: selected.length
          ? Math.floor(((succeeded + failed + skipped) * 100) / selected.length)
          : 0,
      },
      processingWarning:
        rows.find((r) => r.state === 'PENDING' && r.errorMessage)
          ?.errorMessage ?? null,
      rows: rows.map((r) => ({
        id: r.id,
        rowNumber: r.rowNumber,
        input: r.input,
        decision: r.decision,
        state: r.state,
        errorMessage: r.errorMessage,
      })),
    };
  }
  async status(id: string, secretaryId: number) {
    let b = await this.owned(id, secretaryId);
    if (b.state === 'ANALYZED' && b.expiresAt < new Date()) {
      await this.prisma.studentImportBatch.updateMany({
        where: { id, state: 'ANALYZED' },
        data: { state: 'EXPIRED' },
      });
      b = await this.owned(id, secretaryId);
    }
    return this.view(
      b,
      await this.prisma.studentImportRow.findMany({
        where: { batchId: id },
        orderBy: { rowNumber: 'asc' },
      }),
    );
  }
  async confirm(id: string, dto: StudentConfirmInput, secretaryId: number) {
    const hash = digest({
      requestId: dto.requestId,
      revision: dto.revision,
      reviewDigest: dto.reviewDigest,
      selectedRowIds: [...dto.selectedRowIds].sort(),
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "StudentImportBatch" WHERE "id"=${id} FOR UPDATE`;
      const b = await this.owned(id, secretaryId, tx);
      if (b.requestId) {
        if (b.requestId !== dto.requestId || b.requestHash !== hash)
          throw new ConflictException(
            'O lote já foi confirmado com outra seleção.',
          );
        return;
      }
      if (b.state !== 'ANALYZED' || b.expiresAt < new Date())
        throw new ConflictException(
          'Análise expirada ou lote indisponível. Analise novamente.',
        );
      if (b.revision !== dto.revision || b.reviewDigest !== dto.reviewDigest)
        throw new ConflictException('Prévia desatualizada. Analise novamente.');
      const rows = await tx.studentImportRow.findMany({
        where: { batchId: id },
      });
      const unique = new Set(dto.selectedRowIds);
      if (
        !unique.size ||
        unique.size !== dto.selectedRowIds.length ||
        rows.filter((r) => unique.has(r.id) && r.decision === 'READY_CREATE')
          .length !== unique.size
      )
        throw new BadRequestException(
          'Selecione somente registros aptos da prévia atual.',
        );
      await tx.studentImportRow.updateMany({
        where: { batchId: id, id: { notIn: [...unique] } },
        data: { state: 'IGNORED' },
      });
      await tx.studentImportBatch.update({
        where: { id },
        data: {
          state: 'RUNNING',
          requestId: dto.requestId,
          requestHash: hash,
          confirmedAt: new Date(),
        },
      });
    });
    return this.status(id, secretaryId);
  }
  @Cron('*/5 * * * * *')
  async scheduled() {
    if (process.env.NODE_ENV !== 'test')
      await this.processNextBatch().catch(() =>
        this.logger.warn(
          'Lote aguarda nova tentativa após indisponibilidade temporária.',
        ),
      );
  }
  async processNextBatch(id?: string) {
    const now = new Date(),
      token = randomUUID();
    const batch = await this.prisma.studentImportBatch.findFirst({
      where: {
        ...(id ? { id } : {}),
        state: 'RUNNING',
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      orderBy: { confirmedAt: 'asc' },
    });
    if (!batch) return false;
    const claim = await this.prisma.studentImportBatch.updateMany({
      where: {
        id: batch.id,
        state: 'RUNNING',
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: { leaseToken: token, leaseUntil: new Date(Date.now() + 60000) },
    });
    if (!claim.count) return false;
    try {
      const secretary = await this.prisma.secretary.findUnique({
        where: { id: batch.secretaryId },
      });
      if (!secretary || secretary.dueDate < new Date()) {
        await this.prisma.studentImportRow.updateMany({
          where: { batchId: batch.id, state: 'PENDING' },
          data: {
            state: 'FAILED',
            errorMessage: 'Secretaria inativa ou com senha vencida.',
            processedAt: new Date(),
          },
        });
      } else {
        const rows = await this.prisma.studentImportRow.findMany({
          where: {
            batchId: batch.id,
            decision: 'READY_CREATE',
            state: 'PENDING',
          },
          orderBy: { rowNumber: 'asc' },
          take: 25,
        });
        for (const row of rows) {
          // Refresh lease between records. Per-row lock + atomic student/result commit handles crashed/stale workers.
          await this.prisma.studentImportBatch.updateMany({
            where: { id: batch.id, leaseToken: token },
            data: { leaseUntil: new Date(Date.now() + 60000) },
          });
          try {
            await this.prisma.$transaction(
              async (tx) => {
                await tx.$queryRaw`SELECT "id" FROM "StudentImportRow" WHERE "id"=${row.id} FOR UPDATE`;
                const current = await tx.studentImportRow.findUniqueOrThrow({
                  where: { id: row.id },
                });
                if (current.state !== 'PENDING') return;
                const input = current.input as unknown as StudentImportInput;
                const existing = await tx.student.findFirst({
                  where: {
                    OR: [
                      { ra: input.ra },
                      { email: { equals: input.email, mode: 'insensitive' } },
                      ...(input.cpf ? [{ cpf: input.cpf }] : []),
                    ],
                  },
                });
                if (existing) {
                  await tx.studentImportRow.update({
                    where: { id: row.id },
                    data: {
                      state: 'SKIPPED',
                      errorMessage:
                        'Cadastro criado após análise. Dados existentes preservados.',
                      processedAt: new Date(),
                    },
                  });
                  return;
                }
                await this.students.createStudentInTransaction(
                  studentImportDto(input),
                  tx,
                );
                await tx.studentImportRow.update({
                  where: { id: row.id },
                  data: {
                    state: 'SUCCEEDED',
                    errorMessage: null,
                    processedAt: new Date(),
                  },
                });
              },
              { timeout: 30000 },
            );
          } catch (e: unknown) {
            const code =
              e && typeof e === 'object' && 'code' in e ? String(e.code) : '';
            const temporary =
              [
                'P1001',
                'P1002',
                'P1008',
                'P1017',
                'P2024',
                'P2028',
                'P2034',
                'ECONNRESET',
                'ECONNREFUSED',
                'ETIMEDOUT',
              ].includes(code) ||
              e instanceof Prisma.PrismaClientInitializationError;
            await this.prisma.studentImportRow.updateMany({
              where: { id: row.id, state: 'PENDING' },
              data: temporary
                ? {
                    errorMessage:
                      'Processamento temporariamente interrompido. O servidor tentará novamente; nenhum cadastro duplicado será criado.',
                  }
                : {
                    state: code === 'P2002' ? 'SKIPPED' : 'FAILED',
                    errorMessage:
                      code === 'P2002'
                        ? 'Identificador cadastrado simultaneamente. Dados existentes preservados.'
                        : 'Não foi possível cadastrar este registro.',
                    processedAt: new Date(),
                  },
            });
            if (temporary) throw e;
          }
        }
      }
      const rows = await this.prisma.studentImportRow.findMany({
        where: { batchId: batch.id },
      });
      if (!rows.some((r) => r.state === 'PENDING'))
        await this.prisma.studentImportBatch.updateMany({
          where: { id: batch.id, state: 'RUNNING' },
          data: {
            state: rows.some(
              (r) => r.state === 'FAILED' || r.state === 'SKIPPED',
            )
              ? 'PARTIAL'
              : 'COMPLETED',
            finishedAt: new Date(),
          },
        });
    } finally {
      await this.prisma.studentImportBatch.updateMany({
        where: { id: batch.id, leaseToken: token },
        data: { leaseToken: null, leaseUntil: null },
      });
    }
    return true;
  }
  async report(id: string, secretaryId: number) {
    const b = await this.status(id, secretaryId);
    const cell = (v: string | number | null | undefined) =>
      '"' +
      String(v ?? '')
        .replace(/^[=+\-@\t\r]/, (v) => "'" + v)
        .replace(/"/g, '""') +
      '"';
    return (
      '\uFEFF' +
      [
        ['Linha', 'RA', 'Nome', 'Decisão', 'Resultado', 'Mensagem'],
        ...b.rows.map((r) => {
          const input = r.input as unknown as StudentImportInput;
          return [
            r.rowNumber,
            input.ra,
            input.name,
            r.decision,
            r.state,
            r.errorMessage,
          ];
        }),
      ]
        .map((r) => r.map(cell).join(','))
        .join('\n')
    );
  }
}
