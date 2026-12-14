//! Object store type.

use crate::*;
use bytes::Bytes;
use std::collections::HashMap;
use std::sync::Arc;

pub mod obj_file;

/// Low-level object store trait.
pub trait Obj: 'static + Send + Sync {
    /// Get an object by path from the store.
    fn get(&self, path: Arc<str>) -> BoxFut<'_, Result<(Arc<str>, Bytes)>>;

    /// Delete an object by path from the store.
    /// Note, this is may not be compatible with sharding or backup/restore,
    /// i.e. objects could become resurrected.
    /// Consider tombstoning or otherwise ensure revalidation will fail.
    fn rm(&self, path: Arc<str>) -> BoxFut<'_, Result<()>>;

    /// List objects in the store by path prefix.
    fn list(
        &self,
        path_prefix: Arc<str>,
        created_gt: f64,
        limit: u32,
    ) -> BoxFut<'_, Result<Vec<Arc<str>>>>;

    /// Put an object into the store.
    fn put(&self, path: Arc<str>, obj: Bytes) -> BoxFut<'_, Result<()>>;
}

/// Dyn [Obj] type.
pub type DynObj = Arc<dyn Obj + 'static + Send + Sync>;

/// Meta-data related to an object.
#[derive(
    Default,
    Debug,
    Clone,
    serde::Serialize,
    serde::Deserialize,
    PartialOrd,
    Ord,
    PartialEq,
    Eq,
    Hash,
)]
#[serde(transparent)]
pub struct ObjMeta(pub Arc<str>);

impl std::ops::Deref for ObjMeta {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::fmt::Display for ObjMeta {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl<R: AsRef<str>> From<R> for ObjMeta {
    fn from(r: R) -> Self {
        Self(r.as_ref().into())
    }
}

impl ObjMeta {
    /// System path: "s" for system setup.
    pub(crate) const SYS_SETUP: &'static str = "s";

    /// System path: "x" for context setup.
    pub(crate) const SYS_CTX_SETUP: &'static str = "x";

    /// System path: "d" for context config.
    pub(crate) const SYS_CTX_CONFIG: &'static str = "d";

    /// System path: "c" for context.
    pub(crate) const SYS_CTX: &'static str = "c";

    /// Create a new meta path from components.
    pub(crate) fn new(
        sys_prefix: &'static str,
        ctx: &str,
        app_path: &str,
        created_secs: f64,
        expires_secs: f64,
        byte_length: f64,
    ) -> Self {
        Self(
            format!(
                "{}/{}/{}/{}/{}/{}",
                sys_prefix,
                ctx,
                app_path,
                created_secs,
                expires_secs,
                byte_length
            )
            .into(),
        )
    }

    /// Create a new context meta path from components.
    pub fn new_context(
        ctx: &str,
        app_path: &str,
        created_secs: f64,
        expires_secs: f64,
        byte_length: f64,
    ) -> Self {
        Self::new(
            Self::SYS_CTX,
            ctx,
            app_path,
            created_secs,
            expires_secs,
            byte_length,
        )
    }

    /// Get the sys_prefix associated with this meta path.
    pub(crate) fn sys_prefix(&self) -> &'static str {
        match self.0.split('/').next() {
            Some(Self::SYS_SETUP) => Self::SYS_SETUP,
            Some(Self::SYS_CTX_SETUP) => Self::SYS_CTX_SETUP,
            Some(Self::SYS_CTX_CONFIG) => Self::SYS_CTX_CONFIG,
            _ => Self::SYS_CTX,
        }
    }

    /// Get the ctx associated with this meta path.
    pub fn ctx(&self) -> &str {
        self.0.split('/').nth(1).unwrap_or("")
    }

    /// Get the app path associated with this meta path.
    pub fn app_path(&self) -> &str {
        self.0.split('/').nth(2).unwrap_or("")
    }

    /// Get the created_secs associated with this meta path.
    pub fn created_secs(&self) -> f64 {
        self.0
            .split('/')
            .nth(3)
            .unwrap_or("")
            .parse()
            .unwrap_or(0.0)
    }

