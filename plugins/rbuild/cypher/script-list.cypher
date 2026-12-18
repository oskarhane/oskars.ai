MATCH (sc:Script)
RETURN sc.name AS name, sc.path AS path, sc.purpose AS purpose, sc.usage AS usage, sc.created_by_task AS created_by_task, sc.at AS at
ORDER BY sc.name;
