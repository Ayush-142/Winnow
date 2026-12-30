import type { ReducedPartition } from '../lib/types';

const n = (value: number) => value.toLocaleString('en-US');

/** Says that the pair list is incomplete on purpose, so its counts aren't read as the extent of the copying. */
export function ReducedNotice({ partitions }: { partitions: ReducedPartition[] }) {
  if (partitions.length === 0) return null;
  return (
    <div style={{ background: 'var(--danger-bg)', padding: '0.75rem', borderRadius: 6, marginBottom: '1rem' }}>
      <strong>Not every pair is listed.</strong> There were too many similar submissions, so identical copies are each
      paired with one representative of their group only:
      <ul>
        {partitions.map((p) => (
          <li key={`${p.problemRef} ${p.language}`}>
            {`${p.problemRef} (${p.language}): ${n(p.reportedPairs)} of ${n(p.possiblePairs)} pairs listed`}
            {p.omittedPairs > 0 && `; the ${n(p.omittedPairs)} least similar pairs between groups are left out`}
          </li>
        ))}
      </ul>
    </div>
  );
}
