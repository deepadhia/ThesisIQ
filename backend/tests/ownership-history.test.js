import { describe, expect, it } from 'vitest';
import { buildOwnershipHistory } from '../services/ownership-history.service.js';

const holding = (quarter, promoters, fiis, diis, public_holding, importedAt = '2026-11-20') =>
  ({ quarter, promoters, fiis, diis, public_holding, created_at: importedAt });

describe('shareholding movement', () => {
  const asOf = '2026-11-30T12:00:00Z';

  it('reports percentage-point changes only between adjacent current quarters', () => {
    const report = buildOwnershipHistory([
      holding('Jun 2026', 50, 10, 10, 30),
      holding('Sep 2026', 51, 11, 11, 27)
    ], { asOf });
    expect(report.status).toBe('COMPARABLE');
    expect(report.changesPp).toEqual({ promoters: 1, fiis: 1, diis: 1 });
    expect(report.allThreeIncreased).toBe(true);
  });

  it('suppresses current accumulation when the stored quarter is stale or prior quarter is missing', () => {
    const stale = buildOwnershipHistory([
      holding('Mar 2026', 50, 10, 10, 30), holding('Jun 2026', 51, 11, 11, 27)
    ], { asOf });
    expect(stale.status).toBe('STALE');
    expect(stale.allThreeIncreased).toBe(false);
    expect(stale.changesPp.fiis).toBeNull();
    const missing = buildOwnershipHistory([
      holding('Mar 2026', 50, 10, 10, 30), holding('Sep 2026', 51, 11, 11, 27)
    ], { asOf });
    expect(missing.status).toBe('MISSING_PRIOR_QUARTER');
    expect(missing.allThreeIncreased).toBe(false);
  });

  it('rejects invalid totals and missing groups without inventing an increase', () => {
    const invalid = buildOwnershipHistory([
      holding('Jun 2026', 50, 10, 10, 30), holding('Sep 2026', 60, 20, 20, 30)
    ], { asOf });
    expect(invalid.status).toBe('INVALID_TOTAL');
    expect(invalid.changesPp.promoters).toBeNull();
    const missingPromoters = buildOwnershipHistory([
      holding('Jun 2026', null, 40, 30, 30), holding('Sep 2026', null, 41, 31, 28)
    ], { asOf });
    expect(missingPromoters.status).toBe('COMPARABLE');
    expect(missingPromoters.changesPp.promoters).toBeNull();
    expect(missingPromoters.allThreeIncreased).toBe(false);
  });

  it('uses the latest import for a duplicate quarter and keeps history sorted by quarter', () => {
    const report = buildOwnershipHistory([
      holding('Sep 2026', 51, 11, 11, 27, '2026-10-20'),
      holding('Jun 2026', 50, 10, 10, 30),
      holding('Sep 2026', 52, 12, 10, 26, '2026-11-20')
    ], { asOf });
    expect(report.history.map(row => row.quarter)).toEqual(['Sep 2026', 'Jun 2026']);
    expect(report.changesPp).toEqual({ promoters: 2, fiis: 2, diis: 0 });
    expect(report.allThreeIncreased).toBe(false);
  });

  it('distinguishes official exchange Reg 31 XBRL sources from secondary imports', () => {
    const official = buildOwnershipHistory([
      { ...holding('Jun 2026', 74.86, 6.2, 7.3, 11.64), source_url: 'https://nsearchives.nseindia.in/corporate/xbrl/SHP_1.xml', source_sha256: 'a'.repeat(64) },
      { ...holding('Sep 2026', 74.73, 6.63, 7.44, 11.2), source_url: 'https://nsearchives.nseindia.in/corporate/xbrl/SHP_2.xml', source_sha256: 'b'.repeat(64) },
    ], { asOf });
    expect(official.sourceStatus).toBe('OFFICIAL_EXCHANGE_REG31');
    expect(official.changesPp.fiis).toBe(0.43);
  });
});
