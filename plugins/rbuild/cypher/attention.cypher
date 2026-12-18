CALL {
  MATCH (n:Task {status: 'failed'})
  RETURN n.name AS slug, 'failed' AS reason,
         COLLECT { MATCH (n)-[:HAS_RUN]->(r:TaskRun) WITH r ORDER BY r.attempt DESC LIMIT 1 UNWIND r.failed_criteria AS c RETURN c } AS detail
UNION ALL
  MATCH (n:Task {status: 'in_progress'})
  RETURN n.name AS slug, 'in_progress' AS reason, [] AS detail
UNION ALL
  MATCH p = (n:Task {status: 'pending'})-[:DEPENDS_ON*]->(f:Task {status: 'failed'})
  WHERE all(x IN nodes(p)[1..-1] WHERE NOT x.status IN ['completed', 'cancelled'])
  WITH n, f ORDER BY f.name
  RETURN n.name AS slug, 'blocked-by-failed' AS reason, collect(DISTINCT f.name) AS detail
}
RETURN slug, reason, detail
ORDER BY reason, slug;
