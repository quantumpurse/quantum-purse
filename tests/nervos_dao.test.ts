// End-to-end Nervos DAO tests for every SPHINCS+ parameter set.
//
// Each parameter set deposits, requests a withdrawal and claims, through the
// wallet's own daoDeposit, daoRequestWithdraw and daoWithdraw. A real CKB node
// checks every transaction: the karma plugin in tests/devnet starts a dev chain
// for this run. The Nervos DAO script on it is byte-identical to mainnet's, and
// the quantum-resistant lock is the testnet build, deployed in `before`.
//
// The dev chain's epochs are 10 blocks long, so the DAO's 180-epoch lock period
// is passed by asking the node to generate 181 epochs.

import { expect } from "chai";
import { ccc } from "@ckb-ccc/core";
import { TESTNET_SCRIPTS } from "@ckb-ccc/core/advancedBarrel";
import __wbg_init from "quantum-purse-key-vault";
import QuantumPurse, { SpxVariant } from "../src/core/quantum_purse";
import { NERVOS_DAO, SPHINCSPLUS_LOCK } from "../src/core/config";
import { utf8ToBytes } from "../src/core/utils";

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

const LOCK_PROGRAM_URL = "/base/tests/fixtures/sphincs_plus_lock_testnet.bin";
const PASSWORD = "my pa$sword is easy to crack. D0n't use this!";
// Test seeds from tests/mix.test.ts: 36 words for the 128-bit sets, 54 for
// 192, 72 for 256.
const SEED_36 =
  "stand hospital survey mixed lucky inject swing robust swamp dress off cotton biology announce atom job oak glance silent frame creek dose antenna cable crater improve make identify adult acquire cargo cruel lava wave lonely remind";
const SEED_54 =
  "track adapt organ custom ladder save modify essence dawn idea main basic prison drill chef bronze virus betray zebra govern kitchen auction art task olive fabric horror extend galaxy spider near west rent large roof conduct swamp virus sugar seat addict decorate east wall ginger isolate lumber author meadow exile elbow sugar tennis other";
const SEED_72 =
  "famous knife noble voice auto blouse occur knee cat convince cabin where sea make hockey oak reduce doctor fabric reduce large bomb plastic faculty pretty sadness latin fade helmet suffer east hub laundry sphere kiwi chief enter damage amused cute breeze post order orchard amount suffer stuff shadow select rate egg lunar logic tank apology spice matrix federal report pig table slim observe shoulder tonight inmate arrow surge hungry plunge coconut region";

