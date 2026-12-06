import { expect, it } from 'vitest';
import { replayIntegratedStatement } from '../services/xbrl/integratedStatementReplay.js';

const filing = { symbol: 'EXAMPLE', basis: 'consolidated', periodEnd: '2026-09-30' };
const xml = `<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:link="http://www.xbrl.org/2003/linkbase"
   xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:ind="http://www.sebi.gov.in/in-capmkt" xmlns:iso4217="http://www.xbrl.org/2003/iso4217">
  <link:schemaRef xlink:href="in-capmkt-ent-2026-01-31.xsd"/>
  <xbrli:unit id="INR"><xbrli:measure>iso4217:INR</xbrli:measure></xbrli:unit>
  <xbrli:context id="OneD"><xbrli:period><xbrli:startDate>2026-07-01</xbrli:startDate><xbrli:endDate>2026-09-30</xbrli:endDate></xbrli:period></xbrli:context>
  <xbrli:context id="FourD"><xbrli:period><xbrli:startDate>2026-04-01</xbrli:startDate><xbrli:endDate>2026-09-30</xbrli:endDate></xbrli:period></xbrli:context>
  <ind:Symbol contextRef="OneD">EXAMPLE</ind:Symbol>
  <ind:DateOfStartOfReportingPeriod contextRef="OneD">2026-07-01</ind:DateOfStartOfReportingPeriod>
  <ind:DateOfEndOfReportingPeriod contextRef="OneD">2026-09-30</ind:DateOfEndOfReportingPeriod>
  <ind:NatureOfReportStandaloneConsolidated contextRef="OneD">Consolidated</ind:NatureOfReportStandaloneConsolidated>
  <ind:DescriptionOfPresentationCurrency contextRef="OneD">INR</ind:DescriptionOfPresentationCurrency>
  <ind:RevenueFromOperations contextRef="OneD" unitRef="INR">7500000</ind:RevenueFromOperations>
  <ind:RevenueFromOperations contextRef="FourD" unitRef="INR">14000000</ind:RevenueFromOperations>
  <ind:ProfitLossForPeriod contextRef="OneD" unitRef="INR">900000</ind:ProfitLossForPeriod>
  <ind:ProfitOrLossAttributableToOwnersOfParent contextRef="OneD" unitRef="INR">800000</ind:ProfitOrLossAttributableToOwnersOfParent>
  <ind:ProfitOrLossAttributableToNonControllingInterests contextRef="OneD" unitRef="INR">100000</ind:ProfitOrLossAttributableToNonControllingInterests>
</xbrli:xbrl>`;

it('separates quarterly and YTD facts and always scales absolute INR amounts', () => {
  expect(replayIntegratedStatement(xml, filing)).toMatchObject({
    quarter: { revenueCr: 0.75, groupPatCr: 0.09, ownersPatCr: 0.08 },
    ytd: { revenueCr: 1.4, groupPatCr: null, ownersPatCr: null },
  });
});

it('rejects a different issuer, basis, period or invalid current context', () => {
  expect(() => replayIntegratedStatement(xml, { ...filing, symbol: 'OTHER' })).toThrow(/did not match/);
  expect(() => replayIntegratedStatement(xml, { ...filing, basis: 'standalone' })).toThrow(/did not match/);
  expect(() => replayIntegratedStatement(xml, { ...filing, periodEnd: '2026-06-30' })).toThrow(/did not match/);
  expect(() => replayIntegratedStatement(xml.replace('2026-07-01', '2026-04-01'), filing)).toThrow(/Discrete quarter/);
  expect(() => replayIntegratedStatement(xml.replace('iso4217:INR', 'iso4217:USD'), filing)).toThrow(/INR unit/);
});

it('matches a configured legacy symbol only when the historical XML carries the same BSE code', () => {
  const legacyFiling = { ...filing, source: 'NSE corporate financial results archive' };
  const historicalXml = xml.replace('>EXAMPLE</', '>OLD</').replace('</xbrli:xbrl>',
    '<ind:ScripCode contextRef="OneD">123456</ind:ScripCode></xbrli:xbrl>');
  const identity = { alias: 'OLD', bseCode: '123456' };
  expect(replayIntegratedStatement(historicalXml, legacyFiling, identity)).toMatchObject({ symbol: 'EXAMPLE', reportedSymbol: 'OLD' });
  expect(() => replayIntegratedStatement(historicalXml, legacyFiling, { ...identity, bseCode: '999999' })).toThrow(/did not match/);
  expect(() => replayIntegratedStatement(historicalXml, filing, identity)).toThrow(/did not match/);
});

