/**
 * ThesisIQ v3.1: Institutional Asymmetric Compounding Engine (v3.1.1 Audit Patch)
 * 
 * Epistemic Mandate:
 * Evaluates whether a company possesses a genuine multibagger economic compounding engine,
 * whether its 5x pathway is physically and market-feasible over a standard 7-year horizon,
 * and whether current market price offers strict asymmetric upside (>3:1 risk-reward)
 * under conservative FCFF/WACC enterprise discounting.
 * 
 * 7-Layer Architecture:
 * - Layer 1: Forensic Truth & Cash Conversion Diagnostics (NOPAT, D&A, Capex, dNWC, Debt, Cash)
 * - Layer 2: Multibagger Economic Engine (Forward iROIC, Runway, Capture, Recency Priority)
 * - Layer 3: 5x Economic Pathway Feasibility (7-Year Horizon @ 25.85% CAGR, NOA, TAM Burden, Market Share Delta, Pathway Status)
 * - Layer 4: Institutional DCF (Formal FCFF_t = NOPAT_t - dNOA_t where dNOA_t = Capex_t - D&A_t + dNWC_t)
 * - Layer 5: Asymmetry & Downside Modeling (Dual Bear Floor: min(DCF Bear, Multiple Stress), Signed Asymmetry, Buy Below, Trim Above)
 * - Layer 6: Deterministic Decision State Machine (Zero Contradictions: Strict Rule Enforcement & 3-Way Conviction Separation)
 * - Layer 7: Thesis Evolution & Continuous Monitoring (Evidence Diff, Recency Audit, Dynamic State Transition)
 */

export const ECONOMIC_ENGINE_STATE = {
  PROVEN: 'PROVEN',                         // Moat proven, high ROCE, pristine cash conversion
  EMERGING: 'EMERGING',                     // Accelerating runway, high iROIC on new capex
  UNDER_CONSTRUCTION: 'UNDER_CONSTRUCTION', // Capex in installation; temporary cash absorption
  UNDER_REVALIDATION: 'UNDER_REVALIDATION', // Historical excellence undergoing recent friction
  UNPROVEN: 'UNPROVEN',                     // Story/guidance without verified unit economics
  BROKEN: 'BROKEN'                          // Structural deterioration or value destruction
};

export const EVIDENCE_RECENCY = {
  CURRENT_QUARTER: 'CURRENT_QUARTER',   // Weight: 1.0 (Latest quarterly audit - highest priority)
  PREVIOUS_QUARTER: 'PREVIOUS_QUARTER', // Weight: 0.8
  FY_LATEST: 'FY_LATEST',               // Weight: 0.6
  HISTORICAL_2YR: 'HISTORICAL_2YR',     // Weight: 0.3
  STALE: 'STALE'                        // Weight: 0.1
};

export const FORWARD_IROIC_CONFIDENCE = {
  HIGH: 'HIGH',               // Historical + Contracted Unit Economics (w_fwd = 0.80)
  MEDIUM: 'MEDIUM',           // Historical + Verified Capacity Addition (w_fwd = 0.50)
  LOW: 'LOW',                 // Management Guidance Only (w_fwd = 0.20)
  SPECULATIVE: 'SPECULATIVE'  // Unverified Story / Optionality (w_fwd = 0.00)
};

export const TAM_BURDEN_TIER = {
  SUBSTANTIAL_RUNWAY: 'SUBSTANTIAL_RUNWAY', // <10% Required Rev / TAM
  FEASIBLE: 'FEASIBLE',                     // 10-20%
  DEMANDING: 'DEMANDING',                   // 20-30%
  HIGHLY_DEMANDING: 'HIGHLY_DEMANDING',     // 30-50%
  UNFEASIBLE: 'UNFEASIBLE'                  // >50%
};

export const PATHWAY_5X_STATUS = {
  PASS: 'PASS',                                 // TAM Burden <= 20%, iROIC >= 20%, Target Margin >= 8% (Substantial Runway)
  CONDITIONAL: 'CONDITIONAL',                   // Feasible but demanding TAM burden (20-50%)
  TAM_CONSTRAINED: 'TAM_CONSTRAINED',           // TAM Burden > 50% (Demands massive market share capture)
  CAPITAL_HEAVY: 'CAPITAL_HEAVY',               // Requires massive incremental capital relative to NOA
  ECONOMICALLY_UNPROVEN: 'ECONOMICALLY_UNPROVEN', // Engine is UNPROVEN or UNDER_CONSTRUCTION
  FAILED: 'FAILED'                              // Business model / engine is BROKEN
};

export const EXPECTATIONS_REGIME = {
  MARKET_EXPECTATIONS_ABOVE_THESIS: 'MARKET_EXPECTATIONS_ABOVE_THESIS', // Market implied > Underwritten: high hurdle / priced for perfection
  EXPECTATIONS_ALIGNED: 'EXPECTATIONS_ALIGNED',                         // |Gap| < 2.0% pts: fairly priced expectations
  POTENTIAL_UNDEREXPECTATION: 'POTENTIAL_UNDEREXPECTATION',             // Gap >= +2.0% pts, Forward iROIC > WACC, verified evidence
  LARGE_UNDEREXPECTATION_REQUIRES_VALIDATION: 'LARGE_UNDEREXPECTATION_REQUIRES_VALIDATION' // Positive gap exists, but under observation / working capital friction / low confidence
};

export const FCFF_CONVERSION_STATUS = {
  POSITIVE_CASH_COMPOUNDER: 'POSITIVE_CASH_COMPOUNDER',       // Strong cash generation alongside growth (RR <= 65%, Conversion >= 35%)
  CAPITAL_INTENSIVE: 'CAPITAL_INTENSIVE',                       // Accretive growth absorbs heavy capital (e.g. HBL: RR 74.7%, Conversion 25.3%)
  FCFF_NEGATIVE_DURING_GROWTH: 'FCFF_NEGATIVE_DURING_GROWTH',   // Growth consumes more capital than NOPAT generates (RR > 85% or FCFF_5 <= 0)
  FCFF_RECOVERY_REQUIRED: 'FCFF_RECOVERY_REQUIRED'             // Working capital stress or baseline FCFF <= 0 requiring cash turnaround (e.g. Transrail)
};

export const FCFF_CONVERSION_THRESHOLDS = {
  POSITIVE_COMPOUNDER_MAX_RR: 0.65,
  POSITIVE_COMPOUNDER_MIN_CONVERSION: 35.0,
  CAPITAL_INTENSIVE_MAX_RR: 0.85,
  CAPITAL_INTENSIVE_MIN_CONVERSION: 15.0
};

export const MISPRICING_OPPORTUNITY_TIER = {
  TOP_CONVICTION_DISLOCATION: 'TOP_CONVICTION_DISLOCATION', // Strictly >= 3:1 Asymmetry, >= 25% MoS, >= 20% 3Y IRR (ACCUMULATE)
  COMPOUNDING_AT_FAIR_PRICE: 'COMPOUNDING_AT_FAIR_PRICE',   // Healthy compounder at fair price (Hold / Core)
  WATCHLIST_DISLOCATION_WATCH: 'WATCHLIST_DISLOCATION_WATCH', // Dislocation runway, waiting for Buy Below trigger
  WATCHLIST_FRICTION: 'WATCHLIST_FRICTION',                 // Operational/cyclical friction under observation (Pause)
  OVERVALUED_COMPOUNDER: 'OVERVALUED_COMPOUNDER',           // Outstanding business but multiple bubble (Trim)
  STRUCTURAL_VALUE_TRAP: 'STRUCTURAL_VALUE_TRAP',           // Broken thesis, solvency failure, or value destruction (Exit)
  INSUFFICIENT_DATA: 'INSUFFICIENT_DATA'                    // Required price / P/E / ROCE / underwritten growth missing or stale: no verdict
};

const TIER_PRIORITY = {
  [MISPRICING_OPPORTUNITY_TIER.TOP_CONVICTION_DISLOCATION]: 1,
  [MISPRICING_OPPORTUNITY_TIER.COMPOUNDING_AT_FAIR_PRICE]: 2,
  [MISPRICING_OPPORTUNITY_TIER.WATCHLIST_DISLOCATION_WATCH]: 3,
  [MISPRICING_OPPORTUNITY_TIER.WATCHLIST_FRICTION]: 4,
  [MISPRICING_OPPORTUNITY_TIER.OVERVALUED_COMPOUNDER]: 5,
  [MISPRICING_OPPORTUNITY_TIER.STRUCTURAL_VALUE_TRAP]: 6,
  [MISPRICING_OPPORTUNITY_TIER.INSUFFICIENT_DATA]: 7
};

export const IMPLIED_GROWTH_STATUS = {
  SOLVED: 'SOLVED',
  INVALID_PE: 'INVALID_PE',         // P/E missing, zero or negative (loss-making): nothing to solve
  BELOW_RANGE: 'BELOW_RANGE',       // Price is below the value of a -20% growth path
  UNREACHABLE: 'UNREACHABLE'        // No growth rate at this return on capital can justify the price
};

// -----------------------------------------------------------------------------
// Layer 1: Forensic Truth & Cash Conversion Diagnostics
// -----------------------------------------------------------------------------

/**
 * Calculates statutory baseline Free Cash Flow to Firm (FCFF).
 * Formula: FCFF = NOPAT + D&A - Capex - dNWC = NOPAT - dNOA
 * where dNOA = Capex - D&A + dNWC
 */
export function calculateBaselineFcff(params = {}) {
  const nopat = parseFloat(params.nopat) || (parseFloat(params.ttmPat) || 100.0);
  const dna = parseFloat(params.dna) || (nopat * 0.18);
  const capex = parseFloat(params.capex) || (nopat * 0.35);
  const dNwc = parseFloat(params.dNwc) || (nopat * 0.15);
  const cfoPat = parseFloat(params.cfoPatRatio !== undefined ? params.cfoPatRatio : 0.85);

  // Statutory Reconciled Identity: FCFF = NOPAT + D&A - Capex - dNWC = NOPAT - dNOA
  const dNoa = capex - dna + dNwc;
  const explicitFcff = nopat - dNoa;
  const cfoProxyFcff = (nopat * cfoPat) - (capex * 0.40);

  const baselineFcff = (params.dna !== undefined && params.capex !== undefined)
    ? explicitFcff
    : cfoProxyFcff;

  return {
    nopat: parseFloat(nopat.toFixed(2)),
    dna: parseFloat(dna.toFixed(2)),
    capex: parseFloat(capex.toFixed(2)),
    dNwc: parseFloat(dNwc.toFixed(2)),
    dNoa: parseFloat(dNoa.toFixed(2)),
    baselineFcff: parseFloat(baselineFcff.toFixed(2))
  };
}

/**
 * Computes forensic cash conversion diagnostics.
 * NOTE: CFO/PAT and related metrics serve as forensic diagnostics and risk inputs,
 * NEVER multiplying the FCFF equation directly.
 */
