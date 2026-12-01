import { describe, it, expect } from 'vitest';
import { fingerprintCallEvidence, compareCallEvidenceRevision } from '../services/concall-source-revisions.service.js';

const shared = Array.from({ length: 12 }, (_, i) => `Management said quarter ${i + 1} included a customer milestone worth INR${i + 120} crores.`).join(' ');
const eps = 'We are expecting between 10% to 11% drop in the EPS when the medical device business moves to the subsidiary.';
const first = `${shared} Within the traditional API, approximately 7% of the revenue comes from exports. ${eps}`;
const revised = `${shared} Within the traditional API, approximately 76% of the revenue comes from exports. ${eps}`;

describe('source-backed concall revisions', () => {
  it('identifies the changed numerical passage while preserving the common EPS risk', () => {
    const previous = fingerprintCallEvidence(first);
    const result = compareCallEvidenceRevision(revised, previous);
    expect(result.sameCall).toBe(true);
    expect(result.changed).toEqual(expect.arrayContaining([expect.stringMatching(/76% of the revenue comes from exports/i)]));
    expect(result.changed).not.toEqual(expect.arrayContaining([expect.stringMatching(/10% to 11% drop in the EPS/i)]));
  });
  it('does not call an unrelated call a revision and refuses incomplete evidence', () => {
    const previous = fingerprintCallEvidence(first);
    expect(compareCallEvidenceRevision('Management expects 25% growth next year. A new unit may add INR900 crores.', previous).sameCall).toBe(false);
    const mostlyShared = `${Array.from({ length: 10 }, (_, i) => `Management said quarter ${i + 1} included a customer milestone worth INR${i + 120} crores.`).join(' ')} A new segment target is INR900 crores. A different market is expected to contribute INR950 crores.`;
    expect(compareCallEvidenceRevision(mostlyShared, previous).sameCall).toBe(false);
    expect(compareCallEvidenceRevision(revised, { ...previous, complete: false }).sameCall).toBe(false);
  });
});
