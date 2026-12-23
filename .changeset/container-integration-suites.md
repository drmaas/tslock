---
"@tslock/arangodb": patch
"@tslock/elasticsearch": patch
"@tslock/hazelcast": patch
"@tslock/neo4j": patch
"@tslock/opensearch": patch
"@tslock/search-core": patch
---

Harden lock operations found by the new container integration suites. ArangoDB now uses optimistic revision checks for lock writes, Hazelcast uses unique lock IDs per lock context, Neo4j takes a write lock before it checks and updates lock records, and the Elasticsearch and OpenSearch scripts use string-safe Painless comparisons.

Refs #237