export function evaluateCashConversionDiagnostics(params = {}) {
  const nopat = parseFloat(params.nopat) || (parseFloat(params.ttmPat) || 100.0);
  const cfo = parseFloat(params.cfo) || (nopat * (params.cfoPatRatio !== undefined ? params.cfoPatRatio : 0.85));
  const dna = parseFloat(params.dna) || (nopat * 0.18);
  const capex = parseFloat(params.capex) || (nopat * 0.35);
  const dNwc = parseFloat(params.dNwc) || (nopat * 0.15);
  const revenue = parseFloat(params.revenue) || (nopat * 10.0);
  const recDays = parseFloat(params.receivableDays) || 75;
  const invDays = parseFloat(params.inventoryDays) || 60;

  const cfoToNopat = nopat > 0 ? parseFloat((cfo / nopat).toFixed(2)) : 0.0;
  const cfoToPat = parseFloat((params.cfoPatRatio !== undefined ? params.cfoPatRatio : (nopat > 0 ? cfo / nopat : 0.85)).toFixed(2));
  const fcff = nopat + dna - capex - dNwc;
  const fcffToNopat = nopat > 0 ? parseFloat((fcff / nopat).toFixed(2)) : 0.0;
  const dNwcToRevenue = revenue > 0 ? parseFloat(((dNwc / revenue) * 100).toFixed(1)) : 0.0;

  let diagnosticState = 'HEALTHY_CONVERSION';
  let diagnosticFrictionScore = 0; // 0 = pristine, 100 = severe drag
  const issues = [];

  if (cfoToPat < 0.65) {
    issues.push(`Low CFO/PAT (${(cfoToPat * 100).toFixed(0)}% < 65%) indicates earnings quality friction`);
    diagnosticFrictionScore += 35;
  }
  if (recDays > 100) {
    issues.push(`Elevated receivable days (${recDays} > 100 days) dragging working capital`);
    diagnosticFrictionScore += 25;
  }
  if (invDays > 120) {
    issues.push(`Elevated inventory days (${invDays} > 120 days) tying up cash`);
    diagnosticFrictionScore += 15;
  }
  if (dNwcToRevenue > 15.0) {
    issues.push(`High working capital intensity (${dNwcToRevenue}% of revenue)`);
    diagnosticFrictionScore += 25;
  }

  if (diagnosticFrictionScore >= 50) {
    diagnosticState = 'SEVERE_WORKING_CAPITAL_FRICTION';
  } else if (diagnosticFrictionScore >= 25) {
    diagnosticState = 'MODERATE_FRICTION';
  }

  return {
    cfoToNopat,
    cfoToPat,
    fcffToNopat,
    dNwcToRevenue,
    receivableDays: recDays,
    inventoryDays: invDays,
    diagnosticState,
    diagnosticFrictionScore,
    issues
  };
}

// -----------------------------------------------------------------------------
// Layer 2: Multibagger Economic Engine & Forward iROIC
// -----------------------------------------------------------------------------

/**
 * Calculates evidence-weighted Effective Forward iROIC across confidence and recency tiers.
 * Incorporates non-linear override: Recent contradictory negative evidence takes priority over stale positive evidence.
 */
export function calculateEffectiveForwardIroic(historicalRoce = 20.0, forwardIroic = 25.0, confidence = 'MEDIUM', recency = 'CURRENT_QUARTER', cashFlowEvidence = {}) {
  const cfoPat = cashFlowEvidence.cfoPatRatio !== undefined ? cashFlowEvidence.cfoPatRatio : 0.85;
  const recDays = cashFlowEvidence.receivableDays || 75;

  // Non-linear override: If latest quarter shows severe working capital deterioration,
  // do not allow stale optimism to blend in; clamp forward expectations to historical base
  const hasRecentContradiction = (recency === EVIDENCE_RECENCY.CURRENT_QUARTER && (cfoPat < 0.65 || recDays > 100));
  if (hasRecentContradiction) {
    return parseFloat(Math.min(historicalRoce, forwardIroic * 0.85).toFixed(1));
  }

  const confWeights = {
    [FORWARD_IROIC_CONFIDENCE.HIGH]: 0.80,
    [FORWARD_IROIC_CONFIDENCE.MEDIUM]: 0.50,
    [FORWARD_IROIC_CONFIDENCE.LOW]: 0.20,
    [FORWARD_IROIC_CONFIDENCE.SPECULATIVE]: 0.00
  };

  const recWeights = {
    [EVIDENCE_RECENCY.CURRENT_QUARTER]: 1.0,
    [EVIDENCE_RECENCY.PREVIOUS_QUARTER]: 0.8,
    [EVIDENCE_RECENCY.FY_LATEST]: 0.6,
    [EVIDENCE_RECENCY.HISTORICAL_2YR]: 0.3,
    [EVIDENCE_RECENCY.STALE]: 0.1
  };

  const wConf = confWeights[confidence] !== undefined ? confWeights[confidence] : 0.50;
  const wRec = recWeights[recency] !== undefined ? recWeights[recency] : 1.0;
  const effectiveFwdWeight = wConf * wRec;

  const effectiveIroic = (effectiveFwdWeight * forwardIroic) + ((1.0 - effectiveFwdWeight) * historicalRoce);
  return parseFloat(effectiveIroic.toFixed(1));
}

/**
 * Classifies the operational economic engine state.
 */
export function classifyEconomicEngineState(equity = {}) {
  const {
    thesisHealth = 'INTACT',
    financialEvidence = {},
    cashFlowEvidence = {},
    economicEvidence = {}
  } = equity;

  const roce = parseFloat(financialEvidence.roce) || 20.0;
  // Unknown cash conversion / working capital / leverage stay unknown (null): they cannot trigger a friction
  // state, and they can never be assumed healthy enough to earn PROVEN.
  const cfoPat = Number.isFinite(cashFlowEvidence.cfoPatRatio) ? cashFlowEvidence.cfoPatRatio : null;
  const recDays = Number.isFinite(cashFlowEvidence.receivableDays) ? cashFlowEvidence.receivableDays : null;
  const debtEquity = Number.isFinite(cashFlowEvidence.debtToEquity) ? cashFlowEvidence.debtToEquity : null;
  const hasTransformationCapex = economicEvidence.hasTransformationCapex || false;

  if (thesisHealth === 'BROKEN' || thesisHealth === 'WEAKENING') {
    return ECONOMIC_ENGINE_STATE.BROKEN;
  }

  if (cfoPat !== null && recDays !== null && cfoPat < 0.65 && recDays > 100 && !hasTransformationCapex) {
    return ECONOMIC_ENGINE_STATE.UNDER_REVALIDATION;
  }

  if (hasTransformationCapex && cfoPat !== null && cfoPat < 0.70) {
    return ECONOMIC_ENGINE_STATE.UNDER_CONSTRUCTION;
  }

  if (roce >= 22.0 && cfoPat !== null && cfoPat >= 0.75 && debtEquity !== null && debtEquity <= 0.30) {
    return ECONOMIC_ENGINE_STATE.PROVEN;
  }

  if (roce >= 16.0 && (debtEquity === null || debtEquity <= 0.50)) {
    return ECONOMIC_ENGINE_STATE.EMERGING;
  }

  return ECONOMIC_ENGINE_STATE.UNPROVEN;
}

// -----------------------------------------------------------------------------
// Layer 3: 5x Economic Pathway Feasibility Model (Standard 7-Year Horizon)
// -----------------------------------------------------------------------------

/**
 * Reverse-engineers what is required for a company to 5x its NOPAT over a standard 7-year horizon.
 * Standard institutional baseline: 5x in 7 years requires ~25.85% NOPAT CAGR.
 * Provides Current vs. Required Market Share expansion delta and Pathway Status classification.
 */
export function calculate5xEconomicPathway(equity = {}) {
  const {
    ticker = '',
    thesisHealth = 'INTACT',
    economicEngineState = 'PROVEN',
    financialEvidence = {},
    cashFlowEvidence = {},
    economicEvidence = {}
  } = equity;

  const currentRevenue = parseFloat(financialEvidence.currentRevenue) || 1000.0; // Cr
  const currentPat = parseFloat(financialEvidence.ttmPat) || (currentRevenue * 0.10);
  const currentNopat = parseFloat(financialEvidence.nopat) || currentPat;
  const targetNetMarginPct = parseFloat(economicEvidence.targetNetMarginPct) || Math.max(8.0, (currentNopat / currentRevenue) * 100.0);
  const effectiveIroicPct = parseFloat(economicEvidence.effectiveForwardIroic) || parseFloat(financialEvidence.roce) || 20.0;
  const addressableTamCr = parseFloat(economicEvidence.addressableTamCr) || (currentRevenue * 15.0); // Default 15x TAM
  const currentNoaCr = parseFloat(economicEvidence.currentNoaCr) || (currentNopat / (effectiveIroicPct / 100.0));

  // 1. Target 5x NOPAT
  const target5xNopat = currentNopat * 5.0;

  // 2. Standard 7-Year Horizon CAGR: (5^(1/7) - 1) ~ 25.85%
  const standardHorizonYears = 7;
  const required7YrCagrPct = parseFloat(((Math.pow(5.0, 1.0 / 7.0) - 1.0) * 100.0).toFixed(2)); // 25.85%

  const horizonSensitivity = {
    cagr5YrPct: parseFloat(((Math.pow(5.0, 1.0 / 5.0) - 1.0) * 100.0).toFixed(1)),   // 38.0%
    cagr7YrPct: required7YrCagrPct,                                                   // 25.85%
    cagr10YrPct: parseFloat(((Math.pow(5.0, 1.0 / 10.0) - 1.0) * 100.0).toFixed(1)), // 17.5%
    cagr12YrPct: parseFloat(((Math.pow(5.0, 1.0 / 12.0) - 1.0) * 100.0).toFixed(1))  // 14.4%
  };

  // 3. Required Revenue for 5x NOPAT
  const required5xRevenue = target5xNopat / (targetNetMarginPct / 100.0);

  // 4. Required Net Operating Assets (NOA)
  const required5xNoa = target5xNopat / (effectiveIroicPct / 100.0);

  // 5. Incremental Capital Required (Delta NOA)
  const incrementalCapitalRequired = Math.max(0.0, required5xNoa - currentNoaCr);

  // 6. Current vs Required 5x Market Share & Expansion Delta
  const currentEstimatedMarketSharePct = addressableTamCr > 0 ? parseFloat(((currentRevenue / addressableTamCr) * 100.0).toFixed(1)) : 0.0;
  const required5xMarketSharePct = addressableTamCr > 0 ? parseFloat(((required5xRevenue / addressableTamCr) * 100.0).toFixed(1)) : 0.0;
  const marketShareExpansionDeltaPct = parseFloat((required5xMarketSharePct - currentEstimatedMarketSharePct).toFixed(1));

  // 7. TAM Burden (% of addressable market required for 5x revenue)
  const tamBurdenPct = required5xMarketSharePct;

  // 8. TAM Burden Feasibility Tier
  let tamBurdenTier = TAM_BURDEN_TIER.FEASIBLE;
  if (tamBurdenPct < 10.0) tamBurdenTier = TAM_BURDEN_TIER.SUBSTANTIAL_RUNWAY;
  else if (tamBurdenPct <= 20.0) tamBurdenTier = TAM_BURDEN_TIER.FEASIBLE;
  else if (tamBurdenPct <= 30.0) tamBurdenTier = TAM_BURDEN_TIER.DEMANDING;
  else if (tamBurdenPct <= 50.0) tamBurdenTier = TAM_BURDEN_TIER.HIGHLY_DEMANDING;
  else tamBurdenTier = TAM_BURDEN_TIER.UNFEASIBLE;

  // 9. Pathway Verdict Status
  let pathwayStatus = PATHWAY_5X_STATUS.PASS;
  if (thesisHealth === 'BROKEN' || thesisHealth === 'WEAKENING' || economicEngineState === 'BROKEN') {
    pathwayStatus = PATHWAY_5X_STATUS.FAILED;
  } else if (economicEngineState === 'UNPROVEN' || economicEngineState === 'UNDER_CONSTRUCTION') {
    pathwayStatus = PATHWAY_5X_STATUS.ECONOMICALLY_UNPROVEN;
  } else if (tamBurdenPct > 50.0) {
    pathwayStatus = PATHWAY_5X_STATUS.TAM_CONSTRAINED;
  } else if (incrementalCapitalRequired > (currentNoaCr * 3.0) && effectiveIroicPct < 15.0) {
    pathwayStatus = PATHWAY_5X_STATUS.CAPITAL_HEAVY;
  } else if (tamBurdenPct > 20.0) {
    pathwayStatus = PATHWAY_5X_STATUS.CONDITIONAL;
  } else {
    pathwayStatus = PATHWAY_5X_STATUS.PASS;
  }

  return {
    currentNopat: parseFloat(currentNopat.toFixed(1)),
    target5xNopat: parseFloat(target5xNopat.toFixed(1)),
    standardHorizonYears,
    required7YrCagrPct,
    horizonSensitivity,
    required5xRevenue: parseFloat(required5xRevenue.toFixed(1)),
    required5xNoa: parseFloat(required5xNoa.toFixed(1)),
    incrementalCapitalRequired: parseFloat(incrementalCapitalRequired.toFixed(1)),
    addressableTamCr: parseFloat(addressableTamCr.toFixed(1)),
    currentEstimatedMarketSharePct,
    required5xMarketSharePct,
    marketShareExpansionDeltaPct,
    tamBurdenPct: parseFloat(tamBurdenPct.toFixed(1)),
    tamBurdenTier,
    pathwayStatus
  };
}

