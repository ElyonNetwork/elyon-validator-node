// SPDX-License-Identifier: LGPL-3.0-only
//
// v10.5: the contract-owner / token-issuer share of the APOS fee hook (ElyonContractRegistry).

#nullable enable

using System;
using FluentAssertions;
using Nethermind.Core;
using Nethermind.Core.Crypto;
using Nethermind.Core.Specs;
using Nethermind.Crypto;
using Nethermind.Db;
using Nethermind.Int256;
using Nethermind.Logging;
using Nethermind.Specs.Forks;
using Nethermind.State;
using Nethermind.Trie.Pruning;
using NUnit.Framework;

namespace Nethermind.Consensus.PoS.Test;

[TestFixture]
public class APOSContractShareTests
{
    private const ulong ChainId = 55452773;
    private const long Hardening = 100;
    private const long ShareBlock = 1_000;

    private static readonly IReleaseSpec Spec = London.Instance;
    private static readonly Address Pointer = new("0xaac39663a4aff8f6e20f1bd2c186a941ac9effb1");
    private static readonly Address AposRegistry = new("0x669f32c7590057398753ae21f15b3dab1e80d4cd");
    private static readonly Address ContractRegistry = new("0x00000000000000000000000000000000c0ffee01");
    private static readonly Address Producer = new("0x00000000000000000000000000000000000b10c0");
    private static readonly Address Dex = new("0x00000000000000000000000000000000000de0de");
    private static readonly Address Token = new("0x0000000000000000000000000000000000007070");
    private static readonly Address Stranger = new("0x0000000000000000000000000000000000005555");
    private static readonly PrivateKey RelayerKey = new("0x4646464646464646464646464646464646464646464646464646464646464646");

    private static readonly UInt256 BaseFee = 7;
    private static readonly UInt256 Tip = 1_000_000_000; // 1 gwei premium per gas
    private const long GasUsed = 100_000;
    private static readonly UInt256 Collected = Tip * (UInt256)GasUsed; // 1e14 wei per tx

    private static UInt256 Slot(Address key, int mappingSlot)
    {
        byte[] buf = new byte[64];
        key.Bytes.CopyTo(buf.AsSpan(12, 20));
        new UInt256((ulong)mappingSlot).ToBigEndian(buf.AsSpan(32));
        return new UInt256(Keccak.Compute(buf).Bytes, isBigEndian: true);
    }

    private static UInt256 Entry(Address target) => Slot(target, 0);
    private static UInt256 Validator(Address v) => Slot(v, 6);

    private static void SetWord(IWorldState ws, Address contract, UInt256 slot, UInt256 value)
    {
        byte[] buf = new byte[32];
        value.ToBigEndian(buf);
        int i = 0;
        while (i < 31 && buf[i] == 0) i++;
        ws.Set(new StorageCell(contract, slot), buf[i..]);
    }

    private static UInt256 Word(IWorldState ws, Address contract, UInt256 slot)
    {
        ReadOnlySpan<byte> data = ws.Get(new StorageCell(contract, slot));
        return data.IsEmpty ? UInt256.Zero : new UInt256(data, isBigEndian: true);
    }

    private static void Deploy(IWorldState ws, Address address)
    {
        byte[] code = [0x60, 0x00, 0x60, 0x00, 0xf3, (byte)(address.Bytes[19])]; // any non-empty code
        ws.CreateAccount(address, UInt256.Zero);
        ws.InsertCode(address, ValueKeccak.Compute(code), code, Spec);
    }

    /// <summary>The live mainnet shape: pointer → APOS registry, a producer holding the tips it collected.</summary>
    private static WorldState NewChain(bool contractRegistryDeployed = true)
    {
        TrieStore trieStore = new(new MemDb(), LimboLogs.Instance);
        WorldState ws = new(trieStore, new MemDb(), LimboLogs.Instance);
        Deploy(ws, Pointer);
        ws.Set(new StorageCell(Pointer, 1), (byte[])AposRegistry.Bytes.Clone());
        Deploy(ws, AposRegistry);
        if (contractRegistryDeployed) Deploy(ws, ContractRegistry);
        Deploy(ws, Dex);
        Deploy(ws, Token);
        ws.CreateAccount(Producer, Collected * 100);
        ws.Commit(Spec);
        ws.CommitTree(0);
        return ws;
    }

