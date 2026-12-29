// End-to-end Nervos DAO tests for every SPHINCS+ parameter set.
//
// Each parameter set deposits, requests a withdrawal and claims, through the
// wallet's own daoDeposit, daoRequestWithdraw and daoWithdraw. A real CKB node
// checks every transaction: the karma plugin in tests/devnet starts a dev chain
// for this run. The Nervos DAO script on it is byte-identical to mainnet's.
//
// The whole cycle runs twice, once for each build of the quantum-resistant lock
// that tests/devnet/devnet_setup.ts can deploy: the testnet build and the
// mainnet build. They are different programs, and the mainnet one guards real
// funds.
//
// The dev chain's epochs are 10 blocks long, so the DAO's 180-epoch lock period
// is passed by asking the node to generate 181 epochs.

import { expect } from "chai";
import { ccc } from "@ckb-ccc/core";
import type { SpxVariant } from "../src/core/quantum_purse";
import { Devnet, LOCK_PROGRAMS, setUpDevnet, VARIANTS } from "./devnet/devnet_setup";

const DEPOSIT_CKB = "200";
// One more than the DAO's 180-epoch lock period, so every deposit made during
// the earlier phases has matured.
const EPOCHS_TO_MATURE = "0xb5";
// The longest witness the Nervos DAO script accepts for a withdrawing input
// (MAX_WITNESS_SIZE in dao.c).
const DAO_MAX_WITNESS_SIZE = 32768;
// Far above any fee here, and far below any amount moved, so CKB sent to the
// wrong output cannot pass as a fee.
const MAX_FEE = ccc.fixedPointFrom("1");

// The sets whose signature is too large to share a witness with the DAO data.
// Their claims spend an ordinary cell of the account first, to carry the signature.
const needsOrdinaryCell = (name: string) => name.endsWith("192f") || name.endsWith("256f");
// A claim to another account must hand that ordinary cell back to the claimer.
// SHAKE sets claim to another account and SHA2 sets to their own, so both
// signature sizes that need the ordinary cell are checked both ways.
const claimsToAnotherAccount = (name: string) => name.startsWith("SHAKE");
// The account that receives those claims. It is created in the deposit phase.
const OTHER_ACCOUNT = "SHA2-128s";

type VariantState = {
  lockArgs: string;
  address: string;
  deposit?: { outPoint: ccc.OutPointLike; blockHash: ccc.Hex; blockNumber: ccc.Num };
  request?: { outPoint: ccc.OutPointLike; blockHash: ccc.Hex };
};

