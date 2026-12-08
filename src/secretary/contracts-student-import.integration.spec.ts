import { StudentService } from '../student/student.service';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Server } from 'node:http';
import * as XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import { createEmployeeTestPrisma } from '../../test/helpers/employee-test-prisma';
import { warmEmployeeTestPool } from '../../test/helpers/warm-employee-pool';
import { PrismaService } from '../database/prisma.service';
import { MailService } from '../mail/mail.service';
import { UploadService } from '../upload/upload.service';
import { EmployeeModule } from '../employee/employee.module';
import { SecretaryModule } from './secretary.module';
import { StudentImportService } from './student-import.service';
import { EmployeeContractService } from '../employee/employee-contract.service';
import { formatSaoPauloDate } from '../employee/employee-eligibility.service';
import { addContractYear } from '../employee/employee-contract.dates';
import { readStudentImportFile } from './student-import.parser';
import { SecretaryService } from './secretary.service';
import * as bcrypt from 'bcrypt';
jest.setTimeout(180000);
const bodyOf = (response: { body: unknown }) =>
  response.body as {
    valid: boolean;
    validUntil: string;
    archived: boolean;
    sucesso: number;
    items: Array<{ id: string; contractStatus: string }>;
  };
const target = new URL(
  process.env.EMPLOYEE_TEST_DATABASE_URL ?? 'http://invalid',
);
if (
  target.hostname !== '127.0.0.1' ||
  !target.pathname.startsWith('/disposable_employee_')
)
  throw new Error('Requires isolated local PostgreSQL.');
const today = () => formatSaoPauloDate(new Date());
const day = (offset: number) =>
  new Date(Date.parse(today() + 'T00:00:00Z') + offset * 86400000)
    .toISOString()
    .slice(0, 10);
