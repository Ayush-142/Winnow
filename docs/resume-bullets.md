# Resume bullets

Every number here comes from `docs/benchmarks.md` or a named test. Check it
against those before using it.

- Implemented the winnowing algorithm behind MOSS from the SIGMOD paper
  (Schleimer, Wilkerson, Aiken) for source-code plagiarism detection, with
  property-based tests (fast-check): 10,000 random trials of the winnowing
  guarantee, and 1,000 per language showing that renaming identifiers changes
  nothing.
- Found and fixed a scaling bug where widely shared solutions were filtered
  out as boilerplate: on a seeded 1,000-submission benchmark, planted copies
  caught went from 9 of 73 to 73 of 73.
- Analyzes 1,000 submissions in about 2s on a laptop (Ryzen 5 7530U, one
  thread); an inverted index limits scoring to 7% of all pairs. The pruning is
  heuristic, not lossless.
- Integrated with a live judge platform (CodeArena) end to end: contest
  finalization → async analysis → signed webhook → plagiarism report, with the
  judge staying fully operational when the analysis service is down.

## Don't claim

- **"10,000 trials of rename invariance."** The 10,000 cover the winnowing
  guarantee; renaming gets 1,000 per language.
- **"4.5x faster."** That is a micro-benchmark of the hash arithmetic alone
  (Number vs. BigInt), not of an analysis.
- **Any accuracy percentage.** The fixture corpus is AI-generated and small,
  and the benchmark corpus is synthetic.
- **The old "1.42s on Azure" and "51x fewer comparisons".** Both describe the
  previous algorithm, which was fast partly because it dropped real matches.
