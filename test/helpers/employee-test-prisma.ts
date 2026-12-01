import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../../src/database/prisma.service';

/** Native Windows test cluster: retain warmed connections instead of opening new backends per transaction. */
export function createEmployeeTestPrisma(): PrismaService {
  const source = process.env.EMPLOYEE_TEST_DATABASE_URL;
  const target = new URL(source ?? 'http://invalid');
  if (
    process.env.NODE_ENV !== 'test' ||
    target.hostname !== '127.0.0.1' ||
    !target.pathname.startsWith('/disposable_employee_')
  )
    throw new Error('Requires a local disposable employee test database.');
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: source,
      max: 6,
      idleTimeoutMillis: 0,
    }),
    log: ['error', 'warn'],
  }) as PrismaService;
}
