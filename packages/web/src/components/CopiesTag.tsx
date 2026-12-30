/** Says how many submissions are identical to this one. Nothing if it is the only one, or if that wasn't recorded. */
export function CopiesTag({ copies }: { copies?: number }) {
  if (copies === undefined || copies < 2) return null;
  return (
    <span
      style={{ marginLeft: '0.5rem', color: 'var(--text-muted)', fontSize: '0.8rem', fontWeight: 400 }}
      title="Identical apart from names, literals, comments and layout. Groups of more than 100 are only paired with one representative."
    >
      {`one of ${copies.toLocaleString('en-US')} identical copies`}
    </span>
  );
}
