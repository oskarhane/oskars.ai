MATCH (n:Task)
OPTIONAL MATCH p = (n)-[:DEPENDS_ON*]->()
WITH n, coalesce(max(length(p)), 0) AS wave
WITH n, wave,
     CASE
       WHEN n.status <> 'pending' THEN n.status
       WHEN EXISTS { MATCH (n)-[:DEPENDS_ON]->(d:Task) WHERE NOT d.status IN ['completed', 'cancelled'] } THEN 'blocked'
       ELSE 'frontier'
     END AS state,
     COLLECT {
       MATCH (n)-[:HAS_RUN]->(r:TaskRun)
       WITH r ORDER BY r.attempt
       RETURN {
         attempt: r.attempt,
         verdict: r.verdict,
         tier: r.review_tier_used,
         model_used: r.model_used,
         harness_used: r.harness_used,
         duration_ms: r.duration_ms,
         tokens_in: r.tokens_in,
         tokens_out: r.tokens_out,
         cache_read: r.cache_read,
         cache_write: r.cache_write
       }
     } AS runs
RETURN wave,
       n.name AS slug,
       n.title AS title,
       n.type AS type,
       state,
       n.origin AS origin,
       n.model_hint AS model_hint,
       n.review_tier AS review_tier,
       n.cancel_reason AS cancel_reason,
       CASE WHEN size(runs) > 0 THEN runs[size(runs) - 1].model_used ELSE null END AS model_used,
       CASE WHEN size(runs) > 0 THEN runs[size(runs) - 1].harness_used ELSE null END AS harness_used,
       reduce(acc = 0, r IN runs | acc + r.duration_ms) AS duration_ms,
       CASE WHEN all(r IN runs WHERE r.tokens_in IS NULL) THEN null ELSE reduce(acc = 0, r IN runs | acc + coalesce(r.tokens_in, 0)) END AS tokens_in,
       CASE WHEN all(r IN runs WHERE r.tokens_out IS NULL) THEN null ELSE reduce(acc = 0, r IN runs | acc + coalesce(r.tokens_out, 0)) END AS tokens_out,
       CASE WHEN all(r IN runs WHERE r.cache_read IS NULL) THEN null ELSE reduce(acc = 0, r IN runs | acc + coalesce(r.cache_read, 0)) END AS cache_read,
       CASE WHEN all(r IN runs WHERE r.cache_write IS NULL) THEN null ELSE reduce(acc = 0, r IN runs | acc + coalesce(r.cache_write, 0)) END AS cache_write,
       runs
ORDER BY wave, slug;
