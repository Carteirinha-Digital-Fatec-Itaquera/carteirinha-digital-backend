// Local-only integration harness. Never loads production credentials or sends mail/photos.
const { writeFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const source = process.env.EMPLOYEE_TEST_DATABASE_URL;
if (!source)
  throw new Error(
    'Configure EMPLOYEE_TEST_DATABASE_URL para banco descartável.',
  );
const target = new URL(source);
if (
  target.hostname !== '127.0.0.1' ||
  !target.pathname.startsWith('/disposable_employee_')
)
  throw new Error('Somente PostgreSQL local descartável.');
process.env.DATABASE_URL = source;
process.env.DIRECT_URL = source;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
require('ts-node/register');
require('tsconfig-paths/register');
require('reflect-metadata');
const { Test } = require('@nestjs/testing');
const { JwtModule, JwtService } = require('@nestjs/jwt');
const { EmployeeModule } = require('../src/employee/employee.module');
const { PrismaService } = require('../src/database/prisma.service');
const { MailService } = require('../src/mail/mail.service');
const { UploadService } = require('../src/upload/upload.service');
(async () => {
  const testPrisma =
    require('../test/helpers/employee-test-prisma').createEmployeeTestPrisma();
  const module = await Test.createTestingModule({
    imports: [
      JwtModule.register({ secret: process.env.JWT_SECRET }),
      EmployeeModule,
    ],
  })
    .overrideProvider(PrismaService)
    .useValue(testPrisma)
    .overrideProvider(MailService)
    .useValue({
      sendEmployeeAccessEmail: () => {
        throw new Error('E-mail externo proibido no teste local.');
      },
    })
    .overrideProvider(UploadService)
    .useValue({})
    .compile();
  const app = module.createNestApplication();
  app.enableCors({ origin: 'http://localhost:4294' });
  await app.init();
  const prisma = module.get(PrismaService);
  await require('../test/helpers/warm-employee-pool').warmEmployeeTestPool(
    prisma,
  );
  const secretary = await prisma.secretary.create({
    data: {
      name: 'Secretaria fictícia do navegador',
      email: 'browser-' + randomBytes(10).toString('hex') + '@example.test',
      password: 'fictitious-hash',
      birthDate: new Date('1990-01-01'),
      dueDate: new Date('2099-12-31'),
    },
  });
  const token = await module
    .get(JwtService)
    .signAsync({ sub: secretary.id, role: 'secretary' }, { expiresIn: '2h' });
  if (!process.env.IMPORT_TEST_SESSION_FILE)
    throw new Error('Informe arquivo local para sessão sintética.');
  writeFileSync(
    process.env.IMPORT_TEST_SESSION_FILE,
    JSON.stringify({ token }),
  );
  await app.listen(3099, '127.0.0.1');
  console.log('API local de testes pronta em 127.0.0.1:3099.');
  const close = async () => {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void close());
  process.on('SIGTERM', () => void close());
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
