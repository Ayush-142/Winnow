import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
