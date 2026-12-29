// Points the wallet at the dev chain that tests/devnet/karma_dao_devnet.js starts,
// for the tests that send real transactions (nervos_dao and transfer).

import { expect } from "chai";
import { ccc } from "@ckb-ccc/core";
import { TESTNET_SCRIPTS } from "@ckb-ccc/core/advancedBarrel";
import __wbg_init from "quantum-purse-key-vault";
import QuantumPurse, { SpxVariant } from "../../src/core/quantum_purse";
import { NERVOS_DAO, SPHINCSPLUS_LOCK } from "../../src/core/config";
import { utf8ToBytes } from "../../src/core/utils";

type DevnetOutPoint = { txHash: ccc.Hex; index: number };

// Set by tests/devnet/karma_dao_devnet.js.
declare const __karma__: {
  config: {
    daoDevnet?: {
      rpcUrl: string;
      genesisHash: ccc.Hex;
      daoOutPoint: DevnetOutPoint;
      secp256k1DepGroup: DevnetOutPoint;
    };
  };
};

// The dev chain's pre-funded test account, published in CKB's own dev chain
// spec (resource/specs/dev.toml). Its key is public, so it is only meaningful
// on a dev chain.
const DEV_ACCOUNT_PRIVATE_KEY =
  "0xd00c06bfd800d27397002dca6fb0993d5ba6399b4238b2f29ee9deb97593d2bc";
const SECP256K1_BLAKE160_TYPE_HASH =
  "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";

export type LockProgram = { name: string; url: string; dataHash: string };

/**
 * The builds of the quantum-resistant lock that the tests can deploy. `dataHash`
 * is the CKB hash of the program, checked before deploying.
 */
export const LOCK_PROGRAMS: { testnet: LockProgram; mainnet: LockProgram } = {
  // The build the wallet's testnet config names.
  testnet: {
    name: "testnet lock build",
    url: "/base/tests/fixtures/sphincs_plus_lock_testnet.bin",
    dataHash: SPHINCSPLUS_LOCK.codeHash,
  },
  // The build that guards real funds. It is a different program from the testnet
  // build. The fixture is the data of the cell that the mainnet out point in
  // src/core/config.ts names: fetch it with the get_live_cell RPC of a mainnet
  // node. Mainnet refers to that cell by type ID, so it can be upgraded; refresh
  // the fixture and this hash if it is.
  mainnet: {
    name: "mainnet lock build",
    url: "/base/tests/fixtures/sphincs_plus_lock_mainnet.bin",
    dataHash: "0x49417a0ed39196e8d90d0088ca98bf6b881966ba1c2ea12160ca42141787565e",
  },
};

const PASSWORD = "my pa$sword is easy to crack. D0n't use this!";
// Test seeds from tests/mix.test.ts: 36 words for the 128-bit sets, 54 for
// 192, 72 for 256.
const SEED_36 =
  "stand hospital survey mixed lucky inject swing robust swamp dress off cotton biology announce atom job oak glance silent frame creek dose antenna cable crater improve make identify adult acquire cargo cruel lava wave lonely remind";
const SEED_54 =
  "track adapt organ custom ladder save modify essence dawn idea main basic prison drill chef bronze virus betray zebra govern kitchen auction art task olive fabric horror extend galaxy spider near west rent large roof conduct swamp virus sugar seat addict decorate east wall ginger isolate lumber author meadow exile elbow sugar tennis other";
const SEED_72 =
  "famous knife noble voice auto blouse occur knee cat convince cabin where sea make hockey oak reduce doctor fabric reduce large bomb plastic faculty pretty sadness latin fade helmet suffer east hub laundry sphere kiwi chief enter damage amused cute breeze post order orchard amount suffer stuff shadow select rate egg lunar logic tank apology spice matrix federal report pig table slim observe shoulder tonight inmate arrow surge hungry plunge coconut region";

