import type { AnalysisStats } from '../lib/types';

const n = (value: number) => value.toLocaleString('en-US');

/** The extent of verbatim copying, which the number of flagged pairs does not show. */
export function CopyGroupSummary({ stats }: { stats: AnalysisStats }) {
  const { copyGroups, copiedSubmissions, largestCopyGroup } = stats;
  if (!copyGroups || copiedSubmissions === undefined || largestCopyGroup === undefined) return null;
  return (
    <p>
      <strong>{`${n(copiedSubmissions)} submissions are identical to another one`}</strong>
      {copyGroups === 1 ? ', all in one group.' : `, in ${n(copyGroups)} groups, the largest with ${n(largestCopyGroup)}.`}
    </p>
  );
}
