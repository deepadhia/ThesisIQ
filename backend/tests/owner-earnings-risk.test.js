import { describe, it, expect } from 'vitest';
import { findForwardOwnerEarningsRisk } from '../services/owner-earnings-risk.service.js';

describe('forward owner-earnings risk from a filing', () => {
  it('flags a quantified future EPS reduction discussed in a call', () => {
    const text = 'Management: When the business is transferred to a 51% owned subsidiary, we are expecting between 10% to 11% drop in the EPS. The consolidated revenue will remain recognised.';
    expect(findForwardOwnerEarningsRisk(text)).toMatchObject({ kind: 'FUTURE_EPS_REDUCTION', lowPct: 10, highPct: 11 });
  });
  it('does not mistake historical EPS decline or explicit denial for future dilution', () => {
    expect(findForwardOwnerEarningsRisk('EPS dropped 11% in Q2 FY27 versus last year.')).toBeNull();
    expect(findForwardOwnerEarningsRisk('Management does not expect any drop in EPS from the transfer.')).toBeNull();
  });
  it('does not use an analyst question alone as management guidance', () => {
    expect(findForwardOwnerEarningsRisk('Analyst: Could EPS drop by 10% after the transfer? Management: We cannot comment yet.')).toBeNull();
  });
});