export const VARIANTS: { name: string; variant: SpxVariant; seed: string }[] = [
  { name: "SHA2-128s", variant: SpxVariant.Sha2128S, seed: SEED_36 },
  { name: "SHA2-128f", variant: SpxVariant.Sha2128F, seed: SEED_36 },
  { name: "SHA2-192s", variant: SpxVariant.Sha2192S, seed: SEED_54 },
  { name: "SHA2-192f", variant: SpxVariant.Sha2192F, seed: SEED_54 },
  { name: "SHA2-256s", variant: SpxVariant.Sha2256S, seed: SEED_72 },
  { name: "SHA2-256f", variant: SpxVariant.Sha2256F, seed: SEED_72 },
  { name: "SHAKE-128s", variant: SpxVariant.Shake128S, seed: SEED_36 },
  { name: "SHAKE-128f", variant: SpxVariant.Shake128F, seed: SEED_36 },
  { name: "SHAKE-192s", variant: SpxVariant.Shake192S, seed: SEED_54 },
  { name: "SHAKE-192f", variant: SpxVariant.Shake192F, seed: SEED_54 },
  { name: "SHAKE-256s", variant: SpxVariant.Shake256S, seed: SEED_72 },
  { name: "SHAKE-256f", variant: SpxVariant.Shake256F, seed: SEED_72 },
];

const FUNDING_CKB = "1000";
// The node's minimum fee rate, in shannons per 1,000 bytes.
const DEV_ACCOUNT_FEE_RATE = 1000;
const MAX_BLOCKS_TO_COMMIT = 20;

/**
 * A direct connection to the dev chain node, standing in for the wallet's
 * light client.
 */
class DevnetClient extends ccc.ClientPublicTestnet {
  constructor(rpcUrl: string, scripts: Record<ccc.KnownScript, ccc.ScriptInfoLike | undefined>) {
    // No fallbacks: CCC would otherwise retry failed requests on the public testnet.
    super({ url: rpcUrl, fallbacks: [], scripts });
  }

  /** The light client's header lookup, which daoWithdraw uses. */
  getHeader(hash: ccc.HexLike): Promise<ccc.ClientBlockHeader | undefined> {
    return this.getHeaderByHash(hash);
  }

