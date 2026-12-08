// Disposable local HTTP fixtures. Never use a production database.
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { EmployeeModule } from '../src/employee/employee.module';
import { SupportModule } from '../src/support/support.module';
import { EmployeeContractService } from '../src/employee/employee-contract.service';
import { PrismaService } from '../src/database/prisma.service';
import { MailService } from '../src/mail/mail.service';
import { UploadService } from '../src/upload/upload.service';
import { createEmployeeTestPrisma } from '../test/helpers/employee-test-prisma';
import { warmEmployeeTestPool } from '../test/helpers/warm-employee-pool';
import { formatSaoPauloDate } from '../src/employee/employee-eligibility.service';
async function main() {
  const file = process.env.FIXTURE_STATE_FILE;
  if (!file) throw Error('FIXTURE_STATE_FILE required');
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
  const app = mod.createNestApplication();
  app.enableCors({ origin: 'http://localhost:4297' });
  await app.init();
  const db = mod.get(PrismaService);
  await db.$connect();
  await warmEmployeeTestPool(db);
  const secretary = await db.secretary.create({
    data: {
      name: 'Secretaria Browser Fictícia',
      email: randomUUID() + '@example.test',
      password: randomUUID(),
      birthDate: new Date('1990-01-01'),
      dueDate: new Date('2099-01-01'),
    },
  });
  const token = mod
    .get(JwtService)
    .sign({ sub: secretary.id, role: 'secretary' }, { expiresIn: '2h' });
  const fixtures: Array<{ id: string; width: number; name: string }> = [];
  const today = formatSaoPauloDate(new Date());
  for (const width of [320, 390, 768, 1440]) {
    const date = new Date(Date.parse(today + 'T00:00:00Z') - 86400000)
      .toISOString()
      .slice(0, 10);
    const e = await db.employee.create({
      data: {
        name: 'Restauração Fictícia ' + width,
        searchText: 'restauracao ficticia ' + width,
        email: randomUUID() + '@example.test',
        registrationNumber: randomUUID().slice(0, 8),
        admissionDate: new Date('2020-01-01'),
        qrcode: randomUUID(),
        assignments: {
          create: {
            title: 'Docente',
            contractType: 'DETERMINADO',
            validUntil: new Date(date),
          },
        },
      },
      include: { assignments: true },
    });
    await mod.get(EmployeeContractService).decide(
      e.id,
      e.assignments[0].id,
      {
        requestId: randomUUID(),
        expectedVersion: e.version,
        expectedValidUntil: date,
        action: 'END',
        reason: 'Não renovação fictícia para regressão',
      },
      secretary.id,
    );
    fixtures.push({ id: e.id, width, name: e.name });
  }
  await app.listen(3099, '127.0.0.1');
  await writeFile(
    file,
    JSON.stringify({ token, fixtures, api: 'http://localhost:3099' }),
  );
  console.log('Restoration fixture API ready (local only).');
  const stop = () => {
    void app
      .close()
      .then(() => db.$disconnect())
      .then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
void main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