    private static void Activate(IWorldState ws, Address target, UInt256 feeBps, UInt256? status = null)
    {
        UInt256 b = Entry(target);
        SetWord(ws, ContractRegistry, b, status ?? 2);
        SetWord(ws, ContractRegistry, b + 2, feeBps);
    }

    private static void ActivateRelayer(IWorldState ws, Address relayer, UInt256 gasShareBps)
    {
        UInt256 b = Validator(relayer);
        SetWord(ws, AposRegistry, b + 2, 2);
        SetWord(ws, AposRegistry, b + 8, gasShareBps);
    }

    private static Transaction Tx(Address? to, int nonce)
    {
        Transaction tx = new()
        {
            Type = TxType.EIP1559,
            To = to,
            Nonce = (UInt256)nonce,
            GasLimit = GasUsed,
            GasPrice = Tip, // max priority fee per gas
            DecodedMaxFeePerGas = Tip + BaseFee + 100,
            Value = UInt256.Zero,
            ChainId = ChainId,
        };
        tx.Hash = Keccak.Compute(new[] { (byte)nonce, (byte)(to?.Bytes[19] ?? 0xff) });
        return tx;
    }

    private static Block NewBlock(long number, Transaction[] txs, byte[]? attestations = null, Address? beneficiary = null)
    {
        byte[] extra = new byte[32 + (attestations?.Length ?? 0) + 65];
        attestations?.CopyTo(extra, 32);
        BlockHeader header = new(Keccak.Zero, Keccak.OfAnEmptySequenceRlp, beneficiary ?? Producer, 2, number, 30_000_000, 1_000, extra)
        {
            BaseFeePerGas = BaseFee,
        };
        return new Block(header, txs, Array.Empty<BlockHeader>());
    }

    private static TxReceipt[] Receipts(Transaction[] txs)
    {
        TxReceipt[] r = new TxReceipt[txs.Length];
        for (int i = 0; i < txs.Length; i++) r[i] = new TxReceipt { TxHash = txs[i].Hash, GasUsed = GasUsed };
        return r;
    }

    private static byte[] Attest(EthereumEcdsa ecdsa, params Transaction[] txs)
    {
        Address relayer = RelayerKey.Address;
        RelayerAttestation[] atts = new RelayerAttestation[txs.Length];
        for (int i = 0; i < txs.Length; i++)
        {
            byte[] digest = RelayerAttestationCodec.ComputeSigningDigest(ChainId, txs[i].Hash!, relayer);
            Signature sig = ecdsa.Sign(RelayerKey, new Hash256(digest));
            byte[] rsv = new byte[65];
            sig.Bytes.CopyTo(rsv);
            rsv[64] = (byte)sig.V;
            atts[i] = new RelayerAttestation(txs[i].Hash!, relayer, rsv);
        }
        return RelayerAttestationCodec.EncodePrefix(atts);
    }

    private static APOSFeeDistributor Distributor(bool share = true, Address? registry = null, long from = ShareBlock)
    {
        APOSFeeDistributor d = new(Pointer, 1, ChainId, new EthereumEcdsa(ChainId), LimboLogs.Instance, Hardening);
        if (share) d.ConfigureContractShare(registry ?? ContractRegistry, from);
        return d;
    }

    private static Hash256 Run(WorldState ws, APOSFeeDistributor d, Block block)
    {
        d.Apply(block, Receipts(block.Transactions), ws, Spec);
        ws.Commit(Spec);
        ws.CommitTree(block.Number);
        return ws.StateRoot;
    }

    private static UInt256 Bps(UInt256 amount, ulong bps) => amount * bps / 10_000;

