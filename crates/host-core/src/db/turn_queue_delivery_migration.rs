use super::{create_migration_backup, Connection, Context, Path, Result};

/// A legacy relay row has no bound scope. Never infer one from the principal,
/// and never clear a persisted delivery claim when reopening the database.
pub(crate) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 32)?;
    let tx = conn.unchecked_transaction()?;
    for (column, definition) in [
        ("relay_scope", "TEXT"),
        ("delivery_token", "TEXT CHECK (length(delivery_token) > 0)"),
    ] {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turn_queue') WHERE name = ?1)",
            [column],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch(&format!(
                "ALTER TABLE turn_queue ADD COLUMN {column} {definition};"
            ))?;
        }
    }
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_queue_delivery_token
           ON turn_queue(delivery_token) WHERE delivery_token IS NOT NULL;",
    )?;
    tx.pragma_update(None, "user_version", 33i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v32 to v33 migration; backup {} remains",
            backup.display()
        )
    })
}