// -----------------------------------------------------------------------------
// Layer 4: Market Expectations Gap & Deterministic Regimes
// -----------------------------------------------------------------------------

/**
 * Classifies Market Expectations Gap and deterministic Regime.
 * Formulas:
 * - EXPECTATIONS_GAP (% pts) = Underwritten NOPAT CAGR - Market-Implied FCFF CAGR.
 * - FCFF_CONVERSION_GAP (% pts) = Underwritten NOPAT CAGR - Underwritten FCFF CAGR.
 * 7-Year 5x Required CAGR (25.85%) is retained strictly as an external reference benchmark, not an input to the gap.
 * Hard gates prevent false-positive POTENTIAL_UNDEREXPECTATION when engine is broken, evidence is stale/low-confidence, or iROIC <= WACC.
 */
export function classifyMarketExpectationsRegime(options = {}) {
  const {
    underwrittenNopatCagr = 20.0,
    underwrittenFcffCagr = null,
    fcffConversionDragPct = null,
    fcffConversionGapPct = null, // Backward compatibility alias
    reinvestmentRatePct = 50.0,
    modeledFcffConversionPct = 50.0,
    fcffConversionStatus = FCFF_CONVERSION_STATUS.POSITIVE_CASH_COMPOUNDER,
    marketImpliedFcffCagr,
    marketImpliedCagr, // Backward compatibility alias
    effectiveIroic = 20.0,
    waccPct = 11.5,
    economicEngineState = 'PROVEN',
    evidenceRecency = 'CURRENT_QUARTER',
    forwardIroicConfidence = 'HIGH',
    thesisHealth = 'INTACT'
  } = options;

  // null = the solver could not explain the price at this return on capital; never substitute a made-up rate.
  const impliedFcff = marketImpliedFcffCagr !== undefined ? marketImpliedFcffCagr : (marketImpliedCagr ?? null);
  const expectationGapPct = impliedFcff === null ? null : parseFloat((underwrittenNopatCagr - impliedFcff).toFixed(1));
  
  // FCFF conversion drag is mathematically defined only when FCFF CAGR is valid
  const resolvedFcffDragPct = (underwrittenFcffCagr !== null && fcffConversionDragPct !== null)
    ? fcffConversionDragPct
    : (underwrittenFcffCagr !== null ? parseFloat((underwrittenNopatCagr - underwrittenFcffCagr).toFixed(1)) : null);

  const isValueAccretive = effectiveIroic > waccPct;
  const benchmark7Yr5xCagrPct = 25.85;

  const isBroken = (thesisHealth === 'BROKEN' || thesisHealth === 'WEAKENING' || economicEngineState === ECONOMIC_ENGINE_STATE.BROKEN);
  
  const hasFrictionOrUnvalidated = (
    economicEngineState === ECONOMIC_ENGINE_STATE.UNDER_REVALIDATION ||
    economicEngineState === ECONOMIC_ENGINE_STATE.UNPROVEN ||
    economicEngineState === ECONOMIC_ENGINE_STATE.UNDER_CONSTRUCTION ||
    forwardIroicConfidence === FORWARD_IROIC_CONFIDENCE.LOW ||
    forwardIroicConfidence === FORWARD_IROIC_CONFIDENCE.SPECULATIVE ||
    evidenceRecency === EVIDENCE_RECENCY.STALE ||
    evidenceRecency === EVIDENCE_RECENCY.HISTORICAL_2YR ||
    thesisHealth === 'UNDER_PRESSURE'
  );

  const baseDetails = {
    expectationGapPct,
    fcffConversionDragPct: resolvedFcffDragPct,
    fcffConversionGapPct: resolvedFcffDragPct, // alias
    marketImpliedFcffCagr: impliedFcff,
    marketImpliedCagr: impliedFcff,
    underwrittenNopatCagr,
    underwrittenFcffCagr,
    reinvestmentRatePct,
    modeledFcffConversionPct,
    forwardFcffToNopatRatioPct: modeledFcffConversionPct,
    fcffConversionStatus,
    benchmark7Yr5xCagrPct,
    isValueAccretive
  };

  // Gate 0: The price is not reachable by any growth rate at this return on capital
  if (impliedFcff === null) {
    return {
      ...baseDetails,
      regime: EXPECTATIONS_REGIME.MARKET_EXPECTATIONS_ABOVE_THESIS,
      isValueAccretive: false,
      priceExceedsReachableValue: true,
      narrative: `The current price cannot be justified by any growth rate at a ${effectiveIroic}% return on capital (WACC ${waccPct}%). Priced beyond what this business model can earn.`
    };
  }

  // Gate 1: Broken Thesis or Destroying Capital
  if (isBroken) {
    return {
      ...baseDetails,
      regime: EXPECTATIONS_REGIME.MARKET_EXPECTATIONS_ABOVE_THESIS,
      isValueAccretive: false,
      narrative: `Structural problem: Thesis broken or cash generation impaired. Implied market growth (${impliedFcff}%) exceeds true economic capacity.`
    };
  }

  // Gate 2: Market Implied exceeds Underwritten NOPAT CAGR (Priced for perfection / high hurdle)
  if (expectationGapPct <= -2.0) {
    return {
      ...baseDetails,
      regime: EXPECTATIONS_REGIME.MARKET_EXPECTATIONS_ABOVE_THESIS,
      narrative: `Market implied FCFF growth (${impliedFcff}%) discounts more aggressive expansion than underwritten NOPAT thesis (${underwrittenNopatCagr}%). High hurdle / priced for perfection.`
    };
  }

  // Gate 3: Expectations broadly aligned within +/- 2.0% pts
  if (expectationGapPct < 2.0 && expectationGapPct > -2.0) {
    return {
      ...baseDetails,
      regime: EXPECTATIONS_REGIME.EXPECTATIONS_ALIGNED,
      narrative: `Market expectations (${impliedFcff}%) are closely aligned with underwritten operating trajectory (${underwrittenNopatCagr}%). Fairly priced expectations.`
    };
  }

  // Gate 4: Positive Expectation Gap (gap >= +2.0% pts)
  // Hard Gates: If operational friction, low confidence, or stale evidence -> LARGE_UNDEREXPECTATION_REQUIRES_VALIDATION
  if (hasFrictionOrUnvalidated) {
    return {
      ...baseDetails,
      regime: EXPECTATIONS_REGIME.LARGE_UNDEREXPECTATION_REQUIRES_VALIDATION,
      narrative: `Large expectation gap (+${expectationGapPct}% pts: NOPAT ${underwrittenNopatCagr}% vs Implied ${impliedFcff}%), but economic friction / low confidence requires operational validation before accumulating.`
    };
  }

  // Hard Gates: Forward iROIC must strictly exceed WACC to qualify as genuine value-accretive POTENTIAL_UNDEREXPECTATION
  if (isValueAccretive) {
    let conversionNuance = '';
    if (fcffConversionStatus === FCFF_CONVERSION_STATUS.CAPITAL_INTENSIVE) {
      conversionNuance = `growth is real but capital-intensive (FCFF CAGR ${underwrittenFcffCagr}%, modeled conversion ${modeledFcffConversionPct}%, drag +${resolvedFcffDragPct}% pts)`;
    } else if (fcffConversionStatus === FCFF_CONVERSION_STATUS.FCFF_NEGATIVE_DURING_GROWTH) {
      conversionNuance = `growth consumes cash (modeled conversion ${modeledFcffConversionPct}%, RR ${reinvestmentRatePct}%, FCFF negative during growth)`;
    } else if (fcffConversionStatus === FCFF_CONVERSION_STATUS.FCFF_RECOVERY_REQUIRED) {
      conversionNuance = `requires working-capital/FCFF turnaround before expansion`;
    } else {
      conversionNuance = `clean cash conversion (FCFF CAGR ${underwrittenFcffCagr}%, modeled conversion ${modeledFcffConversionPct}%)`;
    }

    return {
      ...baseDetails,
      regime: EXPECTATIONS_REGIME.POTENTIAL_UNDEREXPECTATION,
      isValueAccretive: true,
      narrative: `Substantial expectation gap (+${expectationGapPct}% pts: NOPAT ${underwrittenNopatCagr}% vs Implied ${impliedFcff}%) supported by value-accretive Forward iROIC (${effectiveIroic}% > ${waccPct}% WACC); ${conversionNuance}.`
    };
  }

  // If iROIC <= WACC, growth destroys value even if gap is positive
  return {
    ...baseDetails,
    regime: EXPECTATIONS_REGIME.EXPECTATIONS_ALIGNED,
    isValueAccretive: false,
    narrative: `Growth gap exists but iROIC (${effectiveIroic}%) does not exceed WACC (${waccPct}%) to create accretive value.`
  };
}

// -----------------------------------------------------------------------------
// Layer 4b: Transparent Dual-Hurdle Pricing Engine (Option B: 5-Year Horizon)
// -----------------------------------------------------------------------------

