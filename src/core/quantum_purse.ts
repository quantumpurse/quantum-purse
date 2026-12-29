// QuantumPurse.ts
import { IS_MAIN_NET, SPHINCSPLUS_LOCK, NERVOS_DAO, SPHINCS_PLUS_PARAM_SET_KEY } from "./config";
import { KeyVault, Util as KeyVaultUtil, SpxVariant } from "quantum-purse-key-vault";
import { randomSecretKey, LightClientSetScriptsCommand, ScriptStatus } from "@nervosnetwork/ckb-light-client-js";
import testnetConfig from "../../light-client/network.test.toml";
import mainnetConfig from "../../light-client/network.main.toml";
import {
  ClientIndexerSearchKeyLike,
  Hex,
  ccc,
  Cell,
  HashType,
  ScriptLike,
  BytesLike,
  HashTypeLike,
  Address,
  DepType,
  Transaction
} from "@ckb-ccc/core";
import { getClaimEpoch } from "./epoch";
import { QPSigner, SPHINCS_WITNESS_LOCK_SIZE } from "./ccc-adapter/qp_signer";
import { DB } from "./db";
import { logger } from './logger';
import { coarsenRestoreStart, openRestoreHint, RestoreHintContext, sealRestoreHint } from "./restore_hint";

export { SpxVariant } from "quantum-purse-key-vault";

// The Nervos DAO script loads the whole witness of each withdrawing input into a
// buffer of this size and rejects the transaction when it is longer
// (MAX_WITNESS_SIZE and ERROR_WITNESS_TOO_LONG in the deployed dao.c).
// https://github.com/nervosnetwork/ckb-system-scripts/blob/f25c5ae8824c4907ad94326a0113a03defab9bfc/c/dao.c#L57-L66
const DAO_MAX_WITNESS_SIZE = 32768;

interface PendingRestoreHint {
  context: RestoreHintContext;
  starts: number[];
  proof: string;
}

/**
 * Manages a wallet using the SPHINCS+ post-quantum signature scheme on the Nervos CKB blockchain.
 * This class is a wraper of quantum-purse-key-vault (https://github.com/tea2x/quantum-purse-key-vault) as signer,
 * transaction builder, and ckb light client connector.
 */
export default class QuantumPurse extends QPSigner {
  private static instance?: QuantumPurse;
  public hasClientStarted: boolean = false;
  
  /* CKB light client status worker */
  private worker: Worker | undefined;
  private pendingRequests: Map<
    string,
    {
      resolve: (value: any) => void;
      reject: (reason: any) => void;
    }
  > = new Map();
  private syncStatusListeners: Set<(status: any) => void> = new Set();
  private static readonly CLIENT_SECRET_PREFIX = "client-secret-key";
  private static readonly START_BLOCK_PREFIX = "start-block";
  private static readonly PENDING_RESTORE_HINT = "pending-restore-hint";

  /** Constructor that takes sphincs+ on-chain binary deployment info */
  private constructor(scriptInfo: { codeHash: BytesLike, hashType: HashTypeLike }) {
    super(scriptInfo);
  }

  /* init light client and status worker */
  private async initLightClient(): Promise<void> {
    await this.startLightClient();
    await this.fetchSphincsPlusCellDeps();
    await this.startClientSyncStatusWorker();
  }

  /** Initialize web worker to poll the sync status from the ckb light client */
  private async startClientSyncStatusWorker() {
    if (this.worker !== undefined) return;

    const response = await fetch('status.worker.js');
    if (!response.ok) {
      throw new Error(`Failed to fetch worker script: ${response.statusText}`);
    }
    const script = await response.text();
    const blob = new Blob([script], { type: 'application/javascript' });
    const workerUrl = URL.createObjectURL(blob);
    this.worker = new Worker(workerUrl);

    this.worker!.onmessage = (event) => {
      const { command, data, requestId, type } = event.data;
      if (command === "getSyncStatus") {
        this.getSyncStatus().then((status) => {
          this.worker!.postMessage({
            data: status,
            requestId,
          });
        });
      } else if (type === "syncStatusUpdate") {
        // Notify all listeners of the new sync status
        this.syncStatusListeners.forEach((listener) => listener(data));
      } else if (requestId && this.pendingRequests.has(requestId)) {
        const { resolve } = this.pendingRequests.get(requestId)!;
        resolve(data);
        this.pendingRequests.delete(requestId);
      }
    };
    // Start the worker’s polling loop
    this.sendRequestToWorker("start");
  }

