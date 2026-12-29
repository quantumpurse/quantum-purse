import { expect } from "chai";
import { ccc } from "@ckb-ccc/core";
import __wbg_init, { KeyVault } from "quantum-purse-key-vault";
import { LightClientSetScriptsCommand, ScriptStatus } from "@nervosnetwork/ckb-light-client-js";
import QuantumPurse, { SpxVariant } from "../src/core/quantum_purse";
import { DB } from "../src/core/db";
import { openRestoreHint, sealRestoreHint } from "../src/core/restore_hint";
import { utf8ToBytes } from "../src/core/utils";
import { setUpDevnet } from "./devnet/devnet_setup";

const phrase = "stand hospital survey mixed lucky inject swing robust swamp dress off cotton biology announce atom job oak glance silent frame creek dose antenna cable crater improve make identify adult acquire cargo cruel lava wave lonely remind";
const password = "disposable source password";
const newPassword = "disposable destination password";
const file = (body: string) => new Blob([body], { type: "application/json" });

async function expectFailure(action: Promise<unknown>, expected: string) {
  const error = await action.then(() => undefined, (reason) => reason);
  expect(String(error)).to.contain(expected);
}

describe("Quantum Purse restore hint", function () {
  this.timeout(120_000);
  const context = { network: "testnet" as const, variant: SpxVariant.Shake128F, lock: "test-lock" };

  it("authenticates the account count and starts across mnemonic formatting", async () => {
    const hint = await sealRestoreHint(utf8ToBytes(phrase), context, [0, 10_000, 20_000]);
    expect(hint).not.to.contain(phrase);
    const wrappedPhrase = utf8ToBytes("  " + phrase.replaceAll(" ", "\n\t") + "\r\n");
    expect(await openRestoreHint(file(hint), wrappedPhrase, context)).to.deep.equal([0, 10_000, 20_000]);
    await expectFailure(openRestoreHint(file(hint), utf8ToBytes("different wallet"), context), "does not match");
    await expectFailure(openRestoreHint(file(hint), wrappedPhrase, { ...context, network: "mainnet" }), "different network");
    await expectFailure(openRestoreHint(file(hint), wrappedPhrase, { ...context, variant: SpxVariant.Sha2128F }), "different network");
    await expectFailure(openRestoreHint(file(hint), wrappedPhrase, { ...context, lock: "other-lock" }), "different network");
    await expectFailure(openRestoreHint(file(hint.replace("20000", "30000")), wrappedPhrase, context), "was edited");
    await expectFailure(openRestoreHint(file(hint.replace("20000", "20001")), wrappedPhrase, context), "invalid");
    await expectFailure(openRestoreHint(file(hint.replace('"version":1', '"version":2')), wrappedPhrase, context), "unsupported");
    await expectFailure(openRestoreHint(file("x".repeat(17_000)), wrappedPhrase, context), "too large");
  });

  describe("wallet recovery with the browser vault", () => {
    let wallet: QuantumPurse;
    let originalTip: QuantumPurse["client"]["getTipHeader"];
    let originalSetScripts: QuantumPurse["client"]["setScripts"];
    let registrations: ScriptStatus[][];
    let failRegistration: boolean;
    let tip: bigint;

    before(async () => {
      const response = await fetch("/base/node_modules/quantum-purse-key-vault/quantum_purse_key_vault_bg.wasm");
      await __wbg_init(await response.arrayBuffer());
      wallet = QuantumPurse.getInstance();
    });

    beforeEach(async () => {
      wallet.initKeyVault(SpxVariant.Shake128F);
      await wallet.deleteWallet();
      originalTip = wallet.client.getTipHeader;
      originalSetScripts = wallet.client.setScripts;
      wallet.hasClientStarted = true;
      tip = BigInt(100_000);
      registrations = [];
      failRegistration = false;
      wallet.client.getTipHeader = async () => ({ number: tip } as Awaited<ReturnType<typeof originalTip>>);
      wallet.client.setScripts = async (scripts, mode) => {
        expect(mode).to.equal(LightClientSetScriptsCommand.All);
        if (failRegistration) throw new Error("light client unavailable");
        registrations.push(scripts);
      };
    });

    afterEach(async () => {
      wallet.client.getTipHeader = originalTip;
      wallet.client.setScripts = originalSetScripts;
      wallet.hasClientStarted = false;
      await wallet.deleteWallet();
      await DB.removeItem("spx-variant-id");
    });

    async function makeBackup() {
      wallet.hasClientStarted = false;
      await wallet.importSeedPhrase(utf8ToBytes(phrase), utf8ToBytes(password));
      await wallet.recoverAccounts(utf8ToBytes(password), 2);
      const accounts = await wallet.getAllLockScriptArgs();
      await DB.setItem("start-block_" + accounts[0].slice(0, 16), "12345");
      // The second account has no saved start. It must be scanned from zero.
      const hint = await wallet.exportRestoreHint(utf8ToBytes(password));
      await wallet.deleteWallet();
      wallet.hasClientStarted = true;
      return { accounts, hint };
    }

    it("restores both addresses and registers old start blocks in one call", async () => {
      const { accounts, hint } = await makeBackup();
      const input = utf8ToBytes(phrase);
      const secret = utf8ToBytes(newPassword);
      await wallet.importWithRestoreHint(input, secret, file(hint), true);
      expect(input.every((byte) => byte === 0) && secret.every((byte) => byte === 0)).to.be.true;
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal(accounts);
      expect(registrations).to.have.length(1);
      expect(registrations[0].map(({ script }) => script.args)).to.deep.equal(
        accounts.map((args) => wallet.getLockScript(args).args)
      );
      expect(registrations[0].map(({ blockNumber }) => blockNumber)).to.deep.equal([BigInt(10_000), BigInt(0)]);
      expect(await wallet.hasPendingRestoreHint()).to.be.false;
    });

    it("rejects a tampered file without creating accounts and allows a genesis scan", async () => {
      const { accounts, hint } = await makeBackup();
      await expectFailure(wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword),
        file(hint.replace("10000", "20000")), true), "was edited");
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal([]);
      expect(await wallet.hasPendingRestoreHint()).to.be.false;
      expect(registrations).to.be.empty;
      await wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword), file(hint), false);
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal(accounts);
      expect(registrations[0].map(({ blockNumber }) => blockNumber)).to.deep.equal([BigInt(0), BigInt(0)]);
      await expectFailure(wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword),
        file(hint)), "requires a fresh wallet profile");
      expect(registrations).to.have.length(1);
    });

    it("retries registration without recreating accounts after the client comes back", async () => {
      const { accounts, hint } = await makeBackup();
      failRegistration = true;
      await expectFailure(wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword),
        file(hint), true), "light client unavailable");
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal(accounts);
      expect(await wallet.hasPendingRestoreHint()).to.be.true;
      failRegistration = false;
      tip = BigInt(5000);
      expect(await wallet.resumeRestoreHint()).to.be.true;
      expect(await wallet.resumeRestoreHint()).to.be.true;
      expect(registrations).to.have.length(1);
      expect(registrations[0].map(({ blockNumber }) => blockNumber)).to.deep.equal([tip, BigInt(0)]);
    });

    it("finishes a partially stored account list without the file and scans from genesis", async () => {
      const { accounts, hint } = await makeBackup();
      const recoverAccounts = KeyVault.prototype.recover_accounts;
      KeyVault.prototype.recover_accounts = async function (secret) {
        await this.gen_new_account(secret);
        throw new Error("interrupted account writes");
      };
      try {
        await expectFailure(wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword),
          file(hint), true), "interrupted account writes");
      } finally {
        KeyVault.prototype.recover_accounts = recoverAccounts;
      }
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal(accounts.slice(0, 1));
      expect(await wallet.resumeRestoreHint()).to.be.false;
      wallet.client.getTipHeader = async () => { throw new Error("tip unavailable"); };

      await wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword));
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal(accounts);
      expect(registrations).to.have.length(1);
      expect(registrations[0].map(({ blockNumber }) => blockNumber)).to.deep.equal([BigInt(0), BigInt(0)]);
      expect(await wallet.hasPendingRestoreHint()).to.be.false;
    });
  });
});

