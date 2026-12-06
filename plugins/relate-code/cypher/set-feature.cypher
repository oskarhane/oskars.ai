WITH $patch AS p
MATCH (f:Feature)
WHERE (p.stage IS NULL OR p.stage IN ['triage', 'design', 'spec', 'extract', 'execute', 'audit', 'pr'])
  AND (p.status IS NULL OR p.status IN ['active', 'waiting_human', 'done', 'escalated', 'abandoned'])
  AND (p.ci_status IS NULL OR p.ci_status IN ['pending', 'green', 'red', 'unresolved'])
FOREACH (_ IN CASE WHEN p.stage IS :: STRING NOT NULL THEN [1] ELSE [] END | SET f.stage = p.stage)
FOREACH (_ IN CASE WHEN p.status IS :: STRING NOT NULL THEN [1] ELSE [] END | SET f.status = p.status)
FOREACH (_ IN CASE WHEN p.ci_status IS :: STRING NOT NULL THEN [1] ELSE [] END | SET f.ci_status = p.ci_status)
FOREACH (_ IN CASE WHEN p.pr_url IS :: STRING NOT NULL THEN [1] ELSE [] END | SET f.pr_url = p.pr_url)
FOREACH (_ IN CASE WHEN p.pr_number IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET f.pr_number = p.pr_number)
FOREACH (_ IN CASE WHEN p.completed_at IS :: STRING NOT NULL THEN [1] ELSE [] END | SET f.completed_at = p.completed_at)
RETURN f.slug AS slug, f.stage AS stage, f.status AS status, f.pr_url AS pr_url, f.pr_number AS pr_number, f.ci_status AS ci_status;
