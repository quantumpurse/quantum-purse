// Karma plugin that runs a throwaway CKB dev chain for the Nervos DAO and transfer tests.
//
// These tests (nervos_dao and transfer) need a real node: it runs the real
// Nervos DAO script and checks every transaction the wallet builds. A dev chain
// makes that practical: its epochs are 10 blocks long, and its IntegrationTest
// RPC produces blocks on demand, so the DAO's 180-epoch lock period passes in
// seconds.
//
// The node is isolated from anything else on this machine: it gets its own
// temporary data folder, listens on 127.0.0.1 only, and uses non-default ports.
// This plugin refuses to start if those ports are taken, and it stops only the
// process it started. It deletes the data folder after a run in which every
// test passed, and keeps it, with the node's log, after any other run.

const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// The dev chain's pre-funded test account, published in CKB's own dev chain
// spec (resource/specs/dev.toml). It receives the block rewards. Its key is
// public, so it is only meaningful on a dev chain.
const DEV_ACCOUNT_LOCK_ARGS = "0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7";
const SECP256K1_BLAKE160_TYPE_HASH =
  "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";

// Fixed so the first block, and so every location read from it, is the same on
// every run. Without it, ckb uses the current time.
const GENESIS_MESSAGE = "quantum-purse-dao-test";

const STOP_GRACE_MS = 10000;

// The claim tests skip the DAO's 180-epoch lock period with the generate_epochs
// RPC, which first shipped in ckb v0.112.1 (CKB's CHANGELOG, #4128). An older
// ckb would fail only at the claim phase, minutes into the run.
const MIN_CKB_VERSION = [0, 112, 1];

function portFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port number from 1 to 65535, got "${raw}".`);
  }
  return port;
}

function findCkb() {
  const ckb = process.env.CKB_BIN || "ckb";
  let version;
  try {
    version = execFileSync(ckb, ["--version"], { encoding: "utf8" }).trim();
  } catch (error) {
    throw new Error(
      `The Nervos DAO and transfer tests need the ckb node, but "${ckb} --version" failed: ${error.message}. ` +
        "Install ckb from https://github.com/nervosnetwork/ckb/releases and put it on PATH, " +
        "or set CKB_BIN to its path."
    );
  }
  assertCkbVersion(ckb, version);
  return { ckb, version };
}

function assertCkbVersion(ckb, version) {
  const match = /^ckb (\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    throw new Error(`Could not read a version from "${ckb} --version", which printed "${version}".`);
  }
  const found = match.slice(1).map(Number);
  const firstDifference = found.findIndex((part, i) => part !== MIN_CKB_VERSION[i]);
  if (firstDifference !== -1 && found[firstDifference] < MIN_CKB_VERSION[firstDifference]) {
    throw new Error(
      `The Nervos DAO and transfer tests need ckb ${MIN_CKB_VERSION.join(".")} or newer for its generate_epochs RPC, ` +
        `but ${ckb} is ${found.join(".")}. Install a newer ckb from ` +
        "https://github.com/nervosnetwork/ckb/releases, or set CKB_BIN to one."
    );
  }
}

// Karma calls framework factories synchronously, so the port is probed from a
// short-lived child Node process.
function assertPortFree(port, purpose, envName) {
  const probe =
    'const s = require("net").createServer();' +
    's.once("error", (e) => { process.stdout.write(e.code); process.exit(1); });' +
    `s.listen(${port}, "127.0.0.1", () => s.close(() => process.exit(0)));`;
  try {
    execFileSync(process.execPath, ["-e", probe], { stdio: "pipe" });
  } catch (error) {
    const reason = String(error.stdout || "").trim() || error.message;
    throw new Error(
      `Port ${port} for the dev chain's ${purpose} is not available on 127.0.0.1 (${reason}). ` +
        `Free it, or set ${envName} to another port.`
    );
  }
}

function replaceExactlyOnce(text, pattern, replacement, file) {
  const count = (text.match(new RegExp(pattern.source, "gm")) || []).length;
  if (count !== 1) {
    throw new Error(
      `Expected exactly one line matching ${pattern} in ${file}, found ${count}. ` +
        "The ckb.toml format may have changed in this ckb version."
    );
  }
  return text.replace(pattern, replacement);
}

function configureNode(dir) {
  const file = path.join(dir, "ckb.toml");
  let toml = fs.readFileSync(file, "utf8");
  // IntegrationTest provides generate_block and generate_epochs. Indexer lets
  // the wallet's library look up an account's cells.
  toml = replaceExactlyOnce(
    toml,
    /^modules = \[(.*)\]$/m,
    'modules = [$1, "IntegrationTest", "Indexer"]',
    file
  );
  // ckb listens for peers on every network interface by default. The test
  // chain has no peers, so keep it on this machine.
  toml = replaceExactlyOnce(
    toml,
    /^listen_addresses = \["\/ip4\/0\.0\.0\.0\/tcp\/(\d+)"\]$/m,
    'listen_addresses = ["/ip4/127.0.0.1/tcp/$1"]',
    file
  );
  fs.writeFileSync(file, toml);
}