    /// Get the expires_secs associated with this meta path.
    pub fn expires_secs(&self) -> f64 {
        self.0
            .split('/')
            .nth(4)
            .unwrap_or("")
            .parse()
            .unwrap_or(0.0)
    }

    /// Get the byte_length associated with this meta path.
    pub fn byte_length(&self) -> u64 {
        self.0
            .split('/')
            .nth(5)
            .unwrap_or("")
            .parse::<f64>()
            .unwrap_or(0.0)
            .clamp(0.0, u64::MAX as f64)
            .floor() as u64
    }
}

/// Object store type.
#[derive(Clone)]
pub struct ObjWrap {
    inner: DynObj,
}

impl ObjWrap {
    /// Constructor.
    pub fn new(obj: DynObj) -> Self {
        Self { inner: obj }
    }
}

impl ObjWrap {
    /// Get an object by metadata from the store.
    pub async fn get(&self, meta: ObjMeta) -> Result<(ObjMeta, Bytes)> {
        tracing::trace!(request = "obj_get", ?meta);

        self.inner
            .get(meta.0)
            .await
            .map(|(meta, data)| (ObjMeta(meta), data))
    }

    /// Delete an object by path from the store.
    /// Note, this is may not be compatible with sharding or backup/restore,
    /// i.e. objects could become resurrected.
    /// Consider tombstoning or otherwise ensure revalidation will fail.
    pub async fn rm(&self, meta: ObjMeta) -> Result<()> {
        tracing::trace!(request = "obj_rm", ?meta);

        self.inner.rm(meta.0).await
    }

    /// Delete every object whose path starts with `path_prefix`.
    pub async fn rm_prefix(&self, path_prefix: &str) -> Result<()> {
        // Page the listing so a large context does not materialize every
        // matching meta at once (mirrors the chunked CF `objRmPrefix`).
        const PAGE: u32 = 1000;
        loop {
            let list = self.list(path_prefix, f64::MIN, PAGE).await?;
            if list.is_empty() {
                break;
            }
            for meta in list {
                self.rm(meta).await?;
            }
        }
        Ok(())
    }

    /// List objects in the store.
    pub async fn list(
        &self,
        path_prefix: &str,
        created_gt: f64,
        limit: u32,
    ) -> Result<Vec<ObjMeta>> {
        tracing::trace!(
            request = "obj_list",
            ?path_prefix,
            ?created_gt,
            ?limit
        );

        Ok(self
            .inner
            .list(path_prefix.into(), created_gt, limit)
            .await?
            .into_iter()
            .map(ObjMeta)
            .collect())
    }

    /// Put an object into the store.
    pub async fn put(&self, meta: ObjMeta, obj: Bytes) -> Result<()> {
        tracing::trace!(request = "obj_put", ?meta, data_len = ?obj.len());

        safe_str(meta.app_path())
            .map_err(|err| err.with_info("invalid path"))?;
        self.inner.put(meta.0, obj).await
    }

    /// Get a single item.
    pub async fn get_single(
        &self,
        path_part: &str,
    ) -> Result<(ObjMeta, Bytes)> {
        let mut res = self.list(path_part, 0.0, 1).await?;
        if !res.is_empty() {
            return self.get(res.remove(0)).await;
        }
        Err(Error::not_found(format!("could not find {path_part}")))
    }

    /// Get the sys_setup.
    pub async fn get_sys_setup(&self) -> Result<crate::server::SysSetup> {
        use crate::server::SysSetup;

        if let Ok((_, sys_setup)) = self
            .get_single(&format!(
                "{}/{}/setup",
                ObjMeta::SYS_SETUP,
                ObjMeta::SYS_SETUP
            ))
            .await
        {
            sys_setup.to_decode()
        } else {
            Ok(SysSetup::default())
        }
    }

    /// Set the sys_setup.
    pub async fn set_sys_setup(
        &self,
        sys_setup: crate::server::SysSetup,
    ) -> Result<()> {
        let enc = Bytes::from_encode(&sys_setup)?;
        let meta = ObjMeta::new(
            ObjMeta::SYS_SETUP,
            ObjMeta::SYS_SETUP,
            "setup",
            safe_now(),
            0.0,
            enc.len() as f64,
        );
        self.put(meta, enc).await?;
        Ok(())
    }

