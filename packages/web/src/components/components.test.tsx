import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AnalysisStats, PairDetail, PairListItem } from '../lib/types';
import { AnalysesTable } from './AnalysesTable';
import { CopyGroupSummary } from './CopyGroupSummary';
import { PairHeader } from './PairHeader';
import { PairTable } from './PairTable';
import { ReducedNotice } from './ReducedNotice';

describe('ReducedNotice', () => {
  const partition = { problemRef: 'two-sum', language: 'cpp' as const, possiblePairs: 719_400, reportedPairs: 1_254, omittedPairs: 0 };

  it('says how many pairs are listed, and whether any were dropped altogether', () => {
    const html = renderToStaticMarkup(<ReducedNotice partitions={[partition, { ...partition, problemRef: 'b', omittedPairs: 7 }]} />);
    expect(html).toContain('two-sum (cpp): 1,254 of 719,400 pairs listed</li>');
    expect(html).toContain('the 7 least similar pairs');
  });

  it('is empty when nothing was reduced', () => {
    expect(renderToStaticMarkup(<ReducedNotice partitions={[]} />)).toBe('');
  });
});

describe('copy-group sizes', () => {
  const stats: AnalysisStats = { submissions: 113, fingerprints: 1, candidatePairs: 100, flaggedPairs: 100, wallMs: 1 };
  const sized = { ...stats, copyGroups: 2, copiedSubmissions: 104, largestCopyGroup: 101 };
  const pair = (copiesA?: number, copiesB?: number) => ({
    id: 'p', simAtoB: 1, simBtoA: 1, maxSim: 1, sharedFingerprints: 9, longestRegionTokens: 30, flagged: true,
    a: { snapshotId: 's', userRef: 'ann', copies: copiesA },
    b: { snapshotId: 't', userRef: 'bob', copies: copiesB },
  }) satisfies PairListItem;

  it('are shown next to each side of a pair, in the list and on its page', () => {
    const table = renderToStaticMarkup(<PairTable pairs={[pair(101, 1)]} />);
    expect(table).toMatch(/ann.*one of 101 identical copies.*bob/);
    expect(table.match(/identical copies/g)).toHaveLength(1);

    const side = { userRef: 'ann', language: 'cpp' as const, source: '' };
    const detail: PairDetail = { ...pair(), analysisId: 'x', problemRef: 'p', regions: [], a: { ...side, copies: 101 }, b: { ...side, userRef: 'bob', copies: 2 } };
    expect(renderToStaticMarkup(<PairHeader pair={detail} />)).toMatch(/ann.*one of 101 identical.*bob.*one of 2 identical/);
  });

  it('are summarised for the analysis and in the list of analyses', () => {
    const summary = renderToStaticMarkup(<CopyGroupSummary stats={sized} />);
    expect(summary).toContain('104 submissions are identical to another one');
    expect(summary).toContain('2 groups, the largest with 101');
    const row = { analysisId: 'a', source: 'api' as const, status: 'completed' as const, progress: 100, createdAt: '2026-12-30T00:00:00Z' };
    const html = renderToStaticMarkup(<AnalysesTable analyses={[{ ...row, stats: sized }]} />);
    expect(html).toContain('Largest copy group');
    expect(html).toContain('<td>101</td>');
  });

  it('are left out for results stored before they were recorded, or without copies', () => {
    expect(renderToStaticMarkup(<PairTable pairs={[pair()]} />)).not.toContain('identical');
    expect(renderToStaticMarkup(<CopyGroupSummary stats={stats} />)).toBe('');
    expect(renderToStaticMarkup(<CopyGroupSummary stats={{ ...stats, copyGroups: 0, copiedSubmissions: 0, largestCopyGroup: 0 }} />)).toBe('');
  });
});