const VARIANTS: { name: string; variant: SpxVariant; seed: string }[] = [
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
const DEPOSIT_CKB = "200";
// The node's minimum fee rate, in shannons per 1,000 bytes.
const DEV_ACCOUNT_FEE_RATE = 1000;
const MAX_BLOCKS_TO_COMMIT = 20;
// One more than the DAO's 180-epoch lock period, so every deposit made during
// the earlier phases has matured.
const EPOCHS_TO_MATURE = "0xb5";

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

type VariantState = {
  lockArgs: string;
  address: string;
  deposit?: { outPoint: ccc.OutPointLike; blockHash: ccc.Hex; blockNumber: ccc.Num };
  request?: { outPoint: ccc.OutPointLike; blockHash: ccc.Hex };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Nervos DAO on a dev chain", function () {
  this.timeout(180000);

  let wallet: QuantumPurse;
  let devClient: DevnetClient;
  let devAccount: ccc.SignerCkbPrivateKey;
  const states = new Map<string, VariantState>();
  let restoreWallet: () => void = () => {};

  const rpc = (method: string, params: unknown[] = []) => devClient.requestor.request(method, params);

  async function waitForIndexer(): Promise<void> {
    const tip = await devClient.getTip();
    for (let attempt = 0; attempt < 100; attempt++) {
      const indexerTip = (await rpc("get_indexer_tip")) as { block_number: ccc.Hex } | null;
      if (indexerTip && ccc.numFrom(indexerTip.block_number) >= tip) return;
      await sleep(100);
    }
    throw new Error(`The node's indexer did not reach block ${tip} within 10 seconds.`);
  }

  /** Generates blocks until `hash` is committed, then waits for the indexer. */
  async function commit(hash: ccc.Hex): Promise<{ blockHash: ccc.Hex; blockNumber: ccc.Num }> {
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
        await waitForIndexer();
        return { blockHash: response.blockHash, blockNumber: response.blockNumber };
      }
      lastStatus = response.status;
      await rpc("generate_block");
    }
    throw new Error(
      `Transaction ${hash} was not committed within ${MAX_BLOCKS_TO_COMMIT} blocks. ` +
        `The node last reported it as "${lastStatus}".`
    );
  }

  /** Makes `variant` the wallet's key vault and selects its first account. */
  async function useVariant(name: string, variant: SpxVariant, seed: string): Promise<VariantState> {
    await wallet.deleteWallet();
    wallet.initKeyVault(variant);
    await wallet.importSeedPhrase(utf8ToBytes(seed), utf8ToBytes(PASSWORD));
    const lockArgs = await wallet.genAccount(utf8ToBytes(PASSWORD));
    await wallet.setAccountPointer(lockArgs);

    const known = states.get(name);
    if (known) {
      if (known.lockArgs !== lockArgs) {
        throw new Error(`${name} derived lock args ${lockArgs}, but earlier phases used ${known.lockArgs}.`);
      }
      return known;
    }
    const state = { lockArgs, address: wallet.getAddress() };
    states.set(name, state);
    return state;
  }

  async function fund(address: string): Promise<void> {
    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock: (await ccc.Address.fromString(address, devClient)).script,
          capacity: ccc.fixedPointFrom(FUNDING_CKB),
        },
      ],
    });
    await tx.completeInputsByCapacity(devAccount);
    await tx.completeFeeBy(devAccount, DEV_ACCOUNT_FEE_RATE);
    await commit(await devAccount.sendTransaction(tx));
  }

  before(async function () {
    this.timeout(120000);

    const settings = __karma__.config.daoDevnet;
    if (!settings) {
      throw new Error("No dev chain settings: the dao-devnet karma framework did not run.");
    }

    const wasmResponse = await fetch("/base/node_modules/quantum-purse-key-vault/quantum_purse_key_vault_bg.wasm");
    await __wbg_init(await wasmResponse.arrayBuffer());
    wallet = QuantumPurse.getInstance();

    // Only these two scripts live at different places on the dev chain. The
    // rest of the table is never used there, except AnyoneCanPay's code hash,
    // which the dev account's signer uses to search for cells the dev chain
    // does not have.
    devClient = new DevnetClient(settings.rpcUrl, {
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

    devAccount = new ccc.SignerCkbPrivateKey(devClient, DEV_ACCOUNT_PRIVATE_KEY);

    // Deploy the quantum-resistant lock: one cell whose data is its program.
    const programResponse = await fetch(LOCK_PROGRAM_URL);
    if (!programResponse.ok) {
      throw new Error(`Could not load ${LOCK_PROGRAM_URL}: ${programResponse.status}.`);
    }
    const program = new Uint8Array(await programResponse.arrayBuffer());
    expect(ccc.hashCkb(program), "the lock fixture must be the program the wallet's config names").to.equal(
      SPHINCSPLUS_LOCK.codeHash
    );
    const deployTx = ccc.Transaction.from({
      outputs: [{ lock: (await devAccount.getRecommendedAddressObj()).script }],
      outputsData: [program],
    });
    await deployTx.completeInputsByCapacity(devAccount);
    await deployTx.completeFeeBy(devAccount, DEV_ACCOUNT_FEE_RATE);
    const deployHash = await devAccount.sendTransaction(deployTx);
    await commit(deployHash);

    // Point the wallet at the dev chain for these tests, and put everything
    // back afterwards.
    const internals = wallet as unknown as { client_: unknown };
    const saved = {
      client: internals.client_,
      hasClientStarted: wallet.hasClientStarted,
      requestPassword: wallet.requestPassword,
      lockOutPoint: { ...SPHINCSPLUS_LOCK.outPoint },
      daoOutPoint: { ...NERVOS_DAO.outPoint },
    };
    restoreWallet = () => {
      internals.client_ = saved.client;
      wallet.hasClientStarted = saved.hasClientStarted;
      wallet.requestPassword = saved.requestPassword;
      Object.assign(SPHINCSPLUS_LOCK.outPoint, saved.lockOutPoint);
      Object.assign(NERVOS_DAO.outPoint, saved.daoOutPoint);
    };
    internals.client_ = devClient;
    wallet.hasClientStarted = true;
    // The key vault zeroes each password after use, so every request gets a fresh copy.
    wallet.requestPassword = (resolve) => resolve(utf8ToBytes(PASSWORD));
    SPHINCSPLUS_LOCK.outPoint.txHash = deployHash;
    SPHINCSPLUS_LOCK.outPoint.index = "0x0";
    NERVOS_DAO.outPoint.txHash = settings.daoOutPoint.txHash;
    NERVOS_DAO.outPoint.index = ccc.numToHex(settings.daoOutPoint.index);
  });

  after(async function () {
    restoreWallet();
    if (wallet) await wallet.deleteWallet();
  });

  describe("deposit", function () {
    for (const { name, variant, seed } of VARIANTS) {
      it(`deposits ${DEPOSIT_CKB} CKB with ${name}`, async function () {
        const state = await useVariant(name, variant, seed);
        await fund(state.address);

        const hash = (await wallet.daoDeposit(state.address, DEPOSIT_CKB)) as ccc.Hex;
        const { blockHash, blockNumber } = await commit(hash);
        // daoDeposit puts the deposit cell at output 0.
        state.deposit = { outPoint: { txHash: hash, index: 0 }, blockHash, blockNumber };
      });
    }
  });

  describe("withdraw request", function () {
    for (const { name, variant, seed } of VARIANTS) {
      it(`requests the withdrawal with ${name}`, async function () {
        const state = await useVariant(name, variant, seed);
        if (!state.deposit) throw new Error(`The deposit phase failed for ${name}.`);

        const depositCell = await devClient.getCellLive(state.deposit.outPoint, true);
        if (!depositCell) throw new Error(`The deposit cell for ${name} is not live.`);
        const hash = (await wallet.daoRequestWithdraw(
          state.address,
          depositCell,
          state.deposit.blockNumber,
          state.deposit.blockHash
        )) as ccc.Hex;
        const { blockHash } = await commit(hash);
        // daoRequestWithdraw puts the withdrawing cell at output 0.
        state.request = { outPoint: { txHash: hash, index: 0 }, blockHash };
      });
    }
  });

  describe("claim", function () {
    before(async function () {
      this.timeout(300000);
      await rpc("generate_epochs", [EPOCHS_TO_MATURE]);
      await waitForIndexer();
    });

    for (const { name, variant, seed } of VARIANTS) {
      it(`claims the deposit with ${name}`, async function () {
        const state = await useVariant(name, variant, seed);
        if (!state.deposit || !state.request) throw new Error(`An earlier phase failed for ${name}.`);

        const withdrawingCell = await devClient.getCellLive(state.request.outPoint, true);
        if (!withdrawingCell) throw new Error(`The withdrawing cell for ${name} is not live.`);
        const hash = (await wallet.daoWithdraw(
          state.address,
          withdrawingCell,
          state.deposit.blockHash,
          state.request.blockHash
        )) as ccc.Hex;
        await commit(hash);
      });
    }
  });
});
