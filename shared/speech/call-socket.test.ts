import assert from "node:assert/strict";
import { test } from "node:test";
import { caller } from "../../test-support/live-call";
import { VendorSocket } from "../../test-support/vendor-socket";
import { callSocket, type Wire } from "./call-socket";

const wire: Wire = { read() {}, write() {} };

function closing(closed?: Parameters<typeof callSocket>[3]) {
  const socket = new VendorSocket("wss://vendor.example", [], {});
  const { session } = caller("model");
  const reader = callSocket(socket as unknown as WebSocket, session, wire, closed).getReader();
  socket.open();
  socket.dispatchEvent(
    Object.assign(new Event("close"), { code: 1008, reason: "The key sk-secret is wrong" }),
  );
  return reader.read();
}

test("a close by the vendor says what the plugin makes of it", async () => {
  await assert.rejects(
    closing((code, reason) => (code === 1008 && /key/.test(reason) ? "key_rejected" : undefined)),
    (error: any) => {
      assert.equal(error.code, "key_rejected");
      assert.doesNotMatch(JSON.stringify(error) + error.message + error.stack, /sk-secret/);
      return true;
    },
  );
});

test("a close that says nothing is a broken connection", async () => {
  await assert.rejects(closing(), { code: "unreachable" });
  await assert.rejects(
    closing(() => undefined),
    { code: "unreachable" },
  );
});
