import {
  addContractYear,
  contractDays,
  isDatedContract,
} from './employee-contract.dates';
describe('Datas civis dos contratos em São Paulo', () => {
  it.each([
    ['2026-12-31', '2027-12-31'],
    ['2024-02-29', '2025-02-28'],
    ['2023-02-28', '2024-02-28'],
    ['2026-01-31', '2027-01-31'],
  ])('acrescenta ano-calendário %s → %s', (a, b) =>
    expect(addContractYear(a)).toBe(b),
  );
  it.each([10, 3, 2, 1, 0, -1, -20])('calcula %s dias civis', (n) => {
    const until = new Date(Date.UTC(2026, 11, 7 + n))
      .toISOString()
      .slice(0, 10);
    expect(contractDays(until, new Date('2026-12-07T15:00:00Z'))).toBe(n);
  });
  it('mantém o dia anterior antes de meia-noite local', () => {
    expect(contractDays('2027-01-01', new Date('2027-01-01T02:59:59Z'))).toBe(
      1,
    );
    expect(contractDays('2027-01-01', new Date('2027-01-01T03:00:00Z'))).toBe(
      0,
    );
  });
  it('ignora indeterminado, pendente, arquivado e encerrado', () => {
    const a = {
      contractType: 'DETERMINADO',
      active: true,
      validUntil: new Date('2026-12-07'),
      validityPending: false,
      archivedAt: null,
    };
    expect(isDatedContract(a)).toBe(true);
    for (const patch of [
      { contractType: 'INDETERMINADO' },
      { contractType: 'DESCONHECIDO' },
      { validityPending: true },
      { active: false },
      { archivedAt: new Date() },
      { validUntil: null },
    ])
      expect(isDatedContract({ ...a, ...patch })).toBeFalsy();
  });
});
