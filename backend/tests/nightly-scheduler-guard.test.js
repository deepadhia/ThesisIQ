import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { apiNightlySchedulerEnabled } from '../services/nightly-scheduler.service.js';

describe('the web API does not run the nightly reconciliation unless asked', () => {
  it('is off by default and on only for an explicit "true"', () => {
    expect(apiNightlySchedulerEnabled({})).toBe(false);
    expect(apiNightlySchedulerEnabled({ ENABLE_API_NIGHTLY_SCHEDULER: 'false' })).toBe(false);
    expect(apiNightlySchedulerEnabled({ ENABLE_API_NIGHTLY_SCHEDULER: '1' })).toBe(false);
    expect(apiNightlySchedulerEnabled({ ENABLE_API_NIGHTLY_SCHEDULER: ' TRUE ' })).toBe(true);
  });

  it('server.js arms the scheduler only behind the guard', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'backend/server.js'), 'utf8');
    expect(src).toMatch(/if \(apiNightlySchedulerEnabled\(\)\) startNightlyServerScheduler\(\);/);
    expect(src.match(/startNightlyServerScheduler\(\)/g)).toHaveLength(1);
  });
});