function readLocations(ckb, dir) {
  const listed = JSON.parse(
    execFileSync(ckb, ["list-hashes", "-C", dir, "-f", "json"], { encoding: "utf8" })
  );
  const chain = listed.ckb_dev;
  if (!chain) {
    throw new Error(`"ckb list-hashes" did not describe a dev chain in ${dir}.`);
  }
  const dao = chain.system_cells.find((cell) => /cells\/dao\)?$/.test(cell.path));
  const secp256k1 = chain.dep_groups.find((group) =>
    group.included_cells.some((cell) => cell.includes("secp256k1_blake160_sighash_all"))
  );
  if (!dao || !secp256k1) {
    throw new Error(`"ckb list-hashes" did not list the DAO cell or the secp256k1 dep group in ${dir}.`);
  }
  return {
    genesisHash: chain.genesis,
    daoOutPoint: { txHash: dao.tx_hash, index: dao.index },
    secp256k1DepGroup: { txHash: secp256k1.tx_hash, index: secp256k1.index },
  };
}

function daoDevnetFramework(config, emitter, logger) {
  const log = logger.create("dao-devnet");
  const { ckb, version } = findCkb();
  const rpcPort = portFromEnv("DAO_DEVNET_RPC_PORT", 18114);
  const p2pPort = portFromEnv("DAO_DEVNET_P2P_PORT", 18115);
  assertPortFree(rpcPort, "RPC", "DAO_DEVNET_RPC_PORT");
  assertPortFree(p2pPort, "P2P", "DAO_DEVNET_P2P_PORT");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quantum-purse-dao-devnet-"));
  execFileSync(
    ckb,
    [
      "init", "-C", dir, "--chain", "dev",
      "--rpc-port", String(rpcPort), "--p2p-port", String(p2pPort),
      "--ba-arg", DEV_ACCOUNT_LOCK_ARGS,
      "--ba-code-hash", SECP256K1_BLAKE160_TYPE_HASH,
      "--ba-hash-type", "type",
      "--genesis-message", GENESIS_MESSAGE,
      "--log-to", "file",
    ],
    { stdio: "pipe" }
  );
  configureNode(dir);
  const locations = readLocations(ckb, dir);
  const logFile = path.join(dir, "data", "logs", "run.log");

  const node = spawn(ckb, ["run", "-C", dir], { stdio: "ignore" });
  let stopping = false;
  let crashed = false;
  node.on("error", (error) => {
    log.error(`Could not start "${ckb} run": ${error.message}`);
  });
  node.on("exit", (code, signal) => {
    if (!stopping) {
      crashed = true;
      log.error(`The dev chain node exited unexpectedly (code ${code}, signal ${signal}). Its log: ${logFile}`);
    }
  });

  // Karma reports the run's result before it exits. A run that ends without a
  // passing report, such as one stopped with Ctrl-C, counts as not passed.
  let allPassed = false;
  emitter.on("run_complete", (_browsers, results) => {
    allPassed = results.exitCode === 0;
  });

  // The folder holds the node's log, which is what explains a failure, so it
  // is only deleted when there is nothing to explain.
  function deleteOrKeepData() {
    if (!allPassed || crashed) {
      log.warn(`Kept the dev chain data in ${dir} because the run did not pass. The node's log: ${logFile}`);
      return;
    }
    try {
      fs.rmSync(dir, { recursive: true });
      log.info(`Deleted the dev chain data in ${dir}.`);
    } catch (error) {
      log.error(`Could not delete the dev chain data in ${dir}: ${error.message}`);
    }
  }

  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  config.client.daoDevnet = { rpcUrl, ...locations };
  log.info(`Started a dev chain with ${version} at ${rpcUrl}, data in ${dir}`);

  // A node that failed to spawn has no pid, and Node may never report its exit.
  const isRunning = () => node.pid !== undefined && node.exitCode === null && node.signalCode === null;

  // Stops the node, then deletes or keeps its folder, so the folder is only
  // touched once nothing writes to it. This runs once: karma can signal exit
  // more than once, for example on Ctrl-C and again when the interrupted run
  // ends, and every signal waits for the same shutdown.
  let shutdown;
  function shutDown() {
    if (!shutdown) {
      shutdown = new Promise((resolve) => {
        if (!isRunning()) return resolve();
        stopping = true;
        const forceKill = setTimeout(() => node.kill("SIGKILL"), STOP_GRACE_MS);
        node.once("exit", () => {
          clearTimeout(forceKill);
          log.info("Stopped the dev chain node.");
          resolve();
        });
        node.kill("SIGTERM");
      }).then(deleteOrKeepData);
    }
    return shutdown;
  }
  emitter.on("exit", (done) => {
    shutDown().then(() => done());
  });
  // Backstop for an exit that skips karma's own cleanup.
  process.on("exit", () => {
    if (isRunning()) node.kill("SIGKILL");
  });
}

daoDevnetFramework.$inject = ["config", "emitter", "logger"];

module.exports = { "framework:dao-devnet": ["factory", daoDevnetFramework] };