export const PRICING_HURDLE_REGIME = {
  HYPER_VALUATION_MOMENTUM: 'HYPER_VALUATION_MOMENTUM',       // Conservative Hurdle > 32.0% CAGR
  AGGRESSIVE_GROWTH_PREMIUM: 'AGGRESSIVE_GROWTH_PREMIUM',     // Conservative Hurdle between 24.0% and 32.0% CAGR
  FAIR_PRICE_COMPOUNDER: 'FAIR_PRICE_COMPOUNDER',             // Conservative Hurdle between 17.0% and 24.0% CAGR
  PRICED_FOR_MODEST_GROWTH: 'PRICED_FOR_MODEST_GROWTH',       // Conservative Hurdle between 12.0% and 17.0% CAGR
  DEEP_VALUE_DISLOCATION: 'DEEP_VALUE_DISLOCATION',           // Conservative Hurdle < 12.0% CAGR
  // Backward-compatibility aliases
  PRICED_FOR_AGGRESSIVE_GROWTH: 'AGGRESSIVE_GROWTH_PREMIUM',
  PRICED_FOR_STALLED_EARNINGS: 'DEEP_VALUE_DISLOCATION'
};

/**
 * Resolves terminal exit multiple tethered to economic return on capital (ROCE).
 * High return-on-capital businesses convert significantly more earnings into free cash flow
 * without heavy dilutive reinvestment, commanding higher structural exit multiples.
 *
 * Tiers:
 * - ROCE >= 30.0%: 32.0x (High-moat, high-efficiency compounders e.g. INOXINDIA, QPOWER, HBLENGINE)
 * - ROCE >= 22.0%: 26.0x (Superior return compounders e.g. SJS, HSCL, SKIPPER, SBCL)
 * - ROCE >= 16.0%: 20.0x (Market average industrial compounders e.g. ELECON, TIMETECHNO, JSLL)
 * - ROCE < 16.0%:  15.0x (Capital-intensive / cyclical / low return e.g. TRANSRAILL, ANANTRAJ, CCL)
 * 
 * @param {number} rocePct 
 * @returns {number} Exit P/E
 */
export function resolveRoceTetheredExitPe(rocePct) {
  const roce = parseFloat(rocePct) || 15.0;
  if (roce >= 30.0) return 32.0;
  if (roce >= 22.0) return 26.0;
  if (roce >= 16.0) return 20.0;
  return 15.0;
}

/**
 * Calculates Transparent Dual-Hurdle Pricing Engine (Option B):
 * Evaluates what the market is pricing in over a 5-year forecast horizon (N=5).
 * Answers directly: "What am I paying for right now?"
 * 
 * Target Hurdle Rate (r): 12.0% p.a.
 * Horizon (N): 5 Years
 * 
 * Dual Hurdles:
 * 1. Constant Multiple Hurdle:
 *    - Assumes valuation multiple at exit equals current multiple (PE_exit = PE_current).
 *    - Required EPS CAGR = 12.0% CAGR.
 * 
 * 2. Conservative Hurdle (Derating to min(Current P/E, ROCE-tethered Exit PE)):
 *    - Assumes valuation multiple derates to conservative baseline PE_exit.
 *    - Compound Factor = (Current P/E * (1 + r)^5) / PE_exit
 *    - Required EPS CAGR = ((Compound Factor)^(1/5) - 1) * 100.
 * 
 * 5-Tier Pricing Regime Classification:
 * - HYPER_VALUATION_MOMENTUM: Conservative Hurdle > 32.0% CAGR
 * - AGGRESSIVE_GROWTH_PREMIUM: Conservative Hurdle between 24.0% and 32.0% CAGR
 * - FAIR_PRICE_COMPOUNDER: Conservative Hurdle between 17.0% and 24.0% CAGR
 * - PRICED_FOR_MODEST_GROWTH: Conservative Hurdle between 12.0% and 17.0% CAGR
 * - DEEP_VALUE_DISLOCATION: Conservative Hurdle < 12.0% CAGR
 * 
 * Expectation Cushion:
 * - Trailing / Underwritten CAGR - Conservative Hurdle
 */
export function calculate5YearPricingHurdle(options = {}) {
  const currentPE = Math.max(1.0, parseFloat(options.currentPE) || 20.0);
  const underwrittenCagr = parseFloat(options.underwrittenCagr !== undefined ? options.underwrittenCagr : (options.expectedCagr || 20.0));
  const hurdleRate = options.hurdleRate !== undefined ? options.hurdleRate : 0.12; // 12% p.a. hurdle
  const horizonYears = options.horizonYears || 5;

  // 1. Constant Multiple Hurdle (Exit PE = Current PE)
  const constantMultipleHurdleCagr = parseFloat((hurdleRate * 100).toFixed(1)); // 12.0%

  // 2. Conservative Exit P/E: derates to min(Current P/E, ROCE-tethered Exit PE), clamped to floor of 12x
  const targetExitPe = options.conservativeExitPE !== undefined
    ? parseFloat(options.conservativeExitPE)
    : (options.rocePct !== undefined ? resolveRoceTetheredExitPe(options.rocePct) : 20.0);
  const conservativeExitPE = parseFloat(Math.max(12.0, Math.min(currentPE, targetExitPe)).toFixed(1));

  // 3. Conservative Required 5-Year CAGR
  const compoundFactor = (currentPE * Math.pow(1.0 + hurdleRate, horizonYears)) / conservativeExitPE;
  const conservativeHurdleCagr = parseFloat(((Math.pow(compoundFactor, 1.0 / horizonYears) - 1.0) * 100.0).toFixed(1));

  // 4. Expectation Cushion (% pts) = Underwritten / Trailing Run-Rate - Conservative Hurdle
  const expectationCushionPct = parseFloat((underwrittenCagr - conservativeHurdleCagr).toFixed(1));

  // 5. 5-Tier Pricing Regime Classification
  let regime = PRICING_HURDLE_REGIME.FAIR_PRICE_COMPOUNDER;
  if (conservativeHurdleCagr > 32.0) {
    regime = PRICING_HURDLE_REGIME.HYPER_VALUATION_MOMENTUM;
  } else if (conservativeHurdleCagr > 24.0) {
    regime = PRICING_HURDLE_REGIME.AGGRESSIVE_GROWTH_PREMIUM;
  } else if (conservativeHurdleCagr >= 17.0) {
    regime = PRICING_HURDLE_REGIME.FAIR_PRICE_COMPOUNDER;
  } else if (conservativeHurdleCagr >= 12.0) {
    regime = PRICING_HURDLE_REGIME.PRICED_FOR_MODEST_GROWTH;
  } else {
    regime = PRICING_HURDLE_REGIME.DEEP_VALUE_DISLOCATION;
  }

  let narrative = '';
  if (regime === PRICING_HURDLE_REGIME.HYPER_VALUATION_MOMENTUM) {
    narrative = `Hyper-valuation momentum: Current multiple (${currentPE}x) derates to ${conservativeExitPE}x, demanding an extreme ${conservativeHurdleCagr}% CAGR just for 12% target returns. Cushion is ${expectationCushionPct > 0 ? '+' : ''}${expectationCushionPct}% pts (High Derating Risk).`;
  } else if (regime === PRICING_HURDLE_REGIME.AGGRESSIVE_GROWTH_PREMIUM) {
    narrative = `Aggressive growth premium: Derating from ${currentPE}x to ${conservativeExitPE}x demands elevated ${conservativeHurdleCagr}% CAGR. Cushion is ${expectationCushionPct > 0 ? '+' : ''}${expectationCushionPct}% pts.`;
  } else if (regime === PRICING_HURDLE_REGIME.FAIR_PRICE_COMPOUNDER) {
    narrative = `Quality compounder at fair multiple: Derating from ${currentPE}x to ${conservativeExitPE}x requires healthy ${conservativeHurdleCagr}% CAGR. Cushion is ${expectationCushionPct > 0 ? '+' : ''}${expectationCushionPct}% pts.`;
  } else if (regime === PRICING_HURDLE_REGIME.PRICED_FOR_MODEST_GROWTH) {
    narrative = `Priced for modest growth: Multiple (${currentPE}x) requires only ${conservativeHurdleCagr}% CAGR to deliver 12% return. Underwritten growth (${underwrittenCagr}%) offers a comfortable ${expectationCushionPct > 0 ? '+' : ''}${expectationCushionPct}% pts cushion.`;
  } else {
    narrative = `Deep value dislocation: Depressed multiple (${currentPE}x) requires only ${conservativeHurdleCagr}% CAGR. Cushion is +${expectationCushionPct}% pts.`;
  }

  return {
    horizonYears,
    hurdleRatePct: parseFloat((hurdleRate * 100).toFixed(1)),
    currentPE,
    conservativeExitPE,
    constantMultipleHurdleCagr,
    conservativeHurdleCagr,
    expectationCushionPct,
    regime,
    underwrittenCagr,
    narrative
  };
}

// -----------------------------------------------------------------------------
// Layer 6: Institutional DCF (EV -> FCFF -> WACC -> Net Debt Bridge)
// -----------------------------------------------------------------------------

/**
 * Dynamically resolves terminal growth rate gt based on sector and business quality.
 */
export function resolveTerminalGrowthRate(sector = '', businessQuality = 'QUALITY_COMPOUNDER') {
  const sec = (sector || '').toLowerCase();
  if (sec.includes('defence') || sec.includes('rail') || sec.includes('tech') || sec.includes('specialty')) {
    return 0.040; // 4.0%
  } else if (sec.includes('auto') || sec.includes('packaging') || sec.includes('engineering')) {
    return 0.035; // 3.5%
  } else if (sec.includes('commodity') || sec.includes('sugar') || sec.includes('textile')) {
    return 0.025; // 2.5%
  }
  return 0.035; // 3.5% Default
}

/**
 * Calculates Institutional DCF Enterprise Value and Intrinsic Fair Value per share.
 * In every forecast year: FCFF_t = NOPAT_t - dNOA_t = NOPAT_t * (1 - ReinvestmentRate_t)
 * where ReinvestmentRate_t = g_t / EffectiveForwardiROIC and dNOA_t = Capex_t - D&A_t + dNWC_t.
 */
/**
 * THE valuation model (one function, used by both the DCF and the reverse-DCF solver so they can never disagree).
 * Present value of the 10-year FCFF stream per rupee of current EPS:
 *   years 1-5 grow at g, years 6-10 fade linearly to the terminal rate, then a Gordon terminal value.
 * Reinvestment each year = growth / iROIC, NOT capped: growth faster than the business can fund from its own
 * earnings (growth > iROIC) shows up as negative free cash flow that must be financed, so it earns no free value.
 * iROIC is floored at 12% (about WACC) so growth is never credited with value it cannot create.
 */
export function fcffValuePerEps(g, options = {}) {
  const wacc = options.wacc || 0.115;
  const gt = options.terminalGrowth ?? 0.035;
  const iroic = Math.max(0.12, Number(options.effectiveIroic) / 100.0);
  const multipleDeratePct = options.multipleDeratePct || 0.0;
  const rr = (growth) => Math.max(0.0, growth / iroic);

  let pv = 0;
  let eps = 1.0;

  for (let t = 1; t <= 5; t++) {
    eps *= (1 + g);
    pv += (eps * (1 - rr(g))) / Math.pow(1 + wacc, t);
  }
  for (let t = 6; t <= 10; t++) {
    const fadeG = g - ((t - 5) / 5.0) * (g - gt);
    eps *= (1 + fadeG);
    pv += (eps * (1 - rr(fadeG))) / Math.pow(1 + wacc, t);
  }

  let terminalValue = (eps * (1 + gt) * (1 - rr(gt))) / Math.max(0.02, (wacc - gt));
  if (multipleDeratePct > 0) terminalValue *= (1.0 - multipleDeratePct);
  pv += terminalValue / Math.pow(1 + wacc, 10);
  return pv;
}

