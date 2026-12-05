import {describe, expect, it} from 'vitest';
import {getConcallType, transcriptPdfLinkFromCover, presentationPdfLinkFromCover, isSubstantiveConcallTranscript} from '../services/announcement.service.js';

it('recognizes recorded AGM dialogue without speaker colons and rejects a long notice', () => {
  const title = '39th Annual General Meeting held on September 25, 2025\n';
  const spoken = 'Moderator Good afternoon to all.\nChairman\nGood afternoon and welcome to the meeting.\n' +
    'Moderator I request all the speaker shareholders to limit their questions.\nModerator Thank you, sir.\n';
  const remainder = 'The company discussed business prospects, execution and product mix.\n'.repeat(50);
  expect(isSubstantiveConcallTranscript(title + spoken + remainder)).toBe(true);
  expect(isSubstantiveConcallTranscript(title + remainder)).toBe(false);
});
import {canCompareConcallSources} from '../services/audio-transcript-analyzer.service.js';

const cover = `Sub: Transcript of the Conference Call held on November 06, 2026\nPlease find the link of the transcript on the Company's website:\nhttps://www.example-company.com/reports/q2-transcript.pdf\nThanking you, Company Secretary`;
const transcript = `Moderator: Welcome to the results call.\n${'Analyst: What changed in guidance?\nManagement: The published target remains in force.\n'.repeat(100)}`;

describe('concall source integrity', () => {
  it('resolves a public HTTPS PDF linked from a cover letter, including line-wrapped URLs and AGM video+transcript covers', () => {
    expect(transcriptPdfLinkFromCover(cover)).toBe('https://www.example-company.com/reports/q2-transcript.pdf');
    expect(transcriptPdfLinkFromCover(transcript)).toBeNull();
    expect(transcriptPdfLinkFromCover(cover.replace('www.example-company.com', 'localhost'))).toBeNull();
    const wrapped = 'Sub: Transcript of the Conference Call.\nLink: https://www.example-company.com/reports/\nq2-transcript.pdf\nThank you.';
    expect(transcriptPdfLinkFromCover(wrapped)).toBe('https://www.example-company.com/reports/q2-transcript.pdf');
    const agmDual = 'SUB: VIDEO RECORDING OF THE 39TH ANNUAL GENERAL MEETING\nVideo link https://www.example-company.com/agm.mp4\nTranscript https://www.example-company.com/agm-transcript.pdf';
    expect(transcriptPdfLinkFromCover(agmDual)).toBe('https://www.example-company.com/agm-transcript.pdf');
  });
  it('keeps a call invitation with a deck link out of the transcript queue', () => {
    const invitation = 'Earnings conference call scheduled for January 12 to discuss financial results. The transcript will be uploaded on our website after the call. Investor presentation link: https://issuer.example/releases/investor-deck.pdf';
    expect(transcriptPdfLinkFromCover(invitation)).toBeNull();
    expect(getConcallType('Earnings conference call invitation', invitation)).toBe('scheduled');
    expect(transcriptPdfLinkFromCover('The written transcript is available. Transcript: https://issuer.example/releases/opaque-id.pdf')).toBe('https://issuer.example/releases/opaque-id.pdf');
  });
  it('a covering letter is not substantive call content', () => {
    expect(isSubstantiveConcallTranscript(cover)).toBe(false);
    expect(isSubstantiveConcallTranscript(transcript)).toBe(true);
  });
  it('follows a linked presentation PDF only from a short presentation cover', () => {
    const deckCover = 'Investor Presentation for quarterly results is available on our website at the following link: https://www.example-company.com/q2-presentation.pdf';
    expect(presentationPdfLinkFromCover(deckCover)).toBe('https://www.example-company.com/q2-presentation.pdf');
    expect(presentationPdfLinkFromCover(deckCover.replace('q2-presentation.pdf', 'annual-report.pdf'))).toBeNull();
    expect(presentationPdfLinkFromCover(deckCover.replace('www.example-company.com', 'localhost'))).toBeNull();
  });
  it('forensic comparison requires different records and both full transcript texts', () => {
    expect(canCompareConcallSources({audioId:'a',writtenId:'a',audioText:transcript,writtenText:transcript})).toBe(false);
    expect(canCompareConcallSources({audioId:'a',writtenId:'b',audioText:null,writtenText:transcript})).toBe(false);
    expect(canCompareConcallSources({audioId:'a',writtenId:'b',audioText:transcript,writtenText:cover})).toBe(false);
    expect(canCompareConcallSources({audioId:'a',writtenId:'b',audioText:transcript,writtenText:transcript})).toBe(true);
  });
});
