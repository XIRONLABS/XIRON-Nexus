// SPDX-License-Identifier: MIT
// TEST ONLY. A minimal ERC-7540-style vault used to exercise the app's request → fulfil → claim flow.
// Not audited, not for production.
pragma solidity ^0.8.24;
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
contract MockFundVault is ERC20 {
    IERC20 public immutable assetToken; address public manager; uint256 public nav; // asset units per 1e18 shares
    mapping(address => uint256) public pendDep; mapping(address => uint256) public claimDep; mapping(address => uint256) public claimDepShares;
    mapping(address => uint256) public pendRed; mapping(address => uint256) public claimRed; mapping(address => uint256) public claimRedAssets;
    constructor(IERC20 a) ERC20("XIRON Digital Asset Fund", "xDAF") { assetToken = a; manager = msg.sender; nav = 1e18; }
    modifier onlyManager() { require(msg.sender == manager, "manager"); _; }
    function asset() external view returns (address) { return address(assetToken); }
    function share() external view returns (address) { return address(this); }
    function totalAssets() external view returns (uint256) { return totalSupply() * nav / 1e18; }
    function convertToAssets(uint256 s) external view returns (uint256) { return s * nav / 1e18; }
    function pendingDepositRequest(uint256, address c) external view returns (uint256) { return pendDep[c]; }
    function claimableDepositRequest(uint256, address c) external view returns (uint256) { return claimDep[c]; }
    function pendingRedeemRequest(uint256, address c) external view returns (uint256) { return pendRed[c]; }
    function claimableRedeemRequest(uint256, address c) external view returns (uint256) { return claimRed[c]; }
    function requestDeposit(uint256 assets, address controller, address owner) external returns (uint256) { require(msg.sender == owner && assets > 0, "owner"); require(assetToken.transferFrom(owner, address(this), assets), "pull"); pendDep[controller] += assets; return 0; }
    function deposit(uint256 assets, address receiver, address controller) external returns (uint256 s) { require(msg.sender == controller && assets == claimDep[controller] && assets > 0, "claim"); s = claimDepShares[controller]; claimDep[controller] = 0; claimDepShares[controller] = 0; _mint(receiver, s); }
    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) { require(msg.sender == owner && shares > 0, "owner"); _transfer(owner, address(this), shares); pendRed[controller] += shares; return 0; }
    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 a) { require(msg.sender == controller && shares == claimRed[controller] && shares > 0, "claim"); a = claimRedAssets[controller]; claimRed[controller] = 0; claimRedAssets[controller] = 0; require(assetToken.transfer(receiver, a), "pay"); }
    function setNav(uint256 n) external onlyManager { nav = n; }
    function fulfillDeposit(address c) external onlyManager { uint256 a = pendDep[c]; pendDep[c] = 0; claimDep[c] += a; claimDepShares[c] += a * 1e18 / nav; }
    function fulfillRedeem(address c) external onlyManager { uint256 s = pendRed[c]; pendRed[c] = 0; claimRed[c] += s; claimRedAssets[c] += s * nav / 1e18; _burn(address(this), s); }
}
