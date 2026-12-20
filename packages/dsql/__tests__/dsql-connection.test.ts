import { describe, expect, it, vi } from 'vitest';
import { DsqlConnection, isDuplicateKeyError, isSerializationFailure } from '../src/dsql-connection.js';

describe('DsqlConnection', () => {
  it('translates named parameters to positional values', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1 });
    const connection = new DsqlConnection({ query });
    const result = await connection.query('UPDATE shedlock SET lockUntil = :lockUntil WHERE name = :name', {
      name: 'job',
      lockUntil: new Date(1000),
    });
    expect(result.affectedRows).toBe(1);
    expect(query).toHaveBeenCalledWith('UPDATE shedlock SET lockUntil = $1 WHERE name = $2', [new Date(1000), 'job']);
  });

  it('maps a null row count to zero affected rows', async () => {
    const connection = new DsqlConnection({ query: vi.fn().mockResolvedValue({ rowCount: null }) });
    await expect(connection.query('UPDATE shedlock SET lockUntil = :lockUntil', { lockUntil: 1 })).resolves.toEqual({
      affectedRows: 0,
    });
  });

  it('classifies duplicate key and serialization errors', () => {
    expect(isDuplicateKeyError({ code: '23505' })).toBe(true);
    expect(isDuplicateKeyError({ code: '40001' })).toBe(false);
    expect(isDuplicateKeyError(null)).toBe(false);
    expect(isSerializationFailure({ code: '40001' })).toBe(true);
    expect(isSerializationFailure({ code: '23505' })).toBe(false);
    expect(isSerializationFailure(new Error('connection lost'))).toBe(false);
  });
});