  /** Request to ckb light client web worker */
  private sendRequestToWorker(command: string): Promise<any> {
    if (!this.worker) throw new Error("Worker not initialized");
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      this.pendingRequests.set(requestId, { resolve, reject });
      this.worker!.postMessage({ command, requestId });
    });
  }

  /* Helper to infer start block set in the light client
  When querying status, if no data in DB is detected, start is inferred as 0 to not mis relevant data */
  private async inferStartBlock(storeKey: string): Promise<bigint> {
    let startStr = await DB.getItem(storeKey);
    if (startStr === null) {
      return BigInt(0);
    } else {
      return BigInt(parseInt(startStr));
    }
  }

  /* Helper function for genAccount that tells the light client which account and from what block they start making transactions. 
   * In account generation, each account's lightclient starting block will be set to the tip block, naturally. Designed to be called
   * when accounts are created gradually via genAccount (when users want to create a new account)
  */
  private async setSellectiveSyncFilterInternal(
    spxLockArgs: Hex,
    firstAccount: boolean
  ): Promise<void> {
    if (!this.hasClientStarted) {
      logger("error", "Light client has not initialized");
      return Promise.resolve();
    }

    const lock = this.getLockScript(spxLockArgs);
    const storageKey = QuantumPurse.START_BLOCK_PREFIX + "_" + spxLockArgs.slice(0, 16);
    let startingBlock: bigint = (await this.client!.getTipHeader()).number;

    await DB.setItem(storageKey, startingBlock.toString());

    await this.client.setScripts(
      [{ blockNumber: startingBlock, script: lock, scriptType: "lock" }],
      firstAccount ? LightClientSetScriptsCommand.All : LightClientSetScriptsCommand.Partial
    );
  }

  /* Calculate sync status */
  private async getSyncStatus() {
    if (!this.hasClientStarted) {
      logger("error", "Light client has not initialized");
      return {
        nodeId: "NULL",
        connections: 0,
        syncedBlock: 0,
        tipBlock: 0,
        syncedStatus: 0,
        startBlock: 0
      };
    }

    const [localNodeInfo, scripts, tipHeader] = await Promise.all([
      this.client.localNodeInfo(),
      this.client.getScripts(),
      this.client.getTipHeader(),
    ]);

    const tipBlock = Number(tipHeader.number);
    /* When wallet/accounts may not be created yet(accountPointer not available),
    light client connection and tipBlock can still be shown to let users know */
    if (!this.accountPointer) return {
      nodeId: localNodeInfo.nodeId,
      connections: localNodeInfo.connections,
      syncedBlock: 0,
      tipBlock: tipBlock,
      syncedStatus: 0,
      startBlock: 0
    };

    const lock = this.getLockScript();
    const storeKey = QuantumPurse.START_BLOCK_PREFIX + "_" + this.accountPointer.toString().slice(0, 16);
    const startBlock = Number(await this.inferStartBlock(storeKey));
    const script = scripts.find((script) => script.script.args === lock.args);
    const syncedBlock = Number(script?.blockNumber ?? 0);
    const syncedStatus = tipBlock > startBlock
      ? ((syncedBlock - startBlock) / (tipBlock - startBlock)) * 100
      : 0;

    return {
      nodeId: localNodeInfo.nodeId,
      connections: localNodeInfo.connections,
      syncedBlock,
      tipBlock,
      syncedStatus,
      startBlock
    };
  }

  /* Start light client thread*/
  private async startLightClient() {
    if (this.hasClientStarted) return;

    let secretKey = await DB.getItem(QuantumPurse.CLIENT_SECRET_PREFIX);
    if (!secretKey) {
      secretKey = randomSecretKey();
      if (secretKey) {
        await DB.setItem(QuantumPurse.CLIENT_SECRET_PREFIX, secretKey);
      } else {
        throw new Error("Failed to generate a secret key.");
      }
    }

    try {
      const config = IS_MAIN_NET
        ? await (await fetch(mainnetConfig)).text()
        : await (await fetch(testnetConfig)).text();
      await this.client.start(
        { type: IS_MAIN_NET ? "MainNet" : "TestNet", config },
        secretKey as Hex,
        "info",
        IS_MAIN_NET ? "wss" : "ws"
      );
      this.hasClientStarted = true;
    } catch (error) {
      logger("error", "Failed to start light client: " + String(error));
    }
  }

  /* Fetch the sphincs+ celldeps to the light client in quantumPurse wallet setup */
  private async fetchSphincsPlusCellDeps() {
    if (!this.hasClientStarted) {
      logger("error", "Light client has not initialized");
      return;
    }
    await this.client.fetchTransaction(SPHINCSPLUS_LOCK.outPoint.txHash);
  }

  /**
   * Gets the singleton instance of QuantumPurse.
   * @returns The singleton instance of QuantumPurse if there is and create a new obj if there isn't.
   */
  public static getInstance() {
    if (!QuantumPurse.instance) {
      QuantumPurse.instance = new QuantumPurse({codeHash: SPHINCSPLUS_LOCK.codeHash, hashType: SPHINCSPLUS_LOCK.hashType});
    }
    return QuantumPurse.instance;
  }

  /* init background service such as wasm bind-gen init code and light client*/
  public async initBackgroundServices(): Promise<void> {
    await this.initKeyVaultWBG();
    await this.initLightClient();
  }

  /**
   * Init(and reinit) the Key Vault from QPSigner with a pre-determined SPHINCS variant.
   * @param variant The SPHINCS+ parameter set to start with
   * @returns void.
   */
  public initKeyVault(variant: SpxVariant) {
    this.initKeyVaultCore(variant);
  }

  /* get the sphincs+ paramset of choice*/
  public getSphincsPlusParamSet(): SpxVariant {
    if (!this.keyVault) throw new Error("KeyVault not initialized!");
    return this.keyVault.variant;
  }

  /* Method to add a listener */
  public addSyncStatusListener(listener: (status: any) => void): void {
    this.syncStatusListeners.add(listener);
  }

  /* Method to remove a listener */
  public removeSyncStatusListener(listener: (status: any) => void): void {
    this.syncStatusListeners.delete(listener);
  }

  /**
   * Helper function tells the light client which account and from what block they start making transactions.
   * @param spxLockArgsArray The sphincs+ lock script arguments array (each correspond to 1 sphincs+ accounts in your DB).
   * @param startingBlocks The starting block array corresponding to the spxLockArgsArray to be set.
   * @param setMode The mode to set the scripts (All, Partial, Delete).
   * @throws Error light client is not initialized.
   */
  public async setSellectiveSyncFilter(spxLockArgsArray: Hex[], startingBlocks: bigint[], setMode: LightClientSetScriptsCommand) {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    if (spxLockArgsArray.length !== startingBlocks.length) {
      throw new Error("Length of spxLockArgsArray and startingBlocks must be the same");
    }

    for (let i = 0; i < spxLockArgsArray.length; i++) {
      const storageKey = QuantumPurse.START_BLOCK_PREFIX + "_" + spxLockArgsArray[i].slice(0, 16);
      await DB.setItem(storageKey, startingBlocks[i].toString());
    }

    const filters: ScriptStatus[] = spxLockArgsArray.map((spxLockArgs, index) => ({
      blockNumber: startingBlocks[index],
      script: this.getLockScript(spxLockArgs),
      scriptType: "lock"
    }));

    await this.client.setScripts(filters, setMode);
  }

  private restoreHintContext(): RestoreHintContext {
    return {
      network: IS_MAIN_NET ? "mainnet" : "testnet",
      variant: this.getSphincsPlusParamSet(),
      lock: `${SPHINCSPLUS_LOCK.codeHash}:${SPHINCSPLUS_LOCK.hashType}`,
    };
  }

  public async exportRestoreHint(password: Uint8Array): Promise<string> {
    const phrase = await this.exportSeedPhrase(password);
    try {
      const accounts = await this.getAllLockScriptArgs();
      const starts = await Promise.all(accounts.map(async (args) => {
        const key = QuantumPurse.START_BLOCK_PREFIX + "_" + args.slice(0, 16);
        return coarsenRestoreStart(await DB.getItem(key));
      }));
      return await sealRestoreHint(phrase, this.restoreHintContext(), starts);
    } finally {
      phrase.fill(0);
    }
  }

  private async pendingRestoreHint(): Promise<PendingRestoreHint | null> {
    const pending = await DB.getItem(QuantumPurse.PENDING_RESTORE_HINT);
    if (pending === null) return null;
    const plan: PendingRestoreHint = JSON.parse(pending);
    const { network, variant, lock } = this.restoreHintContext();
    if (plan.context.network !== network || plan.context.variant !== variant || plan.context.lock !== lock) {
      throw new Error("Select the original network and SPHINCS+ variant to finish the interrupted import.");
    }
    return plan;
  }

  public async hasPendingRestoreHint(): Promise<boolean> {
    return (await DB.getItem(QuantumPurse.PENDING_RESTORE_HINT)) !== null;
  }

  /** Finish registration after a reload or failed light-client call. */
  public async resumeRestoreHint(): Promise<boolean> {
    return navigator.locks.request(QuantumPurse.PENDING_RESTORE_HINT, () => this.finishRestoreHint());
  }

  private async finishRestoreHint(): Promise<boolean> {
    const pending = await this.pendingRestoreHint();
    if (!pending) return true;
    const { starts } = pending;
    const accounts = await this.getAllLockScriptArgs() as Hex[];
    if (accounts.length !== starts.length || !this.hasClientStarted) return false;
    // A fresh client can be behind the source. Use its current tip as an upper
    // bound, and always submit scan starts, never a previous scan cursor.
    const tip = starts.some((height) => height > 0)
      ? (await this.client.getTipHeader()).number : BigInt(0);
    const floors = starts.map((height) => BigInt(height) < tip ? BigInt(height) : tip);
    await this.setSellectiveSyncFilter(accounts, floors, LightClientSetScriptsCommand.All);
    await DB.removeItem(QuantumPurse.PENDING_RESTORE_HINT);
    return true;
  }

  public async importWithRestoreHint(
    phrase: Uint8Array, password: Uint8Array, file?: Blob, reuseScanStarts = false
  ): Promise<void> {
    try {
      await navigator.locks.request(QuantumPurse.PENDING_RESTORE_HINT, async () => {
        const vault = this.keyVault;
        if (!vault) throw new Error("KeyVault not initialized!");
        const context = this.restoreHintContext();
        const pending = await this.pendingRestoreHint();
        const proof = file ?? (pending && new Blob([pending.proof]));
        if (!proof) throw new Error("Select a restore hint to import.");
        const starts = await openRestoreHint(proof, phrase, context);
        const accounts = await this.getAllLockScriptArgs();
        const hasSeed = await vault.has_master_seed();
        if (pending && hasSeed) {
          // An interrupted restore may have committed a prefix. Authenticate
          // the file against the stored phrase before adding to that prefix.
          const storedPhrase = await this.exportSeedPhrase(password.slice());
          try {
            await openRestoreHint(proof, storedPhrase, context);
          } finally {
            storedPhrase.fill(0);
          }
          if (pending.starts.length !== starts.length || accounts.length > starts.length) {
            throw new Error("Use the original restore hint to finish the interrupted import.");
          }
        } else if (accounts.length > 0 || hasSeed) {
          throw new Error("A restore hint requires a fresh wallet profile.");
        }

        // Record intent before committing accounts. During a retry the
        // stored phrase is reused and already created accounts are retained.
        await DB.setItem(SPHINCS_PLUS_PARAM_SET_KEY, context.variant.toString());
        const scanStarts = file && reuseScanStarts ? starts : starts.map(() => 0);
        const plan: PendingRestoreHint = {
          context, starts: scanStarts, proof: await sealRestoreHint(phrase, context, scanStarts),
        };
        await DB.setItem(QuantumPurse.PENDING_RESTORE_HINT, JSON.stringify(plan));
        if (!hasSeed) {
          const importPassword = password.slice();
          try {
            await vault.import_seed_phrase(phrase, importPassword);
          } catch (error) {
            if (!await vault.has_master_seed()) await DB.removeItem(QuantumPurse.PENDING_RESTORE_HINT);
            throw error;
          } finally {
            importPassword.fill(0);
          }
        }
        if (accounts.length === 0) {
          await vault.recover_accounts(password, starts.length);
        } else {
          for (let index = accounts.length; index < starts.length; index++) {
            const accountPassword = password.slice();
            try {
              await vault.gen_new_account(accountPassword);
            } finally {
              accountPassword.fill(0);
            }
          }
        }
        if (!await this.finishRestoreHint()) {
          throw new Error("Accounts were restored. Open the wallet again when the light client is ready to finish setup.");
        }
      });
    } finally {
      phrase.fill(0);
      password.fill(0);
    }
  }

  /**
   * Gets the CKB lock script.
   * @param spxLockArgs - The sphincs+ lock script arguments.
   * @returns The CKB lock script (an asset lock in CKB blockchain).
   * @throws Error if no account pointer is set by default.
   */
  public getLockScript(spxLockArgs?: BytesLike): ScriptLike {
    const accPointer =
      spxLockArgs !== undefined ? spxLockArgs : this.accountPointer;
    if (!accPointer || accPointer === "") {
      throw new Error("Account pointer not available!");
    }

    if (!this.keyVault) throw new Error("KeyVault not initialized!");

    return {
      codeHash: this.spxLock.codeHash,
      hashType: this.spxLock.hashType,
      args: "0x" + accPointer,
    };
  }

  /**
   * Gets the blockchain address.
   * @param spxLockArgs - The sphincs+ lock script arguments.
   * @returns The CKB address as a string.
   * @throws Error if no account pointer is set by default (see `getLockScript` for details).
   */
  public getAddress(spxLockArgs?: BytesLike): string {
    const lock = this.getLockScript(spxLockArgs);
    return Address.fromScript(lock, this.client).toString();
  }

  /**
   * Gets account available (transferable) balance via light client protocol.
   * @param spxLockArgs - The sphincs+ lock script argument to form an address from which balance is retrieved, via light client.
   * @returns The account balance.
   * @throws Error light client is not initialized.
   */
  public async getBalance(spxLockArgs?: Hex): Promise<bigint> {
    if (!this.hasClientStarted) {
      logger("error", "Light client has not initialized");
      return Promise.resolve(BigInt(0));
    }

    const lock = this.getLockScript(spxLockArgs);
    const searchKey: ClientIndexerSearchKeyLike = {
      scriptType: "lock",
      script: lock,
      scriptSearchMode: "prefix",
      filter: {
        outputDataLenRange: [0, 1]
      }
    };
    const capacity = await this.client.getCellsCapacity(searchKey);
    return capacity;
  }

  /**
   * Gets amount of CKB locked in Nervos DAO.
   * @param spxLockArgs - The sphincs+ lock script argument to form an address from which the balance is retrieved.
   * @returns The account balance.
   * @throws Error light client is not initialized.
   */
  public async getNervosDaoBalance(spxLockArgs?: Hex): Promise<bigint> {
    if (!this.hasClientStarted) {
      logger("error", "Light client has not initialized");
      return Promise.resolve(BigInt(0));
    }

    // replace with this.getAddressObjs
    const lock = this.getLockScript(spxLockArgs);
    const searchKey: ClientIndexerSearchKeyLike = {
      scriptType: "lock",
      script: lock,
      scriptSearchMode: "prefix",
      filter: {
        script: {
          codeHash: NERVOS_DAO.codeHash,
          hashType: NERVOS_DAO.hashType,
          args: "0x"
        },
        scriptLenRange: [33, 34], // 32(codeHash) + 1 (hashType). No arguments.
        outputDataLenRange: [8, 9], // 8 bytes DAO data.
      }
    };
    const capacity = await this.client.getCellsCapacity(searchKey);
    return capacity;
  }

  /* Clears all local data of the wallet. */
  public async deleteWallet(): Promise<void> {
    const spxLockArgsList = await this.getAllLockScriptArgs();
    await Promise.all(spxLockArgsList.map((lockArgs) =>
      DB.removeItem(QuantumPurse.START_BLOCK_PREFIX + "_" + lockArgs.slice(0, 16))
    ));
    this.accountPointer = undefined;
    await KeyVault.clear_database();
    await DB.removeItem(QuantumPurse.PENDING_RESTORE_HINT);
  }

  /**
   * Generates a new account derived from the master seed; Set sellective sync filter for the account on the ckb light client;
   * For the first account generation (index 0), sellectice sync filter will replace the previous sync filters.
   * @param password - The password to decrypt the master seed and encrypt the child key (will be zeroed out).
   * @returns A promise that resolves when the account is generated and set.
   * @throws Error if the master seed is not found or decryption fails.
   * @remark The password is overwritten with zeros after use.
   */
  public async genAccount(password: Uint8Array): Promise<string> {
    try {
      if (!this.keyVault) throw new Error("KeyVault not initialized!");
      const [lockArgsList, lockArgs] = await Promise.all([
        this.getAllLockScriptArgs(),
        this.keyVault.gen_new_account(password)
      ]);
      await this.setSellectiveSyncFilterInternal(lockArgs as Hex, (lockArgsList.length === 0));
      return lockArgs;
    } finally {
      password.fill(0);
    }
  }

  /**
   * Calculates the entropy of an alphabetical password in bits.
   * @param password - The password as a Uint8Array (UTF-8 encoded). Will be zeroed out after processing.
   * @returns The entropy in bits (e.g., 1, 2, 128, 256, 444, etc.), or 0 for invalid/empty input.
   * @remark The input password is overwritten with zeros after calculation.
   */
  public static checkPassword(password: Uint8Array): number {
    try {
      return KeyVaultUtil.password_checker(password);
    } finally {
      password.fill(0);
    }
  }

  /**
   * Imports a seed phrase and stores the encrypted seed in IndexedDB, overwriting any existing seed.
   * @param seedPhrase - The seed phrase as a Uint8Array (UTF-8 encoded).
   * @param password - The password to encrypt the seed phrase (will be zeroed out).
   * @returns A promise that resolves when the seed is imported.
   * @remark SeedPhrase, password and sensitive data are overwritten with zeros after use.
   */
  public async importSeedPhrase(
    seedPhrase: Uint8Array,
    password: Uint8Array
  ): Promise<void> {
    try {
      if (!this.keyVault) throw new Error("KeyVault not initialized!");
      if (await this.hasPendingRestoreHint()) {
        throw new Error("Finish the interrupted import with its restore hint and password.");
      }
      await this.keyVault.import_seed_phrase(seedPhrase, password);
    } finally {
      seedPhrase.fill(0);
      password.fill(0);
    }
  }

  /**
   * Exports the wallet's seed phrase.
   * @param password - The password to decrypt the seed (will be zeroed out).
   * @returns A promise resolving to the seed phrase as a Uint8Array.
   * @throws Error if the master seed is not found or decryption fails.
   * @remark The password is overwritten with zeros after use. Handle the returned seed carefully to avoid leakage.
   */
  public async exportSeedPhrase(password: Uint8Array): Promise<Uint8Array> {
    try {
      if (!this.keyVault) throw new Error("KeyVault not initialized!");
      const mnemonic = await this.keyVault.export_seed_phrase(password);
      return mnemonic;
    } finally {
      password.fill(0);
    }
  }

  /**
   * generate a master seed in DB.
   * @param password - The password to encrypt the master seed phrase.
   * @remark The password is overwritten with zeros after use.
   */
  public async generateMasterSeed(password: Uint8Array): Promise<void> {
    try {
      if (!this.keyVault) throw new Error("KeyVault not initialized!");
      if (await this.hasPendingRestoreHint()) {
        throw new Error("Finish the interrupted import before creating a wallet in this profile.");
      }
      await this.keyVault.generate_master_seed(password);
    } finally {
      password.fill(0);
    }
  }

  /**
   * Retrieve a list of on-the-fly sphincs+ lock script arguments for wallet recovery process.
   * @param password - The password to decrypt the master seed (will be zeroed out).
   * @param startIndex - The index to start searching from.
   * @param count - The number of keys to search for.
   * @returns An ordered array of all child key's sphincs+ lock script arguments.
   * @remark The password is overwritten with zeros after use.
   */
  public async genAccountInBatch(
    password: Uint8Array,
    startIndex: number,
    count: number
  ): Promise<string[]> {
    try {
      if (!this.keyVault) throw new Error("KeyVault not initialized!");
      const list = await this.keyVault.try_gen_account_batch(password, startIndex, count);
      return list;
    } finally {
      password.fill(0);
    }
  }

  /**
   * Generate and settle accounts to the DB.
   * @param password - The password to decrypt the master seed (will be zeroed out).
   * @param count - The number of keys to search for.
   * @remark The password is overwritten with zeros after use.
   */
  public async recoverAccounts(password: Uint8Array, count: number): Promise<void> {
    try {
      if (!this.keyVault) throw new Error("KeyVault not initialized!");
      const spxLockArgsList = await this.keyVault.recover_accounts(password, count) as Hex[];

      if (!this.hasClientStarted) {
        logger("error", "Light client has not initialized");
        return;
      }

      const startBlocksPromises = spxLockArgsList.map(async (lockArgs) => {
        const lock = this.getLockScript(lockArgs);
        const searchKey: ClientIndexerSearchKeyLike = {
          scriptType: "lock",
          script: lock,
          scriptSearchMode: "prefix",
        };

        let startBlock = BigInt(0);
        const response = await this.client.getTransactions(searchKey, "asc", 1);
        if (response.transactions && response.transactions.length > 0) {
          // found the first transation, set to the block prior
          startBlock = response.transactions[0].blockNumber - BigInt(1);
        }
        return startBlock;
      });

      const startBlocks = await Promise.all(startBlocksPromises);
      await this.setSellectiveSyncFilter(spxLockArgsList, startBlocks, LightClientSetScriptsCommand.All);
    } finally {
      password.fill(0);
    }
  }

  /**
   * CKB transfer from the current Quantum Purse address.
   *
   * @param to - The recipient's address.
   * @param amount - The amount to transfer in CKB.
   * @param feeRate - The fee rate for the transaction in shannons per byte (default is 1500).
   * @param signOffline - To sign and export the transaction without sending it to the network.
   * @returns A Promise that resolves to a transaction hash when successful.
   * @throws Error if Light client is not ready / insufficient balance.
   */
  public async transfer(
    to: string,
    amount: string,
    feeRate: bigint = BigInt(1500),
    signOffline: boolean = false
  ): Promise<Hex|Transaction> {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    const tx = ccc.Transaction.from({
        outputs: [
          {
            lock: (await Address.fromString(to, this.client)).script
          }
        ]
      }
    );

    if (ccc.fixedPointFrom(amount) < tx.outputs[0].capacity) {
      throw(Error("Minimal transfer amount is " + ccc.fixedPointToString(tx.outputs[0].capacity)));
    }
    tx.outputs[0].capacity = ccc.fixedPointFrom(amount);
    
    // cell deps
    tx.addCellDeps([
      {
        outPoint: SPHINCSPLUS_LOCK.outPoint,
        depType: SPHINCSPLUS_LOCK.depType as DepType,
      }
    ]);

    await tx.completeInputsByCapacity(this);
    await tx.completeFeeBy(this, feeRate);

    if (signOffline)
      return (await this.signTransaction(tx));
    else
      return (await this.sendTransaction(tx));
  }

  /**
   * CKB transfer all from the current Quantum Purse address.
   *
   * @param to - The recipient's address.
   * @param feeRate - The fee rate for the transaction in shannons per byte (default is 1500).
   * @param signOffline - To sign and export the transaction without sending it to the network.
   * @returns A Promise that resolves to a transaction hash when successful.
   * @throws Error if Light client is not ready / insufficient balance.
   */
  public async transferAll(
    to: string,
    feeRate: bigint = BigInt(1500),
    signOffline: boolean = false
  ): Promise<Hex | Transaction> {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    const tx = ccc.Transaction.from({
        outputs: [
          {
            lock: (await Address.fromString(to, this.client)).script
          }
        ]
      }
    );
    
    // cell deps
    tx.addCellDeps([
      {
        outPoint: SPHINCSPLUS_LOCK.outPoint,
        depType: SPHINCSPLUS_LOCK.depType as DepType,
      }
    ]);

    await tx.completeInputsAll(this);
    await tx.completeFeeChangeToOutput(this, 0, feeRate);
    if (signOffline)
      return (await this.signTransaction(tx));
    else
      return (await this.sendTransaction(tx));
  }

  /**
   * Nervos DAO deposit.
   * See https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0023-dao-deposit-withdraw/0023-dao-deposit-withdraw.md#deposit
   * Reusing some codes from NERVDAO project https://github.com/ckb-devrel/nervdao.
   *
   * @param to - The recipient's address.
   * @param amount - The amount to deposit in CKB.
   * @param feeRate - The fee rate for the transaction in shannons per byte (default is 1500).
   * @param signOffline - To sign and export the transaction without sending it to the network.
   * @returns A Promise that resolves to a transaction hash when successful.
   * @throws Error if Light client is not ready / insufficient balance.
   */
  public async daoDeposit(
    to: string,
    amount: string,
    feeRate: bigint = BigInt(1500),
    signOffline: boolean = false
  ): Promise<Hex | Transaction> {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock: (await Address.fromString(to, this.client)).script,
          type: {
            codeHash: NERVOS_DAO.codeHash,
            hashType: NERVOS_DAO.hashType as HashType,
            args: "0x",
          },
        },
      ],
      outputsData: ["00".repeat(8)],
    });

    if (ccc.fixedPointFrom(amount) < tx.outputs[0].capacity) {
      throw(Error("Minimal deposit amount is " + ccc.fixedPointToString(tx.outputs[0].capacity)));
    }
    tx.outputs[0].capacity = ccc.fixedPointFrom(amount);

    // cell deps
    tx.addCellDeps([
      {
        outPoint: SPHINCSPLUS_LOCK.outPoint,
        depType: SPHINCSPLUS_LOCK.depType as DepType,
      },
      {
        outPoint: NERVOS_DAO.outPoint,
        depType: NERVOS_DAO.depType as DepType,
      }
    ]);

    await tx.completeInputsByCapacity(this);
    await tx.completeFeeBy(this, feeRate);
    if (signOffline)
      return (await this.signTransaction(tx));
    else
      return (await this.sendTransaction(tx));
  }

  /**
   * Nervos DAO deposit all.
   * See https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0023-dao-deposit-withdraw/0023-dao-deposit-withdraw.md#deposit
   * Reusing some codes from NERVDAO project https://github.com/ckb-devrel/nervdao.
   *
   * @param to - The recipient's address.
   * @param feeRate - The fee rate for the transaction in shannons per byte (default is 1500).
   * @param signOffline - To sign and export the transaction without sending it to the network.
   * @returns A Promise that resolves to a transaction hash when successful.
   * @throws Error if Light client is not ready / insufficient balance.
   */
  public async daoDepositAll(
    to: string,
    feeRate: bigint = BigInt(1500),
    signOffline: boolean = false
  ): Promise<Hex | Transaction> {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock: (await Address.fromString(to, this.client)).script,
          type: {
            codeHash: NERVOS_DAO.codeHash,
            hashType: NERVOS_DAO.hashType as HashType,
            args: "0x",
          },
        },
      ],
      outputsData: ["00".repeat(8)],
    });

    // cell deps
    tx.addCellDeps([
      {
        outPoint: SPHINCSPLUS_LOCK.outPoint,
        depType: SPHINCSPLUS_LOCK.depType as DepType,
      },
      {
        outPoint: NERVOS_DAO.outPoint,
        depType: NERVOS_DAO.depType as DepType,
      }
    ]);
    
    await tx.completeInputsAll(this);
    await tx.completeFeeChangeToOutput(this, 0, feeRate);
    if (signOffline)
      return (await this.signTransaction(tx));
    else
      return (await this.sendTransaction(tx));
  }

  /**
   * Nervos DAO withdraw request.
   * See https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0023-dao-deposit-withdraw/0023-dao-deposit-withdraw.md#withdraw-phase-1
   * Reusing some codes from NERVDAO project https://github.com/ckb-devrel/nervdao.
   *
   * @param to - The recipient's address.
   * @param depositCell - The Nervos DAO deposit cell to make a withdraw request from.
   * @param depositBlockNumber - The block number of the deposit cell.
   * @param depositCellBlockHash - The block hash of the deposit cell.
   * @param feeRate - The fee rate for the transaction in shannons per byte (default is 1500).
   * @param signOffline - To sign and export the transaction without sending it to the network.
   * @returns A Promise that resolves to a transaction hash when successful.
   * @throws Error if Light client is not ready / insufficient balance.
   */
  public async daoRequestWithdraw(
    to: string,
    depositCell: Cell,
    depositBlockNumber: bigint,
    depositCellBlockHash: Hex,
    feeRate: bigint = BigInt(1500),
    signOffline: boolean = false
  ): Promise<Hex | Transaction> {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    const desLock = (await Address.fromString(to, this.client)).script;

    if (depositCell.cellOutput.lock.occupiedSize != desLock.occupiedSize)
      throw new Error("Desitnation Lock Script is different in size");

    const tx = ccc.Transaction.from({
      headerDeps: [depositCellBlockHash],
      inputs: [{ previousOutput: depositCell.outPoint }],
      outputs: [{
        capacity: depositCell.cellOutput.capacity,
        lock: desLock,
        type: depositCell.cellOutput.type
      }],
      outputsData: [ccc.numLeToBytes(depositBlockNumber, 8)],
    });

    // cell deps
    tx.addCellDeps([
      {
        outPoint: SPHINCSPLUS_LOCK.outPoint,
        depType: SPHINCSPLUS_LOCK.depType as DepType,
      },
      {
        outPoint: NERVOS_DAO.outPoint,
        depType: NERVOS_DAO.depType as DepType,
      }
    ]);

    await tx.completeInputsByCapacity(this);
    await tx.completeFeeBy(this, feeRate);
    if (signOffline)
      return (await this.signTransaction(tx));
    else
      return (await this.sendTransaction(tx));
  }

  /**
   * Nervos DAO withdraw (withdraw phase2).
   * See https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0023-dao-deposit-withdraw/0023-dao-deposit-withdraw.md#withdraw-phase-2
   * Reusing some codes from NERVDAO project https://github.com/ckb-devrel/nervdao.
   *
   * @param to - The recipient's address.
   * @param withdrawingCell - The Nervos DAO withdrawing cell to be unlocked.
   * @param depositBlockHash - The block hash of the deposit cell.
   * @param withdrawingBlockHash - The block hash of the withdrawing cell.
   * @param feeRate - The fee rate for the transaction in shannons per byte (default is 1500).
   * @param signOffline - To sign and export the transaction without sending it to the network.
   * @returns A Promise that resolves to a transaction hash when successful.
   * @throws Error if Light client is not ready / insufficient balance, or if the parameter set's
   * signature is too large to share a witness with the Nervos DAO data and this account has no
   * ordinary (non-DAO) cell to carry it.
   */
  public async daoWithdraw(
    to: string,
    withdrawingCell: Cell,
    depositBlockHash: Hex,
    withdrawingBlockHash: Hex,
    feeRate: bigint = BigInt(1500),
    signOffline: boolean = false
  ): Promise<Hex | Transaction> {
    if (!this.hasClientStarted) throw new Error("Light client has not initialized");

    const [depositBlockHeader, withdrawBlockHeader] = await Promise.all([
      this.client.getHeader(depositBlockHash),
      this.client.getHeader(withdrawingBlockHash),
    ]);

    const toLock = (await Address.fromString(to, this.client)).script;
    const tx = ccc.Transaction.from({
      headerDeps: [withdrawingBlockHash, depositBlockHash],
      outputs: [{ lock: toLock }],
    });

    // The lock reads its signature from the witness of the first input it guards, and
    // the Nervos DAO script reads the header index from the witness at the withdrawing
    // input's own position. With the withdrawing cell first, both share one witness,
    // which the DAO script rejects when longer than DAO_MAX_WITNESS_SIZE: the case for
    // the 192f and 256f parameter sets. Those put an ordinary cell of this account first
    // instead, so the signature goes in its witness and the withdrawing cell's witness
    // holds only the header index. Smaller signatures keep the single-input layout,
    // which needs no ordinary cell.
    const variant = this.getSphincsPlusParamSet();
    // The deposit block is header_deps[1].
    const depositHeaderIndex = ccc.numLeToBytes(1, 8);
    // The size of that shared witness: a signature-sized lock field plus the header index.
    const sharedWitnessSize = ccc.WitnessArgs.from({
      lock: new Uint8Array(SPHINCS_WITNESS_LOCK_SIZE[variant]),
      inputType: depositHeaderIndex,
    }).toBytes().length;
    if (sharedWitnessSize > DAO_MAX_WITNESS_SIZE) {
      const ownAddress = await this.getRecommendedAddressObj();
      try {
        await tx.completeInputsAddOne(this);
      } catch (error) {
        // This is a white lie to user: top up, a step they already know. The actual reason
        // is explained above already.
        if (error instanceof Error && error.message.startsWith("Insufficient CKB")) {
          throw new Error(
            `Not enough available CKB to complete this claim. Send at least 73 CKB to ${ownAddress.toString()}, ` +
              `then try again. This CKB is not spent: it is returned to you in the claim.`
          );
        }
        throw error;
      }
      // When claiming to a different address, add an output that returns the CKB of the cell
      // added by completeInputsAddOne() above to this account. Otherwise completeFeeChangeToOutput()
      // would put that CKB into output 0, the claim sent to `to`.
      // When claiming to this account, output 0 (created by Transaction.from above) is already ours,
      // so completeFeeChangeToOutput() puts that CKB there too, along with the reward minus the fee.
      if (!toLock.eq(ownAddress.script)) {
        const ordinaryCell = await tx.inputs[0].getCell(this.client);
        tx.addOutput({ lock: ownAddress.script, capacity: ordinaryCell.cellOutput.capacity });
      }
    }

    const withdrawingInputIndex = tx.inputs.length;
    tx.addInput({
      previousOutput: withdrawingCell.outPoint,
      since: {
        relative: "absolute",
        metric: "epoch",
        value: ccc.epochToHex(getClaimEpoch(depositBlockHeader!, withdrawBlockHeader!)),
      },
    });
    tx.setWitnessArgsAt(withdrawingInputIndex, ccc.WitnessArgs.from({ inputType: depositHeaderIndex }));

    // cell deps
    tx.addCellDeps([
      {
        outPoint: SPHINCSPLUS_LOCK.outPoint,
        depType: SPHINCSPLUS_LOCK.depType as DepType,
      },
      {
        outPoint: NERVOS_DAO.outPoint,
        depType: NERVOS_DAO.depType as DepType,
      }
    ]);

    await tx.completeInputsByCapacity(this);
    // Output 0 (the claim) gets the deposit and reward, minus the fee, plus the ordinary
    // cell's CKB when claiming to this account.
    await tx.completeFeeChangeToOutput(this, 0, feeRate);
    if (signOffline)
      return (await this.signTransaction(tx));
    else
      return (await this.sendTransaction(tx));
  }
}
