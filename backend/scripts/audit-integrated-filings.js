/** Read-only official NSE filing discovery; never writes database rows or sends alerts. */
import { discoverNseIntegratedFilings } from '../services/xbrl/integratedFilingDiscovery.js';
import { replayIntegratedStatement } from '../services/xbrl/integratedStatementReplay.js';

const [symbol, periodEnd] = process.argv.slice(2);
if (!symbol || !periodEnd) {
  console.error('Usage: node backend/scripts/audit-integrated-filings.js NSE_SYMBOL YYYY-MM-DD [--replay]');
  process.exitCode = 2;
} else {
  try {
    const filings = await discoverNseIntegratedFilings({ symbol, periodEnd });
    const report = { symbol, periodEnd, count: filings.length, filings };
    if (process.argv.includes('--replay')) {
      report.replays = [];
      for (const filing of filings.filter(row => row.basis === 'consolidated')) {
        try {
          const response = await fetch(filing.xbrlUrl, { redirect: 'error', signal: AbortSignal.timeout(15000) });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          report.replays.push(replayIntegratedStatement(await response.text(), filing));
        } catch (error) {
          report.replays.push({ ...filing, error: error.message });
          process.exitCode = 1;
        }
      }
      if (!report.replays.length) process.exitCode = 1;
    }
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
