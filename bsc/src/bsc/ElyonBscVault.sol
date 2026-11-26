// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title ElyonBscVault — the BNB Smart Chain side of the ELN bridge between BSC and Elyon Chain
/// @notice Holds BEP-20 ELN (ElyonToken) for the bridge.
///         - BSC → Elyon Chain: `lock` takes the caller's ELN into this vault and records the Elyon Chain address; the bridge
///           then pays the same amount of native ELN to that address from ElyonBscBridge on Elyon Chain.
///         - Elyon Chain → BSC: ELN locked in ElyonBscBridge is paid here by the operator with `release`, once per Elyon
///           Chain lock, within a per-transfer and a daily limit.
///         Roles: the owner sets the operator, the guardian and the limits and is the only one who can resume after a pause;
///         the operator (the bridge worker) releases; the guardian can only pause, which the worker does when the two chains'
///         books do not add up. A pause stops new locks and releases.
///         This is a custodial bridge: releases are decided by the operator from what it observed on Elyon Chain.
/// @dev The vault has no withdraw function. ELN sent here with a plain transfer (instead of `lock`) is not bridged.
contract ElyonBscVault {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;

    address public owner;
    address public pendingOwner;
    address public operator;
    address public guardian;
    bool public paused;

    uint256 public minLock;
    uint256 public maxLock;
    uint256 public maxRelease;
    uint256 public dailyReleaseLimit;
    /// @notice UTC day (block.timestamp / 1 days) and the ELN released in it.
    uint256 public releaseDay;
    uint256 public releasedInDay;

    uint256 public lockNonce;
    uint256 public totalLocked;
    uint256 public totalReleased;

    /// @notice ELN released for an Elyon Chain lock (its transfer id); 0 = not released.
    mapping(bytes32 => uint256) public released;

    uint256 private entered;

    event Locked(uint256 indexed nonce, address indexed sender, address indexed elyonRecipient, uint256 amount);
    event Released(bytes32 indexed elyonTransfer, address indexed recipient, uint256 amount);
    event PausedBy(address indexed account);
    event Unpaused(address indexed account);
    event OperatorSet(address indexed operator);
    event GuardianSet(address indexed guardian);
    event LimitsSet(uint256 minLock, uint256 maxLock, uint256 maxRelease, uint256 dailyReleaseLimit);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    modifier onlyOwner() {
        require(msg.sender == owner, "VAULT: not owner");
        _;
    }

    modifier nonReentrant() {
        require(entered == 0, "VAULT: reentrancy");
        entered = 1;
        _;
        entered = 0;
    }

    constructor(
        IERC20 token_,
        address owner_,
        address operator_,
        address guardian_,
        uint256 minLock_,
        uint256 maxLock_,
        uint256 maxRelease_,
        uint256 dailyReleaseLimit_
    ) {
        require(address(token_) != address(0), "VAULT: zero token");
        require(owner_ != address(0) && operator_ != address(0) && guardian_ != address(0), "VAULT: zero address");
        token = token_;
        owner = owner_;
        operator = operator_;
        guardian = guardian_;
        emit OwnershipTransferred(address(0), owner_);
        emit OperatorSet(operator_);
        emit GuardianSet(guardian_);
        _setLimits(minLock_, maxLock_, maxRelease_, dailyReleaseLimit_);
    }

    /* ------------------------------------------------------------------ users */

    /// @notice Bridge `amount` ELN to `elyonRecipient` on Elyon Chain. Approve the vault first (or use `lockWithPermit`).
    function lock(uint256 amount, address elyonRecipient) external nonReentrant returns (uint256 nonce) {
        return _lock(msg.sender, amount, elyonRecipient);
    }

    /// @notice `lock` with an EIP-2612 signature instead of a separate approval. A permit that was already used
    ///         (for example submitted by someone else first) is ignored; the transfer then needs the allowance it created.
    function lockWithPermit(uint256 amount, address elyonRecipient, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
        returns (uint256 nonce)
    {
        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        return _lock(msg.sender, amount, elyonRecipient);
    }

    /// @notice ELN that releases can pay out.
    function available() public view returns (uint256) {
        return token.balanceOf(address(this));
    }

    /// @notice What can still be released today (UTC).
    function releasableToday() external view returns (uint256) {
        uint256 used = block.timestamp / 1 days == releaseDay ? releasedInDay : 0;
        return used >= dailyReleaseLimit ? 0 : dailyReleaseLimit - used;
    }

    /* ------------------------------------------------------------------ operator */

    /// @notice Pay `amount` ELN to `to` for the Elyon Chain lock `elyonTransfer`, once.
    function release(bytes32 elyonTransfer, address to, uint256 amount) external nonReentrant {
        require(msg.sender == operator, "VAULT: not operator");
        require(!paused, "VAULT: paused");
        require(elyonTransfer != bytes32(0), "VAULT: no transfer id");
        require(to != address(0) && to != address(this), "VAULT: bad recipient");
        require(amount > 0, "VAULT: bad amount");
        require(amount <= maxRelease, "VAULT: above maximum");
        require(released[elyonTransfer] == 0, "VAULT: already released");
        require(amount <= available(), "VAULT: not enough ELN");
        uint256 day = block.timestamp / 1 days;
        if (day != releaseDay) {
            releaseDay = day;
            releasedInDay = 0;
        }
        require(releasedInDay + amount <= dailyReleaseLimit, "VAULT: daily limit");
        releasedInDay += amount;
        released[elyonTransfer] = amount;
        totalReleased += amount;
        token.safeTransfer(to, amount);
        emit Released(elyonTransfer, to, amount);
    }

    /* ------------------------------------------------------------------ guardian and owner */

    function pause() external {
        require(msg.sender == guardian || msg.sender == owner, "VAULT: not guardian");
        paused = true;
        emit PausedBy(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setOperator(address operator_) external onlyOwner {
        require(operator_ != address(0), "VAULT: zero address");
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setGuardian(address guardian_) external onlyOwner {
        require(guardian_ != address(0), "VAULT: zero address");
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setLimits(uint256 minLock_, uint256 maxLock_, uint256 maxRelease_, uint256 dailyReleaseLimit_) external onlyOwner {
        _setLimits(minLock_, maxLock_, maxRelease_, dailyReleaseLimit_);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner && msg.sender != address(0), "VAULT: not pending owner");
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /* ------------------------------------------------------------------ internal */

    function _lock(address from, uint256 amount, address elyonRecipient) private returns (uint256 nonce) {
        require(!paused, "VAULT: paused");
        require(elyonRecipient != address(0), "VAULT: no recipient");
        require(amount >= minLock, "VAULT: below minimum");
        require(amount <= maxLock, "VAULT: above maximum");
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        require(token.balanceOf(address(this)) - before == amount, "VAULT: amount not received");
        nonce = ++lockNonce;
        totalLocked += amount;
        emit Locked(nonce, from, elyonRecipient, amount);
    }

    function _setLimits(uint256 minLock_, uint256 maxLock_, uint256 maxRelease_, uint256 dailyReleaseLimit_) private {
        require(minLock_ > 0 && minLock_ <= maxLock_, "VAULT: bad limits");
        require(maxRelease_ > 0 && maxRelease_ <= dailyReleaseLimit_, "VAULT: bad limits");
        minLock = minLock_;
        maxLock = maxLock_;
        maxRelease = maxRelease_;
        dailyReleaseLimit = dailyReleaseLimit_;
        emit LimitsSet(minLock_, maxLock_, maxRelease_, dailyReleaseLimit_);
    }
}
