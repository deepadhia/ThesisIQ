import { describe, expect, it } from 'vitest';
import { discoverNseShareholdingXbrl, parseReg31ShareholdingXbrl } from '../services/shareholding-xbrl.service.js';

function buildShpXml({
  symbol = 'INOXINDIA',
  dateOfReport = '2026-09-30',
  promoterPct = '0.7473',
  fiiPct = '0.0663',
  diiPct = '0.0744',
  nonInstPct = '0.1120',
  otherPct = '0',
  totalPct = '1',
  totalShares = 90923800,
  promoterShares = 67947285,
  fiiShares = 6028248,
  diiShares = 6764731,
  nonInstShares = 10183536,
  otherShares = 0,
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:in-bse-shp="http://www.bseindia.com/xbrl/shp/2023-03-31/in-bse-shp">
  <xbrli:context id="ShareholdingOfPromoterAndPromoterGroup_ContextI">
    <xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="in-bse-shp:CategoryOfShareholdersAxis">in-bse-shp:ShareholdingOfPromoterAndPromoterGroupMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
  </xbrli:context>
  <xbrli:context id="InstitutionsForeign_ContextI">
    <xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="in-bse-shp:CategoryOfShareholdersAxis">in-bse-shp:InstitutionsForeignMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
  </xbrli:context>
  <xbrli:context id="InstitutionsDomestic_ContextI">
    <xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="in-bse-shp:CategoryOfShareholdersAxis">in-bse-shp:InstitutionsDomesticMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
  </xbrli:context>
  <xbrli:context id="NonInstitutions_ContextI">
    <xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="in-bse-shp:CategoryOfShareholdersAxis">in-bse-shp:NonInstitutionsMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
  </xbrli:context>
  <xbrli:context id="NonPromoterNonPublic_ContextI">
    <xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="in-bse-shp:CategoryOfShareholdersAxis">in-bse-shp:NonPromoterNonPublicMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
  </xbrli:context>
  <xbrli:context id="ShareholdingPattern_ContextI">
    <xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="in-bse-shp:CategoryOfShareholdersAxis">in-bse-shp:ShareholdingPatternMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
  </xbrli:context>
  <in-bse-shp:Symbol contextRef="MainD">${symbol}</in-bse-shp:Symbol>
  <in-bse-shp:DateOfReport contextRef="MainI">${dateOfReport}</in-bse-shp:DateOfReport>
  <in-bse-shp:NumberOfShares contextRef="ShareholdingOfPromoterAndPromoterGroup_ContextI">${promoterShares}</in-bse-shp:NumberOfShares>
  <in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares contextRef="ShareholdingOfPromoterAndPromoterGroup_ContextI">${promoterPct}</in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares>
  <in-bse-shp:NumberOfShares contextRef="InstitutionsForeign_ContextI">${fiiShares}</in-bse-shp:NumberOfShares>
  <in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares contextRef="InstitutionsForeign_ContextI">${fiiPct}</in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares>
  <in-bse-shp:NumberOfShares contextRef="InstitutionsDomestic_ContextI">${diiShares}</in-bse-shp:NumberOfShares>
  <in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares contextRef="InstitutionsDomestic_ContextI">${diiPct}</in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares>
  <in-bse-shp:NumberOfShares contextRef="NonInstitutions_ContextI">${nonInstShares}</in-bse-shp:NumberOfShares>
  <in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares contextRef="NonInstitutions_ContextI">${nonInstPct}</in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares>
  <in-bse-shp:NumberOfShares contextRef="NonPromoterNonPublic_ContextI">${otherShares}</in-bse-shp:NumberOfShares>
  <in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares contextRef="NonPromoterNonPublic_ContextI">${otherPct}</in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares>
  <in-bse-shp:NumberOfShares contextRef="ShareholdingPattern_ContextI">${totalShares}</in-bse-shp:NumberOfShares>
  <in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares contextRef="ShareholdingPattern_ContextI">${totalPct}</in-bse-shp:ShareholdingAsAPercentageOfTotalNumberOfShares>
</xbrli:xbrl>`;
}

describe('official NSE Reg 31 XBRL shareholding parser', () => {
  it('parses Promoter, FII, DII, Public and denominator from official SEBI XBRL', () => {
    const parsed = parseReg31ShareholdingXbrl(buildShpXml(), { expectedSymbol: 'INOXINDIA' });
    expect(parsed.symbol).toBe('INOXINDIA');
    expect(parsed.periodEnd).toBe('2026-09-30');
    expect(parsed.quarter).toBe('Sep 2026');
    expect(parsed.promoters).toBe(74.73);
    expect(parsed.fiis).toBe(6.63);
    expect(parsed.diis).toBe(7.44);
    expect(parsed.public_holding).toBe(11.2);
    expect(parsed.others).toBe(0);
    expect(parsed.totalShares).toBe(90923800);
    expect(parsed.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects XML whose symbol does not match or whose share denominator does not reconcile', () => {
    expect(() => parseReg31ShareholdingXbrl(buildShpXml({ symbol: 'OTHERCO' }), { expectedSymbol: 'INOXINDIA' }))
      .toThrow(/symbol mismatch/i);
    expect(() => parseReg31ShareholdingXbrl(buildShpXml({ fiiPct: '0.2500' }), { expectedSymbol: 'INOXINDIA' }))
      .toThrow(/outside 99/i);
    expect(() => parseReg31ShareholdingXbrl(buildShpXml({ totalShares: 50000000 }), { expectedSymbol: 'INOXINDIA' }))
      .toThrow(/denominator mismatch/i);
  });

  it('discovers only official nsearchives XBRL URLs sorted newest-first', async () => {
    const rows = await discoverNseShareholdingXbrl('INOXINDIA', {
      fetcher: async () => ({
        ok: true,
        json: async () => ([
          { symbol: 'INOXINDIA', date: '30-JUN-2026', broadcastDate: '13-JUL-2026 16:16:41', xbrl: 'https://nsearchives.nseindia.in/corporate/xbrl/SHP_JUN.xml' },
          { symbol: 'INOXINDIA', date: '30-SEP-2026', broadcastDate: '19-OCT-2026 16:13:44', xbrl: 'https://nsearchives.nseindia.in/corporate/xbrl/SHP_SEP.xml' },
          { symbol: 'INOXINDIA', date: '31-MAR-2026', xbrl: 'https://evil.example.com/SHP.xml' },
          { symbol: 'OTHER', date: '30-SEP-2026', xbrl: 'https://nsearchives.nseindia.in/corporate/xbrl/OTHER.xml' },
        ]),
      }),
    });
    expect(rows.map((r) => r.periodEnd)).toEqual(['2026-09-30', '2026-06-30']);
    expect(rows[0].xbrlUrl).toBe('https://nsearchives.nseindia.in/corporate/xbrl/SHP_SEP.xml');
  });

  it('skips non-quarter-end event-driven Reg 31 dates and recognizes EmployeeBenefitsTrusts as others', async () => {
    const xmlWithTrust = buildShpXml({
      promoterPct: '0.5588', promoterShares: 5588,
      fiiPct: '0.1178', fiiShares: 1178,
      diiPct: '0.0490', diiShares: 490,
      nonInstPct: '0.2614', nonInstShares: 2614,
      otherPct: '0.0130', otherShares: 130,
      totalShares: 10000,
    }).replace(/NonPromoterNonPublic_ContextI/g, 'EmployeeBenefitsTrusts_ContextI');
    const parsed = parseReg31ShareholdingXbrl(xmlWithTrust, { expectedSymbol: 'INOXINDIA' });
    expect(parsed.others).toBe(1.3);
    expect(parsed.promoters + parsed.fiis + parsed.diis + parsed.public_holding + parsed.others).toBeCloseTo(100, 1);

    const rows = await discoverNseShareholdingXbrl('INOXINDIA', {
      fetcher: async () => ({
        ok: true,
        json: async () => ([
          { symbol: 'INOXINDIA', date: '07-NOV-2025', xbrl: 'https://nsearchives.nseindia.in/corporate/xbrl/MIDQ.xml' },
          { symbol: 'INOXINDIA', date: '30-SEP-2026', xbrl: 'https://nsearchives.nseindia.in/corporate/xbrl/Q2.xml' },
        ]),
      }),
    });
    expect(rows.map((r) => r.periodEnd)).toEqual(['2026-09-30']);
  });
});
