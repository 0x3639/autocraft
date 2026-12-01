import assert from "node:assert/strict";
import { test } from "node:test";
import { CallNotTaken, infraOf, pushFailure, transientError } from "../src/github/push-error.ts";
import { KubeError } from "../src/build/kube-api.ts";
import { WorkspaceInfraError } from "../src/build/workspaces.ts";

test("a push error is read by its cause: a workflow-file refusal, a moved branch, a transient GitHub error, a code error, an infrastructure layer", () => {
  const workflows = pushFailure("To https://github.com/someone/repo.git\n ! [remote rejected] 027e8e0 -> fix/x (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs", "the branch cannot be pushed to");
  assert.equal(workflows.kind, "workflows");
  assert.match(workflows.reason, /workflow/i);
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (fetch first)\nerror: failed to push some refs", "x").kind, "retry");
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (stale info)", "x").kind, "superseded");
  assert.equal(pushFailure("remote: Permission to someone/repo.git denied to app.\nfatal: unable to access: The requested URL returned error: 403", "x").kind, "denied");
  assert.equal(pushFailure("remote: Repository not found.\nfatal: repository 'https://github.com/gone/repo.git/' not found", "x").kind, "failed");
  assert.equal(pushFailure("error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413\nfatal: the remote end hung up unexpectedly", "x").kind, "failed");
  assert.equal(pushFailure("remote: Internal Server Error\nfatal: unable to access: The requested URL returned error: 502", "x").kind, "retry");
  assert.equal(transientError(new TypeError("Cannot read properties of undefined (reading 'head')")), false);
  assert.equal(transientError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), true);
  // The layer that raised it decides, not its words: the exec connection closed, the kubelet proxy failed, a model call nobody took.
  const closed = new WorkspaceInfraError(502, "implement-checks: no helper header: the stream closed without an exit status (1006)");
  const dialing = new KubeError(500, "exec in ws-28: HTTP 500 error dialing backend: proxy error, code 502: 502 Bad Gateway");
  assert.equal(infraOf(closed), "workspace");
  assert.equal(infraOf(dialing), "workspace");
  assert.equal(infraOf(new CallNotTaken("no user-local helper took the call in time")), "service");
  // A cluster API refusal and the same words in a command's own output are no infrastructure failure.
  assert.equal(infraOf(new KubeError(404, "exec in ws-28: pods \"ws-28\" not found")), null);
  assert.equal(infraOf(new Error("the stream closed without an exit status (1006)")), null);
});
