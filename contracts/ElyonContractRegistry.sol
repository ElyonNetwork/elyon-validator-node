// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * ElyonContractRegistry — APOS contract-owner and token-issuer fee share (node version 10.5).
 *
 * Restores the v7 model that the v8 rebuild of June 2026 removed (owner request, 2026-11-30): the owner of a contract or
 * of a token who stakes ELN here and is approved by the admin earns a share of the priority fee of every transaction sent
 * to that contract. The consensus fee hook (APOSFeeDistributor) credits the share inside the same block and moves the
 * matching ELN to this contract, so every recorded fee is backed by balance. v7 defaults: contract 5 %, token 3 %. The
 * relaying RPC node keeps its own tier share in the APOS registry; the network treasury keeps the rest.
 *
 * Registration rules carried over from v7, including its 2026-05 audit fixes:
 *   - the applicant must be the target's `owner()` (Ownable); a target without `owner()` cannot be registered (C3);
 *   - a stake of at least the minimum is required, and the admin approves before any share is paid;
 *   - a per-entry fee can only be lowered below the default, never raised above it (I3).
 *
 * CONSENSUS-CRITICAL STORAGE LAYOUT. The fee hook reads and writes this contract's storage directly:
 *   slot 0 → mapping(address => Entry) entries; entry base = keccak256(abi.encode(target, 0))
 *   base + 0 status (2 = ACTIVE), base + 2 feeBps, base + 3 accumulatedFees.
 * Never reorder, insert before or repack these fields or `entries`. Add new state variables only at the end.
 */
interface IOwnableTarget {
    function owner() external view returns (address);
}

interface ITokenTarget {
    function totalSupply() external view returns (uint256);
}

