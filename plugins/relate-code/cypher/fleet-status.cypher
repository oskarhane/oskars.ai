MATCH (b:Batch)
RETURN b.name AS batch,
       b.source AS source,
       b.max_parallel AS max_parallel,
       b.budget_tokens AS budget_tokens,
       b.status AS status,
       COLLECT {
         MATCH (b)-[:CONTAINS]->(i:Issue)
         WITH i ORDER BY i.priority, i.name
         RETURN {
           name: i.name,
           external_id: i.external_id,
           tracker: i.tracker,
           title: i.title,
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
             RETURN {id: s.name, backend: s.backend, status: s.status, tokens_in: s.tokens_in, tokens_out: s.tokens_out}
           }
         }
       } AS issues,
       reduce(acc = 0, x IN COLLECT { MATCH (:Issue)-[:RAN_IN]->(s:Session) RETURN coalesce(s.tokens_in, 0) + coalesce(s.tokens_out, 0) } | acc + x) AS total_tokens;