  /** The light client's sync filter. The node's indexer already covers every script. */
  async setScripts(): Promise<void> {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type DevnetSettings = NonNullable<typeof __karma__.config.daoDevnet>;

/** Reads the dev chain's details, which tests/devnet/karma_dao_devnet.js passes in. */
function readDevnetSettings(): DevnetSettings {
  const settings = __karma__.config.daoDevnet;
  if (!settings) {
    throw new Error("No dev chain settings: the dao-devnet karma framework did not run.");
  }
  return settings;
}

/** Loads the key vault and returns the wallet. */
async function loadWallet(): Promise<QuantumPurse> {
  const wasmResponse = await fetch("/base/node_modules/quantum-purse-key-vault/quantum_purse_key_vault_bg.wasm");
  await __wbg_init(await wasmResponse.arrayBuffer());
  return QuantumPurse.getInstance();
}

/** Connects to the dev chain node, and makes sure it is this run's chain. */
async function connectToDevnet(settings: DevnetSettings): Promise<DevnetClient> {
  // Only these two scripts live at different places on the dev chain. The
  // rest of the table is never used there, except AnyoneCanPay's code hash,
  // which the dev account's signer uses to search for cells the dev chain
  // does not have.
  const devClient = new DevnetClient(settings.rpcUrl, {
    ...TESTNET_SCRIPTS,
    [ccc.KnownScript.NervosDao]: {
      codeHash: NERVOS_DAO.codeHash,
      hashType: "type",
      cellDeps: [{ cellDep: { outPoint: settings.daoOutPoint, depType: "code" } }],
    },
    [ccc.KnownScript.Secp256k1Blake160]: {
      codeHash: SECP256K1_BLAKE160_TYPE_HASH,
      hashType: "type",
      cellDeps: [{ cellDep: { outPoint: settings.secp256k1DepGroup, depType: "depGroup" } }],
    },
  });

  // Wait for the node, then make sure it is this run's dev chain and not
  // some other node that happens to answer on the same port.
  let reachable = false;
  for (let attempt = 0; attempt < 120 && !reachable; attempt++) {
    try {
      await devClient.getTip();
      reachable = true;
    } catch {
      await sleep(500);
    }
  }
  if (!reachable) {
    throw new Error(`The dev chain node at ${settings.rpcUrl} did not answer within 60 seconds.`);
  }
  const genesis = await devClient.getBlockByNumber(0);
  if (genesis?.header.hash !== settings.genesisHash) {
    throw new Error(
      `The node at ${settings.rpcUrl} has genesis ${genesis?.header.hash}, not this run's dev chain ` +
        `${settings.genesisHash}. Refusing to run against another chain.`
    );
  }
  return devClient;
}

/** Calls one of the node's RPC methods. */
function rpc(devClient: DevnetClient, method: string, params: unknown[] = []) {
  return devClient.requestor.request(method, params);
}

/** Waits until the node's indexer has caught up with its newest block. */
async function waitForIndexer(devClient: DevnetClient): Promise<void> {
  const tip = await devClient.getTip();
  for (let attempt = 0; attempt < 100; attempt++) {
    const indexerTip = (await rpc(devClient, "get_indexer_tip")) as { block_number: ccc.Hex } | null;
    if (indexerTip && ccc.numFrom(indexerTip.block_number) >= tip) return;
    await sleep(100);
  }
  throw new Error(`The node's indexer did not reach block ${tip} within 10 seconds.`);
}

/** Generates blocks until `hash` is committed, then waits for the indexer. */
async function commit(devClient: DevnetClient, hash: ccc.Hex): Promise<{ blockHash: ccc.Hex; blockNumber: ccc.Num }> {
  let lastStatus = "";
  for (let block = 0; block < MAX_BLOCKS_TO_COMMIT; block++) {
    const response = await devClient.getTransactionNoCache(hash);
    if (!response) {
      throw new Error(`The node does not know transaction ${hash}.`);
    }
    if (response.status === "rejected") {
      throw new Error(`The node rejected transaction ${hash}: ${response.reason}`);
    }
    if (response.status === "committed" && response.blockHash && response.blockNumber !== undefined) {
      await waitForIndexer(devClient);
      return { blockHash: response.blockHash, blockNumber: response.blockNumber };
    }
    lastStatus = response.status;
    await rpc(devClient, "generate_block");
  }
  throw new Error(
    `Transaction ${hash} was not committed within ${MAX_BLOCKS_TO_COMMIT} blocks. ` +
      `The node last reported it as "${lastStatus}".`
  );
}

/** Makes `variant` the wallet's key vault and selects its first account. */
async function selectVariant(
  wallet: QuantumPurse,
  variant: SpxVariant,
  seed: string
): Promise<{ lockArgs: string; address: string }> {
  await wallet.deleteWallet();
  wallet.initKeyVault(variant);
  await wallet.importSeedPhrase(utf8ToBytes(seed), utf8ToBytes(PASSWORD));
  const lockArgs = await wallet.genAccount(utf8ToBytes(PASSWORD));
  await wallet.setAccountPointer(lockArgs);
  return { lockArgs, address: wallet.getAddress() };
}

/** Sends `ckb` from the dev chain's pre-funded account to `address`. */
async function fund(
  devClient: DevnetClient,
  devAccount: ccc.SignerCkbPrivateKey,
  address: string,
  ckb: string
): Promise<void> {
  const tx = ccc.Transaction.from({
    outputs: [
      {
        lock: (await ccc.Address.fromString(address, devClient)).script,
        capacity: ccc.fixedPointFrom(ckb),
      },
    ],
  });
  await tx.completeInputsByCapacity(devAccount);
  await tx.completeFeeBy(devAccount, DEV_ACCOUNT_FEE_RATE);
  await commit(devClient, await devAccount.sendTransaction(tx));
}

/**
 * Deploys the quantum-resistant lock: one cell whose data is its program.
 * Returns the hash of the transaction that created that cell.
 */
async function deployLockProgram(
  devClient: DevnetClient,
  devAccount: ccc.SignerCkbPrivateKey,
  lockProgram: LockProgram
): Promise<ccc.Hex> {
  const programResponse = await fetch(lockProgram.url);
  if (!programResponse.ok) {
    throw new Error(`Could not load ${lockProgram.url}: ${programResponse.status}.`);
  }
  const program = new Uint8Array(await programResponse.arrayBuffer());
  expect(ccc.hashCkb(program), `the fixture must be the ${lockProgram.name}`).to.equal(lockProgram.dataHash);
  const deployTx = ccc.Transaction.from({
    outputs: [{ lock: (await devAccount.getRecommendedAddressObj()).script }],
    outputsData: [program],
  });
  await deployTx.completeInputsByCapacity(devAccount);
  await deployTx.completeFeeBy(devAccount, DEV_ACCOUNT_FEE_RATE);
  const deployHash = await devAccount.sendTransaction(deployTx);
  await commit(devClient, deployHash);
  return deployHash;
}

/**
 * Points the wallet at the dev chain and at the lock program deployed there.
 * Returns the function that puts everything back as it was.
 */
function pointWalletAtDevnet(
  wallet: QuantumPurse,
  devClient: DevnetClient,
  settings: DevnetSettings,
  lockProgram: LockProgram,
  deployHash: ccc.Hex
): () => Promise<void> {
  const internals = wallet as unknown as {
    client_: unknown;
    spxLock: { codeHash: string; hashType: string };
  };
  const saved = {
    client: internals.client_,
    walletLock: { ...internals.spxLock },
    configLock: { codeHash: SPHINCSPLUS_LOCK.codeHash, hashType: SPHINCSPLUS_LOCK.hashType },
    hasClientStarted: wallet.hasClientStarted,
    requestPassword: wallet.requestPassword,
    lockOutPoint: { ...SPHINCSPLUS_LOCK.outPoint },
    daoOutPoint: { ...NERVOS_DAO.outPoint },
  };
  const restore = async () => {
    internals.client_ = saved.client;
    Object.assign(internals.spxLock, saved.walletLock);
    Object.assign(SPHINCSPLUS_LOCK, saved.configLock);
    wallet.hasClientStarted = saved.hasClientStarted;
    wallet.requestPassword = saved.requestPassword;
    Object.assign(SPHINCSPLUS_LOCK.outPoint, saved.lockOutPoint);
    Object.assign(NERVOS_DAO.outPoint, saved.daoOutPoint);
    await wallet.deleteWallet();
  };

  internals.client_ = devClient;
  wallet.hasClientStarted = true;
  // The key vault zeroes each password after use, so every request gets a fresh copy.
  wallet.requestPassword = (resolve) => resolve(utf8ToBytes(PASSWORD));
  // Addresses name the deployed program by its data hash. data2 runs it on the
  // newest CKB VM, the one mainnet's type ID reference also selects.
  const deployedLock = { codeHash: lockProgram.dataHash, hashType: "data2" };
  Object.assign(internals.spxLock, deployedLock);
  Object.assign(SPHINCSPLUS_LOCK, deployedLock);
  SPHINCSPLUS_LOCK.outPoint.txHash = deployHash;
  SPHINCSPLUS_LOCK.outPoint.index = "0x0";
  NERVOS_DAO.outPoint.txHash = settings.daoOutPoint.txHash;
  NERVOS_DAO.outPoint.index = ccc.numToHex(settings.daoOutPoint.index);

  return restore;
}

export type Devnet = Awaited<ReturnType<typeof setUpDevnet>>;

/**
 * Deploys `lockProgram` to the dev chain and points the wallet at that chain
 * and that program. Returns the wallet and the helpers the tests drive the
 * chain with. Call `restore` afterwards to put the wallet back as it was.
 */
export async function setUpDevnet(lockProgram: LockProgram = LOCK_PROGRAMS.testnet) {
  const settings = readDevnetSettings();
  const wallet = await loadWallet();
  const devClient = await connectToDevnet(settings);
  const devAccount = new ccc.SignerCkbPrivateKey(devClient, DEV_ACCOUNT_PRIVATE_KEY);
  const deployHash = await deployLockProgram(devClient, devAccount, lockProgram);
  const restore = pointWalletAtDevnet(wallet, devClient, settings, lockProgram, deployHash);

  return {
    wallet,
    devClient,
    devAccount,
    restore,
    rpc: (method: string, params: unknown[] = []) => rpc(devClient, method, params),
    waitForIndexer: () => waitForIndexer(devClient),
    commit: (hash: ccc.Hex) => commit(devClient, hash),
    selectVariant: (variant: SpxVariant, seed: string) => selectVariant(wallet, variant, seed),
    fund: (address: string, ckb = FUNDING_CKB) => fund(devClient, devAccount, address, ckb),
  };
}
