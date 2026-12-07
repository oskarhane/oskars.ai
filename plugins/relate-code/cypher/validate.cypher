CALL {
  MATCH (f:Feature) WITH count(f) AS c WHERE c <> 1
  RETURN 'feature-count' AS check, 'expected exactly 1 Feature node, found ' + toString(c) AS detail
UNION ALL
  MATCH (f:Feature)
  UNWIND [
    {bad: NOT f.name =~ '^[a-z0-9]+(-[a-z0-9]+)*$', check: 'bad-feature-slug', detail: f.name + ': feature name must be kebab-case'},
    {bad: NOT f.track IN ['fast', 'standard'], check: 'bad-track', detail: f.name + ': invalid track ' + f.track},
    {bad: NOT f.stage IN ['triage', 'design', 'spec', 'extract', 'execute', 'audit', 'pr'], check: 'bad-stage', detail: f.name + ': invalid stage ' + f.stage},
    {bad: NOT f.status IN ['active', 'waiting_human', 'done', 'escalated', 'abandoned'], check: 'bad-feature-status', detail: f.name + ': invalid status ' + f.status},
    {bad: f.ci_status IS NOT NULL AND NOT f.ci_status IN ['pending', 'green', 'red', 'unresolved'], check: 'bad-ci-status', detail: f.name + ': invalid ci_status ' + coalesce(f.ci_status, '')}
  ] AS r
  WITH r WHERE r.bad
  RETURN r.check AS check, r.detail AS detail
UNION ALL
  MATCH (n)
  WHERE size(labels(n)) <> 1 OR NOT any(l IN labels(n) WHERE l IN [
    'Feature', 'Input', 'Design', 'FeatureSpec', 'Acceptance',
    'Decision', 'Task', 'TaskRun', 'Field', 'Message', 'Script', 'Symbol', 'Audit', 'Question'
  ])
  RETURN 'unknown-node' AS check, 'node with labels [' + reduce(s = '', l IN labels(n) | s + ' ' + l) + ' ] is not in relate-code ontology' AS detail
UNION ALL
  MATCH (i:Input) WHERE NOT i.kind IN ['prompt', 'linear', 'github', 'file', 'url']
  RETURN 'bad-input' AS check, i.name + ': invalid kind ' + i.kind AS detail
UNION ALL
  MATCH (d:Decision) WHERE
    NOT d.stage IN ['design', 'spec', 'extract', 'execute', 'audit', 'pr']
    OR NOT d.status IN ['active', 'superseded']
    OR NOT d.decided_by IN ['user', 'agent']
    OR trim(d.choice) = ''
  RETURN 'bad-decision' AS check, coalesce(d.name, '?') + ': invalid Decision fields' AS detail
UNION ALL
  MATCH (n:Task)
  UNWIND [
    {bad: NOT n.name =~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR n.name IN ['tree', 'vault', 'scripts', 'inbox'], check: 'bad-slug', detail: n.name + ': task name must be kebab-case and not tree, vault, scripts or inbox'},
    {bad: NOT n.type IN ['research', 'code', 'test', 'harness', 'decision', 'verify', 'chore'], check: 'bad-type', detail: n.name + ': invalid type ' + n.type},
    {bad: NOT n.status IN ['pending', 'in_progress', 'completed', 'cancelled', 'failed'], check: 'bad-status', detail: n.name + ': invalid status ' + n.status},
    {bad: NOT n.model_hint IN ['cheap', 'medium', 'large'], check: 'bad-model-hint', detail: n.name + ': invalid model_hint ' + n.model_hint},
    {bad: NOT n.review_tier IN ['auto', 'targeted', 'deep'], check: 'bad-review-tier', detail: n.name + ': invalid review_tier ' + n.review_tier},
    {bad: NOT n.failure_policy IN ['retry', 'fallback', 'skip', 'escalate', 'stop'], check: 'bad-failure-policy', detail: n.name + ': invalid failure_policy ' + n.failure_policy},
    {bad: NOT n.origin IN ['planned', 'research', 'decision', 'audit', 'ci'], check: 'bad-origin', detail: n.name + ': invalid origin ' + n.origin},
    {bad: size(n.acceptance) = 0 OR any(c IN n.acceptance WHERE trim(c) = ''), check: 'bad-acceptance', detail: n.name + ': acceptance must be a non-empty list of non-blank criteria'},
    {bad: trim(n.test_plan) = '', check: 'bad-test-plan', detail: n.name + ': test_plan must be non-blank'}
  ] AS r
  WITH r WHERE r.bad
  RETURN r.check AS check, r.detail AS detail
UNION ALL
  MATCH (a:Acceptance) WHERE NOT a.name =~ '^a-[0-9]+$' OR trim(a.text) = '' OR trim(a.verification_method) = ''
  RETURN 'bad-acceptance-node' AS check, a.name + ': name must look like a-1 and text/verification_method must be non-blank' AS detail
UNION ALL
  MATCH (a:Acceptance) WHERE NOT EXISTS { (:FeatureSpec)-[:HAS_ACCEPTANCE]->(a) }
  RETURN 'acceptance-unlinked' AS check, a.name + ': no HAS_ACCEPTANCE from FeatureSpec' AS detail
UNION ALL
  MATCH (a:Acceptance)
  WHERE EXISTS { MATCH (:Task) }
    AND NOT EXISTS { MATCH (t:Task)-[:SATISFIES]->(a) WHERE t.status <> 'cancelled' }
  RETURN 'acceptance-uncovered' AS check, a.name + ': no active Task SATISFIES it' AS detail
UNION ALL
  MATCH (x)-[r]->(y)
  WHERE NOT (
       (type(r) = 'FROM_INPUT' AND x:Feature AND y:Input)
    OR (type(r) = 'HAS_DESIGN' AND x:Feature AND y:Design)
    OR (type(r) = 'HAS_SPEC' AND x:Feature AND y:FeatureSpec)
    OR (type(r) = 'DERIVES_FROM' AND x:FeatureSpec AND y:Design)
    OR (type(r) = 'HAS_ACCEPTANCE' AND x:FeatureSpec AND y:Acceptance)
    OR (type(r) = 'GOVERNS' AND x:Decision AND (y:Design OR y:FeatureSpec OR y:Task))
    OR (type(r) = 'SUPERSEDES' AND x:Decision AND y:Decision)
    OR (type(r) = 'CANCELS' AND x:Decision AND y:Task)
    OR (type(r) = 'SPAWNS' AND x:Decision AND y:Task)
    OR (type(r) = 'SPAWNED_BY' AND x:Task AND (y:Task OR y:Audit))
    OR (type(r) = 'DEPENDS_ON' AND x:Task AND y:Task)
    OR (type(r) IN ['INPUT', 'OUTPUT'] AND x:Task AND y:Field)
    OR (type(r) = 'FROM' AND x:Field AND y:Field)
    OR (type(r) = 'SATISFIES' AND x:Task AND y:Acceptance)
    OR (type(r) = 'HAS_RUN' AND x:Task AND y:TaskRun)
    OR (type(r) = 'POSTED' AND x:Task AND y:Message)
    OR (type(r) = 'CREATED_SCRIPT' AND x:Task AND y:Script)
    OR (type(r) = 'DEFINES' AND x:Task AND y:Symbol)
    OR (type(r) = 'HAS_AUDIT' AND x:Feature AND y:Audit)
    OR (type(r) = 'AUDITED' AND x:Audit AND (y:Input OR y:Design OR y:FeatureSpec))
    OR (type(r) = 'HAS_QUESTION' AND x:Feature AND y:Question)
  )
  RETURN 'bad-edge' AS check,
         type(r) + ' from ' + coalesce(x.name, '?') + ' to ' + coalesce(y.name, '?') + ' is not an allowed edge' AS detail
UNION ALL
  MATCH (n:Task) WHERE EXISTS { (n)-[:DEPENDS_ON*]->(n) }
  RETURN 'cycle' AS check, n.name + ': DEPENDS_ON cycle' AS detail
UNION ALL
  MATCH (n:Task {type: 'chore'}) WHERE n.status <> 'cancelled' AND NOT EXISTS { ()-[:DEPENDS_ON]->(n) }
  RETURN 'orphan-chore' AS check, n.name + ': chore is not depended on by any task (fold into code task or Stage 6)' AS detail
UNION ALL
  MATCH (n:Task) WHERE NOT EXISTS { (n)-[:OUTPUT]->(:Field) }
  RETURN 'no-output' AS check, n.name + ': declares no OUTPUT field' AS detail
UNION ALL
  MATCH (f:Field) WITH f, COUNT { ()-[:INPUT|OUTPUT]->(f) } AS owners WHERE owners <> 1
  RETURN 'field-owner' AS check, f.key + ': field has ' + toString(owners) + ' owning tasks, want 1' AS detail
UNION ALL
  MATCH (n:Task)-[r:INPUT|OUTPUT]->(f:Field)
  WITH n, type(r) AS dir, f.key AS key, count(*) AS c WHERE c > 1
  RETURN 'duplicate-field' AS check, n.name + ': ' + dir + ' field ' + key + ' declared ' + toString(c) + ' times' AS detail
UNION ALL
  MATCH (i:Field)-[:FROM]->(o:Field)
  WHERE NOT EXISTS { (:Task)-[:INPUT]->(i) } OR NOT EXISTS { (:Task)-[:OUTPUT]->(o) }
  RETURN 'bad-from' AS check, i.key + ' -> ' + o.key + ': FROM must run from INPUT to OUTPUT' AS detail
UNION ALL
  MATCH (i:Field) WITH i, COUNT { (i)-[:FROM]->() } AS c WHERE c > 1
  RETURN 'multi-from' AS check, i.key + ': input field has ' + toString(c) + ' FROM edges, want at most 1' AS detail
UNION ALL
  MATCH (n:Task)-[:INPUT]->(i:Field)-[:FROM]->(:Field)<-[:OUTPUT]-(u:Task)
  WHERE NOT EXISTS { (n)-[:DEPENDS_ON]->(u) }
  RETURN 'from-without-dependency' AS check, n.name + '.' + i.key + ' reads ' + u.name + ' without DEPENDS_ON' AS detail
UNION ALL
  MATCH (n:Task)-[:DEPENDS_ON]->(u:Task)
  WHERE n.status <> 'cancelled'
    AND NOT EXISTS { (n)-[:INPUT]->(:Field)-[:FROM]->(:Field)<-[:OUTPUT]-(u) }
  RETURN 'dependency-without-from' AS check, n.name + ' DEPENDS_ON ' + u.name + ' but reads none of its outputs (cut test)' AS detail
UNION ALL
  MATCH (n:Task {status: 'completed'}) WHERE NOT EXISTS { (n)-[:HAS_RUN]->(:TaskRun {verdict: 'pass'}) }
  RETURN 'completed-without-pass' AS check, n.name + ': completed without a passing TaskRun' AS detail
UNION ALL
  MATCH (n:Task {status: 'completed'})-[:OUTPUT]->(f:Field) WHERE f.value IS NULL
  RETURN 'completed-missing-output' AS check, n.name + '.' + f.key + ': completed task missing output value' AS detail
UNION ALL
  MATCH (r:TaskRun) WHERE NOT r.verdict IN ['pass', 'fail'] OR r.attempt < 1 OR NOT r.review_tier_used IN ['auto', 'targeted', 'deep'] OR r.duration_ms < 0
  RETURN 'bad-taskrun' AS check, r.name + ': invalid TaskRun fields' AS detail
UNION ALL
  MATCH (r:TaskRun) WITH r, COUNT { (:Task)-[:HAS_RUN]->(r) } AS c WHERE c <> 1
  RETURN 'taskrun-owner' AS check, r.name + ' has ' + toString(c) + ' owners, want 1' AS detail
UNION ALL
  MATCH (m:Message) WHERE NOT m.category IN ['gotcha', 'workaround', 'conflict', 'cache', 'script'] OR trim(m.scope) = '' OR trim(m.text) = '' OR size(m.text) > 400
  RETURN 'bad-message' AS check, m.name + ': invalid category, blank scope, or text (>400 chars or blank)' AS detail
UNION ALL
  MATCH (s:Script) WHERE NOT s.name =~ '^[a-z0-9][a-z0-9._-]*$' OR trim(s.path) = '' OR trim(s.purpose) = '' OR size(s.purpose) > 160 OR trim(s.usage) = '' OR size(s.usage) > 240
  RETURN 'bad-script' AS check, coalesce(s.name, '?') + ': invalid Script fields or length' AS detail
UNION ALL
  MATCH (s:Symbol) WHERE trim(s.symbol) = '' OR trim(s.file) = '' OR trim(s.purpose) = '' OR size(s.purpose) > 160
  RETURN 'bad-symbol' AS check, s.by_task + ': Symbol requires non-blank symbol, file, and purpose (<=160 chars)' AS detail
UNION ALL
  MATCH (a:Audit) WHERE NOT a.verdict IN ['pass', 'fail'] OR a.round < 1 OR a.duration_ms < 0
  RETURN 'bad-audit' AS check, a.name + ': invalid Audit fields' AS detail
UNION ALL
  MATCH (q:Question) WHERE NOT q.status IN ['open', 'answered'] OR NOT q.stage IN ['design', 'spec', 'extract', 'execute', 'audit', 'pr'] OR trim(q.text) = ''
  RETURN 'bad-question' AS check, q.name + ': invalid Question fields' AS detail
}
RETURN check, detail
ORDER BY check, detail;
