---
"@tslock/dsql": minor
"@tslock/dynamodb": minor
---

Add the `@tslock/dsql` Aurora DSQL provider and opt-in DynamoDB hardening. The new provider supports IAM token pooling, dedicated runtime roles, `40001` retries, and dead-on-arrival rejection. DynamoDB gains additive `writer`, `version`, and `fence` metadata, an optional owner override, ambiguous-outcome read-back, request timeouts, and dead-on-arrival rejection without changing default behavior.

Refs #214
