use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// v35 stores whether a session was archived from a connected client. The flag
/// is authoritative on the Host so archiving from one device hides the session
/// on every client, including Desktop's session list. Existing rows start
/// unarchived.
fn migrate_v34_to_v35_tx(tx: &Transaction<'_>) -> Result<()> {
    // Test fixtures build a current-schema database and rewind `user_version`;
    // an interrupted migration can also leave the column behind. Adding it only
    // when absent keeps every path idempotent.
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'archived')",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        tx.execute_batch(
            "ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));",
        )?;
    }
    tx.pragma_update(None, "user_version", 35i64)?;
    Ok(())
}

pub(crate) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 34)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v34_to_v35_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v34 to v35 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::*;

    fn version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    fn has_archive_column(conn: &Connection) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'archived')",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn legacy_database(path: &Path) {
        let db = Database::open(path).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO sessions(id,title,title_source,last_seq,created_at,updated_at)
                   VALUES ('s1','Saved session','manual',1,1,1);",
            )
            .unwrap();
        drop(db);
    }

    fn rewind_to_v34(conn: &Connection) {
        conn.execute_batch("ALTER TABLE sessions DROP COLUMN archived;")
            .unwrap();
        conn.pragma_update(None, "user_version", 34).unwrap();
        assert!(!has_archive_column(conn));
        assert_eq!(version(conn), 34);
    }

    #[test]
    fn schema_34_adds_archive_column_and_keeps_existing_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        legacy_database(&path);
        let conn = Connection::open(&path).unwrap();
        rewind_to_v34(&conn);
        super::migrate(&conn, &path).unwrap();
        assert_eq!(version(&conn), 35);
        assert!(has_archive_column(&conn));
        let backup = Connection::open(migration_backup_path(&path, 34)).unwrap();
        assert_eq!(version(&backup), 34);
        assert!(!has_archive_column(&backup));
        for conn in [&conn, &backup] {
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM sessions WHERE id = 's1'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 1);
        }
        let archived: i64 = conn
            .query_row("SELECT archived FROM sessions WHERE id = 's1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(archived, 0, "existing sessions start unarchived");
        // A database whose column already exists (fixture rewind, interrupted
        // migration) still upgrades: the step only stamps v35.
        conn.pragma_update(None, "user_version", 34).unwrap();
        super::migrate(&conn, &path).unwrap();
        assert_eq!(version(&conn), 35);
        assert_eq!(
            conn.query_row::<i64, _, _>(
                "SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'archived'",
                [],
                |r| r.get(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn archive_session_sets_the_host_flag_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let created = crate::sessions::create_session(
            &db,
            Some("Archive me".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!created.archived);
        let first = crate::sessions::archive_session(&db, &created.id)
            .unwrap()
            .expect("created session exists");
        assert!(first.archived);
        let again = crate::sessions::archive_session(&db, &created.id)
            .unwrap()
            .expect("archive is idempotent");
        assert!(again.archived);
        let listed = crate::sessions::list_sessions(&db).unwrap();
        assert!(listed
            .iter()
            .any(|summary| summary.id == created.id && summary.archived));
        assert!(crate::sessions::archive_session(&db, "missing")
            .unwrap()
            .is_none());
    }

    #[test]
    fn fresh_database_uses_35_and_future_36_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), 35);
        assert_eq!(crate::db::SCHEMA_VERSION, 35);
        assert!(has_archive_column(db.conn()));
        db.conn().pragma_update(None, "user_version", 36).unwrap();
        drop(db);
        let error = Database::open(&path)
            .err()
            .expect("future schema must be refused")
            .to_string();
        assert!(
            error.contains("newer than supported 35"),
            "unexpected error: {error}"
        );
    }
}