for (const lockProgram of [LOCK_PROGRAMS.testnet, LOCK_PROGRAMS.mainnet]) {
  describe(`Nervos DAO on a dev chain, ${lockProgram.name}`, function () {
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

    /** Checks that the committed claim `hash` sent every CKB where it belongs. */
    async function expectClaimOutputs(
      name: string,
      hash: ccc.Hex,
      withdrawingCell: ccc.Cell,
      claimer: string,
      recipient: string
    ): Promise<void> {
      const response = await devClient.getTransaction(hash);
      if (!response) throw new Error(`The node does not know the claim ${hash}.`);
      const tx = response.transaction;
      const claimerLock = (await ccc.Address.fromString(claimer, devClient)).script;
      const recipientLock = (await ccc.Address.fromString(recipient, devClient)).script;
      const inputCells = await Promise.all(tx.inputs.map((input) => input.getCell(devClient)));
      const deposited = withdrawingCell.cellOutput.capacity;

      // The DAO script reads the witness at the withdrawing input's own position.
      const daoIndex = tx.inputs.length - 1;
      expect(inputCells[daoIndex].outPoint.eq(withdrawingCell.outPoint), "the withdrawing cell is the last input").to.equal(true);
      expect(
        ccc.bytesFrom(tx.witnesses[daoIndex]).length <= DAO_MAX_WITNESS_SIZE,
        "the withdrawing input's witness fits the DAO script's limit"
      ).to.equal(true);
      expect(tx.outputs[0].lock.eq(recipientLock), "output 0 belongs to the recipient").to.equal(true);

      if (!needsOrdinaryCell(name)) {
        expect(tx.inputs.length, "inputs").to.equal(1);
        expect(tx.outputs.length, "outputs").to.equal(1);
        expect(tx.outputs[0].capacity > deposited - MAX_FEE, "the recipient gets the deposit").to.equal(true);
        return;
      }

      expect(tx.inputs.length, "inputs").to.equal(2);
      const ordinaryCell = inputCells[0];
      expect(ordinaryCell.cellOutput.lock.eq(claimerLock), "the ordinary cell belongs to the claimer").to.equal(true);
      expect(ordinaryCell.cellOutput.type, "the ordinary cell has no type script").to.equal(undefined);
      expect(ordinaryCell.outputData, "the ordinary cell has no data").to.equal("0x");

      if (claimerLock.eq(recipientLock)) {
        expect(tx.outputs.length, "outputs").to.equal(1);
        expect(
          tx.outputs[0].capacity > deposited + ordinaryCell.cellOutput.capacity - MAX_FEE,
          "the claimer gets the deposit and the ordinary cell's CKB"
        ).to.equal(true);
      } else {
        expect(tx.outputs.length, "outputs").to.equal(2);
        expect(tx.outputs[1].lock.eq(claimerLock), "output 1 belongs to the claimer").to.equal(true);
        expect(tx.outputs[1].capacity, "the ordinary cell's CKB returns to the claimer in full").to.equal(
          ordinaryCell.cellOutput.capacity
        );
        expect(tx.outputs[0].capacity > deposited - MAX_FEE, "the recipient gets the deposit").to.equal(true);
      }
    }

    before(async function () {
      this.timeout(120000);
      devnet = await setUpDevnet(lockProgram);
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
        const toAnotherAccount = claimsToAnotherAccount(name);
        it(`claims the deposit with ${name}, to ${toAnotherAccount ? "another account" : "its own account"}`, async function () {
          const state = await useVariant(name, variant, seed);
          if (!state.deposit || !state.request) throw new Error(`An earlier phase failed for ${name}.`);
          const other = states.get(OTHER_ACCOUNT);
          if (!other) throw new Error(`The deposit phase failed for ${OTHER_ACCOUNT}.`);
          const recipient = toAnotherAccount ? other.address : state.address;

          const withdrawingCell = await devClient.getCellLive(state.request.outPoint, true);
          if (!withdrawingCell) throw new Error(`The withdrawing cell for ${name} is not live.`);
          const hash = (await wallet.daoWithdraw(
            recipient,
            withdrawingCell,
            state.deposit.blockHash,
            state.request.blockHash
          )) as ccc.Hex;
          await commit(hash);
          await expectClaimOutputs(name, hash, withdrawingCell, state.address, recipient);
        });
      }
    });
  });
}

describe("Nervos DAO claim without an ordinary cell", function () {
  this.timeout(300000);

  let devnet: Devnet | undefined;

  before(async function () {
    this.timeout(120000);
    devnet = await setUpDevnet();
  });

  after(async function () {
    await devnet?.restore();
  });

  it("tells a SHA2-192f account which address to top up", async function () {
    const { wallet, devClient, rpc, waitForIndexer, commit, fund, selectVariant } = devnet!;
    const find = (name: string) => VARIANTS.find((entry) => entry.name === name)!;
    const other = await selectVariant(find(OTHER_ACCOUNT).variant, find(OTHER_ACCOUNT).seed);
    const claimer = await selectVariant(find("SHA2-192f").variant, find("SHA2-192f").seed);
    await fund(claimer.address);

    const depositHash = (await wallet.daoDeposit(claimer.address, DEPOSIT_CKB)) as ccc.Hex;
    const deposit = await commit(depositHash);
    const depositCell = await devClient.getCellLive({ txHash: depositHash, index: 0 }, true);
    if (!depositCell) throw new Error("The deposit cell is not live.");
    const requestHash = (await wallet.daoRequestWithdraw(
      claimer.address,
      depositCell,
      deposit.blockNumber,
      deposit.blockHash
    )) as ccc.Hex;
    const request = await commit(requestHash);
    // Leave the account with nothing but the withdrawing cell, as "send max" would.
    await commit((await wallet.transferAll(other.address)) as ccc.Hex);
    await rpc("generate_epochs", [EPOCHS_TO_MATURE]);
    await waitForIndexer();

    const withdrawingCell = await devClient.getCellLive({ txHash: requestHash, index: 0 }, true);
    if (!withdrawingCell) throw new Error("The withdrawing cell is not live.");
    let error: unknown;
    try {
      await wallet.daoWithdraw(claimer.address, withdrawingCell, deposit.blockHash, request.blockHash);
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).to.contain(`Send at least 73 CKB to ${claimer.address},`);
  });
});
