import { restorationContext } from './employee-restoration';
import { EmployeeEligibilityService } from './employee-eligibility.service';
import type { Prisma } from '@prisma/client';
import type { EmployeeEntity } from './entities/employee.entity';
const now = new Date('2026-12-08T15:00:00Z');
const eligibility = new EmployeeEligibilityService();
const assignment = {
  id: 'assignment',
  title: 'Docente',
  active: false,
  endedAt: now,
  archivedAt: null,
  startsOn: new Date('2020-01-01'),
  validUntil: new Date('2026-12-07'),
  validityPending: false,
  contractType: 'DETERMINADO',
};
const employee = {
  id: 'employee',
  version: 3,
  accountStatus: 'ARCHIVED',
  archivedAt: now,
  archiveReason: 'CONTRACT_NOT_RENEWED',
  admissionDate: new Date('2020-01-01'),
  assignments: [assignment],
} as unknown as EmployeeEntity;
const decision = {
  id: 'decision',
  assignmentId: assignment.id,
  action: 'END',
  previousValidUntil: assignment.validUntil,
  result: { version: 3, archived: true },
};
function db(decisions: unknown[] = [decision]) {
  return {
    employeeContractDecision: {
      findMany: jest.fn().mockResolvedValue(decisions),
    },
  } as unknown as Prisma.TransactionClient;
}
describe('Restauração administrativa explícita', () => {
  it('identifica exatamente o vínculo encerrado e conserva o vencimento', async () => {
    expect(await restorationContext(db(), employee)).toMatchObject({
      canRestore: true,
      requiresContractReview: true,
      expectedVersion: 3,
      assignment: {
        id: 'assignment',
        decisionId: 'decision',
        validUntil: '2026-12-07',
      },
    });
  });
  it('não reabre vínculo após decisão posterior, mesmo empatando datas', async () => {
    expect(
      await restorationContext(
        db([
          decision,
          {
            ...decision,
            id: 'new',
            action: 'RENEW',
            result: { version: 4, archived: false },
          },
        ]),
        employee,
      ),
    ).toMatchObject({ canRestore: false, assignment: null });
  });
  it.each(['missing', 'date', 'active', 'indeterminate', 'pending'])(
    'bloqueia contexto incompatível: %s',
    async (kind) => {
      const a = {
        ...assignment,
        ...(kind === 'date' ? { validUntil: now } : {}),
        ...(kind === 'active' ? { active: true } : {}),
        ...(kind === 'indeterminate' ? { contractType: 'INDETERMINADO' } : {}),
        ...(kind === 'pending' ? { validityPending: true } : {}),
      };
      expect(
        await restorationContext(db(kind === 'missing' ? [] : [decision]), {
          ...employee,
          assignments: [a],
        } as EmployeeEntity),
      ).toMatchObject({ canRestore: false });
    },
  );
  it('arquivamento manual preserva vínculos sem consultar decisões', async () => {
    const tx = db();
    expect(
      await restorationContext(tx, { ...employee, archiveReason: 'MANUAL' }),
    ).toMatchObject({
      canRestore: true,
      requiresContractReview: false,
      assignment: null,
    });
  });
  it('restauração repetida não reabre contratos', async () => {
    expect(
      await restorationContext(db(), {
        ...employee,
        accountStatus: 'ACTIVE',
        archivedAt: null,
      }),
    ).toMatchObject({ canRestore: false });
  });
  it.each([-1, -3, -180, -800, 0, 3])(
    'reabertura em revisão não concede elegibilidade (%i dias)',
    (offset) => {
      const a = {
        ...assignment,
        active: true,
        endedAt: null,
        contractReviewPending: true,
        validUntil: new Date(Date.UTC(2026, 11, 8 + offset)),
      };
      const result = eligibility.evaluate(
        { ...employee, accountStatus: 'ACTIVE', archivedAt: null },
        [a],
        [
          {
            id: 'photo',
            reviewStatus: 'APPROVED',
            processingState: 'READY',
            currentApproved: true,
            currentPending: false,
          },
        ],
        now,
      );
      expect(result.valid).toBe(false);
      expect(result.employmentEligible).toBe(false);
      expect(eligibility.getAssignmentEffectiveStatus(a, now)).toBe(
        offset < 0 ? 'EXPIRED' : 'REVIEW_REQUIRED',
      );
    },
  );
  it('não interfere em outro vínculo vigente', () => {
    expect(
      eligibility.evaluate(
        { ...employee, accountStatus: 'ACTIVE', archivedAt: null },
        [
          { ...assignment, active: true, contractReviewPending: true },
          {
            ...assignment,
            id: 'other',
            active: true,
            validUntil: null,
            contractReviewPending: false,
          },
        ],
        [],
        now,
      ).employmentEligible,
    ).toBe(true);
  });
});
