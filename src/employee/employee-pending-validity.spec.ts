import { EmployeeEligibilityService } from './employee-eligibility.service';
import { EmployeeAccountStatus } from '@prisma/client';
const service = new EmployeeEligibilityService();
const employee = {
  accountStatus: EmployeeAccountStatus.ACTIVE,
  archivedAt: null,
  admissionDate: new Date('2020-01-01T00:00:00Z'),
};
const pending = {
  id: 'ficticio',
  title: 'Professor de Ensino Superior',
  active: true,
  archivedAt: null,
  startsOn: new Date('2020-01-01T00:00:00Z'),
  validUntil: null,
  validityPending: true,
};
const photo = {
  id: 'foto-ficticia',
  reviewStatus: 'APPROVED' as const,
  processingState: 'READY',
  currentApproved: true,
  currentPending: false,
};
describe('Validade pendente não concede validade indeterminada', () => {
  it('bloqueia emissão e QR mesmo com foto aprovada', () => {
    expect(service.getAssignmentEffectiveStatus(pending)).toBe(
      'PENDING_EXTENSION',
    );
    expect(service.evaluate(employee, [pending], [photo])).toMatchObject({
      valid: false,
      employmentEligible: false,
      cardEligible: false,
      validityKind: 'PENDING_EXTENSION',
      validUntil: null,
    });
  });
  it('preserva elegibilidade de outro vínculo vigente válido', () => {
    const result = service.evaluate(
      employee,
      [
        pending,
        {
          ...pending,
          id: 'outro',
          validityPending: false,
          validUntil: new Date('2099-12-31T00:00:00Z'),
        },
      ],
      [photo],
    );
    expect(result).toMatchObject({
      valid: true,
      validityKind: 'UNTIL_DATE',
      validUntil: '2099-12-31',
    });
  });
  it('preserva o vínculo indeterminado legado e a exigência de fotografia', () => {
    expect(
      service.evaluate(employee, [{ ...pending, validityPending: false }], []),
    ).toMatchObject({
      valid: false,
      employmentEligible: true,
      validityKind: 'INDETERMINATE',
      reasonCode: 'PHOTO_MISSING',
    });
  });
});
