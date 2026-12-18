MATCH (n:Task {name: $slug})
WITH n, coalesce($result.outputs, {}) AS outputs
RETURN n.name AS slug,
       [k IN COLLECT { MATCH (n)-[:OUTPUT]->(f:Field) WITH f ORDER BY f.key RETURN f.key } WHERE outputs[k] IS NULL] AS missing_outputs,
       [k IN keys(outputs) WHERE outputs[k] IS NOT NULL AND NOT (outputs[k] IS :: STRING | INTEGER | FLOAT | BOOLEAN | LIST<STRING> | LIST<INTEGER> | LIST<FLOAT> | LIST<BOOLEAN>)] AS invalid_outputs,
       [k IN keys(outputs) WHERE NOT k IN COLLECT { MATCH (n)-[:OUTPUT]->(f:Field) RETURN f.key }] AS unknown_outputs;
