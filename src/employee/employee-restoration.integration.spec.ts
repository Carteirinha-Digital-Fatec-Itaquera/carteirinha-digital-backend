import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import type { INestApplication } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Server } from 'node:http';
import { createEmployeeTestPrisma } from '../../test/helpers/employee-test-prisma';
import { warmEmployeeTestPool } from '../../test/helpers/warm-employee-pool';
import { PrismaService } from '../database/prisma.service';
import { MailService } from '../mail/mail.service';
import { UploadService } from '../upload/upload.service';
import { EmployeeModule } from './employee.module';
import { SupportModule } from '../support/support.module';
import { formatSaoPauloDate } from './employee-eligibility.service';
import type { SupportStatus, SupportTicket } from '@prisma/client';
jest.setTimeout(180000);
type Page = {
  items: Array<{ id: string; assignmentId: string; canRenew: boolean }>;
  nextCursor: string | null;
};
const pageBody = (r: { body: unknown }) => r.body as Page;
const enabled = !!process.env.EMPLOYEE_TEST_DATABASE_URL;
(enabled ? describe : describe.skip)(
  'Restauração e suporte HTTP PostgreSQL isolado',
  () => {
    let app: INestApplication,
      db: PrismaService,
      jwt: JwtService,
      token: string,
      otherToken: string,
      secretaryId: number;
    const http = () => request(app.getHttpServer() as Server);
    const auth = (q: request.Test, t = token) => q.auth(t, { type: 'bearer' });
    const day = (offset: number) =>
      new Date(
        Date.parse(formatSaoPauloDate(new Date()) + 'T00:00:00Z') +
          offset * 86400000,
      )
        .toISOString()
        .slice(0, 10);
    const employee = (offset: number) =>
      db.employee.create({
        data: {
          name: 'Pessoa Fictícia',
          searchText: 'pessoa ficticia',
          email: randomUUID() + '@example.test',
          registrationNumber: randomUUID(),
          admissionDate: new Date('2020-01-01'),
          qrcode: randomUUID(),
          assignments: {
            create: {
              title: 'Docente',
              contractType: 'DETERMINADO',
              validUntil: new Date(day(offset)),
            },
          },
        },
        include: { assignments: true },
      });
    type E = Awaited<ReturnType<typeof employee>>;
    const end = async (e: E) => {
      await auth(
        http().post(
          '/funcionarios/' +
            e.id +
            '/funcoes/' +
            e.assignments[0].id +
            '/decisao',
        ),
      )
        .send({
          requestId: randomUUID(),
          expectedVersion: e.version,
          expectedValidUntil: e.assignments[0]
            .validUntil!.toISOString()
            .slice(0, 10),
          action: 'END',
          reason: 'Não renovar em teste fictício',
        })
        .expect(201);
    };
    const preview = async (e: E) => {
      const r = await auth(
        http().get('/funcionarios/' + e.id + '/restauracao'),
      ).expect(200);
      return r.body as {
        expectedVersion: number;
        requiresContractReview: boolean;
        canRestore: boolean;
        assignment: { id: string; decisionId: string; validUntil: string };
      };
    };
    const restoreBody = (p: Awaited<ReturnType<typeof preview>>) => ({
      expectedVersion: p.expectedVersion,
      reason: 'Revisão administrativa fictícia',
      reopenAssignmentId: p.assignment.id,
      reopenDecisionId: p.assignment.decisionId,
      expectedValidUntil: p.assignment.validUntil,
    });
    beforeAll(async () => {
      process.env.JWT_SECRET = randomBytes(32).toString('hex');
      const mod = await Test.createTestingModule({
        imports: [
          JwtModule.register({ secret: process.env.JWT_SECRET }),
          EmployeeModule,
          SupportModule,
        ],
      })
        .overrideProvider(PrismaService)
        .useValue(createEmployeeTestPrisma())
        .overrideProvider(MailService)
        .useValue({})
        .overrideProvider(UploadService)
        .useValue({})
        .compile();
      app = mod.createNestApplication();
      await app.init();
      db = mod.get(PrismaService);
      jwt = mod.get(JwtService);
      await db.$connect();
      await warmEmployeeTestPool(db);
      for (let n = 0; n < 2; n++) {
        const s = await db.secretary.create({
          data: {
            name: 'Secretaria Fictícia',
            email: randomUUID() + '@example.test',
            password: randomUUID(),
            birthDate: new Date('1990-01-01'),
            dueDate: new Date('2099-01-01'),
          },
        });
        const t = jwt.sign({ sub: s.id, role: 'secretary' });
        if (n === 0) {
          token = t;
          secretaryId = s.id;
        } else otherToken = t;
      }
    });
    afterAll(async () => {
      await app?.close();
      await db?.$disconnect();
    });
    it.each([-1, -3, -180, -800, 0, 3])(
      'restaura sem renovar, reaparece na fila e mantém QR inválido (%i)',
      async (offset) => {
        const e = await employee(offset);
        await end(e);
        const p = await preview(e);
        expect(p.canRestore).toBe(true);
        await auth(http().post('/funcionarios/' + e.id + '/restaurar'))
          .send({
            expectedVersion: p.expectedVersion,
            reason: 'Sem confirmação explícita',
          })
          .expect(409);
        const r = await auth(
          http().post('/funcionarios/' + e.id + '/restaurar'),
        )
          .send(restoreBody(p))
          .expect(201);
        expect(r.body).toMatchObject({
          accountStatus: 'ACTIVE',
          contractStatus: offset < 0 ? 'EXPIRED' : 'REVIEW_REQUIRED',
          credential: { valid: false },
        });
        const a = await db.employeeAssignment.findUniqueOrThrow({
          where: { id: p.assignment.id },
        });
        expect(a.validUntil!.toISOString().slice(0, 10)).toBe(day(offset));
        expect(a.contractReviewPending).toBe(true);
        expect(a.active).toBe(true);
        expect(a.endedAt).toBeNull();
        const queue = await auth(
          http().get('/funcionarios/contratos/atencao'),
        ).expect(200);
        const item = (
          pageBody(queue).items as Array<{
            assignmentId: string;
            canRenew: boolean;
          }>
        ).find((x) => x.assignmentId === a.id);
        expect(item?.canRenew).toBe(offset > -366);
        const qr = await http().get('/funcionarios/verificar/' + e.qrcode);
        expect(qr.status).toBe(200);
        expect((qr.body as { valid: boolean }).valid).toBe(false);
        expect(
          await db.employeeContractDecision.count({
            where: { employeeId: e.id, action: 'END' },
          }),
        ).toBe(1);
        expect(
          await db.employeeAudit.count({
            where: { employeeId: e.id, action: 'CONTRACT_REVIEW_REOPENED' },
          }),
        ).toBe(1);
        await auth(http().post('/funcionarios/' + e.id + '/restaurar'))
          .send(restoreBody(p))
          .expect(409);
      },
    );
    it('duas Secretarias: só uma restaura; renovação posterior preserva decisões', async () => {
      const e = await employee(-1);
      await end(e);
      const p = await preview(e);
      const results = await Promise.all(
        [token, otherToken].map((t) =>
          auth(http().post('/funcionarios/' + e.id + '/restaurar'), t).send(
            restoreBody(p),
          ),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const current = await db.employee.findUniqueOrThrow({
        where: { id: e.id },
      });
      await auth(
        http().post(
          '/funcionarios/' + e.id + '/funcoes/' + p.assignment.id + '/decisao',
        ),
      )
        .send({
          requestId: randomUUID(),
          expectedVersion: current.version,
          expectedValidUntil: day(-1),
          action: 'RENEW',
          reason: 'Renovação fictícia',
        })
        .expect(201);
      expect(
        (
          await db.employeeAssignment.findUniqueOrThrow({
            where: { id: p.assignment.id },
          })
        ).contractReviewPending,
      ).toBe(false);
      expect(
        await db.employeeContractDecision.count({
          where: { employeeId: e.id },
        }),
      ).toBe(2);
    });
    it('regulariza vencimento muito antigo pela edição explícita e permite nova não renovação', async () => {
      const e = await employee(-800);
      await end(e);
      const p = await preview(e);
      await auth(http().post('/funcionarios/' + e.id + '/restaurar'))
        .send(restoreBody(p))
        .expect(201);
      const current = await db.employee.findUniqueOrThrow({
        where: { id: e.id },
      });
      await auth(
        http().post(
          '/funcionarios/' + e.id + '/funcoes/' + p.assignment.id + '/decisao',
        ),
      )
        .send({
          requestId: randomUUID(),
          expectedVersion: current.version,
          expectedValidUntil: day(-800),
          action: 'RENEW',
          reason: 'Renovar inválido',
        })
        .expect(400);
      await auth(
        http().patch('/funcionarios/' + e.id + '/funcoes/' + p.assignment.id),
      )
        .send({
          expectedVersion: current.version,
          reason: 'Regularização explícita fictícia',
          validUntil: day(0),
          active: true,
        })
        .expect(200);
      const newer = await db.employee.findUniqueOrThrow({
        where: { id: e.id },
      });
      await end({
        ...e,
        version: newer.version,
        assignments: [{ ...e.assignments[0], validUntil: new Date(day(0)) }],
      });
      expect((await preview(e)).canRestore).toBe(true);
    });
    it.each(['INDETERMINADO', 'PENDING', 'MULTIPLE'])(
      'restauração manual preserva todos os vínculos: %s',
      async (kind) => {
        const e = await employee(-1);
        if (kind === 'MULTIPLE')
          await db.employeeAssignment.create({
            data: {
              employeeId: e.id,
              title: 'Outro vínculo',
              validUntil: new Date(day(100)),
            },
          });
        if (kind !== 'MULTIPLE')
          await db.employeeAssignment.update({
            where: { id: e.assignments[0].id },
            data: {
              validUntil: null,
              validityPending: kind === 'PENDING',
              contractType:
                kind === 'PENDING' ? 'DETERMINADO' : 'INDETERMINADO',
            },
          });
        await db.employee.update({
          where: { id: e.id },
          data: {
            accountStatus: 'ARCHIVED',
            archivedAt: new Date(),
            archiveReason: 'MANUAL',
          },
        });
        const before = await db.employeeAssignment.findMany({
          where: { employeeId: e.id },
          orderBy: { id: 'asc' },
        });
        const p = await preview(e);
        expect(p.requiresContractReview).toBe(false);
        await auth(http().post('/funcionarios/' + e.id + '/restaurar'))
          .send({
            expectedVersion: p.expectedVersion,
            reason: 'Restauração manual fictícia',
          })
          .expect(201);
        expect(
          await db.employeeAssignment.findMany({
            where: { employeeId: e.id },
            orderBy: { id: 'asc' },
          }),
        ).toEqual(before);
      },
    );
    it('nega acesso sem Secretaria e versão obsoleta', async () => {
      const e = await employee(-1);
      await end(e);
      await http()
        .get('/funcionarios/' + e.id + '/restauracao')
        .expect(401);
      const employeeToken = jwt.sign({
        sub: e.id,
        accountId: e.accountId,
        role: 'employee',
        authVersion: e.authVersion,
      });
      await auth(
        http().get('/funcionarios/' + e.id + '/restauracao'),
        employeeToken,
      ).expect(403);
      const p = await preview(e);
      await auth(http().post('/funcionarios/' + e.id + '/restaurar'))
        .send({ ...restoreBody(p), expectedVersion: 1 })
        .expect(409);
    });
    it('suporte: todos os status, filtros e cursor estável com empate e novo chamado', async () => {
      await db.supportAudit.deleteMany();
      await db.supportMessage.deleteMany();
      await db.supportTicket.deleteMany();
      const owner = await employee(100);
      const statuses: SupportStatus[] = [
        'OPEN',
        'IN_PROGRESS',
        'WAITING_STUDENT',
        'RESOLVED',
        'CLOSED',
      ];
      const rows: SupportTicket[] = [];
      for (const status of statuses)
        for (let i = 0; i < 4; i++)
          rows.push(
            await db.supportTicket.create({
              data: {
                id: randomUUID(),
                protocol: 'FICT-' + randomUUID(),
                requestId: randomUUID(),
                requestHash: 'fixture',
                ownerIdentity: 'employee:' + owner.accountId,
                ownerEmployeeAccountId: owner.accountId,
                lastActorRole: 'EMPLOYEE',
                category: 'DATA',
                subject: 'Ordem fictícia',
                status,
                assignedSecretaryId: secretaryId,
                createdAt: new Date(
                  i < 2 ? '2026-12-01T12:00:00Z' : '2026-12-02T12:00:00Z',
                ),
              },
            }),
          );
      const expected = (list: typeof rows) =>
        list
          .sort(
            (a, b) =>
              b.createdAt.getTime() - a.createdAt.getTime() ||
              b.id.localeCompare(a.id),
          )
          .map((r) => r.id);
      const path = '/support/admin/tickets';
      for (const status of ['', ...statuses]) {
        let cursor: string | null = null;
        const ids: string[] = [];
        do {
          const q = new URLSearchParams({
            limit: '3',
            q: 'Ordem fictícia',
            category: 'DATA',
            assignee: 'mine',
            from: '2026-12-01',
            to: '2026-12-02',
          });
          if (status) q.set('status', status);
          if (cursor) q.set('cursor', cursor);
          const r = await auth(http().get(path + '?' + q.toString())).expect(
            200,
          );
          ids.push(...pageBody(r).items.map((x) => x.id));
          cursor = pageBody(r).nextCursor;
        } while (cursor);
        expect(ids).toEqual(
          expected(rows.filter((r) => !status || r.status === status)),
        );
        expect(new Set(ids).size).toBe(ids.length);
      }
      const first = await auth(
        http().get(path + '?limit=3&q=Ordem fictícia'),
      ).expect(200);
      await db.supportTicket.create({
        data: {
          protocol: 'FICT-' + randomUUID(),
          requestId: randomUUID(),
          requestHash: 'fixture',
          ownerIdentity: 'employee:' + owner.accountId,
          ownerEmployeeAccountId: owner.accountId,
          lastActorRole: 'EMPLOYEE',
          category: 'DATA',
          subject: 'Ordem fictícia',
          createdAt: new Date('2026-12-03'),
        },
      });
      const second = await auth(
        http().get(
          path +
            '?limit=100&q=Ordem fictícia&cursor=' +
            pageBody(first).nextCursor,
        ),
      ).expect(200);
      expect(
        [...pageBody(first).items, ...pageBody(second).items].map(
          (r: { id: string }) => r.id,
        ),
      ).toEqual(expected(rows));
    });
  },
);
