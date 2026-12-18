WITH $audit AS a
MATCH (f:Feature)
WHERE a.verdict IN ['pass', 'fail']
  AND a.tests_passed IS :: BOOLEAN NOT NULL
  AND a.model_used IS :: STRING NOT NULL AND trim(a.model_used) <> ''
  AND a.harness_used IS :: STRING NOT NULL AND trim(a.harness_used) <> ''
  AND a.duration_ms IS :: INTEGER NOT NULL AND a.duration_ms >= 0
WITH f, a,
     COUNT { (f)-[:HAS_AUDIT]->(:Audit) } + 1 AS round,
     toString(datetime()) AS now
CREATE (f)-[:HAS_AUDIT]->(au:Audit {
  name: 'audit-' + toString(round),
  round: round,
  verdict: a.verdict,
  tests_passed: a.tests_passed,
  benchmarks_summary: coalesce(a.benchmarks_summary, 'none'),
  blocking_findings: [x IN coalesce(a.blocking_findings, []) WHERE x IS :: STRING | left(trim(x), 240)],
  report: coalesce(a.report, ''),
  model_used: a.model_used,
  harness_used: a.harness_used,
  duration_ms: a.duration_ms,
  at: now
})
FOREACH (_ IN CASE WHEN a.tokens_in IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET au.tokens_in = a.tokens_in)
FOREACH (_ IN CASE WHEN a.tokens_out IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET au.tokens_out = a.tokens_out)
FOREACH (_ IN CASE WHEN a.cache_read IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET au.cache_read = a.cache_read)
FOREACH (_ IN CASE WHEN a.cache_write IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET au.cache_write = a.cache_write)
WITH f, au, a
OPTIONAL MATCH (f)-[:FROM_INPUT]->(inp:Input)
WITH f, au, a, collect(DISTINCT inp) AS inputs
OPTIONAL MATCH (f)-[:HAS_DESIGN]->(des:Design)
WITH f, au, a, inputs, collect(DISTINCT des) AS designs
OPTIONAL MATCH (f)-[:HAS_SPEC]->(sp:FeatureSpec)
WITH f, au, a, inputs, designs, collect(DISTINCT sp) AS specs
FOREACH (x IN inputs | CREATE (au)-[:AUDITED]->(x))
FOREACH (x IN designs | CREATE (au)-[:AUDITED]->(x))
FOREACH (x IN specs | CREATE (au)-[:AUDITED]->(x))
FOREACH (_ IN CASE WHEN a.next_stage IS :: STRING NOT NULL AND a.next_stage IN ['execute', 'audit', 'pr'] THEN [1] ELSE [] END |
  SET f.stage = a.next_stage)
FOREACH (_ IN CASE WHEN a.next_status IS :: STRING NOT NULL AND a.next_status IN ['active', 'done', 'escalated', 'abandoned'] THEN [1] ELSE [] END |
  SET f.status = a.next_status)
RETURN au.name AS id, au.round AS round, au.verdict AS verdict, f.stage AS stage, f.status AS status;