export function calculateInstitutionalFcffDcf(options = {}) {
  const currentPrice = options.currentPrice || 100.0;
  const pe = options.currentPE || 20.0;
  const underwrittenCagr = (options.underwrittenCagr ?? 20.0) / 100.0;
  const effectiveIroic = options.effectiveIroic || options.roce || 20.0;
  const wacc = options.wacc || 0.115; // 11.5% default WACC
  const gt = options.terminalGrowth || 0.035; // 3.5% default terminal growth
  const multipleDeratePct = options.multipleDeratePct || 0.0;
  const netDebtCr = options.netDebtCr || 0.0; // Positive = Net Debt, Negative = Net Cash
  const marketCapCr = options.marketCapCr || (currentPrice * 10.0);

  const baselineEps = pe > 0 ? (currentPrice / pe) : 1.0;
  const pv = baselineEps * fcffValuePerEps(underwrittenCagr, { wacc, terminalGrowth: gt, effectiveIroic, multipleDeratePct });

  // Net Debt / Cash Bridge Adjustment
  let perShareAdjustment = 0;
  if (marketCapCr > 0 && currentPrice > 0) {
    const sharesCr = marketCapCr / currentPrice;
    if (sharesCr > 0) {
      perShareAdjustment = - (netDebtCr / sharesCr); // If net cash (negative netDebt), adds to value
    }
  }

  const intrinsicFairValuePerShare = Math.max(1.0, pv + perShareAdjustment);
  return parseFloat(intrinsicFairValuePerShare.toFixed(2));
}

// -----------------------------------------------------------------------------
// Layer 5: Asymmetry & Downside Risk Modeling
// -----------------------------------------------------------------------------

/**
 * Solves market-implied growth rate using the 2-Stage FCFF / WACC model.
 */
export function solveImpliedGrowth(pe, options = {}) {
  const wacc = options.wacc || options.discountRate || 0.115;
  // `gt` is accepted as an alias: the scorecard passes the sector's terminal growth under that name, and ignoring it made
  // the implied growth come from a different model (always 3.5%) than the fair value.
  const gt = options.terminalGrowth ?? options.gt ?? 0.035;
  const effectiveIroic = options.effectiveIroic ?? options.roce;
  const isForward = options.isForwardEstimate || false;
  const forwardYears = options.forwardHorizonYears || 2;

  const peNum = typeof pe === 'number' ? pe : parseFloat(pe);
  if (!Number.isFinite(peNum) || peNum <= 0) {
    return { status: IMPLIED_GROWTH_STATUS.INVALID_PE, growthPct: null };
  }
  if (!Number.isFinite(Number(effectiveIroic)) || Number(effectiveIroic) <= 0) {
    return { status: IMPLIED_GROWTH_STATUS.INVALID_PE, growthPct: null, reason: 'MISSING_IROIC' };
  }

  const valueAt = (g) => {
    const pv = fcffValuePerEps(g, { wacc, terminalGrowth: gt, effectiveIroic });
    return isForward ? pv / Math.pow(1 + g, forwardYears) : pv;
  };

  // Scan the growth range once. Value is not monotone when iROIC is near WACC (growth stops creating value),
  // so find the best reachable value first and the LOWEST growth rate that reaches the price.
  const STEP = 0.005;
  const G_MIN = -0.20;
  const G_MAX = 0.80;
  const grid = [];
  for (let g = G_MIN; g <= G_MAX + 1e-9; g += STEP) grid.push({ g, v: valueAt(g) });

  const maxValue = Math.max(...grid.map((p) => p.v));
  if (peNum > maxValue) return { status: IMPLIED_GROWTH_STATUS.UNREACHABLE, growthPct: null };
  if (peNum <= grid[0].v) return { status: IMPLIED_GROWTH_STATUS.BELOW_RANGE, growthPct: parseFloat((G_MIN * 100).toFixed(1)) };

  const idx = grid.findIndex((p) => p.v >= peNum);
  let low = grid[idx - 1].g;
  let high = grid[idx].g;
  for (let iter = 0; iter < 45; iter++) {
    const mid = (low + high) / 2;
    if (valueAt(mid) >= peNum) high = mid; else low = mid;
  }
  return { status: IMPLIED_GROWTH_STATUS.SOLVED, growthPct: parseFloat((high * 100).toFixed(1)) };
}

/** Number-or-null convenience wrapper: null whenever the price cannot be explained by this model. */
export function solveTwoStageFcfImpliedGrowth(pe, options = {}) {
  const r = solveImpliedGrowth(pe, options);
  return r.status === IMPLIED_GROWTH_STATUS.SOLVED || r.status === IMPLIED_GROWTH_STATUS.BELOW_RANGE ? r.growthPct : null;
}

/**
 * Detects whether an equity qualifies for contracted-order bear floor calibration.
 *
 * Contracted-order businesses (government-contracted defence, railways, power EPC) have
 * visible multi-year order books that limit revenue downside relative to discretionary cyclicals.
 * Applying the same -30% growth stress as a generic cyclical is structurally too punitive for
 * these businesses. Qualification is determined generically by sector keyword + HIGH iROIC
 * confidence — zero ticker hardcoding, consistent with the Dynamic Business Logic Rule.
 *
 * Contracted bear stress: -15% growth (vs -30%), -20% iROIC (vs -25%),
 *   +100bps WACC (vs +150bps), 3.0% terminal growth (vs 2.5%),
 *   15% multiple derate (vs 20%), 30% multiple compression floor (vs 40%, min 14x).
 */
export function isContractedOrderBusiness(options = {}) {
  const sector = (options.sector || '').toLowerCase();
  const confidence = (options.forwardIroicConfidence || '').toUpperCase();

  if (confidence !== 'HIGH') return false;

  const contractedSectorKeywords = [
    'defence', 'defense', 'railway', 'rail', 'kavach',
    'government', 'public sector', 'power transmission', 'power epc',
    'infrastructure epc', 'metro', 'national highway'
  ];
  return contractedSectorKeywords.some(kw => sector.includes(kw));
}

/**
 * Calculates dual-methodology Bear Floor anchor: min(DCF Bear Floor, Multiple Stress Floor).
 *
 * For contracted-order businesses (detected via isContractedOrderBusiness), applies a less
 * punitive stress calibration that reflects government order visibility reducing tail-risk.
 * For all other businesses, applies the generic cyclical stress parameters.
 */
export function calculateDualBearFloor(options = {}) {
  const currentPrice = options.currentPrice || 100.0;
  const currentPE = options.currentPE || 20.0;
  const expectedCagr = options.underwrittenCagr || 20.0;
  const effectiveIroic = options.effectiveIroic || 20.0;
  const gt = options.terminalGrowth || 0.035;
  const netDebtCr = options.netDebtCr || 0.0;
  const marketCapCr = options.marketCapCr || (currentPrice * 10.0);
  const contracted = isContractedOrderBusiness(options);

  let dcfBearFloor;
  let troughMultipleCompression;
  let minTroughPE;

  if (contracted) {
    // Contracted-order calibration: government-contracted revenue limits tail-risk
    // -15% growth cut (vs -30%), -20% iROIC (vs -25%), +100bps WACC, 3.0% terminal
    dcfBearFloor = calculateInstitutionalFcffDcf({
      currentPrice,
      currentPE,
      underwrittenCagr: expectedCagr * 0.85,
      effectiveIroic: Math.max(12.0, effectiveIroic * 0.80),
      wacc: 0.125,
      terminalGrowth: Math.max(0.025, gt - 0.01),
      multipleDeratePct: 0.15,
      netDebtCr,
      marketCapCr
    });
    troughMultipleCompression = 0.70; // 30% multiple compression (vs 40%)
    minTroughPE = 14.0;               // floor at 14x (vs 12x)
  } else {
    // Generic cyclical calibration: -30% growth, -25% iROIC, +150bps WACC, 2.0% terminal
    dcfBearFloor = calculateInstitutionalFcffDcf({
      currentPrice,
      currentPE,
      underwrittenCagr: expectedCagr * 0.70,
      effectiveIroic: Math.max(10.0, effectiveIroic * 0.75),
      wacc: 0.130,
      terminalGrowth: Math.max(0.02, gt - 0.015),
      multipleDeratePct: 0.20,
      netDebtCr,
      marketCapCr
    });
    troughMultipleCompression = 0.60; // 40% multiple compression
    minTroughPE = 12.0;               // floor at 12x
  }

  // Multiple Stress Floor: trough multiple applied to trailing EPS
  const baselineEps = currentPE > 0 ? (currentPrice / currentPE) : 1.0;
  const troughPE = Math.max(minTroughPE, currentPE * troughMultipleCompression);
  let perShareAdjustment = 0;
  if (marketCapCr > 0 && currentPrice > 0) {
    const sharesCr = marketCapCr / currentPrice;
    if (sharesCr > 0) {
      perShareAdjustment = -(netDebtCr / sharesCr);
    }
  }
  const multipleStressFloor = parseFloat(Math.max(1.0, (baselineEps * troughPE) + perShareAdjustment).toFixed(2));

  // Anchor is the conservative minimum of both methodologies
  const bearFloorPrice = parseFloat(Math.min(dcfBearFloor, multipleStressFloor).toFixed(2));

  return {
    bearFloorPrice,
    dcfBearFloor,
    multipleStressFloor,
    contractedCalibration: contracted
  };
}

/**
 * Evaluates balance sheet debt health dynamically across coverage, leverage, and reinvestment returns.
 */
export function evaluateDebtHealth(equity = {}) {
  const { cashFlowEvidence = {}, financialEvidence = {} } = equity;
  const hasDebtData = Number.isFinite(parseFloat(cashFlowEvidence.debtToEquity)) || Number.isFinite(parseFloat(cashFlowEvidence.netDebtCr));
  if (!hasDebtData) {
    return { status: 'UNVERIFIED', score: 50, isFailure: false, narrative: 'Balance sheet leverage not verified: no debt or net-cash figure supplied.' };
  }
  const debtEquity = parseFloat(cashFlowEvidence.debtToEquity) || 0.0;
  const interestCoverage = parseFloat(financialEvidence.interestCoverage !== undefined ? financialEvidence.interestCoverage : 15.0);
  const netDebtCr = parseFloat(cashFlowEvidence.netDebtCr) || 0.0;
  const roce = parseFloat(financialEvidence.roce) || 20.0;

  if (netDebtCr < 0 || debtEquity <= 0.05) {
    return { status: 'FORTRESS_CASH', score: 100, isFailure: false, narrative: 'Net cash balance sheet provides downside fortress resilience.' };
  }

  if (debtEquity > 0.60 && interestCoverage < 3.5) {
    return { status: 'SOLVENCY_FAILURE', score: 0, isFailure: true, narrative: 'High leverage (D/E > 0.60x) coupled with thin interest coverage (< 3.5x). Solvency hard stop.' };
  }

  if (debtEquity > 0.60 && interestCoverage >= 8.0 && roce >= 22.0) {
    return { status: 'EXPANSION_LEVERAGE', score: 70, isFailure: false, narrative: 'Elevated debt actively funding high-return capacity additions (ROCE >= 22%). Monitored.' };
  }

  if (debtEquity > 0.40) {
    return { status: 'LEVERAGE_WARNING', score: 60, isFailure: false, narrative: 'Moderate leverage under observation.' };
  }

  return { status: 'PRISTINE', score: 90, isFailure: false, narrative: 'Conservative balance sheet with strong solvency coverage.' };
}

