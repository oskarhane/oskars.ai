CALL {
  MATCH (b:Batch) WITH count(b) AS c WHERE c <> 1
  RETURN 'batch-count' AS check, 'expected exactly 1 Batch node, found ' + toString(c) AS detail
UNION ALL
  MATCH (b:Batch)
  UNWIND [
    {bad: b.max_parallel < 1, check: 'bad-max-parallel', detail: b.name + ': max_parallel must be >= 1'},
    {bad: b.budget_tokens IS NOT NULL AND b.budget_tokens < 1, check: 'bad-budget', detail: b.name + ': budget_tokens must be >= 1'},
    {bad: NOT b.status IN ['active', 'paused', 'done'], check: 'bad-batch-status', detail: b.name + ': invalid batch status ' + b.status}
  ] AS r
  WITH r WHERE r.bad
  RETURN r.check AS check, r.detail AS detail
UNION ALL
  MATCH (n)
  WHERE size(labels(n)) <> 1 OR NOT any(l IN labels(n) WHERE l IN ['Batch', 'Issue', 'Session', 'RunTelemetry', 'BoardMessage'])
  RETURN 'unknown-node' AS check, 'node with labels [' + reduce(s = '', l IN labels(n) | s + ' ' + l) + ' ] not in fleet ontology' AS detail
UNION ALL
  MATCH (i:Issue)
  UNWIND [
    {bad: NOT i.tracker IN ['linear', 'github', 'custom'], check: 'bad-tracker', detail: i.name + ': invalid tracker ' + i.tracker},
    {bad: NOT i.status IN ['queued', 'claimed', 'running', 'waiting_human', 'pr_open', 'done', 'failed', 'skipped'], check: 'bad-issue-status', detail: i.name + ': invalid status ' + i.status},
    {bad: trim(i.title) = '', check: 'bad-title', detail: i.name + ': blank title'}
  ] AS r
  WITH r WHERE r.bad
  RETURN r.check AS check, r.detail AS detail
UNION ALL
  MATCH (i:Issue) WHERE EXISTS { (i)-[:DEPENDS_ON*]->(i) }
  RETURN 'cycle' AS check, i.name + ': DEPENDS_ON cycle' AS detail
UNION ALL
  MATCH (s:Session) WHERE NOT s.backend IN ['openchamber', 'cli'] OR NOT s.status IN ['running', 'parked', 'done', 'failed']
  RETURN 'bad-session' AS check, s.name + ': invalid Session fields' AS detail
UNION ALL
  MATCH (rt:RunTelemetry)
  WHERE NOT rt.kind IN ['task', 'audit']
     OR NOT rt.verdict IN ['pass', 'fail']
     OR rt.duration_ms < 0
     OR trim(rt.model_used) = ''
     OR trim(rt.harness_used) = ''
  RETURN 'bad-run-telemetry' AS check, rt.name + ': invalid RunTelemetry fields' AS detail
UNION ALL
  MATCH (bm:BoardMessage)
  WHERE NOT bm.category IN ['gotcha', 'workaround', 'conflict', 'cache', 'script']
     OR trim(bm.scope) = ''
     OR trim(bm.text) = ''
  RETURN 'bad-board-message' AS check, bm.name + ': invalid BoardMessage fields' AS detail
UNION ALL
  MATCH (x)-[r]->(y)
  WHERE NOT (
       (type(r) = 'CONTAINS' AND x:Batch AND y:Issue)
    OR (type(r) = 'DEPENDS_ON' AND x:Issue AND y:Issue)
    OR (type(r) = 'CONFLICTS_WITH' AND x:Issue AND y:Issue)
    OR (type(r) = 'RAN_IN' AND x:Issue AND y:Session)
    OR (type(r) = 'HAS_TELEMETRY' AND x:Issue AND y:RunTelemetry)
    OR (type(r) = 'HAS_MESSAGE' AND x:Issue AND y:BoardMessage)
  )
  RETURN 'bad-edge' AS check, type(r) + ' from ' + coalesce(x.name, '?') + ' to ' + coalesce(y.name, '?') + ' is not allowed' AS detail
}
RETURN check, detail
ORDER BY check, detail;
