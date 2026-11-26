# Elyon (ELN) on BNB Smart Chain

The BEP-20 form of ELN and the official Elyon bridge, built on **BNB Smart Chain (BSC)** and compatible with other EVM networks.
ELN moves 1:1 between BNB Smart Chain and Elyon Chain (EVM, chain ID 55452773) through a vault on BSC and a bridge contract on Elyon Chain.

- Bridge app: https://bridge.elyon.network/bsc
- Website: https://elyon.network · DEX: https://dex.elyon.network

## Technology Stack

- **Blockchain**: BNB Smart Chain + EVM-compatible chains (Elyon Chain)  
- **Smart Contracts**: Solidity ^0.8.24 (solc 0.8.24, optimizer 200 runs; EVM `cancun` on BSC, `istanbul` on Elyon Chain)  
- **Frontend**: Next.js + wagmi v2 / viem (bridge app at bridge.elyon.network/bsc)  
- **Development**: Foundry, OpenZeppelin Contracts 5.7.0  

## Supported Networks

- **BNB Smart Chain Mainnet** (Chain ID: 56): ELN token and bridge vault  
- **BNB Smart Chain Testnet** (Chain ID: 97): configured for testing in `foundry.toml` (no permanent deployment)  
- **Elyon Chain Mainnet** (Chain ID: 55452773): the other side of the bridge  

## Contract Addresses

| Network  | Core Contract | Token Contract | (Optional: Vault / Router / Governance) |
|----------|---------------|----------------|-----------------------------------------|
| BNB Mainnet | ElyonBscVault [`0x1d4948908B3e5331738FC86d0BeDF22cf51cCCf1`](https://bscscan.com/address/0x1d4948908B3e5331738FC86d0BeDF22cf51cCCf1) | ElyonToken (ELN) [`0x3636B57e673f338441d17dF6d6bd9f6BDFC8eABC`](https://bscscan.com/token/0x3636B57e673f338441d17dF6d6bd9f6BDFC8eABC) | Vault: ElyonBscVault (same as core) |
| BNB Testnet | not deployed | not deployed | not deployed |
| Elyon Chain | ElyonBscBridge [`0x3636B57e673f338441d17dF6d6bd9f6BDFC8eABC`](https://explorer.elyon.network/address/0x3636B57e673f338441d17dF6d6bd9f6BDFC8eABC) | ELN is the native coin | — |

The BSC token and the Elyon Chain bridge share an address only because both were the deployer's first transaction on their
chain. They are different contracts on different chains. Deployment details (transactions, blocks, runtime code hashes) are
in [`deployments/mainnet.json`](deployments/mainnet.json), and BNB Chain settings are in [`bnbconfig.json`](../bnbconfig.json).

## Features

- **Fixed-supply BEP-20 ELN**: 1,000,000,000 ELN minted once, with no owner and no mint, freeze, blacklist, pause or transfer tax. Supports EIP-2612 `permit`.  
- **1:1 bridge between BNB Smart Chain and Elyon Chain**, with no bridge fee (network gas only).  
- **Replay-proof releases**: every lock is paid at most once; the contracts store a release id per lock and refuse a second payment.  
- **Security controls**: per-transfer and daily limits, a guardian pause, two-step ownership, and an automatic halt when the backing does not add up.  
- **Gas-efficient on BNB Smart Chain**: a lock or a release costs a fraction of a cent at BSC gas prices.  

## How the bridge works

| Direction | User action | Bridge action |
|---|---|---|
| Elyon Chain → BSC | `ElyonBscBridge.lock(bscRecipient)` with native ELN | operator calls `ElyonBscVault.release(id, recipient, amount)` and pays BEP-20 ELN |
| BSC → Elyon Chain | `approve` + `ElyonBscVault.lock(amount, elyonRecipient)` (or `lockWithPermit`) | operator calls `ElyonBscBridge.release(id, recipient, amount)` and pays native ELN |

- The release id is `keccak256(abi.encodePacked("eln-bridge-lock", sourceChainId, sourceContract, lockNonce))`. It is unique per lock, and the paying contract accepts it once.
- The worker pays only after the lock is final: BSC's finalized block, or 30 blocks on Elyon Chain. Before paying, it reads the lock again from the source chain.

## Supply and backing

ELN exists once: there are 1,000,000,000 native ELN on Elyon Chain. The BEP-20 token has the same fixed supply, held as a reserve by
the treasury holder and the vault. BEP-20 ELN outside that reserve must always be backed 1:1 by native ELN held in
`ElyonBscBridge` on Elyon Chain:

```
totalSupply(BSC) − balance(vault) − balance(treasury) ≤ ElyonBscBridge.available()
```

The bridge worker checks this every minute. If the check fails for 45 seconds, the worker stops both directions, pauses both
contracts and alerts the operators. Only the owner can resume.

## Roles

| Role | Can |
|---|---|
| owner | set operator, guardian and limits; unpause; two-step ownership transfer |
| operator | `release`, once per lock id and within the limits |
| guardian | `pause` only |

Initial limits on both chains: 10 – 1,000,000 ELN per lock, at most 1,000,000 ELN per release and 2,000,000 ELN per UTC day.
This is a custodial bridge: the operator decides releases from what it observed on the other chain. The limits and the
backing check bound what a compromised operator key could do.

## Build and test

Run these from this folder (`cd bsc`).

```bash
forge build && forge test                                   # BNB Smart Chain contracts (src/bsc)
FOUNDRY_PROFILE=elyon forge build && FOUNDRY_PROFILE=elyon forge test   # Elyon Chain bridge (src/elyon)
```

Dependencies are vendored in `lib/` (OpenZeppelin Contracts 5.7.0 from npm, forge-std 1.9.4) with the exact file layout used for
the mainnet build. A fresh `forge build` therefore reproduces the deployed bytecode bit for bit.

Deploy on BSC testnet (example): `PRIVATE_KEY=… HOLDER=… OWNER=… OPERATOR=… forge script script/DeployBsc.s.sol --rpc-url bsc_testnet --broadcast`.

## Verify the deployment

- **Sourcify (exact match)**: [ElyonToken](https://repo.sourcify.dev/56/0x3636B57e673f338441d17dF6d6bd9f6BDFC8eABC) · [ElyonBscVault](https://repo.sourcify.dev/56/0x1d4948908B3e5331738FC86d0BeDF22cf51cCCf1)
- **BscScan**: use "Solidity (Standard-Json-Input)" with the files in [`verification/`](verification): `*.standard-input.json`, compiler `v0.8.24+commit.e11b9ed9`, and the ABI-encoded constructor arguments in `*.constructor-args.txt`. Or run `forge verify-contract --chain bsc …` with an Etherscan API key.
- **Bytecode**: compare `keccak256(eth_getCode(address))` with the runtime code hashes in `deployments/mainnet.json`.

## Security

See [SECURITY.md](SECURITY.md). Never send ELN to the token or bridge contracts with a plain transfer; use the bridge app.

## Links

- Bridge: https://bridge.elyon.network/bsc
- Elyon Chain explorer: https://explorer.elyon.network
- Elyon Chain node and client: the root of this repository ([../](../))
- X: https://x.com/elyon_chain · Telegram: https://t.me/ELNchain

## License

MIT. See [LICENSE](LICENSE). OpenZeppelin Contracts (MIT) and forge-std (MIT/Apache-2.0) keep their own licenses in `lib/`.