    /// List all configured ctx setups and configs.
    pub async fn list_ctx_all(
        &self,
    ) -> Result<
        HashMap<Arc<str>, (crate::server::CtxSetup, crate::server::CtxConfig)>,
    > {
        use crate::server::{CtxConfig, CtxSetup};

        let mut out: HashMap<Arc<str>, (CtxSetup, CtxConfig)> = HashMap::new();

        let prefix = format!("{}/", ObjMeta::SYS_CTX_SETUP).into();
        let page = self.inner.list(prefix, 0.0, u32::MAX).await?;
        for path in page {
            let setup: CtxSetup =
                self.get(ObjMeta(path)).await?.1.to_decode()?;
            let ctx = setup.ctx.clone();
            out.entry(ctx).or_default().0 = setup;
        }

        let prefix = format!("{}/", ObjMeta::SYS_CTX_CONFIG).into();
        let page = self.inner.list(prefix, 0.0, u32::MAX).await?;
        for path in page {
            let config: CtxConfig =
                self.get(ObjMeta(path)).await?.1.to_decode()?;
            let ctx = config.ctx.clone();
            out.entry(ctx).or_default().1 = config;
        }

        Ok(out)
    }

    /// Set a ctx_setup.
    pub async fn set_ctx_setup(
        &self,
        ctx_setup: crate::server::CtxSetup,
    ) -> Result<()> {
        let enc = Bytes::from_encode(&ctx_setup)?;
        let meta = ObjMeta::new(
            ObjMeta::SYS_CTX_SETUP,
            &ctx_setup.ctx,
            "setup",
            safe_now(),
            0.0,
            enc.len() as f64,
        );
        self.put(meta, enc).await?;
        Ok(())
    }

    /// Set a ctx_config.
    pub async fn set_ctx_config(
        &self,
        ctx_config: crate::server::CtxConfig,
    ) -> Result<()> {
        let enc = Bytes::from_encode(&ctx_config)?;
        let meta = ObjMeta::new(
            ObjMeta::SYS_CTX_CONFIG,
            &ctx_config.ctx,
            "config",
            safe_now(),
            0.0,
            enc.len() as f64,
        );
        self.put(meta, enc).await?;
        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;

    #[tokio::test]
    async fn obj_wrap() {
        let o = obj_file::ObjFile::create(None).await.unwrap();

        let ctx: Arc<str> = "AAAA".into();

        o.put(
            ObjMeta::new(
                ObjMeta::SYS_SETUP,
                &ctx,
                "test",
                safe_now(),
                0.0,
                5.0,
            ),
            Bytes::from_static(b"hello"),
        )
        .await
        .unwrap();

        let mut found = o
            .list(&format!("{}/{}/t", ObjMeta::SYS_SETUP, ctx), 0.0, 1)
            .await
            .unwrap();
        let found = found.remove(0);

        let got = o.get(found).await.unwrap().1;

        assert_eq!(b"hello", got.as_ref());
    }

    #[tokio::test]
    async fn obj_wrap_rm_prefix() {
        let o = obj_file::ObjFile::create(None).await.unwrap();

        let ctx: Arc<str> = "AAAA".into();
        let other: Arc<str> = "BBBB".into();

        for app_path in ["bob", "foo/bar", "baz"] {
            o.put(
                ObjMeta::new_context(&ctx, app_path, safe_now(), 0.0, 5.0),
                Bytes::from_static(b"hello"),
            )
            .await
            .unwrap();
        }

        o.put(
            ObjMeta::new_context(&other, "keep", safe_now(), 0.0, 5.0),
            Bytes::from_static(b"hello"),
        )
        .await
        .unwrap();

        o.rm_prefix(&format!("{}/{ctx}/", ObjMeta::SYS_CTX))
            .await
            .unwrap();

        assert!(
            o.list(&format!("{}/{ctx}/", ObjMeta::SYS_CTX), f64::MIN, u32::MAX)
                .await
                .unwrap()
                .is_empty()
        );

        assert_eq!(
            1,
            o.list(
                &format!("{}/{other}/", ObjMeta::SYS_CTX),
                f64::MIN,
                u32::MAX
            )
            .await
            .unwrap()
            .len()
        );
    }
}
