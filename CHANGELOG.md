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
- The background no longer animates. The still glows remain.

### Security
- Updated dependencies to patch reported vulnerabilities:
  - In the wallet: react-router-dom 7.13.2 to 7.18.8.
  - Build and test tools: electron-builder 26.8.1 to 26.18.0, mocha 11.7.5 to
    12.0.3, webpack-dev-server 5.2.3 to 6.4.1, @babel/core 7.29.0 to 7.29.21,
    @electron/rebuild 4.0.3 to 4.2.1 and baseline-browser-mapping 2.10.13 to
    2.11.46.
  - Indirect build and test packages whose parents have no fixed release yet
    are forced to patched versions through `overrides`: domutils, css-what,
    css-select, minimatch, glob and semver.
  - Further indirect packages through `npm audit fix`.
- Updated webpack-cli 7.0.2 to 7.3.4 and @pmmmwh/react-refresh-webpack-plugin
  0.6.2 to 0.6.3, which the new webpack-dev-server requires, and
  html-webpack-plugin 5.6.6 to 5.6.8.

### Tests
- Added end-to-end tests on a local CKB dev chain for all 12 SPHINCS+ wallet
  types: transfers, and the full Nervos DAO cycle of deposit, withdrawal
  request and claim.
