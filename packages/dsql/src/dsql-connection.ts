import { translateNamedParams } from '@tslock/sql-support';

export interface DsqlQueryResult {
  readonly affectedRows: number;
}

export interface DsqlQueryConnection {
  query(sql: string, params: Record<string, unknown>): Promise<DsqlQueryResult>;
}

export interface DsqlQueryable {
  query(sql: string, values: readonly unknown[]): Promise<{ rowCount: number | null }>;
}

export class DsqlConnection implements DsqlQueryConnection {
  constructor(private readonly pool: DsqlQueryable) {}

  async query(sql: string, params: Record<string, unknown>): Promise<DsqlQueryResult> {
    const { sql: pgSql, values } = translateNamedParams(sql, params, (index) => `$${index}`);
    const result = await this.pool.query(pgSql, values);
    return { affectedRows: result.rowCount ?? 0 };
  }
}

export function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

export function isSerializationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '40001';
}
