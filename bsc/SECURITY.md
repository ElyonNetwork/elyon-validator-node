# Security policy

## Reporting a vulnerability

Please report security issues privately to **support@elyondex.com** with the subject "SECURITY: elyon-bsc". Include the
affected contract and network, the steps to reproduce, and the impact you expect. Do not open a public issue for a
vulnerability.

We acknowledge reports within 72 hours. While a report is investigated, the bridge can be paused by its guardian.

## Scope

- `src/bsc/ElyonToken.sol`: ELN on BNB Smart Chain (fixed supply, no admin functions)
- `src/bsc/ElyonBscVault.sol`: bridge vault on BNB Smart Chain
- `src/elyon/ElyonBscBridge.sol`: bridge contract on Elyon Chain

Deployed addresses are in `deployments/mainnet.json`.

## Trust model

The bridge is custodial. The operator key pays releases after it observes a final lock on the other chain. Several controls
bound what a compromised key could do: each lock id is paid once, there are per-transfer and daily limits, the guardian can
pause, and the worker halts automatically when BEP-20 ELN outside the reserve exceeds the native ELN locked on Elyon Chain.
