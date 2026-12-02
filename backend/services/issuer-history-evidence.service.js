/** Persist only a fresh verification result. An identical re-read keeps its first verification time. */
export async function saveIssuerTranscript(database, stockId, evidence) {
  if (evidence.sourceKind !== 'ISSUER_ARCHIVE' || evidence.status !== 'SOURCE_VERIFIED') {
    throw new Error('Only a verified issuer archive transcript can be recorded');
  }
  const result = await database.query(`INSERT INTO public.issuer_history_transcripts
      (stock_id, fiscal_year, fiscal_quarter, call_date, archive_url, source_url, pdf_sha256, text_sha256, pages, first_verified_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (stock_id, fiscal_year, fiscal_quarter, pdf_sha256) DO NOTHING`,
  [stockId, evidence.period.endYear, evidence.period.quarter, evidence.callDate, evidence.archiveUrl, evidence.sourceUrl,
    evidence.pdfSha256, evidence.textHash, evidence.pages, evidence.retrievedAt]);
  return result.rowCount === 1;
}

/** Keep archive evidence separate from exchange coverage and exclude later discoveries from any as-of read. */
export async function listIssuerTranscripts(database, { ticker, asOf = new Date() }) {
  const exists = (await database.query("SELECT to_regclass('public.issuer_history_transcripts') AS t")).rows[0]?.t;
  if (!exists) return { transcripts: [] };
  const { rows } = await database.query(`SELECT a.fiscal_year AS "fiscalYear", a.fiscal_quarter AS "quarter",
      a.call_date::text AS "callDate", a.archive_url AS "archiveUrl", a.source_url AS "sourceUrl",
      a.pdf_sha256 AS "pdfSha256", a.pages, a.first_verified_at AS "firstVerifiedAt",
      a.first_published_at AS "firstPublishedAt"
    FROM public.issuer_history_transcripts a JOIN public.stocks s ON s.id=a.stock_id
    WHERE s.ticker=$1 AND s.category IN ('Core','Watchlist') AND a.first_verified_at <= $2
    ORDER BY a.fiscal_year DESC, a.fiscal_quarter DESC, a.first_verified_at DESC, a.pdf_sha256 LIMIT 100`, [ticker, asOf]);
  return { transcripts: rows };
}