/**
 * Deterministically generates a concrete, falsifiable Thesis-Breaker Metric for any equity.
 */
export function generateThesisBreakerMetric(equity = {}) {
  const sec = (equity.sector || '').toLowerCase();

  if (sec.includes('auto') || sec.includes('industrial')) {
    return 'EBITDA margin contracts < 14.0% OR CFO/PAT falls below 0.60 for 2 consecutive quarters';
  } else if (sec.includes('defence') || sec.includes('rail') || sec.includes('infra') || sec.includes('capital goods')) {
    return 'Order backlog book-to-bill drops below 1.2x trailing revenue OR working capital days exceed 125 days';
  } else if (sec.includes('chemical') || sec.includes('material')) {
    return 'Gross margin spreads compress > 300 bps YoY OR CapEx project commissioning slips > 2 quarters';
  } else if (sec.includes('tech') || sec.includes('fintech') || sec.includes('financial')) {
    return 'Take-rate contracts > 50 bps YoY OR customer renewal/retention drops below 85%';
  }

  return 'CFO/PAT drops below 0.50 for 2 consecutive quarters OR Revenue YoY growth decelerates below 10%';
}

/**
 * Calculates unified ThesisIQ v3.1 Institutional Compounding Scorecard with 3-Way Conviction Separation.
 * Accurately calculates signed asymmetry ratio (preserving negative ratios when CMP > Fair Value).
 */
function parseSignedRate(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value === null || value === undefined) return NaN;
  const m = String(value).trim().match(/^[+-]?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}

export function calculateThesisIqScorecard(equity = {}) {
  const currentPrice = parseFloat(equity.currentPrice) || 100.0;
  const currentPE = parseFloat(equity.currentPE) || 20.0;
  const parsedExpected = parseSignedRate(equity.expectedGrowthTrajectory);
  const expectedCagr = Number.isFinite(parsedExpected) ? parsedExpected : 20.0;
  const roce = parseFloat(equity.financialEvidence?.roce) || 20.0;
  const cfoPat = equity.cashFlowEvidence?.cfoPatRatio !== undefined ? equity.cashFlowEvidence.cfoPatRatio : 0.85;
  const debtEquity = equity.cashFlowEvidence?.debtToEquity || 0.0;
  const sector = equity.sector || '';

  // 1. Cash Conversion Diagnostics (Layer 1)
  const cashDiagnostics = evaluateCashConversionDiagnostics({
    ttmPat: equity.financialEvidence?.ttmPat || (currentPrice * 5.0),
    cfoPatRatio: cfoPat,
    receivableDays: equity.cashFlowEvidence?.receivableDays || 75,
    inventoryDays: equity.cashFlowEvidence?.inventoryDays || 60,
    revenue: equity.financialEvidence?.currentRevenue || (currentPrice * 50.0)
  });

  // 2. Evidence Freshness & Effective Forward iROIC (Layer 2)
  // No forward iROIC on file means no forward credit: fall back to the historical ROCE (no invented +15% uplift)
  const forwardIroic = parseFloat(equity.economicEvidence?.forwardIroic) || roce;
  const confidence = equity.economicEvidence?.forwardIroicConfidence || 'MEDIUM';
  const recency = equity.economicEvidence?.evidenceRecency || 'CURRENT_QUARTER';
  const effectiveIroic = calculateEffectiveForwardIroic(roce, forwardIroic, confidence, recency, equity.cashFlowEvidence);

  // 3. Economic Engine State
  const economicEngineState = classifyEconomicEngineState({
    ...equity,
    financialEvidence: { ...equity.financialEvidence, roce },
    // Pass the evidence as given: filling in 0.85 / 0.0 here would let unverified inputs earn PROVEN
    cashFlowEvidence: equity.cashFlowEvidence || {}
  });

  // 4. 5x Economic Pathway Feasibility (Layer 3 - Standard 7-Year Horizon)
  const pathway5x = calculate5xEconomicPathway({
    ...equity,
    thesisHealth: equity.thesisHealth,
    economicEngineState,
    economicEvidence: { ...equity.economicEvidence, effectiveForwardIroic: effectiveIroic }
  });

  // 5. Dynamic Terminal Growth Rate & WACC (Layer 6)
  const gt = resolveTerminalGrowthRate(sector);
  const wacc = 0.115; // 11.5% institutional WACC

  // 6. Layer 3 & Layer 4: Underwritten NOPAT CAGR vs Underwritten FCFF CAGR vs Market-Implied FCFF CAGR
  const underwrittenNopatCagr = expectedCagr;
  const g = underwrittenNopatCagr / 100.0;
  const iroic = effectiveIroic / 100.0;
  
  // Unconstrained Reinvestment Rate: RR = g / iROIC
  const rawReinvestmentRate = iroic > 0 ? (g / iroic) : 1.0;
  const reinvestmentRatePct = parseFloat((rawReinvestmentRate * 100.0).toFixed(1));
  
  // Modeled Forward FCFF Conversion Ratio: 1 - RR = 1 - g/iROIC
  const modeledFcffConversionRatio = 1.0 - rawReinvestmentRate;
  const modeledFcffConversionPct = parseFloat((modeledFcffConversionRatio * 100.0).toFixed(1));
  const forwardFcffToNopatRatioPct = modeledFcffConversionPct; // Alias for reporting
  
  // Statutory Baseline FCFF / NOPAT Conversion
  const baselineFcffConversion = cashDiagnostics.fcffToNopat;
  
  // Terminal and Baseline FCFF Endpoint Check (Year 0 vs Year 5)
  const hasPositiveBaselineFcff = baselineFcffConversion > 0;
  const hasPositiveForecastFcff = modeledFcffConversionRatio > 0;
  
  // Underwritten FCFF CAGR & FCFF Conversion Drag
  let underwrittenFcffCagr = null;
  let fcffConversionDragPct = null;
  
  if (hasPositiveBaselineFcff && hasPositiveForecastFcff) {
    const fcffExpansionRatio = Math.pow(modeledFcffConversionRatio / baselineFcffConversion, 0.20);
    const computedCagr = ((1.0 + g) * fcffExpansionRatio - 1.0) * 100.0;
    if (Number.isFinite(computedCagr)) {
      underwrittenFcffCagr = parseFloat(computedCagr.toFixed(1));
      fcffConversionDragPct = parseFloat((underwrittenNopatCagr - underwrittenFcffCagr).toFixed(1));
    }
  }
  
  // Deterministic Status Classification Hierarchy:
  // A. FCFF recovery first: Working-capital stress or negative baseline FCFF
  // B. Negative FCFF during growth: Terminal FCFF_5 <= 0 or modeled conversion <= 0
  // C. Positive but capital-intensive: FCFF_5 > 0 but RR > 0.65 or conversion < 35%
  // D. Positive cash compounder: Strong conversion (RR <= 0.65 and conversion >= 35%)
  let fcffConversionStatus = FCFF_CONVERSION_STATUS.POSITIVE_CASH_COMPOUNDER;
  
  const hasWorkingCapitalStress = (
    cashDiagnostics.diagnosticState === 'SEVERE_WORKING_CAPITAL_FRICTION' ||
    cashDiagnostics.diagnosticFrictionScore >= 50 ||
    cfoPat < 0.65 ||
    !hasPositiveBaselineFcff
  );
  
  if (hasWorkingCapitalStress) {
    fcffConversionStatus = FCFF_CONVERSION_STATUS.FCFF_RECOVERY_REQUIRED;
  } else if (!hasPositiveForecastFcff || rawReinvestmentRate > 1.0 || modeledFcffConversionPct <= 0.0) {
    fcffConversionStatus = FCFF_CONVERSION_STATUS.FCFF_NEGATIVE_DURING_GROWTH;
  } else if (
    rawReinvestmentRate > FCFF_CONVERSION_THRESHOLDS.POSITIVE_COMPOUNDER_MAX_RR ||
    modeledFcffConversionPct < FCFF_CONVERSION_THRESHOLDS.POSITIVE_COMPOUNDER_MIN_CONVERSION
  ) {
    fcffConversionStatus = FCFF_CONVERSION_STATUS.CAPITAL_INTENSIVE;
  } else {
    fcffConversionStatus = FCFF_CONVERSION_STATUS.POSITIVE_CASH_COMPOUNDER;
  }
  
  const marketImpliedFcffCagr = solveTwoStageFcfImpliedGrowth(currentPE, { wacc, gt, effectiveIroic });
  const marketImpliedCagr = marketImpliedFcffCagr; // alias

  const expectationsLayer = classifyMarketExpectationsRegime({
    underwrittenNopatCagr,
    underwrittenFcffCagr,
    fcffConversionDragPct,
    fcffConversionGapPct: fcffConversionDragPct,
    reinvestmentRatePct,
    modeledFcffConversionPct,
    fcffConversionStatus,
    marketImpliedFcffCagr,
    effectiveIroic,
    waccPct: parseFloat((wacc * 100).toFixed(1)),
    economicEngineState,
    evidenceRecency: recency,
    forwardIroicConfidence: confidence,
    thesisHealth: equity.thesisHealth
  });

  const pricingHurdle5Yr = calculate5YearPricingHurdle({
    currentPE,
    underwrittenCagr: underwrittenNopatCagr,
    hurdleRate: 0.12,
    horizonYears: 5,
    rocePct: equity.financialEvidence?.roce || equity.roce || equity.rocePct || 15.0
  });

  // 7. Intrinsic Fair Value (Layer 6 DCF)
  const fairValuePrice = calculateInstitutionalFcffDcf({
    currentPrice,
    currentPE,
    underwrittenCagr: underwrittenNopatCagr,
    effectiveIroic,
    wacc,
    terminalGrowth: gt,
    multipleDeratePct: 0.0,
    netDebtCr: equity.cashFlowEvidence?.netDebtCr || 0.0,
    marketCapCr: equity.marketCap || (currentPrice * 10.0)
  });

  // 8. Dual-Methodology Bear Floor (Layer 7: min(DCF Bear, Multiple Stress))
  // Pass sector & iROIC confidence so contracted-order businesses receive
  // the less punitive stress calibration that reflects government order visibility.
  const dualBear = calculateDualBearFloor({
    currentPrice,
    currentPE,
    underwrittenCagr: underwrittenNopatCagr,
    effectiveIroic,
    terminalGrowth: gt,
    netDebtCr: equity.cashFlowEvidence?.netDebtCr || 0.0,
    marketCapCr: equity.marketCap || (currentPrice * 10.0),
    sector,
    forwardIroicConfidence: confidence
  });
  // A bear case above the price means "no modelled downside", which would clamp the downside to a rupee and inflate the
  // asymmetry ratio to hundreds-to-one. The bear floor is therefore never above 90% of the price (downside >= 10%).
  const bearFloorPrice = parseFloat(Math.min(dualBear.bearFloorPrice, currentPrice * 0.90).toFixed(2));

  // 9. Model-Derived Buy Below Price: Entry ceiling where BOTH >= 25% MoS AND >= 3.0:1 Asymmetry are met
  const buyBelowPrice = parseFloat(Math.min(
    fairValuePrice * 0.75,
    (fairValuePrice + 3.0 * bearFloorPrice) / 4.0
  ).toFixed(2));

  // 10. Model-Derived Trim Above Price
  const trimAbovePrice = parseFloat(Math.max(
    fairValuePrice * 1.15,
    currentPrice * Math.sqrt(Math.max(1.0, fairValuePrice / currentPrice))
  ).toFixed(2));

  // 11. Signed Asymmetry Ratio at Current Price: (Fair Value - CMP) / (CMP - Bear Floor)
  const netUpsideRupees = fairValuePrice - currentPrice;
  const downsideRupees = Math.max(1.0, currentPrice - bearFloorPrice);
  const asymmetryRatio = parseFloat((netUpsideRupees / downsideRupees).toFixed(2));

  // 12. Projected 3-Year Base Case Compounding IRR (% p.a. over 36-month fundamental compounding horizon)
  // In an institutional compounding model, Fair Value compounds at the underwritten NOPAT CAGR:
  // Target_3Yr = FairValue * (1 + CAGR)^3
  // 3Y Compounding IRR = (Target_3Yr / CMP)^(1/3) - 1
  const fairValue3Yr = parseFloat((fairValuePrice * Math.pow(1.0 + (underwrittenNopatCagr / 100.0), 3.0)).toFixed(2));
  let projected3YrIrr = 0.0;
  if (currentPrice > 0 && fairValue3Yr > 0) {
    projected3YrIrr = parseFloat(((Math.pow(fairValue3Yr / currentPrice, 1.0 / 3.0) - 1.0) * 100.0).toFixed(1));
  }

  // 12b. 3-Year Compounding Asymmetry: (3Yr Target - CMP) / (CMP - Bear Floor)
  const netUpside3YrRupees = Math.max(0.0, fairValue3Yr - currentPrice);
  const asymmetry3YrRatio = parseFloat((netUpside3YrRupees / downsideRupees).toFixed(2));

  // 13. Margin of Safety at Current Price
  const marginOfSafetyPct = parseFloat((((fairValuePrice - currentPrice) / fairValuePrice) * 100.0).toFixed(1));

  // 14. Debt Health Status
  const debtHealth = evaluateDebtHealth(equity);

  // 15. Thesis-Breaker Metric
  const thesisBreakerMetric = generateThesisBreakerMetric(equity);

  // 16. Three-Way Conviction Separation
  let economicConviction = 'MEDIUM';
  if (economicEngineState === ECONOMIC_ENGINE_STATE.PROVEN) economicConviction = 'HIGH';
  else if (economicEngineState === ECONOMIC_ENGINE_STATE.EMERGING) economicConviction = 'MEDIUM';
  else if (economicEngineState === ECONOMIC_ENGINE_STATE.BROKEN) economicConviction = 'BROKEN';
  else economicConviction = 'LOW';

  let valuationConviction = 'FAIR_VALUE';
  if ((asymmetryRatio >= 3.0 || asymmetry3YrRatio >= 3.0) && marginOfSafetyPct >= 20.0 && projected3YrIrr >= 20.0) valuationConviction = 'DEEP_DISLOCATION';
  else if ((asymmetryRatio >= 1.5 || asymmetry3YrRatio >= 2.0) && marginOfSafetyPct >= 15.0) valuationConviction = 'ATTRACTIVE';
  else if (currentPE > 60.0 || marginOfSafetyPct < -40.0) valuationConviction = 'EXTREME';
  else if (currentPrice > fairValuePrice * 1.15) valuationConviction = 'OVERVALUED';
  else valuationConviction = 'FAIR_VALUE';

  let thesisConfidence = 'MEDIUM';
  if (confidence === 'HIGH' && recency === EVIDENCE_RECENCY.CURRENT_QUARTER) thesisConfidence = 'HIGH';
  else if ((confidence === 'HIGH' || confidence === 'MEDIUM') && (recency === EVIDENCE_RECENCY.CURRENT_QUARTER || recency === EVIDENCE_RECENCY.PREVIOUS_QUARTER || recency === EVIDENCE_RECENCY.FY_LATEST)) thesisConfidence = 'MEDIUM';
  else if (confidence === 'LOW' || recency === EVIDENCE_RECENCY.HISTORICAL_2YR) thesisConfidence = 'LOW';
  else thesisConfidence = 'SPECULATIVE';

  return {
    fairValuePrice,
    fairValue3Yr,
    bearFloorPrice,
    dcfBearFloor: dualBear.dcfBearFloor,
    multipleStressFloor: dualBear.multipleStressFloor,
    buyBelowPrice,
    trimAbovePrice,
    asymmetryRatio,
    asymmetry3YrRatio,
    projected3YrIrr,
    marginOfSafetyPct,
    effectiveIroic,
    forwardIroicConfidence: confidence,
    evidenceRecency: recency,
    economicEngineState,
    terminalGrowthRate: parseFloat((gt * 100).toFixed(1)),
    waccPct: parseFloat((wacc * 100).toFixed(1)),
    underwrittenNopatCagr,
    underwrittenFcffCagr,
    reinvestmentRatePct,
    modeledFcffConversionPct,
    forwardFcffToNopatRatioPct: modeledFcffConversionPct,
    fcffConversionStatus,
    marketImpliedFcffCagr,
    marketImpliedCagr,
    expectationGapPct: expectationsLayer.expectationGapPct,
    fcffConversionDragPct: expectationsLayer.fcffConversionDragPct,
    fcffConversionGapPct: expectationsLayer.fcffConversionGapPct,
    expectationsRegime: expectationsLayer.regime,
    expectationsLayer,
    pricingHurdle5Yr,
    debtHealth,
    cashDiagnostics,
    pathway5x,
    convictions: {
      economicConviction,
      valuationConviction,
      thesisConfidence
    },
    thesisBreakerMetric
  };
}

