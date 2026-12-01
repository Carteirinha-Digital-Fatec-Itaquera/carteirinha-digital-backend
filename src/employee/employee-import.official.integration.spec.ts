import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Server } from 'node:http';
import { createEmployeeTestPrisma } from '../../test/helpers/employee-test-prisma';
import { warmEmployeeTestPool } from '../../test/helpers/warm-employee-pool';
import * as XLSX from 'xlsx';
import { PrismaService } from '../database/prisma.service';
import { MailService } from '../mail/mail.service';
import { UploadService } from '../upload/upload.service';
import { EmployeeModule } from './employee.module';
import { EmployeeImportWorkerService } from './employee-import-worker.service';

jest.setTimeout(180_000);
const target = new URL(
  process.env.EMPLOYEE_TEST_DATABASE_URL ?? 'http://invalid',
);
if (
  target.hostname !== '127.0.0.1' ||
  !target.pathname.startsWith('/disposable_employee_')
)
  throw new Error('Esta suíte exige PostgreSQL local descartável.');
const headers = [
  'Matr',
  'Nome',
  'Contrato',
  'Emprego',
  'Admissão',
  'Validade máxima',
  'e-mail institucional',
];
const row = (
  reg: string,
  contract = 'INDETERMINADO',
  until: string | number = '',
) => [
  reg,
  `Pessoa Fictícia ${reg}`,
  contract,
  'Professor de Ensino Superior',
  45139,
  until,
  `codex.import.${reg}@cps.sp.gov.br`,
];
function workbook(rows: unknown[][]) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([headers, ...rows]),
    'Dados Carteirinha Digital',
  );
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
describe('Importação oficial HTTP e PostgreSQL real isolado', () => {
  let app: INestApplication,
    prisma: PrismaService,
    jwt: JwtService,
    worker: EmployeeImportWorkerService,
    token: string,
    otherToken: string;
  const sendMail = jest.fn();
  const http = () => request(app.getHttpServer() as Server);
  const auth = (query: request.Test, value = token) =>
    query.set('Authorization', `Bearer ${value}`);
  const analyze = async (rows: unknown[][]) => {
    const response = await auth(
      http().post('/funcionarios/importacoes/analisar'),
    )
      .field('mode', 'CREATE_ONLY')
      .attach('file', workbook(rows), 'ficticia.xlsx');
    expect(response.status).toBe(201);
    return response.body as {
      batchId: string;
      revision: number;
      reviewDigest: string;
      counts: { readyCreate: number; invalid: number; exists: number };
    };
  };
  const batchRows = async (id: string) => {
    const result = await auth(
      http().get(`/funcionarios/importacoes/${id}/linhas?limit=100`),
    );
    expect(result.status).toBe(200);
    return (
      result.body as {
        items: Array<{
          groupId: string;
          decision: string;
          rowNumber: number;
          input: Record<string, unknown>;
        }>;
      }
    ).items;
  };
  const bodyFor = async (batch: Awaited<ReturnType<typeof analyze>>) => ({
    requestId: randomUUID(),
    revision: batch.revision,
    reviewDigest: batch.reviewDigest,
    selectedGroupIds: [
      ...new Set(
        (await batchRows(batch.batchId))
          .filter((r) => r.decision === 'READY_CREATE')
          .map((r) => r.groupId),
      ),
    ],
  });
  const status = async (id: string) => {
    const response = await auth(http().get(`/funcionarios/importacoes/${id}`));
    expect(response.status).toBe(200);
    return response.body as {
      state: string;
      progress: {
        total: number;
        processed: number;
        succeeded: number;
        failed: number;
        percentage: number;
      };
    };
  };
  const wait = async (
    id: string,
    until: (value: Awaited<ReturnType<typeof status>>) => boolean,
  ) => {
    for (let i = 0; i < 240; i++) {
      const current = await status(id);
      if (until(current)) return current;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('O worker não atingiu o estado esperado.');
  };
  beforeAll(async () => {
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    process.env.EMPLOYEE_APP_URL = 'https://funcionarios.example.test';
    const testPrisma = createEmployeeTestPrisma();
    const module = await Test.createTestingModule({
      imports: [
        JwtModule.register({ secret: process.env.JWT_SECRET }),
        EmployeeModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(testPrisma)
      .overrideProvider(MailService)
      .useValue({ sendEmployeeAccessEmail: sendMail })
      .overrideProvider(UploadService)
      .useValue({})
      .compile();
    app = module.createNestApplication();
    await app.init();
    prisma = module.get(PrismaService);
    jwt = module.get(JwtService);
    worker = module.get(EmployeeImportWorkerService);
    expect((worker as unknown as { prisma: PrismaService }).prisma).toBe(
      prisma,
    );
    await prisma.$connect();
    await warmEmployeeTestPool(prisma);
    // All destructive cleanup is confined by the URL guard above and the safe integration runner.
    await prisma.employeeAudit.deleteMany();
    await prisma.employeeImportRow.deleteMany();
    await prisma.employeeImportBatch.deleteMany();
    await prisma.employeeAccessToken.deleteMany();
    await prisma.employeePhoto.deleteMany();
    await prisma.employeeAssignment.deleteMany();
    await prisma.employee.deleteMany();
    const createSecretary = async (name: string) =>
      prisma.secretary.create({
        data: {
          name,
          email: `${randomUUID()}@example.test`,
          password: 'test-hash',
          birthDate: new Date('1990-01-01'),
          dueDate: new Date('2099-12-31'),
        },
      });
    const owner = await createSecretary('Secretaria Fictícia A'),
      other = await createSecretary('Secretaria Fictícia B');
    token = await jwt.signAsync(
      { sub: owner.id, role: 'secretary' },
      { expiresIn: '1h' },
    );
    otherToken = await jwt.signAsync(
      { sub: other.id, role: 'secretary' },
      { expiresIn: '1h' },
    );
  });
  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });
  it('analisa os três cenários sem cadastrar e isola a consulta por Secretaria', async () => {
    const before = await prisma.employee.count();
    const batch = await analyze([
      row('10101'),
      row('10102', 'DETERMINADO', '2099-12-31'),
      row('10103', 'DETERMINADO', 'pendente prorrogação'),
    ]);
    expect(batch.counts.readyCreate).toBe(3);
    expect(await prisma.employee.count()).toBe(before);
    const rows = await batchRows(batch.batchId);
    expect(rows.map((r) => r.input.contractType)).toEqual([
      'INDETERMINADO',
      'DETERMINADO',
      'DETERMINADO',
    ]);
    expect(rows[2].input.validityPending).toBe(true);
    expect(rows[0].input.admissionDate).toBe('2023-08-01');
    expect(
      (await http().get(`/funcionarios/importacoes/${batch.batchId}`)).status,
    ).toBe(401);
    for (const suffix of ['', '/linhas', '/relatorio'])
      expect(
        (
          await auth(
            http().get(`/funcionarios/importacoes/${batch.batchId}${suffix}`),
            otherToken,
          )
        ).status,
      ).toBe(403);
    const body = await bodyFor(batch);
    expect(
      (
        await auth(
          http().post(`/funcionarios/importacoes/${batch.batchId}/confirmar`),
        ).send(body)
      ).status,
    ).toBe(202);
    const finished = await wait(
      batch.batchId,
      (value) => value.state !== 'RUNNING',
    );
    expect(finished).toMatchObject({
      state: 'COMPLETED',
      progress: {
        total: 3,
        processed: 3,
        succeeded: 3,
        failed: 0,
        percentage: 100,
      },
    });
    expect(await prisma.employee.count()).toBe(before + 3);
    const imported = await prisma.employee.findUniqueOrThrow({
      where: { registrationNumber: '10103' },
      include: { assignments: true },
    });
    expect(imported.passwordHash).toBeNull();
    expect(imported.assignments[0]).toMatchObject({
      contractType: 'DETERMINADO',
      validityPending: true,
      validUntil: null,
    });
    // Repeated confirmation with the same id is idempotent, even after completion.
    expect(
      (
        await auth(
          http().post(`/funcionarios/importacoes/${batch.batchId}/confirmar`),
        ).send(body)
      ).status,
    ).toBe(202);
    expect(await prisma.employee.count()).toBe(before + 3);
    expect(
      (
        await auth(
          http().post(`/funcionarios/importacoes/${batch.batchId}/confirmar`),
        ).send({ ...body, requestId: randomUUID() })
      ).status,
    ).toBe(409);
    const login = await http()
      .post('/autenticacao/funcionarios/login')
      .send({ email: 'codex.import.10101@cps.sp.gov.br', password: '10101' });
    expect(login.status).toBe(200);
    expect(
      (login.body as { mustChangePassword: boolean }).mustChangePassword,
    ).toBe(true);
    expect(sendMail).not.toHaveBeenCalled();
    const personalPassword = 'Teste!' + randomBytes(12).toString('hex');
    await http()
      .post('/autenticacao/funcionarios/ativar')
      .send({
        token: (login.body as { firstAccessToken: string }).firstAccessToken,
        newPassword: personalPassword,
      })
      .expect(200);
    const nextLogin = await http()
      .post('/autenticacao/funcionarios/login')
      .send({
        email: 'codex.import.10101@cps.sp.gov.br',
        password: personalPassword,
      });
    expect(nextLogin.status).toBe(200);
    expect(
      (nextLogin.body as { mustChangePassword: boolean }).mustChangePassword,
    ).toBe(false);
    await http()
      .post('/autenticacao/funcionarios/login')
      .send({ email: 'codex.import.10101@cps.sp.gov.br', password: '10101' })
      .expect(401);
    const passwordHash = (
      await prisma.employee.findUniqueOrThrow({
        where: { registrationNumber: '10101' },
      })
    ).passwordHash;
    expect(passwordHash).not.toBe(personalPassword);
    expect(passwordHash).not.toBe('10101');
    expect(sendMail).not.toHaveBeenCalled();
    await prisma.employeePhoto.create({
      data: {
        employeeId: imported.id,
        requestId: randomUUID(),
        storageKey: 'synthetic-local-photo-' + randomUUID(),
        reviewStatus: 'APPROVED',
        processingState: 'READY',
        currentApproved: true,
      },
    });
    const verified = await http().get(
      `/funcionarios/verificar/${imported.qrcode}`,
    );
    expect(verified.status).toBe(200);
    expect((verified.body as { valid: boolean }).valid).toBe(false);
    expect(verified.body).not.toHaveProperty('displayName');
  });
  it('detecta existentes e duplicidades sem sobrescrever cadastros', async () => {
    const before = await prisma.employee.findUniqueOrThrow({
      where: { registrationNumber: '10101' },
    });
    const existing = await analyze([row('10101')]);
    expect(existing.counts.exists).toBe(1);
    expect(existing.counts.readyCreate).toBe(0);
    const duplicateA = row('10201'),
      duplicateB = row('10201');
    duplicateB[6] = 'codex.import.duplicate@cps.sp.gov.br';
    const duplicate = await analyze([duplicateA, duplicateB]);
    expect(duplicate.counts.readyCreate).toBe(0);
    expect(duplicate.counts.invalid).toBe(2);
    expect(
      await prisma.employee.findUniqueOrThrow({ where: { id: before.id } }),
    ).toEqual(before);
  });
  it('rejeita a confirmação de grupo inválido e permite relatório sem cadastrar', async () => {
    const invalid = row('10301');
    invalid[6] = 'invalid@example.test';
    const batch = await analyze([invalid]);
    const rows = await batchRows(batch.batchId);
    expect(
      (
        await auth(
          http().post(`/funcionarios/importacoes/${batch.batchId}/confirmar`),
        ).send({
          requestId: randomUUID(),
          revision: batch.revision,
          reviewDigest: batch.reviewDigest,
          selectedGroupIds: [rows[0].groupId],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await auth(
          http().get(`/funcionarios/importacoes/${batch.batchId}/relatorio`),
        )
      ).status,
    ).toBe(200);
  });
  it('mantém progresso parcial real entre ticks, contando funcionários únicos', async () => {
    const batch = await analyze(
      Array.from({ length: 30 }, (_, i) => row(String(80000 + i))),
    );
    const body = await bodyFor(batch);
    expect(
      (
        await auth(
          http().post(`/funcionarios/importacoes/${batch.batchId}/confirmar`),
        ).send(body)
      ).status,
    ).toBe(202);
    const partial = await wait(
      batch.batchId,
      (value) => value.progress.processed === 25,
    );
    expect(partial).toMatchObject({
      state: 'RUNNING',
      progress: { total: 30, processed: 25, succeeded: 25, percentage: 83 },
    });
    for (let retry = 0; retry < 20; retry++) {
      if (await worker.processNextBatch(batch.batchId)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const finished = await wait(
      batch.batchId,
      (value) => value.state !== 'RUNNING',
    );
    expect(finished).toMatchObject({
      state: 'COMPLETED',
      progress: { total: 30, succeeded: 30, percentage: 100 },
    });
  });
  it('preserva sucesso parcial e reprocessa apenas falhas sem duplicar os sucessos', async () => {
    const batch = await analyze([row('10401'), row('10402')]);
    const body = await bodyFor(batch);
    const raced = await prisma.employee.create({
      data: {
        name: 'Cadastro já existente preservado',
        searchText: 'preservado',
        email: 'codex.import.10402@cps.sp.gov.br',
        registrationNumber: '10402',
        admissionDate: new Date('2023-01-01'),
        qrcode: randomUUID(),
      },
    });
    await auth(
      http().post(`/funcionarios/importacoes/${batch.batchId}/confirmar`),
    )
      .send(body)
      .expect(202);
    expect(
      await wait(batch.batchId, (value) => value.state !== 'RUNNING'),
    ).toMatchObject({
      state: 'PARTIAL',
      progress: { total: 2, succeeded: 1, failed: 1 },
    });
    const rows = await batchRows(batch.batchId);
    const failed = rows.find((r) => r.input.registrationNumber === '10402')!;
    await auth(
      http().post(`/funcionarios/importacoes/${batch.batchId}/reprocessar`),
    )
      .send({ requestId: randomUUID(), groupIds: [failed.groupId] })
      .expect(202);
    await wait(batch.batchId, (value) => value.state !== 'RUNNING');
    expect(
      await prisma.employee.count({ where: { registrationNumber: '10401' } }),
    ).toBe(1);
    expect(
      (await prisma.employee.findUniqueOrThrow({ where: { id: raced.id } }))
        .name,
    ).toBe('Cadastro já existente preservado');
  });
  it('informa cancelamento e expiração sem falso sucesso', async () => {
    const batch = await analyze([row('10501')]);
    await auth(
      http().post(`/funcionarios/importacoes/${batch.batchId}/cancelar`),
    )
      .send({
        requestId: randomUUID(),
        reason: 'Cancelamento fictício de teste',
      })
      .expect(200);
    expect((await status(batch.batchId)).state).toBe('CANCELLED');
    expect(
      await prisma.employee.count({ where: { registrationNumber: '10501' } }),
    ).toBe(0);
    const expired = await analyze([row('10502')]);
    await prisma.employeeImportBatch.update({
      where: { id: expired.batchId },
      data: { expiresAt: new Date('2000-01-01') },
    });
    const body = await bodyFor(expired);
    await auth(
      http().post(`/funcionarios/importacoes/${expired.batchId}/confirmar`),
    )
      .send(body)
      .expect(409);
    expect(
      await prisma.employee.count({ where: { registrationNumber: '10502' } }),
    ).toBe(0);
  });
});
