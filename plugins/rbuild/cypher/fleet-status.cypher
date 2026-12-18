MATCH (b:Batch)
RETURN b.name AS batch,
       b.source AS source,
       b.max_parallel AS max_parallel,
       b.budget_tokens AS budget_tokens,
       b.status AS status,
       b.created_at AS created_at,
       b.completed_at AS completed_at,
       COLLECT {
         MATCH (b)-[:CONTAINS]->(i:Issue)
         WITH i ORDER BY i.priority, i.name
         RETURN {
           name: i.name,
           external_id: i.external_id,
           tracker: i.tracker,
           title: i.title,
           url: i.url,
           priority: i.priority,
           status: i.status,
           feature_slug: i.feature_slug,
           branch: i.branch,
           base_branch: i.base_branch,
           stacked_on: i.stacked_on,
           pr_url: i.pr_url,
           pr_number: i.pr_number,
           skip_reason: i.skip_reason,
           depends_on: COLLECT { MATCH (i)-[:DEPENDS_ON]->(d:Issue) RETURN d.name ORDER BY d.name },
           conflicts_with: COLLECT { MATCH (i)-[:CONFLICTS_WITH]-(c:Issue) RETURN DISTINCT c.name ORDER BY c.name },
           sessions: COLLECT {
             MATCH (i)-[:RAN_IN]->(s:Session)
             WITH s ORDER BY s.started_at
             RETURN {
               id: s.name,
               backend: s.backend,
               status: s.status,
               started_at: s.started_at,
               completed_at: s.completed_at,
               duration_ms: s.duration_ms,
               tokens_in: s.tokens_in,
               tokens_out: s.tokens_out,
               cache_read: s.cache_read,
               cache_write: s.cache_write,
               models_used: coalesce(s.models_used, []),
               harnesses_used: coalesce(s.harnesses_used, []),
               track: s.track,
               task_runs_count: s.task_runs_count,
               audits_count: s.audits_count
             }
           },
           telemetry: COLLECT {
             MATCH (i)-[:HAS_TELEMETRY]->(rt:RunTelemetry)
             WITH rt ORDER BY rt.kind, rt.subject, rt.round
             RETURN {
               id: rt.name,
               kind: rt.kind,
               subject: rt.subject,
               type: rt.type,
               round: rt.round,
               verdict: rt.verdict,
               review_tier_used: rt.review_tier_used,
               model_used: rt.model_used,
               harness_used: rt.harness_used,
               duration_ms: rt.duration_ms,
               tokens_in: rt.tokens_in,
               tokens_out: rt.tokens_out,
               cache_read: rt.cache_read,
               cache_write: rt.cache_write
             }
           },
           messages: COLLECT {
             MATCH (i)-[:HAS_MESSAGE]->(bm:BoardMessage)
             WITH bm ORDER BY bm.at, bm.original_id
             RETURN {
               id: bm.original_id,
               category: bm.category,
               scope: bm.scope,
               author_task: bm.author_task,
               durable: bm.durable,
               resolved: bm.resolved,
               resolved_by: bm.resolved_by,
               text: bm.text,
               at: bm.at
             }
           }
         }
       } AS issues,
       CASE
         WHEN all(x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN s.tokens_in } WHERE x IS NULL)
          AND all(x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN s.tokens_out } WHERE x IS NULL) THEN null
         ELSE reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.tokens_in, 0) + coalesce(s.tokens_out, 0) } | acc + x)
       END AS total_tokens,
       CASE WHEN all(x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN s.tokens_in } WHERE x IS NULL) THEN null ELSE reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.tokens_in, 0) } | acc + x) END AS total_tokens_in,
       CASE WHEN all(x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN s.tokens_out } WHERE x IS NULL) THEN null ELSE reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.tokens_out, 0) } | acc + x) END AS total_tokens_out,
       CASE WHEN all(x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN s.cache_read } WHERE x IS NULL) THEN null ELSE reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.cache_read, 0) } | acc + x) END AS total_cache_read,
       CASE WHEN all(x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN s.cache_write } WHERE x IS NULL) THEN null ELSE reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.cache_write, 0) } | acc + x) END AS total_cache_write,
       reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.duration_ms, 0) } | acc + x) AS total_duration_ms,
       COUNT { MATCH (:Issue)-[:HAS_TELEMETRY]->(:RunTelemetry) } AS total_telemetry_runs,
       COUNT { MATCH (:Issue)-[:HAS_MESSAGE]->(:BoardMessage) } AS total_messages;
