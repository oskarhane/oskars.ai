WITH $verdict AS v, $result AS res, coalesce($result.outputs, {}) AS outputs
MATCH (n:Task {name: v.slug})
WHERE n.status = 'in_progress'
  AND v.verdict IN ['pass', 'fail']
  AND v.review_tier_used IN ['auto', 'targeted', 'deep']
  AND v.model_used IS :: STRING NOT NULL AND trim(v.model_used) <> ''
  AND v.harness_used IS :: STRING NOT NULL AND trim(v.harness_used) <> ''
  AND v.started_at IS :: STRING NOT NULL AND trim(v.started_at) <> ''
  AND v.completed_at IS :: STRING NOT NULL AND trim(v.completed_at) <> ''
  AND v.duration_ms IS :: INTEGER NOT NULL AND v.duration_ms >= 0
  AND (v.next_status IS NULL OR v.next_status IN ['pending', 'failed', 'cancelled'])
WITH n, v, res, outputs,
     COUNT { (n)-[:HAS_RUN]->(:TaskRun) } + 1 AS attempt,
     CASE WHEN v.verdict = 'pass'
          THEN [k IN COLLECT { MATCH (n)-[:OUTPUT]->(f:Field) WITH f ORDER BY f.key RETURN f.key } WHERE outputs[k] IS NULL]
          ELSE [] END AS missing,
     CASE WHEN v.verdict = 'pass'
          THEN [k IN COLLECT { MATCH (n)-[:OUTPUT]->(f:Field) WITH f ORDER BY f.key RETURN f.key }
                WHERE outputs[k] IS NOT NULL
                  AND NOT (outputs[k] IS :: STRING | INTEGER | FLOAT | BOOLEAN | LIST<STRING> | LIST<INTEGER> | LIST<FLOAT> | LIST<BOOLEAN>)]
          ELSE [] END AS invalid
WITH n, v, res, outputs, attempt, missing, invalid,
     (v.verdict = 'pass' AND size(missing) = 0 AND size(invalid) = 0) AS ok
WITH n, v, res, outputs, attempt, missing, invalid, ok,
     [c IN coalesce(res.checks_run, []) WHERE (c IS :: STRING) | left(c, 200)][0..20] AS checks_run,
     CASE WHEN ok AND res.symbols IS :: LIST<ANY> NOT NULL THEN reduce(acc = [], x IN [x IN res.symbols WHERE CASE
         WHEN NOT x IS :: MAP NOT NULL THEN false
         WHEN NOT (x.name IS :: STRING NOT NULL AND x.file IS :: STRING NOT NULL AND x.purpose IS :: STRING NOT NULL) THEN false
         ELSE trim(x.name) <> '' AND trim(x.file) <> '' AND trim(x.purpose) <> '' END
       | {
           name: replace(replace(trim(x.file), '_', '__'), '/', '_') + '--' + trim(x.name),
           symbol: trim(x.name),
           file: trim(x.file),
           purpose: left(trim(x.purpose), 160)
         }]
       | CASE WHEN any(y IN acc WHERE y.name = x.name) THEN acc ELSE acc + [x] END)[0..10] ELSE [] END AS symbols
CREATE (n)-[:HAS_RUN]->(run:TaskRun {
  name: n.name + '.run.' + toString(attempt),
  attempt: attempt,
  verdict: CASE WHEN ok THEN 'pass' ELSE 'fail' END,
  review_tier_used: v.review_tier_used,
  failed_criteria: coalesce(v.failed_criteria, [])
    + [k IN missing | 'missing output value: ' + k]
    + [k IN invalid | 'invalid output value: ' + k],
  model_used: v.model_used,
  harness_used: v.harness_used,
  started_at: v.started_at,
  completed_at: v.completed_at,
  duration_ms: v.duration_ms,
  checks_run: checks_run,
  at: toString(datetime())
})
FOREACH (_ IN CASE WHEN v.tokens_in IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET run.tokens_in = v.tokens_in)
FOREACH (_ IN CASE WHEN v.tokens_out IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET run.tokens_out = v.tokens_out)
FOREACH (_ IN CASE WHEN v.cache_read IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET run.cache_read = v.cache_read)
FOREACH (_ IN CASE WHEN v.cache_write IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET run.cache_write = v.cache_write)
WITH n, v, outputs, attempt, missing, invalid, ok, run, symbols,
     COLLECT { MATCH (n)-[:OUTPUT]->(f:Field) RETURN f } AS out_fields
FOREACH (f IN CASE WHEN ok THEN out_fields ELSE [] END |
  SET f.value = outputs[f.key])
FOREACH (_ IN CASE WHEN ok THEN [1] ELSE [] END |
  SET n.status = 'completed'
  REMOVE n.cancel_reason)
FOREACH (_ IN CASE WHEN NOT ok AND v.next_status IS :: STRING NOT NULL THEN [1] ELSE [] END |
  SET n.status = v.next_status)
FOREACH (_ IN CASE WHEN NOT ok AND v.next_status = 'cancelled' AND v.cancel_reason IS :: STRING NOT NULL AND trim(v.cancel_reason) <> '' THEN [1] ELSE [] END |
  SET n.cancel_reason = v.cancel_reason)
FOREACH (_ IN CASE WHEN NOT ok AND v.next_status IS :: STRING NOT NULL AND v.next_status <> 'cancelled' THEN [1] ELSE [] END |
  REMOVE n.cancel_reason)
WITH n, attempt, missing, invalid, ok, run, symbols,
     COLLECT { MATCH (o:Symbol) RETURN o.name } AS storedNames
WITH n, attempt, missing, invalid, ok, run,
     [x IN symbols WHERE NOT x.name IN storedNames] AS symbols
FOREACH (x IN symbols |
  CREATE (n)-[:DEFINES]->(:Symbol {
    name: x.name,
    symbol: x.symbol,
    file: x.file,
    purpose: x.purpose,
    by_task: n.name,
    at: run.at
  }))
RETURN n.name AS slug,
       attempt,
       run.verdict AS verdict,
       ok AS completed,
       n.status AS status,
       missing AS missing_outputs,
       invalid AS invalid_outputs,
       size(symbols) AS symbols_added;