describe("Quantum Purse restore hint with later dev-chain activity", function () {
  this.timeout(120_000);

  it("finds later funding under a recovered account and spends it with the destination vault", async () => {
    const { wallet, fund, commit, devAccount, restore } = await setUpDevnet();
    try {
      wallet.initKeyVault(SpxVariant.Shake128F);
      await wallet.importSeedPhrase(utf8ToBytes(phrase), utf8ToBytes(password));
      const first = await wallet.genAccount(utf8ToBytes(password)) as ccc.Hex;
      const second = await wallet.genAccount(utf8ToBytes(password)) as ccc.Hex;
      const hint = await wallet.exportRestoreHint(utf8ToBytes(password));
      const oldBalance = await wallet.getBalance(second);
      await fund(wallet.getAddress(second), "200");
      await wallet.deleteWallet();

      await wallet.importWithRestoreHint(utf8ToBytes(phrase), utf8ToBytes(newPassword), file(hint), false);
      expect(await wallet.getAllLockScriptArgs()).to.deep.equal([first, second]);
      expect(await wallet.getBalance(second) - oldBalance).to.equal(ccc.fixedPointFrom("200"));
      await wallet.setAccountPointer(second);
      wallet.requestPassword = (resolve) => resolve(utf8ToBytes(newPassword));
      const recipient = await devAccount.getRecommendedAddressObj();
      await commit((await wallet.transfer(recipient.toString(), "100")) as ccc.Hex);
      expect(await wallet.getBalance(second) < oldBalance + ccc.fixedPointFrom("100")).to.be.true;
    } finally {
      await restore();
    }
  });
});
