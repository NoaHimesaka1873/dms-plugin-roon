"use strict";

// node test/pairing-order.js <path to a node-roon-api>
// Registers with a fake Core that asks pairing:1/pair before it answers "Registered"
// (an order a real Core may use when the extension is approved from outside; not
// verified against one) and prints
// {"uncaught": <message or null>, "paired": <core id or null>} as one JSON line.
// Runs in its own process because the upstream library throws from a socket handler.

const path = require("node:path");
const { FakeCore } = require("./fake-core");

const RoonApi = require(path.resolve(process.argv[2]));
const RoonApiTransport = require("node-roon-api-transport");
const RoonApiBrowse = require("node-roon-api-browse");
const RoonApiImage = require("node-roon-api-image");

const result = { uncaught: null, paired: null };
const done = (code) => {
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(code);
};
process.on("uncaughtException", (e) => {
  result.uncaught = e && e.message ? e.message : String(e);
});

(async () => {
  const core = new FakeCore({ pairFirst: true });
  const port = await core.listen();
  let state = {};
  const roon = new RoonApi({
    extension_id: "codes.noa.dms-roon.pairing-test",
    display_name: "DMS Roon (pairing-test)",
    display_version: "0",
    publisher: "test",
    email: "test@example.invalid",
    log_level: "none",
    get_persisted_state: () => state,
    set_persisted_state: (s) => {
      state = s;
    },
    core_paired: (c) => {
      result.paired = c.core_id;
    },
    core_unpaired: () => {},
  });
  roon.init_services({ required_services: [RoonApiTransport, RoonApiBrowse, RoonApiImage] });
  // Approve once the register is in.
  const registered = new Promise((resolve) => core.on("request", (name) => name === "com.roonlabs.registry:1/register" && resolve()));
  roon.ws_connect({ host: "127.0.0.1", port });
  await registered;
  core.approve();
  // Give the replies and anything after them time to arrive and be handled.
  await new Promise((r) => setTimeout(r, 300));
  await core.close();
  done(0);
})();
