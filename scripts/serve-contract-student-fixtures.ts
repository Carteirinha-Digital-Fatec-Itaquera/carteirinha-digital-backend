// Local fictitious-data server for the browser regression. Never connects to a remote database.
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile, access } from 'node:fs/promises';
import { EmployeeModule } from '../src/employee/employee.module';
import { StudentModule } from '../src/student/student.module';
import { StudentService } from '../src/student/student.service';
import { SecretaryModule } from '../src/secretary/secretary.module';
import { PrismaService } from '../src/database/prisma.service';
import { MailService } from '../src/mail/mail.service';
import { UploadService } from '../src/upload/upload.service';
import { StudentImportService } from '../src/secretary/student-import.service';
import { createEmployeeTestPrisma } from '../test/helpers/employee-test-prisma';
import { warmEmployeeTestPool } from '../test/helpers/warm-employee-pool';
import { formatSaoPauloDate } from '../src/employee/employee-eligibility.service';
async function main() {
  const target = new URL(
    process.env.EMPLOYEE_TEST_DATABASE_URL ?? 'http://invalid',
  );
  if (
    process.env.NODE_ENV !== 'test' ||
    target.hostname !== '127.0.0.1' ||
    !target.pathname.startsWith('/disposable_employee_')
  )
    throw new Error('Local disposable PostgreSQL required.');
  const file = process.env.FIXTURE_STATE_FILE;
  if (!file) throw new Error('FIXTURE_STATE_FILE required.');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  const mod = await Test.createTestingModule({
    imports: [
      JwtModule.register({ secret: process.env.JWT_SECRET }),
      EmployeeModule,
      SecretaryModule,
      StudentModule,
    ],
  })
    .overrideProvider(PrismaService)
    .useValue(createEmployeeTestPrisma())
    .overrideProvider(MailService)
    .useValue({
      sendEmployeeAccessEmail: () => {
        throw new Error('External delivery prohibited in fixture server');
      },
    })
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
      name: 'Secretaria Fictícia Browser',
      email: randomUUID() + '@example.test',
      password: 'test-hash',
      birthDate: new Date('1990-01-01'),
      dueDate: new Date('2099-01-01'),
    },
  });
  const token = await mod
    .get(JwtService)
    .signAsync({ sub: secretary.id, role: 'secretary' }, { expiresIn: '2h' });
  const existingRa = 'EXIST-' + randomUUID().slice(0, 8);
  await mod.get(StudentService).createStudent({
    ra: existingRa,
    name: 'Aluno Fictício Existente',
    course: 'DSM',
    status: 'Em curso',
    admission: '2026-1',
    email: existingRa + '@example.test',
    cpf: null,
    birthDate: new Date('2000-01-01'),
    password: '',
  });
  const fixtures: Array<{
    width: number;
    action: string;
    id: string;
    name: string;
  }> = [];
  const today = formatSaoPauloDate(new Date());
  for (const width of [320, 390, 768, 1440])
    for (const action of ['renovar', 'encerrar', 'multiplo']) {
      const employee = await db.employee.create({
        data: {
          name: 'Pessoa Fictícia ' + action + ' ' + width,
          searchText: 'pessoa ficticia ' + action + ' ' + width,
          email: randomUUID() + '@example.test',
          registrationNumber: randomUUID().slice(0, 8),
          admissionDate: new Date('2020-01-01'),
          qrcode: randomUUID(),
          assignments: {
            create: [
              {
                title: 'Docente',
                contractType: 'DETERMINADO',
                validUntil: new Date(today),
              },
              ...(action === 'multiplo'
                ? [
                    {
                      title: 'Coordenação',
                      contractType: 'INDETERMINADO',
                      validUntil: null,
                    },
                  ]
                : []),
            ],
          },
        },
        include: { assignments: true },
      });
      fixtures.push({ width, action, id: employee.id, name: employee.name });
    }
  await app.listen(3099, '127.0.0.1');
  const worker = mod.get(StudentImportService);
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      try {
        await access(file + '.pause');
      } catch {
        await worker.processNextBatch();
      }
    })()
      .catch((e) =>
        console.error(e instanceof Error ? e.message : 'Fixture worker failed'),
      )
      .finally(() => {
        busy = false;
      });
  }, 700);
  await writeFile(
    file,
    JSON.stringify({
      token,
      fixtures,
      existingRa,
      api: 'http://localhost:3099',
    }),
  );
  console.log('Local fixture API ready on 127.0.0.1:3099');
  const stop = () => {
    clearInterval(timer);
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
