// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ElyonBscBridge — the Elyon Chain side of the ELN bridge between Elyon Chain and BNB Smart Chain
/// @notice ELN exists once: 1,000,000,000 native ELN on Elyon Chain. Its BEP-20 form on BNB Smart Chain (ElyonToken) has the
///         same fixed supply, held as a reserve by ElyonBscVault and the treasury; BEP-20 ELN outside that reserve is always
///         backed by native ELN held here:
///         - Elyon Chain → BSC: `lock` keeps the ELN sent here and records the BSC address; the bridge then pays the same
///           amount of BEP-20 ELN from ElyonBscVault to that address.
///         - BSC → Elyon Chain: ELN locked in ElyonBscVault is paid here by the operator with `release`, once per BSC lock,
///           within a per-transfer and a daily limit.
///         Roles: the owner sets the operator, the guardian and the limits and is the only one who can resume after a pause;
///         the operator (the bridge worker) releases; the guardian can only pause, which the worker does when the two chains'
///         books do not add up. A pause stops new locks and releases, never `claim`.
///         This is a custodial bridge: releases are decided by the operator from what it observed on BNB Smart Chain.
/// @dev Native ELN sent without `lock` or `fund` is refused (no receive function).
contract ElyonBscBridge {
    /// @notice Gas given to a recipient when a release pays it; a recipient that needs more (or refuses ELN) gets `owed`.
    uint256 public constant RELEASE_GAS = 60_000;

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
    uint256 public totalFunded;
    uint256 public totalOwed;

    /// @notice ELN released for a BSC lock (its transfer id); 0 = not released.
    mapping(bytes32 => uint256) public released;
    /// @notice Releases a recipient could not take in the release transaction; it collects them with `claim`.
    mapping(address => uint256) public owed;

    uint256 private entered;

    event Locked(uint256 indexed nonce, address indexed sender, address indexed bscRecipient, uint256 amount);
    event Released(bytes32 indexed bscTransfer, address indexed recipient, uint256 amount, bool delivered);
    event Claimed(address indexed account, address indexed to, uint256 amount);
    event Funded(address indexed from, uint256 amount);
    event PausedBy(address indexed account);
    event Unpaused(address indexed account);
    event OperatorSet(address indexed operator);
    event GuardianSet(address indexed guardian);
    event LimitsSet(uint256 minLock, uint256 maxLock, uint256 maxRelease, uint256 dailyReleaseLimit);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    modifier onlyOwner() {
        require(msg.sender == owner, "BRIDGE: not owner");
        _;
    }

    modifier nonReentrant() {
        require(entered == 0, "BRIDGE: reentrancy");
        entered = 1;
        _;
        entered = 0;
    }

    constructor(
        address owner_,
        address operator_,
        address guardian_,
        uint256 minLock_,
        uint256 maxLock_,
        uint256 maxRelease_,
        uint256 dailyReleaseLimit_
    ) {
        require(owner_ != address(0) && operator_ != address(0) && guardian_ != address(0), "BRIDGE: zero address");
        owner = owner_;
        operator = operator_;
        guardian = guardian_;
        emit OwnershipTransferred(address(0), owner_);
        emit OperatorSet(operator_);
        emit GuardianSet(guardian_);
        _setLimits(minLock_, maxLock_, maxRelease_, dailyReleaseLimit_);
    }

    /* ------------------------------------------------------------------ users */

    /// @notice Bridge `msg.value` ELN to `bscRecipient` on BNB Smart Chain.
    function lock(address bscRecipient) external payable nonReentrant returns (uint256 nonce) {
        require(!paused, "BRIDGE: paused");
        require(bscRecipient != address(0), "BRIDGE: no recipient");
        require(msg.value >= minLock, "BRIDGE: below minimum");
        require(msg.value <= maxLock, "BRIDGE: above maximum");
        nonce = ++lockNonce;
        totalLocked += msg.value;
        emit Locked(nonce, msg.sender, bscRecipient, msg.value);
    }

    /// @notice Collect releases that could not be paid to the caller when they were made.
    function claim(address payable to) external nonReentrant {
        uint256 amount = owed[msg.sender];
        require(amount > 0, "BRIDGE: nothing owed");
        require(to != address(0), "BRIDGE: zero address");
        owed[msg.sender] = 0;
        totalOwed -= amount;
        (bool ok, ) = to.call{value: amount}("");
        require(ok, "BRIDGE: claim transfer failed");
        emit Claimed(msg.sender, to, amount);
    }

    /// @notice Add native ELN that backs BEP-20 ELN placed on BSC outside the bridge (for example by the treasury).
    function fund() external payable {
        require(msg.value > 0, "BRIDGE: nothing sent");
        totalFunded += msg.value;
        emit Funded(msg.sender, msg.value);
    }

    /// @notice ELN that releases can pay out (everything held except what recipients have still to claim).
    function available() public view returns (uint256) {
        return address(this).balance - totalOwed;
    }

    /// @notice What can still be released today (UTC).
    function releasableToday() external view returns (uint256) {
        uint256 used = block.timestamp / 1 days == releaseDay ? releasedInDay : 0;
        return used >= dailyReleaseLimit ? 0 : dailyReleaseLimit - used;
    }

    /* ------------------------------------------------------------------ operator */

    /// @notice Pay `amount` ELN to `to` for the BSC lock `bscTransfer`, once.
    function release(bytes32 bscTransfer, address payable to, uint256 amount) external nonReentrant {
        require(msg.sender == operator, "BRIDGE: not operator");
        require(!paused, "BRIDGE: paused");
        require(bscTransfer != bytes32(0), "BRIDGE: no transfer id");
        require(to != address(0) && to != address(this), "BRIDGE: bad recipient");
        require(amount > 0, "BRIDGE: bad amount");
        require(amount <= maxRelease, "BRIDGE: above maximum");
        require(released[bscTransfer] == 0, "BRIDGE: already released");
        require(amount <= available(), "BRIDGE: not enough ELN");
        uint256 day = block.timestamp / 1 days;
        if (day != releaseDay) {
            releaseDay = day;
            releasedInDay = 0;
        }
        require(releasedInDay + amount <= dailyReleaseLimit, "BRIDGE: daily limit");
        releasedInDay += amount;
        released[bscTransfer] = amount;
        totalReleased += amount;
        (bool ok, ) = to.call{value: amount, gas: RELEASE_GAS}("");
        if (!ok) {
            owed[to] += amount;
            totalOwed += amount;
        }
        emit Released(bscTransfer, to, amount, ok);
    }

    /* ------------------------------------------------------------------ guardian and owner */

    function pause() external {
        require(msg.sender == guardian || msg.sender == owner, "BRIDGE: not guardian");
        paused = true;
        emit PausedBy(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setOperator(address operator_) external onlyOwner {
        require(operator_ != address(0), "BRIDGE: zero address");
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setGuardian(address guardian_) external onlyOwner {
        require(guardian_ != address(0), "BRIDGE: zero address");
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
        require(msg.sender == pendingOwner && msg.sender != address(0), "BRIDGE: not pending owner");
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function _setLimits(uint256 minLock_, uint256 maxLock_, uint256 maxRelease_, uint256 dailyReleaseLimit_) private {
        require(minLock_ > 0 && minLock_ <= maxLock_, "BRIDGE: bad limits");
        require(maxRelease_ > 0 && maxRelease_ <= dailyReleaseLimit_, "BRIDGE: bad limits");
        minLock = minLock_;
        maxLock = maxLock_;
        maxRelease = maxRelease_;
        dailyReleaseLimit = dailyReleaseLimit_;
        emit LimitsSet(minLock_, maxLock_, maxRelease_, dailyReleaseLimit_);
    }
}
