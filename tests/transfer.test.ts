// End-to-end CKB transfer tests for every SPHINCS+ parameter set, through the
// wallet's own transfer and transferAll. A real CKB node checks every
// transaction, on the dev chain that the karma plugin in tests/devnet starts.

import { expect } from "chai";
import { ccc } from "@ckb-ccc/core";
import { SPHINCSPLUS_LOCK } from "../src/core/config";
import { Devnet, setUpDevnet, VARIANTS } from "./devnet/devnet_setup";

const TRANSFER_CKB = "100";
// Far above any fee here (about 0.0008 CKB for the largest signature), and far
// below any amount moved, so a lost change cell cannot pass as a fee.
const MAX_FEE = ccc.fixedPointFrom("0.01");
// A quantum-resistant address nobody owns. Nothing spends from it, so its
// balance only changes by what a test sends. Like the wallet's own lock args,
// these have no 0x prefix.
const RECIPIENT_LOCK_ARGS = "11".repeat(32);

describe("Transfers on a dev chain", function () {
  this.timeout(180000);

  let devnet: Devnet | undefined;
  let wallet: Devnet["wallet"];
  let devClient: Devnet["devClient"];
  let commit: Devnet["commit"];
  let fund: Devnet["fund"];
  let selectVariant: Devnet["selectVariant"];
  let recipient: string;

  before(async function () {
    this.timeout(120000);
    devnet = await setUpDevnet();
    ({ wallet, devClient, commit, fund, selectVariant } = devnet);
    const lock = ccc.Script.from({
      codeHash: SPHINCSPLUS_LOCK.codeHash,
      hashType: SPHINCSPLUS_LOCK.hashType as ccc.HashTypeLike,
      args: `0x${RECIPIENT_LOCK_ARGS}`,
    });
    recipient = ccc.Address.fromScript(lock, devClient).toString();
  });

  after(async function () {
    await devnet?.restore();
  });

  // getBalance is typed for 0x-prefixed lock args, but takes them without.
  const balanceOf = (lockArgs: string) => wallet.getBalance(lockArgs as ccc.Hex);

  /** Commits what `send` sends, and returns how the two balances changed. */
  async function balanceChanges(
    sender: string,
    send: () => Promise<ccc.Hex>
  ): Promise<{ hash: ccc.Hex; spent: bigint; received: bigint }> {
    const senderBefore = await balanceOf(sender);
    const recipientBefore = await balanceOf(RECIPIENT_LOCK_ARGS);
    const hash = await send();
    await commit(hash);
    return {
      hash,
      spent: senderBefore - (await balanceOf(sender)),
      received: (await balanceOf(RECIPIENT_LOCK_ARGS)) - recipientBefore,
    };
  }

  function expectFee(spent: bigint, received: bigint): void {
    const fee = spent - received;
    expect(fee > BigInt(0) && fee < MAX_FEE, `the sender paid a fee of ${fee} shannons`).to.equal(true);
  }

  for (const { name, variant, seed } of VARIANTS) {
    it(`transfers ${TRANSFER_CKB} CKB with ${name}`, async function () {
      const { lockArgs, address } = await selectVariant(variant, seed);
      await fund(address);

      const { spent, received } = await balanceChanges(
        lockArgs,
        async () => (await wallet.transfer(recipient, TRANSFER_CKB)) as ccc.Hex
      );
      expect(received).to.equal(ccc.fixedPointFrom(TRANSFER_CKB));
      expectFee(spent, received);
    });
  }

  // These do not depend on the parameter set, so they run once, with the
  // largest signature.
  describe("with SHA2-256f", function () {
    let sender: { lockArgs: string; address: string };

    beforeEach(async function () {
      const { variant, seed } = VARIANTS.find(({ name }) => name === "SHA2-256f")!;
      sender = await selectVariant(variant, seed);
      await fund(sender.address);
    });

    it("transfers everything", async function () {
      const { spent, received } = await balanceChanges(
        sender.lockArgs,
        async () => (await wallet.transferAll(recipient)) as ccc.Hex
      );
      expect(await balanceOf(sender.lockArgs)).to.equal(BigInt(0));
      expectFee(spent, received);
    });

    it("spends several cells with one signature", async function () {
      // Leave the account with exactly three cells, all of which 500 CKB needs.
      await commit((await wallet.transferAll(recipient)) as ccc.Hex);
      for (let i = 0; i < 3; i++) await fund(sender.address, "200");

      const { hash, spent, received } = await balanceChanges(
        sender.lockArgs,
        async () => (await wallet.transfer(recipient, "500")) as ccc.Hex
      );
      const response = await devClient.getTransactionNoCache(hash);
      expect(response?.transaction.inputs.length).to.equal(3);
      expect(received).to.equal(ccc.fixedPointFrom("500"));
      expectFee(spent, received);
    });

    it("transfers to a secp256k1 address", async function () {
      const destination = await devnet!.devAccount.getRecommendedAddressObj();
      const hash = (await wallet.transfer(destination.toString(), TRANSFER_CKB)) as ccc.Hex;
      await commit(hash);

      const response = await devClient.getTransactionNoCache(hash);
      const output = response?.transaction.outputs[0];
      expect(output?.lock.eq(destination.script), "output 0 belongs to the destination").to.equal(true);
      expect(output?.capacity).to.equal(ccc.fixedPointFrom(TRANSFER_CKB));
    });

    it("refuses an amount too small for a cell", async function () {
      let error: unknown;
      try {
        await wallet.transfer(recipient, "72");
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).to.contain("Minimal transfer amount is 73");
    });

    it("signs a transfer offline that the node accepts later", async function () {
      const { spent, received } = await balanceChanges(sender.lockArgs, async () => {
        const signed = (await wallet.transfer(recipient, TRANSFER_CKB, undefined, true)) as ccc.Transaction;
        return devClient.sendTransaction(signed);
      });
      expect(received).to.equal(ccc.fixedPointFrom(TRANSFER_CKB));
      expectFee(spent, received);
    });
  });
});
