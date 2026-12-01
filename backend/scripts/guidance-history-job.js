/**
 * PM2 entry for the nightly guidance-history job (see scripts/update-oracle-daemon.sh). Runs on load, like
 * scan-announcements-action.js: PM2 loads scripts through its own container, so process.argv[1] is not this file and a
 * "run when executed directly" check would silently do nothing. Arguments after PM2's `--` are passed through unchanged.
 */
import { main } from './guidance-history-backfill.js';

await main(process.argv);
