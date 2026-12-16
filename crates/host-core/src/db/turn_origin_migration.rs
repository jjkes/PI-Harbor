use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// v34 stores the remote device that started a turn on the turn row (detailed
/// design §4.12). The value is the JSON object `{ "deviceId", "label" }`
/// resolved from the signed account ledger; local turns leave it NULL.
/// Persisting it lets `session/history` return the origin after the Host or the
/// app restarts, which the in-memory turn table cannot.
fn migrate_v33_to_v34_tx(tx: &Transaction<'_>) -> Result<()> {
    // Test fixtures build a current-schema database and then rewind its
    // `user_version`; a partially interrupted migration can leave the column
    // behind too. Adding it only when absent keeps every path idempotent.
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turns') WHERE name = 'origin_json')",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        tx.execute_batch("ALTER TABLE turns ADD COLUMN origin_json TEXT;")?;
    }
    tx.pragma_update(None, "user_version", 34i64)?;
    Ok(())
}

pub(crate) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 33)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v33_to_v34_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v33 to v34 migration; backup {} remains",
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

    fn has_origin_column(conn: &Connection) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turns') WHERE name = 'origin_json')",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    /// One session, one turn and one message on a database rewound to the v33
    /// shape: the `origin_json` column is gone and `user_version` is 33.
    fn legacy_database(path: &Path) {
        let db = Database::open(path).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO sessions(id,title,title_source,last_seq,created_at,updated_at)
                   VALUES ('s1','Saved session','manual',1,1,1);
                 INSERT INTO turns(id,session_id,status,started_at)
                   VALUES ('t1','s1','completed',1);
                 INSERT INTO messages(id,session_id,turn_id,seq,role,text,created_at)
                   VALUES ('m1','s1','t1',0,'user','hello',1);",
            )
            .unwrap();
        drop(db);
    }

    /// Rewind a current-schema database to the v33 shape: no `origin_json`
    /// column and `user_version` 33. Run on the connection that migrates so the
    /// rewind is in the same WAL the backup checkpoints.
    fn rewind_to_v33(conn: &Connection) {
        conn.execute_batch("ALTER TABLE turns DROP COLUMN origin_json;")
            .unwrap();
        conn.pragma_update(None, "user_version", 33).unwrap();
        assert!(!has_origin_column(conn));
        assert_eq!(version(conn), 33);
    }

    #[test]
    fn schema_33_adds_origin_json_and_keeps_existing_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        legacy_database(&path);
        let conn = Connection::open(&path).unwrap();
        rewind_to_v33(&conn);
        super::migrate(&conn, &path).unwrap();
        assert_eq!(version(&conn), 34);
        assert!(has_origin_column(&conn));
        let backup = Connection::open(migration_backup_path(&path, 33)).unwrap();
        assert_eq!(version(&backup), 33);
        assert!(!has_origin_column(&backup));
        for conn in [&conn, &backup] {
            let turns: i64 = conn
                .query_row("SELECT COUNT(*) FROM turns WHERE id = 't1'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            let messages: i64 = conn
                .query_row("SELECT COUNT(*) FROM messages WHERE id = 'm1'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!((turns, messages), (1, 1));
        }
        let origin: Option<String> = conn
            .query_row("SELECT origin_json FROM turns WHERE id = 't1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(origin, None, "existing turns keep an empty origin");
        // A database whose column already exists (a fixture rewind, or an
        // interrupted migration) still upgrades: the step only stamps v34.
        conn.pragma_update(None, "user_version", 33).unwrap();
        super::migrate(&conn, &path).unwrap();
        assert_eq!(version(&conn), 34);
        assert_eq!(
            conn.query_row::<i64, _, _>(
                "SELECT COUNT(*) FROM pragma_table_info('turns') WHERE name = 'origin_json'",
                [],
                |r| r.get(0)
            )
            .unwrap(),
            1
        );
        drop(conn);
    }

    #[test]
    fn fresh_database_uses_latest_and_future_schema_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), crate::db::SCHEMA_VERSION);
        assert!(
            has_origin_column(db.conn()),
            "fresh schema carries turns.origin_json"
        );
        let future = crate::db::SCHEMA_VERSION + 1;
        db.conn()
            .pragma_update(None, "user_version", future)
            .unwrap();
        drop(db);
        let error = Database::open(&path)
            .err()
            .expect("future schema must be refused");
        assert!(
            error.to_string().contains(&format!(
                "{future} is newer than supported {}",
                crate::db::SCHEMA_VERSION
            )),
            "{error:#}"
        );
        assert_eq!(version(&Connection::open(path).unwrap()), future);
    }

    #[test]
    fn opening_a_v33_database_keeps_its_rows_and_upgrades_to_34() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        legacy_database(&path);
        {
            let conn = Connection::open(&path).unwrap();
            rewind_to_v33(&conn);
        }
        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), crate::db::SCHEMA_VERSION);
        assert!(has_origin_column(db.conn()));
        let title: String = db
            .conn()
            .query_row("SELECT title FROM sessions WHERE id = 's1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(title, "Saved session");
        assert_eq!(
            version(&Connection::open(migration_backup_path(&path, 33)).unwrap()),
            33
        );
        drop(db);
    }

    #[test]
    fn failed_version_stamp_keeps_schema_33_and_its_readable_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        legacy_database(&path);
        let conn = Connection::open(&path).unwrap();
        rewind_to_v33(&conn);
        conn.pragma_update(None, "query_only", true).unwrap();
        let error = super::migrate(&conn, &path).unwrap_err();
        assert!(error.to_string().contains("readonly"), "{error:#}");
        assert_eq!(version(&conn), 33);
        let backup = Connection::open(migration_backup_path(&path, 33)).unwrap();
        assert_eq!(version(&backup), 33);
        drop(backup);
        conn.pragma_update(None, "query_only", false).unwrap();
        super::migrate(&conn, &path).unwrap();
        assert_eq!(version(&conn), 34);
    }
}
