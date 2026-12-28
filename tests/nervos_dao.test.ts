// End-to-end Nervos DAO tests for every SPHINCS+ parameter set.
//
// Each parameter set deposits, requests a withdrawal and claims, through the
// wallet's own daoDeposit, daoRequestWithdraw and daoWithdraw. A real CKB node
// checks every transaction: the karma plugin in tests/devnet starts a dev chain
// for this run. The Nervos DAO script on it is byte-identical to mainnet's, and
// the quantum-resistant lock is the testnet build, deployed by
// tests/devnet/devnet_setup.ts.
//
// The dev chain's epochs are 10 blocks long, so the DAO's 180-epoch lock period
// is passed by asking the node to generate 181 epochs.

import { ccc } from "@ckb-ccc/core";
import type { SpxVariant } from "../src/core/quantum_purse";
import { Devnet, setUpDevnet, VARIANTS } from "./devnet/devnet_setup";

const DEPOSIT_CKB = "200";
// One more than the DAO's 180-epoch lock period, so every deposit made during
// the earlier phases has matured.
const EPOCHS_TO_MATURE = "0xb5";

type VariantState = {
  lockArgs: string;
  address: string;
  deposit?: { outPoint: ccc.OutPointLike; blockHash: ccc.Hex; blockNumber: ccc.Num };
  request?: { outPoint: ccc.OutPointLike; blockHash: ccc.Hex };
};

describe("Nervos DAO on a dev chain", function () {
  this.timeout(180000);

  let devnet: Devnet | undefined;
  let wallet: Devnet["wallet"];
  let devClient: Devnet["devClient"];
  let rpc: Devnet["rpc"];
  let waitForIndexer: Devnet["waitForIndexer"];
  let commit: Devnet["commit"];
  let fund: Devnet["fund"];
  const states = new Map<string, VariantState>();

  /** Selects `variant`, and checks that it derives the same account in every phase. */
  async function useVariant(name: string, variant: SpxVariant, seed: string): Promise<VariantState> {
    const state = await devnet!.selectVariant(variant, seed);
    const known = states.get(name);
    if (known) {
      if (known.lockArgs !== state.lockArgs) {
        throw new Error(`${name} derived lock args ${state.lockArgs}, but earlier phases used ${known.lockArgs}.`);
      }
      return known;
    }
    states.set(name, state);
    return state;
  }

  before(async function () {
    this.timeout(120000);
    devnet = await setUpDevnet();
    ({ wallet, devClient, rpc, waitForIndexer, commit, fund } = devnet);
  });

  after(async function () {
    await devnet?.restore();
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
