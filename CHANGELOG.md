# Changelog

Notable changes to Quantum Purse, newest release first.

## 0.3.6

### Fixed
- Nervos DAO withdrawals can now be claimed by wallets using the SHA2_192f,
  SHAKE_192f, SHA2_256f and SHAKE_256f types. Their signatures are larger than
  the 32,768 bytes the DAO script accepts alongside its own data, so these
  claims were rejected. The wallet now carries the signature on a second,
  ordinary cell of the same account.
  - These four wallet types need at least 73 CKB of available balance to claim.
    That CKB is not spent: it is returned to the account in the same transaction.
  - The other eight wallet types build the same transaction as before.

### Changed
- Testnet only: the quantum-resistant lock now uses the `data2` hash type,
  matching the upstream testnet deployment. This changes every testnet address,
  so testnet CKB held at the old addresses no longer shows in the wallet.
  Mainnet addresses are unchanged.
- The background no longer animates, so the wallet uses no graphics power while
  idle. The still glows remain.

### Security
- Updated dependencies to patch reported vulnerabilities: react-router-dom
  7.13.2 to 7.18.8, electron-builder 26.8.1 to 26.18.0, mocha 11.7.5 to 12.0.3,
  websocket-driver pinned to 0.8.3, and further transitive packages through
  `npm audit fix`.

### Tests
- Added end-to-end tests on a local CKB dev chain for all 12 SPHINCS+ wallet
  types: transfers, and the full Nervos DAO cycle of deposit, withdrawal
  request and claim.