contract ElyonContractRegistry {
    struct Entry {
        uint256 status;          // +0  0 NONE, 1 PENDING, 2 ACTIVE, 3 REJECTED, 4 SUSPENDED, 5 EXITED
        uint256 kind;            // +1  1 contract, 2 token
        uint256 feeBps;          // +2  share of the collected priority fee, in basis points
        uint256 accumulatedFees; // +3  credited by the consensus fee hook, paid out by withdrawFees()
        address owner;           // +4  who registered it and receives the fees
        uint256 stake;           // +5  ELN staked by the owner
        uint256 appliedAt;       // +6
        uint256 unlockAt;        // +7  stake can be withdrawn from this time after exit or rejection
    }

    // ── consensus-read state: keep first ─────────────────────────────────────
    mapping(address => Entry) public entries; // slot 0

    // ── administration ──────────────────────────────────────────────────────
    address public admin;                        // slot 1
    address public pendingAdmin;                 // slot 2
    uint256 public defaultContractFeeBps = 500;  // slot 3 (v7: 5 %)
    uint256 public defaultTokenFeeBps = 300;     // slot 4 (v7: 3 %)
    uint256 public minContractStake;             // slot 5
    uint256 public minTokenStake;                // slot 6
    bool public applicationsPaused;              // slot 7
    address[] public targets;                    // slot 8
    uint256 private _lock = 1;                   // slot 9

    uint256 public constant STATUS_NONE = 0;
    uint256 public constant STATUS_PENDING = 1;
    uint256 public constant STATUS_ACTIVE = 2;
    uint256 public constant STATUS_REJECTED = 3;
    uint256 public constant STATUS_SUSPENDED = 4;
    uint256 public constant STATUS_EXITED = 5;
    uint256 public constant KIND_CONTRACT = 1;
    uint256 public constant KIND_TOKEN = 2;
    /// The fee hook clamps every entry to this as well.
    uint256 public constant MAX_FEE_BPS = 2000;
    /// After exit, the stake stays locked this long (fees keep being withdrawable).
    uint256 public constant STAKE_LOCK = 7 days;

    event Applied(address indexed target, address indexed owner, uint256 kind, uint256 stake);
    event Approved(address indexed target, uint256 feeBps);
    event Rejected(address indexed target);
    event Suspended(address indexed target);
    event Exited(address indexed target, uint256 unlockAt);
    event EntryFeeSet(address indexed target, uint256 feeBps);
    event FeesWithdrawn(address indexed target, address indexed to, uint256 amount);
    event StakeWithdrawn(address indexed target, address indexed to, uint256 amount);
    event DefaultsSet(uint256 contractFeeBps, uint256 tokenFeeBps);
    event MinStakesSet(uint256 contractStake, uint256 tokenStake);
    event ApplicationsPaused(bool paused);
    event AdminTransferStarted(address indexed to);
    event AdminTransferred(address indexed from, address indexed to);

    modifier onlyAdmin() {
        require(msg.sender == admin, "REG: not admin");
        _;
    }

    modifier nonReentrant() {
        require(_lock == 1, "REG: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address admin_, uint256 minContractStake_, uint256 minTokenStake_) {
        require(admin_ != address(0), "REG: admin zero");
        admin = admin_;
        minContractStake = minContractStake_;
        minTokenStake = minTokenStake_;
        emit AdminTransferred(address(0), admin_);
        emit MinStakesSet(minContractStake_, minTokenStake_);
    }

    // ── applying ────────────────────────────────────────────────────────────

    /// Register a contract you own, staking at least `minContractStake` ELN. Earns nothing until the admin approves.
    function applyAsContractOwner(address target) external payable {
        _apply(target, KIND_CONTRACT, minContractStake);
    }

    /// Register an ERC-20 token you own, staking at least `minTokenStake` ELN. Earns nothing until the admin approves.
    function applyAsToken(address token) external payable {
        _apply(token, KIND_TOKEN, minTokenStake);
    }

    function _apply(address target, uint256 kind, uint256 minStake) private {
        require(!applicationsPaused, "REG: applications paused");
        require(target != address(0) && target.code.length > 0, "REG: target has no code");
        Entry storage e = entries[target];
        bool fresh = e.status == STATUS_NONE;
        require(fresh || ((e.status == STATUS_REJECTED || e.status == STATUS_EXITED) && e.stake == 0 && e.accumulatedFees == 0),
            "REG: already registered");
        require(msg.value >= minStake && msg.value > 0, "REG: stake below minimum");
        try IOwnableTarget(target).owner() returns (address o) {
            require(o == msg.sender, "REG: not the target owner");
        } catch {
            revert("REG: target not Ownable");
        }
        if (kind == KIND_TOKEN) {
            try ITokenTarget(target).totalSupply() returns (uint256) {} catch { revert("REG: not a token"); }
        }
        if (e.appliedAt == 0) targets.push(target);
        entries[target] = Entry({
            status: STATUS_PENDING, kind: kind, feeBps: 0, accumulatedFees: 0, owner: msg.sender,
            stake: msg.value, appliedAt: block.timestamp, unlockAt: 0
        });
        emit Applied(target, msg.sender, kind, msg.value);
    }

    // ── admin decisions ─────────────────────────────────────────────────────

    /// Approve a pending entry (or reinstate a suspended one). A new entry gets the current default fee for its kind.
    function approve(address target) external onlyAdmin {
        Entry storage e = entries[target];
        require(e.status == STATUS_PENDING || e.status == STATUS_SUSPENDED, "REG: not pending or suspended");
        if (e.status == STATUS_PENDING) e.feeBps = e.kind == KIND_TOKEN ? defaultTokenFeeBps : defaultContractFeeBps;
        e.status = STATUS_ACTIVE;
        emit Approved(target, e.feeBps);
    }

    /// Reject a pending entry; its stake can be withdrawn at once.
    function reject(address target) external onlyAdmin {
        Entry storage e = entries[target];
        require(e.status == STATUS_PENDING, "REG: not pending");
        e.status = STATUS_REJECTED;
        e.unlockAt = block.timestamp;
        emit Rejected(target);
    }

    /// Stop paying an active entry (it keeps the fees already earned).
    function suspend(address target) external onlyAdmin {
        Entry storage e = entries[target];
        require(e.status == STATUS_ACTIVE, "REG: not active");
        e.status = STATUS_SUSPENDED;
        emit Suspended(target);
    }

    /// Lower one entry's share (never above the default for its kind).
    function setEntryFee(address target, uint256 feeBps) external onlyAdmin {
        Entry storage e = entries[target];
        require(e.kind != 0, "REG: unknown target");
        uint256 cap = e.kind == KIND_TOKEN ? defaultTokenFeeBps : defaultContractFeeBps;
        require(feeBps <= cap, "REG: above the default");
        e.feeBps = feeBps;
        emit EntryFeeSet(target, feeBps);
    }

    /// Defaults for entries approved from now on.
    function setDefaults(uint256 contractFeeBps, uint256 tokenFeeBps) external onlyAdmin {
        require(contractFeeBps <= MAX_FEE_BPS && tokenFeeBps <= MAX_FEE_BPS, "REG: above maximum");
        defaultContractFeeBps = contractFeeBps;
        defaultTokenFeeBps = tokenFeeBps;
        emit DefaultsSet(contractFeeBps, tokenFeeBps);
    }

    function setMinStakes(uint256 contractStake, uint256 tokenStake) external onlyAdmin {
        minContractStake = contractStake;
        minTokenStake = tokenStake;
        emit MinStakesSet(contractStake, tokenStake);
    }

    function setApplicationsPaused(bool paused) external onlyAdmin {
        applicationsPaused = paused;
        emit ApplicationsPaused(paused);
    }

    function transferAdmin(address to) external onlyAdmin {
        pendingAdmin = to;
        emit AdminTransferStarted(to);
    }

    function acceptAdmin() external {
        require(msg.sender == pendingAdmin && pendingAdmin != address(0), "REG: not pending admin");
        emit AdminTransferred(admin, pendingAdmin);
        admin = pendingAdmin;
        pendingAdmin = address(0);
    }

    // ── owner actions ───────────────────────────────────────────────────────

    /// Pay out the fees this entry has earned so far.
    function withdrawFees(address target) external nonReentrant {
        Entry storage e = entries[target];
        require(msg.sender == e.owner, "REG: not the entry owner");
        uint256 amount = e.accumulatedFees;
        require(amount > 0, "REG: nothing to withdraw");
        e.accumulatedFees = 0;
        emit FeesWithdrawn(target, msg.sender, amount);
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        require(ok, "REG: transfer failed");
    }

    /// Leave the programme. A pending entry gets its stake back at once, a participating one after STAKE_LOCK.
    function exit(address target) external {
        Entry storage e = entries[target];
        require(msg.sender == e.owner, "REG: not the entry owner");
        require(e.status == STATUS_PENDING || e.status == STATUS_ACTIVE || e.status == STATUS_SUSPENDED, "REG: cannot exit");
        e.unlockAt = e.status == STATUS_PENDING ? block.timestamp : block.timestamp + STAKE_LOCK;
        e.status = STATUS_EXITED;
        emit Exited(target, e.unlockAt);
    }

    function withdrawStake(address target) external nonReentrant {
        Entry storage e = entries[target];
        require(msg.sender == e.owner, "REG: not the entry owner");
        require(e.status == STATUS_EXITED || e.status == STATUS_REJECTED, "REG: still registered");
        require(block.timestamp >= e.unlockAt, "REG: stake locked");
        uint256 amount = e.stake;
        require(amount > 0, "REG: no stake");
        e.stake = 0;
        emit StakeWithdrawn(target, msg.sender, amount);
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        require(ok, "REG: transfer failed");
    }

    // ── views ───────────────────────────────────────────────────────────────

    function targetCount() external view returns (uint256) {
        return targets.length;
    }

    function isActive(address target) external view returns (bool) {
        return entries[target].status == STATUS_ACTIVE;
    }
}
