import {
  ClockProvider,
  DelegatingSimpleLock,
  type LockConfiguration,
  lockAtMostUntil,
  type SimpleLock,
  Utils,
  unlockTime,
} from '@tslock/core';
import type { DocumentCollection, EdgeCollection } from 'arangojs/collections';
import type { Document } from 'arangojs/documents';
import type { ArangoDbLockDocument } from './arangodb-lock-document.js';

type ArangoCollection<T extends Record<string, unknown>> = DocumentCollection<T> & EdgeCollection<T>;

function isDocumentNotFoundError(e: unknown): boolean {
  const err = e as Record<string, unknown> | null | undefined;
  return err?.errorNum === 1202 || err?.code === 1202;
}

function isConflictError(e: unknown): boolean {
  const err = e as Record<string, unknown> | null | undefined;
  return err?.errorNum === 1200 || err?.code === 1200;
}

function isUniqueConstraintError(e: unknown): boolean {
  const err = e as Record<string, unknown> | null | undefined;
  return err?.errorNum === 1210 || err?.code === 1210;
}

export class ArangoDbAccessor {
  constructor(private readonly collection: ArangoCollection<ArangoDbLockDocument>) {}

  async lock(config: LockConfiguration): Promise<SimpleLock | undefined> {
    const now = ClockProvider.now();
    const hostname = Utils.getHostname();
    const documentId = config.name;
    const lockUntil = Utils.toIsoString(lockAtMostUntil(config));
    const lockedAt = Utils.toIsoString(now);

    let existing: Document<ArangoDbLockDocument> | null;
    try {
      existing = await this.collection.document(documentId);
    } catch (e) {
      if (!isDocumentNotFoundError(e)) throw e;
      existing = null;
    }

    if (existing === null) {
      try {
        await this.collection.save({
          _key: documentId,
          lockUntil,
          lockedAt,
          lockedBy: hostname,
        });
        return new DelegatingSimpleLock(config, this);
      } catch (e) {
        if (isConflictError(e) || isUniqueConstraintError(e)) return undefined;
        throw e;
      }
    }

    if (Date.parse(existing.lockUntil) > now) return undefined;

    try {
      await this.collection.update(documentId, { lockUntil, lockedAt, lockedBy: hostname }, { ifMatch: existing._rev });
      return new DelegatingSimpleLock(config, this);
    } catch (e) {
      if (isConflictError(e) || isDocumentNotFoundError(e)) return undefined;
      throw e;
    }
  }

  async extend(config: LockConfiguration, previousLockAtMostUntil?: number): Promise<SimpleLock | undefined> {
    if (previousLockAtMostUntil === undefined) return undefined;
    const now = ClockProvider.now();
    const hostname = Utils.getHostname();
    const documentId = config.name;

    let existing: Document<ArangoDbLockDocument>;
    try {
      existing = await this.collection.document(documentId);
    } catch (e) {
      if (isDocumentNotFoundError(e)) return undefined;
      throw e;
    }

    if (existing.lockedBy !== hostname) return undefined;
    if (existing.lockUntil !== Utils.toIsoString(previousLockAtMostUntil)) return undefined;
    if (Date.parse(existing.lockUntil) <= now) return undefined;

    try {
      await this.collection.update(
        documentId,
        { lockUntil: Utils.toIsoString(lockAtMostUntil(config)) },
        { ifMatch: existing._rev },
      );
    } catch (e) {
      if (isConflictError(e)) return undefined;
      throw e;
    }

    return new DelegatingSimpleLock(config, this);
  }

  async unlock(config: LockConfiguration): Promise<void> {
    const hostname = Utils.getHostname();
    let existing: Document<ArangoDbLockDocument>;
    try {
      existing = await this.collection.document(config.name);
    } catch (e) {
      if (isDocumentNotFoundError(e)) return;
      throw e;
    }

    if (existing.lockedBy !== hostname) return;
    if (existing.lockUntil !== Utils.toIsoString(lockAtMostUntil(config))) return;

    try {
      await this.collection.update(
        config.name,
        { lockUntil: Utils.toIsoString(unlockTime(config)) },
        { ifMatch: existing._rev },
      );
    } catch (e) {
      if (isDocumentNotFoundError(e) || isConflictError(e)) return;
      throw e;
    }
  }
}
