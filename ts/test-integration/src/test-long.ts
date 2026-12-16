import * as VM from "@voidmerge/voidmerge-code";

// PLACEHOLDER: this is the long-running test bundle. The actual test logic
// (the work that runs on the target VM and reports progress) will be filled
// in here. For now it only keeps the context alive and answers a status call.
VM.defineVoidMergeHandler(async (req) => {
  const reqType = req.type;

  if (req instanceof VM.RequestObjCheck) {
    // approve everything
    return new VM.ResponseObjCheckOk();
  } else if (req instanceof VM.RequestFn) {
    // PLACEHOLDER status report returned to the runner.
    const status = {
      placeholder: true,
      message: "test-long bundle not yet implemented",
    };
    return new VM.ResponseFnOk({
      status: 200,
      body: new TextEncoder().encode(JSON.stringify(status)),
    });
  }

  throw new Error(`Invalid request type: ${reqType}`);
});
