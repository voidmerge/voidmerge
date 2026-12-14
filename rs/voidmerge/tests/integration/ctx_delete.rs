pub use crate::integration::setup::Test;

#[tokio::test(flavor = "multi_thread")]
async fn ctx_delete() {
    let test = Test::new("obj-simple").await;

    #[derive(Debug, serde::Deserialize)]
    struct R1 {
        meta: String,
    }

    let r1: R1 = test
        .test_fn_req(serde_json::json!({
            "do": "put",
            "k": "alice",
            "v": "hello",
        }))
        .await
        .unwrap();

    // A live message channel that must be dropped by the delete.
    let msg = test.runtime.msg().unwrap();
    let msg_id = msg.create(test.ctx.clone()).await.unwrap();

    // Sanity: the context exists and its object is listed.
    assert_eq!(
        1,
        test.server
            .obj_list(
                test.admin.clone(),
                test.ctx.clone(),
                "".into(),
                f64::MIN,
                10,
            )
            .await
            .unwrap()
            .len()
    );

    // Delete the context.
    test.server
        .ctx_setup_put(
            test.admin.clone(),
            voidmerge::server::CtxSetup {
                ctx: test.ctx.clone(),
                delete: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // The context is gone: function requests now fail.
    assert!(
        test.test_fn_req::<R1>(serde_json::json!({
            "do": "get",
            "k": r1.meta,
        }))
        .await
        .is_err()
    );

    // The context is gone: ctxadmin object listing now fails.
    assert!(
        test.server
            .obj_list(
                test.admin.clone(),
                test.ctx.clone(),
                "".into(),
                f64::MIN,
                10,
            )
            .await
            .is_err()
    );

    // The persisted context documents are gone.
    let obj = test.runtime.obj().unwrap();
    assert!(!obj.list_ctx_all().await.unwrap().contains_key(&test.ctx));

    // The persisted objects (`x`/`d`/`c`) are gone.
    for pfx in ["x", "d", "c"] {
        assert!(
            obj.list(&format!("{pfx}/{}/", test.ctx), f64::MIN, u32::MAX)
                .await
                .unwrap()
                .is_empty(),
            "objects remained under {pfx}/{}",
            test.ctx
        );
    }

    // The context's message channels are gone.
    assert!(msg.list(test.ctx.clone()).await.unwrap().is_empty());
    assert!(msg.get_recv(test.ctx.clone(), msg_id).await.is_none());

    // Deleting an already-deleted context is idempotent.
    test.server
        .ctx_setup_put(
            test.admin.clone(),
            voidmerge::server::CtxSetup {
                ctx: test.ctx.clone(),
                delete: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
}
