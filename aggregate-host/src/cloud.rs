use crate::nostr_signal::now_unix_ms;
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const MAX_OBJECT_BYTES: usize = 64 * 1024 * 1024;
pub const PAGE_SIZE: usize = 512;
const DISK_RESERVE: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct CloudConfig {
    pub directory: Option<PathBuf>,
    pub quota_bytes: u64,
}

impl Default for CloudConfig {
    fn default() -> Self {
        Self {
            directory: None,
            quota_bytes: 10 * 1024 * 1024 * 1024,
        }
    }
}

impl CloudConfig {
    pub fn directory(&self, path: &Path) -> PathBuf {
        self.directory
            .clone()
            .unwrap_or_else(|| path.with_file_name("cloud"))
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    capacity_bytes: u64,
    used_bytes: u64,
    available_bytes: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ObjectInfo {
    id: String,
    size: usize,
    updated_at: u64,
}

pub fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn shared_id(token: &str) -> Result<String> {
    ensure!(is_hex(token, 64), "invalid token");
    Ok(hex::encode(Sha256::digest(hex::decode(token)?)))
}

fn db_open(root: &Path) -> Result<Connection> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(root)?;
    ensure!(
        fs::symlink_metadata(root)?.file_type().is_dir(),
        "invalid cloud directory"
    );
    // Resolve system path aliases such as /var on macOS. SQLite must still reject
    // a link at the database file itself.
    let db = Connection::open_with_flags(
        root.canonicalize()?.join("objects.sqlite3"),
        OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch(
        "
        PRAGMA auto_vacuum=FULL;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS objects (
            id TEXT PRIMARY KEY,
            digest TEXT NOT NULL,
            modified INTEGER NOT NULL,
            data BLOB NOT NULL,
            shared INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS usage (singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            bytes INTEGER NOT NULL CHECK(bytes >= 0));
        INSERT OR IGNORE INTO usage VALUES (1, 0);
        CREATE TRIGGER IF NOT EXISTS usage_insert AFTER INSERT ON objects BEGIN
            UPDATE usage SET bytes = bytes + length(new.data);
        END;
        CREATE TRIGGER IF NOT EXISTS usage_delete AFTER DELETE ON objects BEGIN
            UPDATE usage SET bytes = bytes - length(old.data);
        END;
        CREATE TRIGGER IF NOT EXISTS usage_update AFTER UPDATE OF data ON objects BEGIN
            UPDATE usage SET bytes = bytes + length(new.data) - length(old.data);
        END;",
    )?;
    Ok(db)
}

#[derive(Clone)]
pub struct Store {
    root: PathBuf,
    quota: u64,
    db: Arc<Mutex<Option<Connection>>>,
}

impl Store {
    pub fn new(cfg: &CloudConfig, path: &Path, owner: &str) -> Result<Self> {
        ensure!(is_hex(owner, 64), "invalid owner");
        let dir = cfg.directory(path);
        if cfg.directory.is_some() {
            ensure!(
                dir.is_absolute() && dir.is_dir(),
                "choose an existing cloud directory with an absolute path"
            );
        }
        Ok(Self {
            root: dir.join(owner),
            quota: cfg.quota_bytes.min((1 << 53) - 1),
            db: Arc::default(),
        })
    }

    async fn run<T: Send + 'static>(
        &self,
        op: impl FnOnce(&mut Connection, &Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            ensure!(store.quota > 0, "cloud disabled");
            let mut db = store
                .db
                .lock()
                .map_err(|_| anyhow::anyhow!("cloud database unavailable"))?;
            if db.is_none() {
                *db = Some(db_open(&store.root)?);
            }
            op(db.as_mut().unwrap(), &store)
        })
        .await?
    }

    fn stats(&self, db: &Connection) -> Result<StorageStats> {
        let used_bytes = db.query_row("SELECT bytes FROM usage WHERE singleton=1", [], |r| {
            r.get::<_, u64>(0)
        })?;
        // SQLite may need a second copy in its journal until the transaction is checkpointed.
        let free = fs2::available_space(&self.root)?.saturating_sub(DISK_RESERVE) / 2;
        let available_bytes = self.quota.saturating_sub(used_bytes).min(free);
        Ok(StorageStats {
            used_bytes,
            capacity_bytes: used_bytes + available_bytes,
            available_bytes,
        })
    }

    pub async fn stat(&self) -> Result<StorageStats> {
        self.run(|db, store| {
            let mut stats = store.stats(db)?;
            // Leave room for clients to save a new encrypted index before deleting old data.
            let reserve = (store.quota / 100)
                .min(2 * 1024 * 1024)
                .min(stats.available_bytes);
            stats.available_bytes -= reserve;
            stats.capacity_bytes -= reserve;
            Ok(stats)
        })
        .await
    }

    pub async fn page(&self, after: String) -> Result<Vec<ObjectInfo>> {
        ensure!(after.is_empty() || is_hex(&after, 64), "invalid cursor");
        self.run(move |db, _| {
            let mut stmt = db.prepare(
                "SELECT id,length(data),modified FROM objects WHERE id>?1 ORDER BY id LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![after, PAGE_SIZE], |r| {
                Ok(ObjectInfo {
                    id: r.get(0)?,
                    size: r.get(1)?,
                    updated_at: r.get(2)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await
    }

    pub async fn get(&self, id: String, shared_only: bool) -> Result<Vec<u8>> {
        ensure!(is_hex(&id, 64), "invalid id");
        self.run(move |db, _| {
            db.query_row(
                "SELECT data FROM objects WHERE id=?1 AND (NOT ?2 OR shared=1)",
                params![id, shared_only],
                |r| r.get(0),
            )
            .optional()?
            .context("object not found")
        })
        .await
    }

    pub async fn shared_exists(&self, token: &str) -> Result<bool> {
        let id = shared_id(token)?;
        // A stranger with a bogus token cannot initialize storage on an unused host.
        let path = self.root.join("objects.sqlite3");
        if !tokio::task::spawn_blocking(move || path.is_file()).await? {
            return Ok(false);
        }
        self.run(move |db, _| {
            Ok(db.query_row(
                "SELECT EXISTS (SELECT 1 FROM objects WHERE id=?1 AND shared=1)",
                [&id],
                |r| r.get(0),
            )?)
        })
        .await
    }

    pub async fn remove(&self, id: String) -> Result<()> {
        ensure!(is_hex(&id, 64), "invalid id");
        self.run(move |db, _| {
            db.execute("DELETE FROM objects WHERE id=?1", [id])?;
            Ok(())
        })
        .await
    }

    pub async fn put(
        &self,
        id: String,
        data: Vec<u8>,
        expected: Option<String>,
        shared: bool,
    ) -> Result<()> {
        ensure!(is_hex(&id, 64), "invalid id");
        ensure!((1..=MAX_OBJECT_BYTES).contains(&data.len()), "invalid size");
        self.run(move |db, store| {
            let digest = hex::encode(Sha256::digest(&data));
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = tx
                .query_row(
                    "SELECT digest,length(data) FROM objects WHERE id=?1",
                    [&id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)),
                )
                .optional()?;
            if let Some(expected) = expected {
                ensure!(
                    expected.is_empty() || is_hex(&expected, 64),
                    "invalid digest"
                );
                ensure!(
                    current.as_ref().map_or("", |(d, _)| d) == expected,
                    "write conflict"
                );
            }
            let old_size = current.map_or(0, |(_, size)| size);
            ensure!(
                data.len() as u64 <= old_size + store.stats(&tx)?.available_bytes,
                "not enough space"
            );
            tx.execute(
                "INSERT INTO objects(id,digest,modified,data,shared) VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(id) DO UPDATE SET digest=excluded.digest, modified=excluded.modified,
                 data=excluded.data, shared=excluded.shared",
                params![id, digest, now_unix_ms(), data, shared],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn config(quota_bytes: u64) -> CloudConfig {
        CloudConfig {
            directory: None,
            quota_bytes,
        }
    }

    #[tokio::test]
    async fn isolated_durable_storage_and_quota() -> Result<()> {
        let root = tempdir()?;
        let path = root.path().join("config.toml");
        let id = "a".repeat(64);
        let owner = "b".repeat(64);
        let store = Store::new(&config(5), &path, &owner)?;
        assert_eq!(store.stat().await?.available_bytes, 5);
        store.put(id.clone(), vec![1, 2, 3], None, false).await?;
        assert!(store
            .put(owner.clone(), vec![1; 3], None, false)
            .await
            .is_err());
        assert!(store
            .put(id.clone(), vec![0; 6], None, false)
            .await
            .is_err());
        assert_eq!(store.stat().await?.used_bytes, 3);
        assert_eq!(store.page(String::new()).await?[0].size, 3);
        assert!(store.page(id.clone()).await?.is_empty());
        assert!(store
            .put("../outside".into(), vec![1], None, false)
            .await
            .is_err());
        assert!(store.remove("".into()).await.is_err());
        assert!(Store::new(&config(5), &path, "../../owner").is_err());
        assert!(Store::new(&config(0), &path, &owner)?.stat().await.is_err());
        drop(store);
        let store = Store::new(&config(5), &path, &owner)?;
        assert_eq!(store.get(id.clone(), false).await?, [1, 2, 3]);
        let other = Store::new(&config(5), &path, &id)?;
        assert_eq!(other.stat().await?.used_bytes, 0);
        assert!(other.get(id.clone(), false).await.is_err());
        store.put(id.clone(), vec![0; 5], None, false).await?;
        assert_eq!(store.stat().await?.available_bytes, 0);
        store.remove(id.clone()).await?;
        store.remove(id.clone()).await?;
        assert_eq!(store.stat().await?.used_bytes, 0);
        assert_eq!(
            store.get(id, false).await.unwrap_err().to_string(),
            "object not found"
        );
        Ok(())
    }

    #[tokio::test]
    async fn reported_capacity_leaves_index_headroom_under_hard_quota() -> Result<()> {
        let root = tempdir()?;
        let owner = "a".repeat(64);
        let store = Store::new(&config(1000), &root.path().join("config.toml"), &owner)?;
        assert_eq!(store.stat().await?.available_bytes, 990);
        assert!(!store.shared_exists(&owner).await?);
        store.put(owner.clone(), vec![0; 990], None, false).await?;
        assert_eq!(store.stat().await?.available_bytes, 0);
        store.put("b".repeat(64), vec![1; 10], None, false).await?;
        assert_eq!(store.stat().await?.used_bytes, 1000);
        assert!(store
            .put("c".repeat(64), vec![1], None, false)
            .await
            .is_err());
        Ok(())
    }

    #[tokio::test]
    async fn stale_index_writers_cannot_clobber_each_other() -> Result<()> {
        let root = tempdir()?;
        let path = root.path().join("config.toml");
        let id = "1".repeat(64);
        let owner = "2".repeat(64);
        let first = Store::new(&config(100), &path, &owner)?;
        let second = Store::new(&config(100), &path, &owner)?;
        first
            .put(id.clone(), vec![9], Some("".into()), false)
            .await?;
        assert_eq!(
            second
                .put(id.clone(), vec![0], Some("".into()), false)
                .await
                .unwrap_err()
                .to_string(),
            "write conflict"
        );
        let digest = Some(hex::encode(Sha256::digest([9])));
        let (a, b) = tokio::join!(
            first.put(id.clone(), vec![1, 2], digest.clone(), false),
            second.put(id.clone(), vec![3, 4], digest, false)
        );
        assert_ne!(a.is_ok(), b.is_ok());
        assert_eq!(a.err().or(b.err()).unwrap().to_string(), "write conflict");
        assert_eq!(second.stat().await?.used_bytes, 2);
        Ok(())
    }

    #[tokio::test]
    async fn pickup_requires_both_a_valid_token_and_explicit_sharing() -> Result<()> {
        let root = tempdir()?;
        let path = root.path().join("config.toml");
        let token = "e".repeat(64);
        let id = shared_id(&token)?;
        let store = Store::new(&config(100), &path, &"f".repeat(64))?;
        store.put(id.clone(), vec![1], None, false).await?;
        assert!(!store.shared_exists(&token).await?);
        assert!(store.get(id.clone(), true).await.is_err());
        store.put(id.clone(), vec![2], None, true).await?;
        assert!(store.shared_exists(&token).await?);
        assert!(!store.shared_exists(&id).await?);
        assert_eq!(store.get(id.clone(), true).await?, [2]);
        store.remove(id.clone()).await?;
        assert!(!store.shared_exists(&token).await?);
        assert!(store.get(id, true).await.is_err());
        Ok(())
    }
}
