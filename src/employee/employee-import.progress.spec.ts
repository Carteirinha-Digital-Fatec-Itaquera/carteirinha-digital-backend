import { EmployeeImportService } from './employee-import.service';
import { PrismaService } from '../database/prisma.service';
const now = new Date();
const base = {
  id: 'batch-test',
  secretaryId: 1,
  schemaVersion: '2.0-fatec',
  mode: 'CREATE_ONLY',
  state: 'RUNNING',
  revision: 1,
  reviewDigest: 'test',
  counts: { selectedGroups: 2 },
  expiresAt: now,
  createdAt: now,
  confirmedAt: now,
  finishedAt: null,
};
describe('Progresso por funcionários únicos', () => {
  it('conta duas funções da mesma pessoa uma só vez e não conta inválidos como processados', async () => {
    const db = {
      employeeImportBatch: { findUnique: jest.fn().mockResolvedValue(base) },
      employeeImportRow: {
        findMany: jest.fn().mockResolvedValue([
          { groupId: 'a', decision: 'READY_CREATE', state: 'SUCCEEDED' },
          { groupId: 'a', decision: 'READY_CREATE', state: 'SUCCEEDED' },
          { groupId: 'b', decision: 'READY_CREATE', state: 'PENDING' },
          { groupId: 'invalid', decision: 'INVALID', state: 'FAILED' },
        ]),
      },
    };
    const result = await new EmployeeImportService(
      db as unknown as PrismaService,
    ).getBatch('batch-test', 1);
    expect(result.progress).toEqual({
      total: 2,
      processed: 1,
      succeeded: 1,
      failed: 0,
      cancelled: 0,
      percentage: 50,
    });
  });
  it.each([
    ['RUNNING', 99],
    ['COMPLETED', 100],
  ])(
    'somente estado terminal pode chegar a 100%%: %s',
    async (state, percentage) => {
      const db = {
        employeeImportBatch: {
          findUnique: jest.fn().mockResolvedValue({ ...base, state }),
        },
        employeeImportRow: {
          findMany: jest.fn().mockResolvedValue(
            ['a', 'b'].map((groupId) => ({
              groupId,
              decision: 'READY_CREATE',
              state: 'SUCCEEDED',
            })),
          ),
        },
      };
      expect(
        (
          await new EmployeeImportService(
            db as unknown as PrismaService,
          ).getBatch('batch-test', 1)
        ).progress?.percentage,
      ).toBe(percentage);
    },
  );
  it('bloqueia acompanhamento por outra conta administrativa', async () => {
    const db = {
      employeeImportBatch: { findUnique: jest.fn().mockResolvedValue(base) },
    };
    await expect(
      new EmployeeImportService(db as unknown as PrismaService).getBatch(
        'batch-test',
        2,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
