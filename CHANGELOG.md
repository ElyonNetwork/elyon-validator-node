# Changelog of the node

The running version of a node is at `http://127.0.0.1:3000/api/wizard/version`. How to update: [docs/NODE-SETUP.md](docs/NODE-SETUP.md#operations).

## 10.6 (8 December 2026)

Recommended for everybody. No consensus change: the client is the one of 10.5.

* Security fixes in the dashboard, the JSON-RPC proxy and the explorer. [SECURITY.md](SECURITY.md) lists them.
* The testnet can be joined from outside: its bootstrap address was wrong and its P2P port was closed.
* The delegator pages sign in the browser wallet only. Delegation messages need a signature of the wallet.
* JSON-RPC: up to 100 calls in a batch, and a budget of node time per caller (`RPC_NODE_MS_PER_MIN`, 30,000 by default). Ceilings for
  simulated calls: `RPC_GAS_CAP` (50,000,000) and `RPC_CALL_CORES` (half of the processors, at most 12).
* Behind a reverse proxy, limits use the address the proxy passes on (`X-Real-IP` or the last entry of `X-Forwarded-For`). Headers
  from callers that reach the port directly are ignored.
* `setup-node.sh`: `--rpc-port` and `--panel-port`, so that two nodes fit on one machine.
* Node.js 24. The image build no longer hangs on machines with many cores.

## 10.5 (30 November 2026)

**Required on mainnet from block 6,623,000.**

* The owner of a registered contract or token earns a share of the priority fee
  ([docs/FEES-AND-REWARDS.md](docs/FEES-AND-REWARDS.md#how-a-contract-owner-earns)).

## 10.4 (22 November 2026)

**Required on the testnet from block 5,057,371.**

* Validators listed in the staking contract with less than the floor of the chainspec are left out of the set.
* A second copy of the client is never started while one is running.

## 10.3 and earlier (November 2026)

* Stricter block rules from the hardening block and the fixes of the November review
  ([docs/CONSENSUS.md](docs/CONSENSUS.md), [SECURITY.md](SECURITY.md)).
