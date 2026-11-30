import { describe, it, expect } from 'vitest';
import { evaluateUniversalFinancialHealth, evaluateDualLayerActionGate } from '../services/thesis-gate-evaluator.service.js';
import { extractDeterministicFinancials } from '../services/financial-validator.service.js';
import { extractDeterministicCashFlow } from '../services/cash-flow-analyzer.service.js';
import { formatValuationSection } from '../workers/quarterly-deepdive-worker.js';

describe('Profit Contraction & Value Trap Invariants (JSLL / Universal Health)', () => {
  describe('evaluateUniversalFinancialHealth', () => {
    it('verified PAT contraction returns FAIL immediately, never UNAVAILABLE even if revenue YoY or EBITDA is null', () => {
      const fin = {
        isFinancialResult: true,
        revenue: 235.13,
        revenueYoYGrowthPct: null, // missing or corrupted comparison column
        ebitdaMarginPct: null,
        patConsolidated: 36.34,
        patYoYGrowthPct: -38.19
      };

      const health = evaluateUniversalFinancialHealth(fin);
      expect(health.status).toBe('FAIL');
      expect(health.passed).toBe(false);
      expect(health.reason).toBe('PAT contraction (-38.19% YoY)');
    });

    it('profit-to-loss turnaround returns FAIL immediately even if revenue growth is null', () => {
      const fin = {
        isFinancialResult: true,
        revenue: 100,
        revenueYoYGrowthPct: null,
        ebitdaMarginPct: null,
        patConsolidated: -5,
        patYoYGrowthPct: null,
        patTurnaround: 'PROFIT_TO_LOSS'
      };

      const health = evaluateUniversalFinancialHealth(fin);
      expect(health.status).toBe('FAIL');
      expect(health.passed).toBe(false);
      expect(health.reason).toBe('Swung from profit to loss YoY');
    });

    it('growing PAT still requires verified revenue and EBITDA to pass', () => {
      const fin = {
        isFinancialResult: true,
        revenue: 200,
        revenueYoYGrowthPct: null,
        ebitdaMarginPct: null,
        patConsolidated: 50,
        patYoYGrowthPct: 25
      };

      const health = evaluateUniversalFinancialHealth(fin);
      expect(health.status).toBe('UNAVAILABLE');
      expect(health.passed).toBe(false);
      expect(health.reason).toContain('Revenue YoY growth rate unavailable');
    });
  });

  describe('evaluateDualLayerActionGate on Profit Breakdown', () => {
    it('verified PAT collapse (-38%) triggers REASSESS THESIS and THESIS_DEVIATION, capping conviction at <= 4', () => {
      const fin = {
        isFinancialResult: true,
        revenue: 235.13,
        revenueYoYGrowthPct: null,
        ebitdaMarginPct: null,
        patConsolidated: 36.34,
        patYoYGrowthPct: -38.19
      };

      const gate = evaluateDualLayerActionGate({
        ticker: 'JSLL',
        financialData: fin,
        proposedAction: 'HOLD',
        llmConviction: 7,
        financialsRequired: true
      });

      expect(gate.finalAction).toBe('REASSESS THESIS');
      expect(gate.statusClassification).toBe('THESIS_DEVIATION');
      expect(gate.calibratedConviction).toBeLessThanOrEqual(4);
      expect(gate.decisionExplanation).toContain('PAT contraction (-38.19% YoY)');
    });
  });

  describe('incomeIdentity decimal recovery in financial validator', () => {
    it('recovers dropped decimal point in other income using revenue + otherIncome = totalIncome identity', () => {
      // Real JSLL text layout:
      // Revenue: 23512.91 current, 18984.51 year-ago
      // Other income: 14449 (dropped decimal point, should be 144.49)
      // Total income: 19129.00
      const text = `
STATEMENT OF STANDALONE UNAUDITED FINANCIAL RESULTS FOR THE QUARTER ENDED SEPTEMBER 30, 2026
(Rs. in Lakhs)
Particulars 30.09.2026 30.06.2026 30.09.2025
1. Income
a. Revenue from operations 23512.91 22440.48 18984.51
b. Other income (231.22) 1401.51 14449
Total Income 23281.69 23841.99 19129.00
2. Expenses
Finance costs 404.12 347.19 434.60
Depreciation and amortization expense 1642.98 1532.78 1039.86
Total Expenses 18357.57 15108.42 11252.85
Profit before tax 4924.12 8733.57 7876.45
Tax expense 1717.81 2137.61 2052.33
Profit for the period 3206.31 6595.96 5824.12
`;
      const fin = extractDeterministicFinancials(text, { periodEndHint: '2026-09-30' });
      expect(fin).not.toBeNull();
      expect(fin.revenue).toBe(235.13); // Lakhs to Cr
      expect(fin.revenueYoYGrowthPct).toBe(23.85); // 23512.91 vs 18984.51
    });
  });

  describe('Cash Flow OCR typo tolerance (JSLL real layout)', () => {
    it('extracts Net Operating Cash Flow even with PDF OCR typo "aotivitica"', () => {
      const text = `
CONSOLIDATED STATEMENT OF CASH FLOWS
FOR THE SIX MONTHS ENDED 30 SEPTEMBER 2026
(Amount in Rs. lacs)
Particulars 30 September 2026 30 September 2025
Cash flows from operating activities
Profit before tax 13,705.72 14,723.65
Cash generated from operating activities post working capital changes 13,282.98 16,648.94
Income tax paid (4,532.80) (2,779.40)
Net cash generated from operating aotivitica (A) 8,750.18 13,869.54
B. Cash flow from investing activities
Purchase of property. plant and equipment (1,365.85) (2,446.56)
`;
      const cf = extractDeterministicCashFlow(text);
      expect(cf).not.toBeNull();
      expect(cf.operatingCashFlowCr).toBe(87.5); // 8,750.18 lacs = 87.50 Cr
      expect(cf.operatingCashFlowPriorCr).toBe(138.7); // 13,869.54 lacs = 138.70 Cr
      expect(cf.capexCr).toBe(13.66);
      expect(cf.freeCashFlowCr).toBe(73.84);
    });
  });

  describe('Value Trap Warning in Live Valuation Alert Digest', () => {
    it('flags value trap warning instead of attractive entry valuation when quarterly profit contracted', () => {
      const marketData = {
        share_price: 342.1,
        market_cap: 4294,
        pe_ratio: 18.2,
        roce_pct: 64.4
      };
      const fin = {
        patYoYGrowthPct: -38.19,
        isYoYDecline: true
      };

      const valText = formatValuationSection(marketData, fin);
      expect(valText).toContain('18.2x');
      expect(valText).not.toContain('attractive entry valuation');
      expect(valText).toMatch(/value trap risk|profit contracted/i);
    });

    it('keeps attractive entry note when profit is expanding and intact', () => {
      const marketData = {
        share_price: 300,
        market_cap: 3000,
        pe_ratio: 18.2,
        roce_pct: 25
      };
      const fin = {
        patYoYGrowthPct: 35,
        isYoYDecline: false
      };

      const valText = formatValuationSection(marketData, fin);
      expect(valText).toContain('attractive entry valuation');
    });
  });
});