interface Batch {
  batchId: string;
  revision: number;
  reviewDigest: string;
  state: string;
  counts: {
    readyCreate: number;
    invalid: number;
    problems: number;
    exists: number;
    succeeded: number;
    ignored: number;
    failed: number;
  };
  progress: { total: number; processed: number; percent: number };
  rows: {
    id: string;
    decision: string;
    input: { ra: string };
    state: string;
    errorMessage: string | null;
  }[];
}
function file(ext: string, ra: string) {
  const values = [
    ra,
    'Pessoa Fictícia Composta',
    'DSM',
    'Noturno',
    'Ativo',
    '2026-1',
    ra + '@example.test',
  ];
  const headers = [
    'RA',
    'Aluno',
    'Curso',
    'Turno',
    'Situação',
    'Ciclo',
    'E-mail',
  ];
  if (ext === 'xlsx' || ext === 'xls') {
    const b = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      b,
      XLSX.utils.aoa_to_sheet([headers, values]),
      'Alunos',
    );
    return XLSX.write(b, { type: 'buffer', bookType: ext }) as Buffer;
  }
  const sep = ext === 'txt' ? ';' : ',';
  return Buffer.from(headers.join(sep) + '\n' + values.join(sep));
}
async function pdf(ra: string) {
  const doc = new PDFDocument();
  doc.fontSize(6);
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
  });
  doc.text('ra;course;status;name;admission;email;cpf;birthDate');
  doc.text(
    ra +
      ';DSM;Ativo;Pessoa Ficticia PDF;2026-1;' +
      ra +
      '@example.test;;2000-01-01',
    { lineBreak: false },
  );
  doc.end();
  return done;
}
describe('Contratos e alunos HTTP com PostgreSQL descartável', () => {
  let app: INestApplication,
    db: PrismaService,
    jwt: JwtService,
    students: StudentImportService,
    contracts: EmployeeContractService,
    legacy: SecretaryService;
  let token: string, otherToken: string, expiredToken: string;
  const http = () => request(app.getHttpServer() as Server);
  const auth = (q: request.Test, t = token) =>
    q.set('Authorization', 'Bearer ' + t);
  const employee = async (
    offset: number,
    extra: Record<string, unknown> = {},
  ) =>
    db.employee.create({
      data: {
        name: 'Pessoa Fictícia ' + randomUUID(),
        searchText: 'pessoa ficticia',
        email: randomUUID() + '@example.test',
        registrationNumber: randomUUID(),
        admissionDate: new Date('2020-01-01'),
        qrcode: randomUUID(),
        assignments: {
          create: {
            title: 'Docente',
            contractType: 'DETERMINADO',
            startsOn: new Date('2020-01-01'),
            validUntil: new Date(day(offset)),
          },
        },
        ...extra,
      },
      include: { assignments: true },
    });
  const decision = (
    e: Awaited<ReturnType<typeof employee>>,
    action = 'RENEW',
  ) => ({
    requestId: randomUUID(),
    expectedVersion: e.version,
    expectedValidUntil: e.assignments[0].validUntil!.toISOString().slice(0, 10),
    action,
    reason: 'Decisão administrativa fictícia de teste',
  });
  const decide = (
    e: Awaited<ReturnType<typeof employee>>,
    body: ReturnType<typeof decision>,
    t = token,
  ) =>
    auth(
      http().post(
        '/funcionarios/' +
          e.id +
          '/funcoes/' +
          e.assignments[0].id +
          '/decisao',
      ),
      t,
    ).send(body);
  const analyze = async (ext: string, ra: string, buffer?: Buffer) => {
    const r = await auth(
      http().post('/secretaria/importacoes-alunos/analisar'),
    ).attach('file', buffer ?? file(ext, ra), 'ficticio.' + ext);
    expect(r.status).toBe(201);
    return r.body as Batch;
  };
  const confirmBody = (b: Batch) => ({
    requestId: randomUUID(),
    revision: b.revision,
    reviewDigest: b.reviewDigest,
    selectedRowIds: b.rows
      .filter((r) => r.decision === 'READY_CREATE')
      .map((r) => r.id),
  });
  const confirm = (b: Batch, body = confirmBody(b)) =>
    auth(
      http().post('/secretaria/importacoes-alunos/' + b.batchId + '/confirmar'),
    ).send(body);
  const status = async (b: Batch) => {
    const r = await auth(
      http().get('/secretaria/importacoes-alunos/' + b.batchId),
    );
    expect(r.status).toBe(200);
    return r.body as Batch;
  };
  beforeAll(async () => {
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    const mod = await Test.createTestingModule({
      imports: [
        JwtModule.register({ secret: process.env.JWT_SECRET }),
        EmployeeModule,
        SecretaryModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(createEmployeeTestPrisma())
      .overrideProvider(MailService)
      .useValue({ sendEmployeeAccessEmail: jest.fn() })
      .overrideProvider(UploadService)
      .useValue({})
      .compile();
    app = mod.createNestApplication();
    await app.init();
    db = mod.get(PrismaService);
    jwt = mod.get(JwtService);
    students = mod.get(StudentImportService);
    contracts = mod.get(EmployeeContractService);
    legacy = mod.get(SecretaryService);
    await db.$connect();
    await warmEmployeeTestPool(db);
    await db.studentImportRow.deleteMany();
    await db.studentImportBatch.deleteMany();
    await db.$executeRawUnsafe('TRUNCATE TABLE "Employee", "Student" CASCADE');
    for (const [name, due] of [
      ['A', '2099-01-01'],
      ['B', '2099-01-01'],
      ['Expirada', '2000-01-01'],
    ]) {
      const s = await db.secretary.create({
        data: {
          name: 'Secretaria Fictícia ' + name,
          email: randomUUID() + '@example.test',
          password: 'test-hash',
          birthDate: new Date('1990-01-01'),
          dueDate: new Date(due),
        },
      });
      const t = await jwt.signAsync(
        { sub: s.id, role: 'secretary' },
        { expiresIn: '1h' },
      );
      if (name === 'A') {
        token = t;
      } else if (name === 'B') otherToken = t;
      else expiredToken = t;
    }
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });
  it('resume mais de 25 funcionários, sem contar vínculos duas vezes e exclui situações incompatíveis', async () => {
    const records = await Promise.all(
      [10, 3, 2, 1, 0, -1, -20].map((n) => employee(n)),
    );
    const mult = records[1];
    await db.employeeAssignment.create({
      data: {
        employeeId: mult.id,
        title: 'Outra função',
        contractType: 'DETERMINADO',
        validUntil: new Date(day(2)),
      },
    });
    const ignored = await Promise.all([
      employee(0),
      employee(0),
      employee(0),
      employee(0),
    ]);
    await db.employeeAssignment.update({
      where: { id: ignored[0].assignments[0].id },
      data: { contractType: 'INDETERMINADO', validUntil: null },
    });
    await db.employeeAssignment.update({
      where: { id: ignored[1].assignments[0].id },
      data: { validityPending: true, validUntil: null },
    });
    await db.employee.update({
      where: { id: ignored[2].id },
      data: { accountStatus: 'ARCHIVED', archivedAt: new Date() },
    });
    await db.employeeAssignment.update({
      where: { id: ignored[3].assignments[0].id },
      data: { active: false, endedAt: new Date() },
    });
    for (let i = 0; i < 26; i++) await employee(3);
    const r = await auth(http().get('/funcionarios/contratos/atencao'));
    expect(r.status).toBe(200);
    const body = r.body as Awaited<
      ReturnType<EmployeeContractService['attention']>
    >;
    expect(body.totalEmployees).toBe(32);
    expect(body.items.length).toBe(33);
    expect(body.items.map((i) => i.validUntil)).toEqual(
      body.items.map((i) => i.validUntil).sort(),
    );
    expect(body.items.some((i) => i.employeeId === records[0].id)).toBe(false);
    for (const e of ignored)
      expect(body.items.some((i) => i.employeeId === e.id)).toBe(false);
    const list = await auth(http().get('/funcionarios?limit=100'));
    expect(
      bodyOf(list).items.find((i: { id: string }) => i.id === records[5].id)
        ?.contractStatus,
    ).toBe('EXPIRED');
  });
  it('importa matrículas de vários comprimentos, preserva zeros e libera primeiro acesso pelas strings reais', async () => {
    const regs = ['123', '1234', '12345', '123456', '0012345'];
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      book,
      XLSX.utils.aoa_to_sheet([
        [
          'Matr',
          'Nome',
          'Contrato',
          'Emprego',
          'Admissão',
          'Validade máxima',
          'e-mail institucional',
        ],
        ...regs.map((reg) => [
          reg,
          'Pessoa Fictícia ' + reg,
          'INDETERMINADO',
          'Docente',
          '2020-01-01',
          '',
          'matricula.' + reg + '@cps.sp.gov.br',
        ]),
      ]),
      'Dados Carteirinha Digital',
    );
    const buffer = XLSX.write(book, {
      type: 'buffer',
      bookType: 'xlsx',
    }) as Buffer;
    const result = await auth(http().post('/funcionarios/importacoes/analisar'))
      .field('mode', 'CREATE_ONLY')
      .attach('file', buffer, 'matriculas-ficticias.xlsx');
    expect(result.status).toBe(201);
    const batch = result.body as {
      batchId: string;
      revision: number;
      reviewDigest: string;
      counts: { readyCreate: number; exists: number };
    };
    expect(batch.counts.readyCreate).toBe(5);
    const preview = await auth(
      http().get(
        '/funcionarios/importacoes/' + batch.batchId + '/linhas?limit=100',
      ),
    );
    const rows = preview.body as {
      items: Array<{ groupId: string; input: { registrationNumber: string } }>;
    };
    expect(rows.items.map((r) => r.input.registrationNumber)).toEqual(regs);
    const confirmation = await auth(
      http().post('/funcionarios/importacoes/' + batch.batchId + '/confirmar'),
    ).send({
      requestId: randomUUID(),
      revision: batch.revision,
      reviewDigest: batch.reviewDigest,
      selectedGroupIds: rows.items.map((r) => r.groupId),
    });
    expect(confirmation.status).toBe(202);
    for (let i = 0; i < 100; i++) {
      const status = await db.employeeImportBatch.findUniqueOrThrow({
        where: { id: batch.batchId },
      });
      if (status.state !== 'RUNNING') {
        expect(status.state).toBe('COMPLETED');
        break;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    for (const reg of regs) {
      expect(
        await db.employee.findUnique({ where: { registrationNumber: reg } }),
      ).not.toBeNull();
      const login = await http()
        .post('/autenticacao/funcionarios/login')
        .send({ email: 'matricula.' + reg + '@cps.sp.gov.br', password: reg });
      expect(login.status).toBe(200);
      expect(login.body as unknown).toMatchObject({
        mustChangePassword: true,
        firstAccessToken: expect.any(String) as unknown,
      });
    }
    const duplicate = await auth(
      http().post('/funcionarios/importacoes/analisar'),
    )
      .field('mode', 'CREATE_ONLY')
      .attach('file', buffer, 'matriculas-ficticias.xlsx');
    expect((duplicate.body as typeof batch).counts.exists).toBe(5);
  });
  it('renova uma vez mesmo com duas confirmações simultâneas e preserva foto/cadastro', async () => {
    const e = await employee(-1);
    await db.employeePhoto.create({
      data: {
        employeeId: e.id,
        requestId: randomUUID(),
        storageKey: randomUUID(),
        reviewStatus: 'APPROVED',
        processingState: 'READY',
        currentApproved: true,
      },
    });
    const before = await http().get('/funcionarios/verificar/' + e.qrcode);
    expect(bodyOf(before).valid).toBe(false);
    const body = decision(e);
    const results = await Promise.all([
      decide(e, body),
      decide(e, {
        reason: body.reason,
        action: body.action,
        expectedValidUntil: body.expectedValidUntil,
        expectedVersion: body.expectedVersion,
        requestId: body.requestId,
      }),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(results[0].body).toEqual(results[1].body);
    const updated = await db.employee.findUniqueOrThrow({
      where: { id: e.id },
      include: { assignments: true, photos: true },
    });
    expect(updated.assignments[0].validUntil!.toISOString().slice(0, 10)).toBe(
      addContractYear(day(-1)),
    );
    expect(updated.version).toBe(e.version + 1);
    expect(updated.photos).toHaveLength(1);
    expect(updated.qrcode).toBe(e.qrcode);
    expect(updated.name).toBe(e.name);
    const after = await http().get('/funcionarios/verificar/' + e.qrcode);
    expect(bodyOf(after).valid).toBe(true);
    expect(bodyOf(after).validUntil).toBe(addContractYear(day(-1)));
    expect(
      await db.employeeContractDecision.count({ where: { employeeId: e.id } }),
    ).toBe(1);
    expect(
      await db.employeeAudit.count({
        where: { employeeId: e.id, action: 'CONTRACT_RENEWED' },
      }),
    ).toBe(1);
    expect(
      (await contracts.attention()).items.some((i) => i.employeeId === e.id),
    ).toBe(false);
  });
  it('duas Secretarias com decisões distintas recebem um sucesso e um conflito', async () => {
    const e = await employee(0);
    const r = await Promise.all([
      decide(e, decision(e)),
      decide(e, decision(e), otherToken),
    ]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
  });
  it('rejeita versão/validade desatualizadas, chave reutilizada e renovação que ainda terminaria no passado', async () => {
    const e = await employee(0);
    expect(
      (await decide(e, { ...decision(e), expectedVersion: 99 })).status,
    ).toBe(409);
    expect(
      (await decide(e, { ...decision(e), expectedValidUntil: day(1) })).status,
    ).toBe(409);
    const b = decision(e);
    expect((await decide(e, b)).status).toBe(201);
    expect((await decide(e, { ...b, action: 'END' })).status).toBe(409);
    const old = await employee(-800);
    expect((await decide(old, decision(old))).status).toBe(400);
    expect((await decide(old, decision(old, 'END'))).status).toBe(201);
  });
  it('não renovação arquiva último vínculo, revoga sessão/QR e registra motivo real', async () => {
    const e = await employee(0);
    await db.employeePhoto.create({
      data: {
        employeeId: e.id,
        requestId: randomUUID(),
        storageKey: randomUUID(),
        reviewStatus: 'APPROVED',
        processingState: 'READY',
        currentApproved: true,
      },
    });
    expect(
      bodyOf(await http().get('/funcionarios/verificar/' + e.qrcode)).valid,
    ).toBe(true);
    const session = await jwt.signAsync({
      sub: e.id,
      accountId: e.accountId,
      authVersion: e.authVersion,
      role: 'employee',
    });
    expect(bodyOf(await decide(e, decision(e, 'END'))).archived).toBe(true);
    const updated = await db.employee.findUniqueOrThrow({
      where: { id: e.id },
    });
    expect(updated.authVersion).toBe(e.authVersion + 1);
    expect(updated.archiveReason).toBe('CONTRACT_NOT_RENEWED');
    expect((await auth(http().get('/funcionarios/me'), session)).status).toBe(
      403,
    );
    expect(
      bodyOf(await http().get('/funcionarios/verificar/' + e.qrcode)).valid,
    ).toBe(false);
    expect((await decide(e, decision(e))).status).toBe(409);
  });
  it.each(['INDETERMINADO', 'PENDING_EXTENSION', 'FUTURE', 'EXPIRED'])(
    'preserva outro vínculo aberto %s ao encerrar o selecionado',
    async (kind) => {
      const e = await employee(0);
      const other = await db.employeeAssignment.create({
        data: {
          employeeId: e.id,
          title: 'Outra função',
          contractType:
            kind === 'INDETERMINADO' ? 'INDETERMINADO' : 'DETERMINADO',
          startsOn: kind === 'FUTURE' ? new Date(day(15)) : null,
          validityPending: kind === 'PENDING_EXTENSION',
          validUntil:
            kind === 'INDETERMINADO' || kind === 'PENDING_EXTENSION'
              ? null
              : new Date(day(kind === 'EXPIRED' ? -5 : 30)),
        },
      });
      const r = await decide(e, decision(e, 'END'));
      expect(r.status).toBe(201);
      expect(bodyOf(r).archived).toBe(false);
      expect(
        (await db.employee.findUniqueOrThrow({ where: { id: e.id } }))
          .accountStatus,
      ).toBe('ACTIVE');
      expect(
        await db.employeeAssignment.findUnique({ where: { id: other.id } }),
      ).toEqual(other);
    },
  );
  it.each(['xlsx', 'xls', 'csv', 'txt', 'pdf'])(
    'analisa %s sem cadastrar e preserva parser legado, confirma e processa uma vez',
    async (ext) => {
      const ra = '00' + randomUUID().replace(/-/g, '').slice(0, 10);
      const data = ext === 'pdf' ? await pdf(ra) : file(ext, ra);
      const parsed = await readStudentImportFile(data, 'arquivo.' + ext);
      expect(parsed[0].input.ra).toBe(ra);
      expect(parsed[0].input.status).toBe('Em curso');
      const before = await db.student.count();
      const b = await analyze(ext, ra, data);
      expect(b.counts.readyCreate).toBe(1);
      expect(await db.student.count()).toBe(before);
      expect((await status(b)).state).toBe('ANALYZED');
      const body = confirmBody(b);
      const r = await Promise.all([confirm(b, body), confirm(b, body)]);
      expect(r.map((x) => x.status)).toEqual([202, 202]);
      await Promise.all([
        students.processNextBatch(b.batchId),
        students.processNextBatch(b.batchId),
      ]);
      const done = await status(b);
      expect(done).toMatchObject({
        state: 'COMPLETED',
        progress: { processed: 1, total: 1, percent: 100 },
        counts: { succeeded: 1 },
      });
      const student = await db.student.findUniqueOrThrow({ where: { ra } });
      expect(student.name).toBe(parsed[0].input.name);
      expect(student.course).toBe(parsed[0].input.course);
      expect(student.admission).toBe('2026-1');
      expect(student.birthDate?.toISOString().slice(0, 10)).toBe('2000-01-01');
      expect(student.dueDate.toISOString().slice(0, 10)).toBe('2031-01-01');
      expect(await bcrypt.compare(ra, student.password)).toBe(true);
      await students.processNextBatch(b.batchId);
      expect(await db.student.count()).toBe(before + 1);
      const again = await analyze(ext, ra, data);
      expect(again.counts.exists).toBe(1);
      expect(
        (
          await confirm(again, {
            ...confirmBody(again),
            selectedRowIds: again.rows.map((r) => r.id),
          })
        ).status,
      ).toBe(400);
    },
  );
  it('detecta e-mail existente sem diferenciar caixa e valida datas/campos ausentes sem cadastrar', async () => {
    const ra = 'CASE' + randomUUID().slice(0, 8);
    await legacy.processarAlunosCSV(file('csv', ra));
    const original = await db.student.findUniqueOrThrow({ where: { ra } });
    await db.student.update({
      where: { ra },
      data: { email: original.email.toUpperCase() },
    });
    const same = await analyze('csv', ra);
    expect(same.counts.exists).toBe(1);
    const invalid = await analyze(
      'csv',
      '',
      Buffer.from(
        'RA,Aluno,Curso,Situação,Ciclo,E-mail,DataNascimento\nD1,Pessoa Fictícia,DSM,Ativo,2026-1,data@example.test,data-invalida\nD2,Pessoa Fictícia,,Ativo,2026-1,missing@example.test,2000-01-01',
      ),
    );
    expect(invalid.counts.invalid).toBe(2);
    expect(invalid.counts.readyCreate).toBe(0);
  });
  it.each(['xlsx', 'xls', 'csv', 'txt', 'pdf'])(
    'mantém endpoint legado %s e cadastro sem sobrescrever existentes',
    async (ext) => {
      const ra = 'LEG' + randomUUID().slice(0, 8);
      const buffer = ext === 'pdf' ? await pdf(ra) : file(ext, ra);
      const r = await auth(http().post('/secretaria/upload-alunos')).attach(
        'file',
        buffer,
        'ficticio.' + ext,
      );
      expect(r.status).toBe(201);
      expect(bodyOf(r).sucesso).toBe(1);
      const before = await db.student.findUniqueOrThrow({ where: { ra } });
      const repeated = await auth(
        http().post('/secretaria/upload-alunos'),
      ).attach('file', buffer, 'ficticio.' + ext);
      expect(repeated.status).toBe(201);
      expect(bodyOf(repeated).sucesso).toBe(0);
      expect(await db.student.findUniqueOrThrow({ where: { ra } })).toEqual(
        before,
      );
    },
  );
  it('separa inválidos e conflitos de RA/e-mail/CPF, protege seleção e retorna relatório', async () => {
    const header = 'RA,Aluno,Curso,Situação,Ciclo,E-mail';
    const buffer = Buffer.from(
      header +
        '\nDUP,Pessoa Teste,DSM,Ativo,2026-1,a@example.test\nDUP,Outra Pessoa,DSM,Ativo,2026-1,b@example.test\n003,Pessoa Árvore Composta,DSM,Ativo,2026-1,invalido\n004,Pessoa Válida,DSM,Ativo,2026-1,valid@example.test',
    );
    const b = await analyze('csv', '', buffer);
    expect(b.counts).toMatchObject({ readyCreate: 1, invalid: 1, problems: 2 });
    expect(
      (
        await confirm(b, {
          ...confirmBody(b),
          selectedRowIds: b.rows.map((r) => r.id),
        })
      ).status,
    ).toBe(400);
    expect(
      (await confirm(b, { ...confirmBody(b), reviewDigest: 'outro' })).status,
    ).toBe(409);
    expect((await confirm(b)).status).toBe(202);
    await students.processNextBatch(b.batchId);
    const report = await auth(
      http().get('/secretaria/importacoes-alunos/' + b.batchId + '/relatorio'),
    );
    expect(report.status).toBe(200);
    expect(report.text).toContain('E-mail inválido');
    expect(report.text).toContain('Pessoa Árvore Composta');
  });
  it('retoma após perda de acompanhamento, preserva lote durável e trata conflito de cadastro após análise como parcial', async () => {
    const ra = 'LATE' + randomUUID().slice(0, 8);
    const b = await analyze('csv', ra);
    expect((await confirm(b)).status).toBe(202);
    await legacy.processarAlunosCSV(file('csv', ra));
    await db.studentImportBatch.update({
      where: { id: b.batchId },
      data: {
        leaseToken: randomUUID(),
        leaseUntil: new Date(Date.now() - 60000),
      },
    });
    await students.processNextBatch(b.batchId);
    expect(await status(b)).toMatchObject({
      state: 'PARTIAL',
      counts: { succeeded: 0, ignored: 1 },
      progress: { percent: 100 },
    });
  });
  it('faz rollback após perda de conexão e retoma sem duplicar; falha permanente produz resultado parcial', async () => {
    const creator = app.get<StudentService>(StudentService);
    const original = creator.createStudentInTransaction.bind(
      creator,
    ) as StudentService['createStudentInTransaction'];
    const ra = 'ROLL' + randomUUID().slice(0, 8);
    const b = await analyze('csv', ra);
    await confirm(b);
    const spy = jest
      .spyOn(creator, 'createStudentInTransaction')
      .mockImplementationOnce(async (input, tx) => {
        await original(input, tx);
        throw Object.assign(new Error('Simulated lost connection'), {
          code: 'ECONNRESET',
        });
      });
    await expect(students.processNextBatch(b.batchId)).rejects.toThrow(
      'Simulated lost connection',
    );
    expect(await db.student.findUnique({ where: { ra } })).toBeNull();
    expect(await status(b)).toMatchObject({
      state: 'RUNNING',
      counts: { succeeded: 0 },
    });
    spy.mockRestore();
    await students.processNextBatch(b.batchId);
    expect(await status(b)).toMatchObject({
      state: 'COMPLETED',
      counts: { succeeded: 1 },
    });
    const failed = await analyze('csv', 'FAIL' + randomUUID().slice(0, 8));
    await confirm(failed);
    const fail = jest
      .spyOn(creator, 'createStudentInTransaction')
      .mockRejectedValueOnce(new Error('Simulated permanent failure'));
    await students.processNextBatch(failed.batchId);
    fail.mockRestore();
    expect(await status(failed)).toMatchObject({
      state: 'PARTIAL',
      counts: { failed: 1, succeeded: 0 },
    });
  });
  it('isola lotes por Secretaria e bloqueia sessão ausente, vencida, papel errado e análise inválida', async () => {
    const b = await analyze('csv', 'AUTH' + randomUUID().slice(0, 8));
    for (const suffix of ['', '/relatorio'])
      expect(
        (
          await auth(
            http().get('/secretaria/importacoes-alunos/' + b.batchId + suffix),
            otherToken,
          )
        ).status,
      ).toBe(404);
    expect(
      (
        await auth(
          http().post(
            '/secretaria/importacoes-alunos/' + b.batchId + '/confirmar',
          ),
          otherToken,
        ).send(confirmBody(b))
      ).status,
    ).toBe(404);
    expect((await http().get('/funcionarios/contratos/atencao')).status).toBe(
      401,
    );
    expect(
      (await auth(http().get('/funcionarios/contratos/atencao'), expiredToken))
        .status,
    ).toBe(403);
    expect(
      (
        await auth(
          http().get('/secretaria/importacoes-alunos/' + b.batchId),
          expiredToken,
        )
      ).status,
    ).toBe(403);
    const studentToken = await jwt.signAsync({
      sub: 'ficticio',
      accountId: randomUUID(),
      role: 'student',
    });
    expect(
      (await auth(http().get('/funcionarios/contratos/atencao'), studentToken))
        .status,
    ).toBe(403);
    expect(
      (
        await auth(
          http().post('/secretaria/importacoes-alunos/analisar'),
        ).attach('file', Buffer.from('invalid'), 'falso.xlsx')
      ).status,
    ).toBe(400);
    await db.studentImportBatch.update({
      where: { id: b.batchId },
      data: { expiresAt: new Date('2000-01-01') },
    });
    expect((await confirm(b)).status).toBe(409);
  });
});
