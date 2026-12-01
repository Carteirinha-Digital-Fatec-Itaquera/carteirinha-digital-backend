import { PrismaService } from '../../src/database/prisma.service';

/** Prime distinct connections on native Windows PostgreSQL without changing production transaction limits. */
export async function warmEmployeeTestPool(prisma: PrismaService) {
  const target = new URL(
    process.env.EMPLOYEE_TEST_DATABASE_URL ?? 'http://invalid',
  );
  if (
    process.env.NODE_ENV !== 'test' ||
    target.hostname !== '127.0.0.1' ||
    !target.pathname.startsWith('/disposable_employee_')
  )
    throw new Error('Pool warming requires a local disposable test database.');
  const count = 6;
  let acquired = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await Promise.all(
      Array.from({ length: count }, () =>
        prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1`;
            if (++acquired === count) release();
            await barrier;
          },
          { maxWait: 120000, timeout: 180000 },
        ),
      ),
    );
  } finally {
    release();
  }
}
