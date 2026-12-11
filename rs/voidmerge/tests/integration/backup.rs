use std::sync::Arc;

/// Create a fresh server with a memory/`ObjFile` store and one sysadmin token.
///
/// `set_sys_admin` also writes the `s/s/setup` document, which the backup
/// endpoints must exclude.
async fn new_server() -> (voidmerge::server::Server, Arc<str>) {
    let admin: Arc<str> = "admin-token".into();

    let runtime = voidmerge::RuntimeHandle::default();
    runtime.set_obj(
        voidmerge::obj::obj_file::ObjFile::create(None)
            .await
            .unwrap(),
    );
    runtime.set_js(voidmerge::js::JsExecDefault::create());
    runtime.set_msg(voidmerge::msg::MsgMem::create());

    let server = voidmerge::server::Server::new(runtime).await.unwrap();
    server.set_sys_admin(vec![admin.clone()]).await.unwrap();
    (server, admin)
}

fn sorted(mut list: Vec<String>) -> Vec<String> {
    list.sort();
    list
}

#[tokio::test(flavor = "multi_thread")]
async fn obj_backup_round_trip() {
    let (a, admin) = new_server().await;

    // One context object and the two synthesized system documents.
    let metas = [
        ("c/ctx-a/alice/1.0/0/5", b"hello".as_slice()),
        ("x/ctx-a/setup/2.0/0/3", b"abc".as_slice()),
        ("d/ctx-a/config/3.0/0/4", b"abcd".as_slice()),
    ];

    for (meta, data) in metas.iter() {
        a.obj_backup_put(
            admin.clone(),
            (*meta).into(),
            bytes::Bytes::copy_from_slice(data),
        )
        .await
        .unwrap();
    }

    // The `s/s/setup` sysadmin token document is excluded.
    let list = a.obj_backup_list(admin.clone(), 0.0, 1000).await.unwrap();
    let want = sorted(metas.iter().map(|(m, _)| (*m).to_string()).collect());
    let got = sorted(list.iter().map(|m| m.to_string()).collect());
    assert_eq!(want, got);

    // Incrementals: `created-gt` filters by `created_secs`.
    let inc = a.obj_backup_list(admin.clone(), 1.0, 1000).await.unwrap();
    let got = sorted(inc.iter().map(|m| m.to_string()).collect());
    assert_eq!(
        vec![
            "d/ctx-a/config/3.0/0/4".to_string(),
            "x/ctx-a/setup/2.0/0/3".to_string(),
        ],
        got
    );

    // Collect the archive contents from A.
    let mut archive = Vec::new();
    for meta in list {
        let (meta, data) = a.obj_backup_get(admin.clone(), meta).await.unwrap();
        archive.push((meta, data));
    }
    assert_eq!(3, archive.len());

    // Restore into a fresh server B.
    let (b, _) = new_server().await;
    for (meta, data) in &archive {
        b.obj_backup_put(admin.clone(), meta.clone(), data.clone())
            .await
            .unwrap();
    }

    // B lists exactly what A did, and `get` is byte-identical.
    let list_b = b.obj_backup_list(admin.clone(), 0.0, 1000).await.unwrap();
    let got_b = sorted(list_b.iter().map(|m| m.to_string()).collect());
    assert_eq!(want, got_b);

    for (meta, data) in archive {
        let (meta_b, data_b) =
            b.obj_backup_get(admin.clone(), meta.clone()).await.unwrap();
        assert_eq!(meta, meta_b);
        assert_eq!(data, data_b);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn obj_backup_get_ctx_docs() {
    let (a, admin) = new_server().await;

    a.ctx_setup_put(
        admin.clone(),
        voidmerge::server::CtxSetup {
            ctx: "my-ctx".into(),
            ctx_admin: vec![admin.clone()],
            ..Default::default()
        },
    )
    .await
    .unwrap();

    a.ctx_config_put(
        admin.clone(),
        voidmerge::server::CtxConfig {
            ctx: "my-ctx".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let list = a.obj_backup_list(admin.clone(), 0.0, 1000).await.unwrap();
    let mut got: Vec<String> = list.iter().map(|m| m.to_string()).collect();
    got.sort();
    assert_eq!(2, got.len());
    assert!(got[0].starts_with("d/my-ctx/config/"));
    assert!(got[1].starts_with("x/my-ctx/setup/"));

    for meta in list {
        a.obj_backup_get(admin.clone(), meta).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn obj_backup_put_is_idempotent() {
    let (a, admin) = new_server().await;

    let meta: voidmerge::obj::ObjMeta = "x/ctx-a/setup/2.0/0/3".into();
    let data = bytes::Bytes::from_static(b"abc");

    a.obj_backup_put(admin.clone(), meta.clone(), data.clone())
        .await
        .unwrap();
    // A byte-exact repeat must not delete the stored files.
    a.obj_backup_put(admin.clone(), meta.clone(), data.clone())
        .await
        .unwrap();

    let (got_meta, got_data) =
        a.obj_backup_get(admin.clone(), meta.clone()).await.unwrap();
    assert_eq!(meta, got_meta);
    assert_eq!(data, got_data);
}

#[tokio::test(flavor = "multi_thread")]
async fn obj_backup_rejects_sys_prefix() {
    let (a, admin) = new_server().await;

    let meta: voidmerge::obj::ObjMeta = "s/s/setup/1.0/0/3".into();
    assert!(
        a.obj_backup_put(
            admin.clone(),
            meta.clone(),
            bytes::Bytes::from_static(b"abc"),
        )
        .await
        .is_err()
    );
    assert!(a.obj_backup_get(admin, meta).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn obj_backup_rejects_byte_length_mismatch() {
    let (a, admin) = new_server().await;

    // meta declares 5 bytes, but the payload is 3.
    let meta: voidmerge::obj::ObjMeta = "c/ctx-a/alice/1.0/0/5".into();
    assert!(
        a.obj_backup_put(admin, meta, bytes::Bytes::from_static(b"abc"))
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn obj_backup_requires_sysadmin() {
    let (a, _) = new_server().await;

    let bad: Arc<str> = "not-admin".into();
    assert!(a.obj_backup_list(bad.clone(), 0.0, 10).await.is_err());
    assert!(
        a.obj_backup_get(bad.clone(), "c/ctx-a/alice/1.0/0/5".into())
            .await
            .is_err()
    );
    assert!(
        a.obj_backup_put(
            bad,
            "c/ctx-a/alice/1.0/0/5".into(),
            bytes::Bytes::from_static(b"hello"),
        )
        .await
        .is_err()
    );
}
