export const LOCK_SCRIPT = `
if (ctx._source[params.lockUntilField].compareTo(params.now) <= 0) {
  ctx._source[params.lockUntilField] = params.lockUntil;
  ctx._source[params.lockedAtField] = params.lockedAt;
  ctx._source[params.lockedByField] = params.lockedBy;
} else {
  ctx.op = 'none';
}
`;

export const UNLOCK_SCRIPT = `
if (ctx._source[params.lockedByField].equals(params.lockedBy) && ctx._source[params.lockUntilField].equals(params.expectedLockUntil)) {
  ctx._source[params.lockUntilField] = params.unlockTime;
} else {
  ctx.op = 'none';
}
`;

export const EXTEND_SCRIPT = `
if (ctx._source[params.lockedByField].equals(params.lockedBy) && ctx._source[params.lockUntilField].equals(params.expectedLockUntil) && ctx._source[params.lockUntilField].compareTo(params.now) > 0) {
  ctx._source[params.lockUntilField] = params.lockUntil;
} else {
  ctx.op = 'none';
}
`;