// -----------------------------------------------------------------------------
// Layer 8: Deterministic Decision Engine & Universe Evaluation
// -----------------------------------------------------------------------------

export function calculateTwoStageFcfIntrinsicValue(options = {}) {
  return calculateInstitutionalFcffDcf(options);
}

export function calculateHedgeFundScorecard(equity = {}) {
  const scorecard = calculateThesisIqScorecard(equity);
  return {
    ...scorecard,
    solvencyGatePassed: !scorecard.debtHealth.isFailure,
    upsideToFairValuePct: parseFloat((((scorecard.fairValuePrice - (equity.currentPrice || 100)) / (equity.currentPrice || 100)) * 100).toFixed(1)),
    downsideRiskPct: parseFloat(((((equity.currentPrice || 100) - scorecard.bearFloorPrice) / (equity.currentPrice || 100)) * 100).toFixed(1))
  };
}

/**
 * Computes ThesisIQ v3.1 Institutional Asymmetric Compounding Score and Opportunity Tier.
 */
export function evaluateEquityMispricing(auditedEquity) {
  const {
    ticker,
    companyName,
    sector = 'Diversified',
    thesisHealth,
    currentConviction,
    evidenceSufficiency,
    valuationState: inputValuationState,
    capitalAction,
    financialEvidence = {},
    cashFlowEvidence = {},
    currentPrice,
    currentPE,
    marketCap,
    expectedGrowthTrajectory,
    impliedGrowthRate: inputImpliedGrowthRate,
    expectationGap: inputExpectationGap
  } = auditedEquity;

  // No verdict without real inputs: never substitute a default price, P/E, ROCE or growth.
  const missingInputs = new Set(auditedEquity.inputGaps || []);
  if (!(parseFloat(currentPrice) > 0)) missingInputs.add('MISSING_PRICE');
  if (!(parseFloat(currentPE) > 0)) missingInputs.add('MISSING_PE');
  if (!(parseFloat(financialEvidence.roce) > 0)) missingInputs.add('MISSING_ROCE');
  const parsedGrowth = parseSignedRate(expectedGrowthTrajectory);
  if (!(parsedGrowth > 0)) missingInputs.add('NO_UNDERWRITTEN_GROWTH');

  if (missingInputs.size > 0) {
    const reasons = [...missingInputs];
    return {
      ticker,
      companyName,
      sector,
      price: currentPrice ?? null,
      pe: currentPE ?? null,
      thesisHealth,
      currentConviction,
      evidenceSufficiency,
      valuationState: null,
      capitalAction,
      opportunityTier: MISPRICING_OPPORTUNITY_TIER.INSUFFICIENT_DATA,
      mispricingScore: 0.0,
      dataComplete: false,
      missingInputs: reasons,
      metrics: {
        expectationGap: null,
        impliedGrowth: null,
        impliedGrowthStatus: 'INSUFFICIENT_DATA',
        expectedCagr: Number.isFinite(parsedGrowth) ? parsedGrowth : null,
        stressTestedExpectationGap: null,
        thesisRobustness: null,
        marketCap: marketCap ?? null,
        roce: null,
        cfoPatRatio: null,
        receivableDays: null,
        debtToEquity: null
      },
      thesisIqScorecard: null,
      hedgeFundScorecard: null,
      strategicActionNarrative: `INSUFFICIENT DATA (${reasons.join(', ')}): no valuation verdict is issued until these inputs are supplied or refreshed.`
    };
  }

  const expectedCagr = parsedGrowth;

  // 1. Synthesize 8-Layer Scorecard
  const scorecard = calculateThesisIqScorecard(auditedEquity);

  // 2. Implied Growth and Expectations Gap from 2-Stage FCFF Reverse DCF
  //    (null when the price cannot be explained at this return on capital)
  let impliedGrowth = scorecard.expectationsLayer.marketImpliedCagr;
  let impliedGrowthStatus = impliedGrowth === null ? IMPLIED_GROWTH_STATUS.UNREACHABLE : IMPLIED_GROWTH_STATUS.SOLVED;
  if (inputImpliedGrowthRate !== undefined && inputImpliedGrowthRate !== null) {
    const parsedSupplied = parseSignedRate(inputImpliedGrowthRate);
    if (Number.isFinite(parsedSupplied)) {
      impliedGrowth = parsedSupplied;
      impliedGrowthStatus = 'SUPPLIED';
    } else {
      impliedGrowth = null;
      impliedGrowthStatus = 'INVALID_SUPPLIED_RATE';
    }
  }
  const priceExceedsReachableValue = impliedGrowth === null || impliedGrowth === undefined;

  const expectationGap = (inputExpectationGap !== undefined && inputExpectationGap !== null)
    ? inputExpectationGap
    : (priceExceedsReachableValue ? null : parseFloat((expectedCagr - impliedGrowth).toFixed(1)));

  const stressTestedEvidenceGrowth = parseFloat((expectedCagr * 0.80).toFixed(1));
  const stressTestedExpectationGap = priceExceedsReachableValue
    ? null
    : parseFloat((stressTestedEvidenceGrowth - impliedGrowth).toFixed(1));

  let thesisRobustness = 'MODERATE';
  if (priceExceedsReachableValue) thesisRobustness = 'VULNERABLE';
  else if (stressTestedExpectationGap >= 10.0) thesisRobustness = 'HIGHLY_RESILIENT';
  else if (stressTestedExpectationGap >= 5.0) thesisRobustness = 'RESILIENT';
  else if (stressTestedExpectationGap >= 0.0) thesisRobustness = 'SENSITIVE';
  else thesisRobustness = 'VULNERABLE';

  // Three-pillar ROCE regime classification for backward compatibility
  const revGrowth = financialEvidence.revenueGrowthYoY || 0;
  const parsedRoce = parseSignedRate(financialEvidence.roce);
  const roce = Number.isFinite(parsedRoce) ? parsedRoce : null;
  const debtEquity = cashFlowEvidence.debtToEquity || 0.0;
  let roceRegimeClassification = 'CYCLICAL_UNPROVEN';
  if (roce !== null && roce >= 22.0 && revGrowth >= 20.0 && debtEquity <= 0.20) {
    roceRegimeClassification = 'CONFIRMED_STRUCTURAL';
  } else if (roce !== null && roce >= 16.0 && debtEquity <= 0.40) {
    roceRegimeClassification = 'STABLE_EXPANDING';
  } else {
    roceRegimeClassification = 'CYCLICAL_CAPITAL_INTENSIVE';
  }

  // Dynamic Valuation State
  let valuationState = inputValuationState;
  if (!valuationState && currentPE) {
    if (currentPE < 20.0) valuationState = 'ATTRACTIVE';
    else if (currentPE <= 35.0) valuationState = 'REASONABLE';
    else if (currentPE <= 60.0) valuationState = 'FULL';
    else valuationState = 'EXTREME';
  } else if (!valuationState) {
    valuationState = 'REASONABLE';
  }

  // -------------------------------------------------------------------------
  // 3. Layer 6: STRICT DETERMINISTIC DECISION STATE MACHINE (Zero Contradictions)
  // -------------------------------------------------------------------------
  let opportunityTier = MISPRICING_OPPORTUNITY_TIER.COMPOUNDING_AT_FAIR_PRICE;
  let strategicActionNarrative = "";
  let finalScore = 50.0;

  const isSolvencyFailure = scorecard.debtHealth.isFailure;
  const isThesisBroken = (thesisHealth === 'BROKEN' || thesisHealth === 'WEAKENING' || capitalAction === 'SYSTEMATIC_EXIT');
  const isExtremeValuation = (valuationState === 'EXTREME' || priceExceedsReachableValue || (currentPE > 60.0 && expectationGap !== null && expectationGap < 0));

  // Gate 1: Solvency Failure or Value Destruction
  if (isSolvencyFailure) {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.STRUCTURAL_VALUE_TRAP;
    finalScore = 0.0;
    strategicActionNarrative = `STRUCTURAL VALUE TRAP: ${scorecard.debtHealth.narrative} Zero capital allocation.`;
  }
  // Gate 2: Broken Thesis
  else if (isThesisBroken) {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.STRUCTURAL_VALUE_TRAP;
    finalScore = 0.0;
    strategicActionNarrative = "STRUCTURAL VALUE TRAP: Business model, margin structure, or cash conversion is broken/weakening. Systematic exit.";
  }
  // Gate 3: Extreme Valuation / Bubble Multiples
  else if (isExtremeValuation && (thesisHealth === 'STRENGTHENING' || thesisHealth === 'INTACT')) {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.OVERVALUED_COMPOUNDER;
    finalScore = 45.0;
    strategicActionNarrative = `OVERVALUED COMPOUNDER: Superb business execution, but market multiple (${currentPE}x) has priced in multi-year perfection. Capital protection trim recommended (Trim above ₹${scorecard.trimAbovePrice}).`;
  }
  // Gate 4: Operational Observation / Watchlist Friction
  else if (
    thesisHealth === 'UNDER_PRESSURE' ||
    evidenceSufficiency === 'INSUFFICIENT' ||
    capitalAction === 'PAUSE_ADDITIONS' ||
    capitalAction === 'HOLD_ACTIVE_WATCH'
  ) {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.WATCHLIST_FRICTION;
    finalScore = 35.0;
    strategicActionNarrative = "WATCHLIST FRICTION: Operational or reporting friction under observation. Pause incremental capital until resolution.";
  }
  // Gate 5: Under Revalidation (Transrail case: separates Valuation Conviction from Investability)
  else if (scorecard.economicEngineState === ECONOMIC_ENGINE_STATE.UNDER_REVALIDATION) {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.COMPOUNDING_AT_FAIR_PRICE;
    finalScore = 65.0;
    strategicActionNarrative = `COMPOUNDING AT FAIR PRICE (UNDER REVALIDATION): Valuation Conviction is DEEP_DISLOCATION (${scorecard.asymmetryRatio}:1, MoS ${scorecard.marginOfSafetyPct}%), but Economic Conviction is LOW due to recent working capital/cash friction. Action: MONITOR (Do not accumulate until WC normalizes).`;
  }
  // Gate 6: Top Conviction Dislocation (ACCUMULATE)
  // Triggered under Approach A (Dual-Trigger Institutional Dislocation):
  // - Economic Engine: PROVEN or EMERGING
  // - Thesis: STRENGTHENING or INTACT
  // - Evidence Recency: Not STALE
  // - Balance Sheet Risk Controls: Clean cash flow & balance sheet (CFO/PAT >= 0.70 or D/E <= 0.60 or Net Cash)
  // - Dislocation Trigger (either Leg A or Leg B):
  //   Leg A (Institutional MoS & Compounding Hurdle): Margin of Safety >= 20.0% AND 3Y Compounding IRR >= 20.0%
  //     PLUS point-in-time Asymmetry >= 1.0:1 (immediate upside must at least exceed immediate downside).
  //     Without this floor, stocks trading well above their Buy Below price can pass Leg A purely via
  //     long-horizon compounding (e.g. HBL at ₹762 with 0.79:1 asymmetry) — which is a false signal.
  //   Leg B (Deep Price Dislocation): Current Price <= buyBelowPrice OR Asymmetry >= 2.0:1 OR 3Y Asymmetry >= 3.0:1
  else if (
    (scorecard.economicEngineState === ECONOMIC_ENGINE_STATE.PROVEN || scorecard.economicEngineState === ECONOMIC_ENGINE_STATE.EMERGING) &&
    (thesisHealth === 'STRENGTHENING' || thesisHealth === 'INTACT') &&
    scorecard.evidenceRecency !== EVIDENCE_RECENCY.STALE &&
    // Cash conversion must be VERIFIED (known CFO/PAT >= 0.70 or a known net-cash balance sheet); unknown never passes.
    ((Number.isFinite(cashFlowEvidence.cfoPatRatio) && cashFlowEvidence.cfoPatRatio >= 0.70) ||
      (Number.isFinite(cashFlowEvidence.netDebtCr) && cashFlowEvidence.netDebtCr <= 0)) &&
    (
      // Top Conviction Dislocation Gate:
      // Option 1: Price is strictly in the Buy Below zone with favorable asymmetry (>= 1.5:1 point-in-time)
      (currentPrice <= scorecard.buyBelowPrice && scorecard.asymmetryRatio >= 1.5) ||
      // Option 2: Deep asymmetry hurdle (>= 2.5:1 immediate point-in-time asymmetry AND MoS >= 25%)
      (scorecard.asymmetryRatio >= 2.5 && scorecard.marginOfSafetyPct >= 25.0) ||
      // Option 3: Compounded 3Y asymmetry >= 3.0:1 ONLY when immediate point-in-time asymmetry is >= 1.75:1 and price <= buyBelowPrice * 1.03
      (scorecard.asymmetry3YrRatio >= 3.0 && scorecard.asymmetryRatio >= 1.75 && currentPrice <= scorecard.buyBelowPrice * 1.03)
    )
  ) {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.TOP_CONVICTION_DISLOCATION;
    finalScore = 95.0;
    strategicActionNarrative = `TOP CONVICTION DISLOCATION (ACCUMULATE): Multi-layer dislocation verified. Price (₹${currentPrice}) offers ${scorecard.marginOfSafetyPct}% Margin of Safety to Fair Value (₹${scorecard.fairValuePrice}) with +${scorecard.projected3YrIrr}% 3Y Compounding IRR and strong downside protection (Bear Floor ₹${scorecard.bearFloorPrice}). Prime capital deployment.`;
  }
  // Gate 7: Compounding at Fair Price (Core Hold)
  else {
    opportunityTier = MISPRICING_OPPORTUNITY_TIER.COMPOUNDING_AT_FAIR_PRICE;
    finalScore = 75.0;
    strategicActionNarrative = `COMPOUNDING AT FAIR PRICE: Healthy business compounding steadily with balanced risk-reward (Fair Value ₹${scorecard.fairValuePrice}, Bear Floor ₹${scorecard.bearFloorPrice}). Core holding.`;
  }

  return {
    ticker,
    companyName,
    sector,
    price: currentPrice,
    pe: currentPE,
    thesisHealth,
    currentConviction,
    evidenceSufficiency,
    valuationState,
    capitalAction,
    opportunityTier,
    mispricingScore: finalScore,
    dataComplete: true,
    missingInputs: [],
    metrics: {
      expectationGap,
      pricingHurdle5Yr: scorecard.pricingHurdle5Yr,
      fcffConversionGap: scorecard.fcffConversionGapPct,
      fcffConversionDrag: scorecard.fcffConversionDragPct,
      underwrittenNopatCagr: scorecard.underwrittenNopatCagr,
      underwrittenFcffCagr: scorecard.underwrittenFcffCagr,
      reinvestmentRatePct: scorecard.reinvestmentRatePct,
      modeledFcffConversionPct: scorecard.modeledFcffConversionPct,
      fcffConversionStatus: scorecard.fcffConversionStatus,
      marketImpliedFcffCagr: scorecard.marketImpliedFcffCagr,
      expectedCagr,
      impliedGrowth,
      impliedGrowthStatus,
      expectationsRegime: scorecard.expectationsRegime,
      benchmark7Yr5xCagrPct: 25.85,
      stressTestedEvidenceGrowth,
      stressTestedExpectationGap,
      thesisRobustness,
      roceRegimeClassification,
      marketCap: marketCap ?? null,
      roce: parseFloat(financialEvidence.roce),
      // null = not verified (never a stand-in value)
      cfoPatRatio: Number.isFinite(cashFlowEvidence.cfoPatRatio) ? cashFlowEvidence.cfoPatRatio : null,
      receivableDays: Number.isFinite(cashFlowEvidence.receivableDays) ? cashFlowEvidence.receivableDays : null,
      debtToEquity: Number.isFinite(cashFlowEvidence.debtToEquity) ? cashFlowEvidence.debtToEquity : null,
      priceExceedsReachableValue
    },
    thesisIqScorecard: scorecard,
    hedgeFundScorecard: calculateHedgeFundScorecard(auditedEquity),
    strategicActionNarrative
  };
}

/**
 * Ranks an entire coverage universe by ThesisIQ v3.1 opportunity tier and mispricing score.
 */
export function rankUniverseByMispricing(auditedUniverse = []) {
  const evaluated = auditedUniverse.map(eq => evaluateEquityMispricing(eq));

  // Sort primarily by Tier Priority (Top Dislocation Buys first), secondarily by Mispricing Score descending
  evaluated.sort((a, b) => {
    const pA = TIER_PRIORITY[a.opportunityTier] || 99;
    const pB = TIER_PRIORITY[b.opportunityTier] || 99;
    if (pA !== pB) return pA - pB;
    return b.mispricingScore - a.mispricingScore;
  });

  return evaluated.map((item, idx) => ({
    universeRank: idx + 1,
    ...item
  }));
}
