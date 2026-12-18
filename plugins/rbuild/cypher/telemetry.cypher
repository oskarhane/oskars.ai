CALL {
  MATCH (t:Task)-[:HAS_RUN]->(r:TaskRun)
  RETURN 'task' AS kind,
         t.name AS subject,
         t.type AS type,
         t.model_hint AS model_hint,
         r.attempt AS round,
         r.verdict AS verdict,
         r.review_tier_used AS review_tier_used,
         r.model_used AS model_used,
         r.harness_used AS harness_used,
         r.duration_ms AS duration_ms,
         r.tokens_in AS tokens_in,
         r.tokens_out AS tokens_out,
         r.cache_read AS cache_read,
         r.cache_write AS cache_write
UNION ALL
  MATCH (:Feature)-[:HAS_AUDIT]->(au:Audit)
  RETURN 'audit' AS kind,
         au.name AS subject,
         'audit' AS type,
         null AS model_hint,
         au.round AS round,
         au.verdict AS verdict,
         'deep' AS review_tier_used,
         au.model_used AS model_used,
         au.harness_used AS harness_used,
         au.duration_ms AS duration_ms,
         au.tokens_in AS tokens_in,
         au.tokens_out AS tokens_out,
         au.cache_read AS cache_read,
         au.cache_write AS cache_write
}
RETURN kind, subject, type, model_hint, round, verdict, review_tier_used,
       model_used, harness_used, duration_ms, tokens_in, tokens_out, cache_read, cache_write
ORDER BY kind, subject, round;
