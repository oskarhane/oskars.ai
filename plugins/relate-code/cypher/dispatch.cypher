MATCH (n:Task {status: 'pending'})
WHERE NOT EXISTS { MATCH (n)-[:DEPENDS_ON]->(d:Task) WHERE NOT d.status IN ['completed', 'cancelled'] }
SET n.status = 'in_progress'
RETURN n.name AS slug,
       n.type AS type,
       n.model_hint AS model_hint,
       n.review_tier AS review_tier,
       n.failure_policy AS failure_policy
ORDER BY slug;
