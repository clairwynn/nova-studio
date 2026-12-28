import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';

export function writeTransaction(db: NodeDatabaseSync, write: () => void): void {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT stelaxis_atomic_write' : 'BEGIN IMMEDIATE');
  try {
    write();
    db.exec(nested ? 'RELEASE SAVEPOINT stelaxis_atomic_write' : 'COMMIT');
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec(nested ? 'ROLLBACK TO SAVEPOINT stelaxis_atomic_write; RELEASE SAVEPOINT stelaxis_atomic_write;' : 'ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'SQLite write and rollback both failed');
      }
    }
    throw error;
  }
}
