use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// v32 stores a remote turn's permission ceiling on the turn row. The value is
/// nullable: local turns and every turn created before this schema have no
/// ceiling and keep following the session's stored mode. Persisting it closes
/// the window where host-core restarts while the sidecar keeps running the
/// same turn, which would otherwise forget the ceiling and fall back to the
/// (possibly wider) session mode.
fn migrate_v31_to_v32_tx(tx: &Transaction<'_>) -> Result<()> {
    // Test fixtures build a current-schema database and then rewind its
    // `user_version`; a partially interrupted migration can leave the column
    // behind too. Adding it only when absent keeps every path idempotent.
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turns') WHERE name = 'permission_ceiling')",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        tx.execute_batch(
            "ALTER TABLE turns ADD COLUMN permission_ceiling TEXT
               CHECK (permission_ceiling IN ('ask', 'accept-edits', 'auto'));",
        )?;
    }
    tx.pragma_update(None, "user_version", 32i64)?;
    Ok(())
}

pub(crate) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 31)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v31_to_v32_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v31 to v32 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