it('holds contradictory facts and leaves owners profit empty if the filing omits it', () => {
  const conflict = xml.replace('</xbrli:xbrl>', '<ind:RevenueFromOperations contextRef="OneD" unitRef="INR">7600000</ind:RevenueFromOperations></xbrli:xbrl>');
  expect(() => replayIntegratedStatement(conflict, filing)).toThrow(/Conflicting revenue/);
  const noOwners = xml.replace(/<ind:ProfitOrLossAttributableToOwnersOfParent[^<]+<\/ind:ProfitOrLossAttributableToOwnersOfParent>/, '');
  expect(replayIntegratedStatement(noOwners, filing).quarter.ownersPatCr).toBeNull();
});

it('withholds owners PAT when it does not reconcile to group PAT and non-controlling interest', () => {
  const mismatch = xml.replace('>800000</', '>799000</');
  expect(replayIntegratedStatement(mismatch, filing).quarter).toMatchObject({
    groupPatCr: 0.09, ownersPatCr: null, reportedOwnersPatCr: 0.0799, ownersPatStatus: 'ATTRIBUTION_MISMATCH',
  });
});

// A revenue target stated on total income ("we have achieved around INR 971 crores", the 9M total income, INOX Feb 2025) is judged
// on total income: revenue from operations alone made a 99.75% delivery look like a 96.7% miss (2026-12-05 review)
it('reads other income and total income beside revenue, and marks the replay version', () => {
  const withIncome = xml.replace('</xbrli:xbrl>', `<ind:OtherIncome contextRef="FourD" unitRef="INR">600000</ind:OtherIncome>
  <ind:Income contextRef="FourD" unitRef="INR">14600000</ind:Income></xbrli:xbrl>`);
  const statement = replayIntegratedStatement(withIncome, filing);
  expect(statement.replayVersion).toBe(3);
  expect(statement.ytd).toMatchObject({ revenueCr: 1.4, otherIncomeCr: 0.06, totalIncomeCr: 1.46 });
  // total income that does not add up from its parts is not trusted
  const broken = withIncome.replace('>14600000<', '>15000000<');
  expect(replayIntegratedStatement(broken, filing).ytd).toMatchObject({ otherIncomeCr: null, totalIncomeCr: null, ebitdaCr: null });
  // a filing without the rows leaves them empty
  expect(replayIntegratedStatement(xml, filing).quarter).toMatchObject({ otherIncomeCr: null, totalIncomeCr: null, ebitdaCr: null });
});

it('derives EBITDA excluding other income from XBRL PBT before exceptional items, finance costs, depreciation and verified other income', () => {
  const withEbitda = xml.replace('</xbrli:xbrl>', `<ind:OtherIncome contextRef="FourD" unitRef="INR">600500000</ind:OtherIncome>
  <ind:Income contextRef="FourD" unitRef="INR">22870100000</ind:Income>
  <ind:ProfitBeforeExceptionalItemsAndTax contextRef="FourD" unitRef="INR">5288400000</ind:ProfitBeforeExceptionalItemsAndTax>
  <ind:ProfitBeforeTax contextRef="FourD" unitRef="INR">5369700000</ind:ProfitBeforeTax>
  <ind:FinanceCosts contextRef="FourD" unitRef="INR">130400000</ind:FinanceCosts>
  <ind:DepreciationDepletionAndAmortisationExpense contextRef="FourD" unitRef="INR">607600000</ind:DepreciationDepletionAndAmortisationExpense>
  </xbrli:xbrl>`)
    .replace('<ind:RevenueFromOperations contextRef="FourD" unitRef="INR">14000000</ind:RevenueFromOperations>',
      '<ind:RevenueFromOperations contextRef="FourD" unitRef="INR">22269600000</ind:RevenueFromOperations>');
  const statement = replayIntegratedStatement(withEbitda, filing);
  expect(statement.replayVersion).toBe(3);
  // 528.84 + 13.04 + 60.76 - 60.05 = 542.59 Cr (ignores post-associate/exceptional PBT 536.97)
  expect(statement.ytd.ebitdaCr).toBeCloseTo(542.59, 6);
  // Without verified total income, EBITDA excluding other income stays null
  const noTotalIncome = withEbitda.replace('<ind:Income contextRef="FourD" unitRef="INR">22870100000</ind:Income>', '');
  expect(replayIntegratedStatement(noTotalIncome, filing).ytd.ebitdaCr).toBeNull();
});