    [Test]
    public void An_active_contract_earns_the_v7_five_percent_and_the_eln_moves_with_it()
    {
        WorldState ws = NewChain();
        Activate(ws, Dex, 500);
        Transaction[] txs = [Tx(Dex, 0)];
        Run(ws, Distributor(), NewBlock(ShareBlock, txs));

        UInt256 share = Bps(Collected, 500);
        Word(ws, ContractRegistry, Entry(Dex) + 3).Should().Be(share);
        ws.GetBalance(ContractRegistry).Should().Be(share);
        ws.GetBalance(AposRegistry).Should().Be(Collected - share);
        Word(ws, AposRegistry, 17).Should().Be(Collected - share);
        ws.GetBalance(Producer).Should().Be(Collected * 99);
    }

    [Test]
    public void An_active_token_earns_its_entry_rate()
    {
        WorldState ws = NewChain();
        Activate(ws, Token, 300);
        Run(ws, Distributor(), NewBlock(ShareBlock + 5, [Tx(Token, 0), Tx(Token, 1)]));

        UInt256 share = Bps(Collected, 300) * 2;
        Word(ws, ContractRegistry, Entry(Token) + 3).Should().Be(share);
        ws.GetBalance(ContractRegistry).Should().Be(share);
        Word(ws, AposRegistry, 17).Should().Be(Collected * 2 - share);
    }

    [Test]
    public void The_relayer_keeps_its_tier_share_and_the_contract_share_comes_out_of_the_treasury()
    {
        WorldState ws = NewChain();
        EthereumEcdsa ecdsa = new(ChainId);
        ActivateRelayer(ws, RelayerKey.Address, 1_000);
        Activate(ws, Dex, 500);
        Transaction[] txs = [Tx(Dex, 0), Tx(Stranger, 1)];
        Run(ws, Distributor(), NewBlock(ShareBlock, txs, Attest(ecdsa, txs)));

        UInt256 relayer = Bps(Collected, 1_000) * 2;
        UInt256 contract = Bps(Collected, 500);
        Word(ws, AposRegistry, Validator(RelayerKey.Address) + 10).Should().Be(relayer);
        Word(ws, ContractRegistry, Entry(Dex) + 3).Should().Be(contract);
        Word(ws, AposRegistry, 17).Should().Be(Collected * 2 - relayer - contract);
        ws.GetBalance(AposRegistry).Should().Be(Collected * 2 - contract);
        ws.GetBalance(ContractRegistry).Should().Be(contract);
    }

    [Test]
    public void Nothing_changes_before_the_fork_block()
    {
        WorldState withShare = NewChain();
        WorldState without = NewChain();
        Activate(withShare, Dex, 500);
        Activate(without, Dex, 500);
        Block block = NewBlock(ShareBlock - 1, [Tx(Dex, 0), Tx(Token, 1)]);

        Run(withShare, Distributor(), block).Should().Be(Run(without, Distributor(share: false), block));
        withShare.GetBalance(ContractRegistry).Should().Be(UInt256.Zero);
        Word(withShare, AposRegistry, 17).Should().Be(Collected * 2);
    }

    [Test]
    public void Nothing_changes_until_the_admin_approves_an_entry()
    {
        // The rollout order relies on this: every node runs the new code before the first approval.
        foreach (UInt256 status in new UInt256[] { 0, 1, 3, 4, 5 })
        {
            WorldState withShare = NewChain();
            WorldState without = NewChain();
            Activate(withShare, Dex, 500, status);
            Activate(without, Dex, 500, status);
            EthereumEcdsa ecdsa = new(ChainId);
            ActivateRelayer(withShare, RelayerKey.Address, 1_000);
            ActivateRelayer(without, RelayerKey.Address, 1_000);
            Transaction[] txs = [Tx(Dex, 0), Tx(Token, 1), Tx(null, 2)];
            Block block = NewBlock(ShareBlock + 10, txs, Attest(ecdsa, txs));

            Run(withShare, Distributor(), block).Should().Be(Run(without, Distributor(share: false), block), $"status {status}");
        }
    }

    [Test]
    public void The_rate_is_capped_at_twenty_percent()
    {
        WorldState ws = NewChain();
        Activate(ws, Dex, 9_000);
        Run(ws, Distributor(), NewBlock(ShareBlock, [Tx(Dex, 0)]));
        Word(ws, ContractRegistry, Entry(Dex) + 3).Should().Be(Bps(Collected, 2_000));
    }

