import { EmployeeImportWorkerService } from './employee-import-worker.service';
import { PrismaService } from '../database/prisma.service';

describe('Recuperação idempotente de grupo legado com múltiplos vínculos', () => {
  it('reutiliza a auditoria sem recriar a pessoa e conserva operationKey única por linha', async () => {
    const update = jest.fn().mockResolvedValue({});
    const create = jest.fn();
    const tx = {
      employeeAudit: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ employeeId: 'employee-fictional' }),
      },
      employeeImportRow: { update },
      employee: { create },
    };
    const db = {
      employeeImportBatch: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'batch',
          secretaryId: 1,
          mode: 'CREATE_ONLY',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          state: 'RUNNING',
          counts: { selectedGroups: 1 },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      secretary: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ dueDate: new Date('2099-12-31') }),
      },
      employeeImportRow: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce(
            [2, 3].map((n) => ({
              id: 'row-' + n,
              rowNumber: n,
              groupId: 'same-person',
              input: {},
              employeeId: null,
              expectedEmployeeVersion: null,
            })),
          )
          .mockResolvedValueOnce(
            [2, 3].map(() => ({
              groupId: 'same-person',
              decision: 'READY_CREATE',
              state: 'SUCCEEDED',
            })),
          ),
        count: jest.fn().mockResolvedValue(0),
      },
      $transaction: jest.fn(async (fn: (value: typeof tx) => Promise<void>) =>
        fn(tx),
      ),
    };
    await expect(
      new EmployeeImportWorkerService(
        db as unknown as PrismaService,
      ).processNextBatch('batch'),
    ).resolves.toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(2);
    expect(
      update.mock.calls.map(
        ([value]: [{ data: { operationKey: string } }]) =>
          value.data.operationKey,
      ),
    ).toEqual(['batch:same-person:2', 'batch:same-person:3']);
    const finalizations = db.employeeImportBatch.update.mock
      .calls as unknown as Array<[{ data: { state: string } }]>;
    expect(finalizations[0][0].data.state).toBe('COMPLETED');
  });
  it('não inicia cadastros quando outro worker já adquiriu a posse', async () => {
    const transaction = jest.fn();
    const db = {
      employeeImportBatch: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'batch',
          secretaryId: 1,
          mode: 'CREATE_ONLY',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      secretary: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ dueDate: new Date('2099-12-31') }),
      },
      employeeImportRow: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'row', groupId: 'person', rowNumber: 2, input: {} },
          ]),
      },
      $transaction: transaction,
    };
    await new EmployeeImportWorkerService(
      db as unknown as PrismaService,
    ).processNextBatch('batch');
    expect(transaction).not.toHaveBeenCalled();
  });
});