    [Test]
    public void Relayer_and_contract_together_never_take_more_than_was_collected()
    {
        WorldState ws = NewChain();
        EthereumEcdsa ecdsa = new(ChainId);
        ActivateRelayer(ws, RelayerKey.Address, 9_000);
        Activate(ws, Dex, 2_000);
        Transaction[] txs = [Tx(Dex, 0)];
        Run(ws, Distributor(), NewBlock(ShareBlock, txs, Attest(ecdsa, txs)));

        Word(ws, AposRegistry, Validator(RelayerKey.Address) + 10).Should().Be(Bps(Collected, 9_000));
        Word(ws, ContractRegistry, Entry(Dex) + 3).Should().Be(Collected - Bps(Collected, 9_000));
        Word(ws, AposRegistry, 17).Should().Be(UInt256.Zero);
    }

    [Test]
    public void Contract_creation_and_unregistered_targets_pay_no_share()
    {
        WorldState ws = NewChain();
        Activate(ws, Dex, 500);
        Run(ws, Distributor(), NewBlock(ShareBlock, [Tx(null, 0), Tx(Stranger, 1)]));
        ws.GetBalance(ContractRegistry).Should().Be(UInt256.Zero);
        Word(ws, AposRegistry, 17).Should().Be(Collected * 2);
    }

    [Test]
    public void No_share_without_registry_code_or_when_the_registry_is_the_apos_registry()
    {
        WorldState noCode = NewChain(contractRegistryDeployed: false);
        Activate(noCode, Dex, 500);
        Run(noCode, Distributor(), NewBlock(ShareBlock, [Tx(Dex, 0)]));
        Word(noCode, AposRegistry, 17).Should().Be(Collected);
        noCode.GetBalance(ContractRegistry).Should().Be(UInt256.Zero);

        WorldState same = NewChain();
        SetWord(same, AposRegistry, Entry(Dex), 2);
        SetWord(same, AposRegistry, Entry(Dex) + 2, 500);
        Run(same, Distributor(registry: AposRegistry), NewBlock(ShareBlock, [Tx(Dex, 0)]));
        Word(same, AposRegistry, Entry(Dex) + 3).Should().Be(UInt256.Zero);
        Word(same, AposRegistry, 17).Should().Be(Collected);
    }

    [Test]
    public void Unbacked_fees_are_not_shared()
    {
        WorldState ws = NewChain();
        Activate(ws, Dex, 500);
        Run(ws, Distributor(), NewBlock(ShareBlock, [Tx(Dex, 0)], beneficiary: Address.Zero));
        ws.GetBalance(ContractRegistry).Should().Be(UInt256.Zero);
        Word(ws, ContractRegistry, Entry(Dex) + 3).Should().Be(UInt256.Zero);
    }

    [Test]
    public void Missing_chainspec_values_leave_the_share_off()
    {
        APOSFeeDistributor d = new(Pointer, LimboLogs.Instance, Hardening);
        d.ConfigureContractShare(null, ShareBlock);
        d.ContractShareConfigured.Should().BeFalse();
        d.ConfigureContractShare(Address.Zero, ShareBlock);
        d.ContractShareConfigured.Should().BeFalse();
        d.ConfigureContractShare(ContractRegistry, 0);
        d.ContractShareConfigured.Should().BeFalse();
        d.ConfigureContractShare(ContractRegistry, ShareBlock);
        d.ContractShareConfigured.Should().BeTrue();
    }

    [Test]
    public void Fees_accumulate_across_blocks()
    {
        WorldState ws = NewChain();
        Activate(ws, Dex, 500);
        APOSFeeDistributor d = Distributor();
        Run(ws, d, NewBlock(ShareBlock, [Tx(Dex, 0)]));
        Run(ws, d, NewBlock(ShareBlock + 1, [Tx(Dex, 1), Tx(Dex, 2)]));
        Word(ws, ContractRegistry, Entry(Dex) + 3).Should().Be(Bps(Collected, 500) * 3);
        ws.GetBalance(ContractRegistry).Should().Be(Bps(Collected, 500) * 3);
    }
}
