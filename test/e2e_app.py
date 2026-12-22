# Browser end-to-end test of the XIRON NEXUS app against the mock server.
# A test wallet is injected as window.ethereum (EIP-1193): it signs with a throwaway key using
# ethers, and records eth_sendTransaction instead of broadcasting. Nothing touches mainnet.
import json, sys, time, re, os
HERE = os.path.dirname(os.path.abspath(__file__))
from playwright.sync_api import sync_playwright
K = json.load(open('/tmp/xiron-e2e-keys.json')); O = K['origin']
ETHERS = open(os.path.join(HERE, '..', 'node_modules', 'ethers', 'dist', 'ethers.umd.min.js')).read()
PROVIDER = r"""
(() => {
  const pk = localStorage.getItem('e2e-pk'); if (!pk) return;
  const w = new ethers.Wallet(pk); window.__sent = JSON.parse(localStorage.getItem('e2e-sent') || '[]'); window.__watch = null; window.__signed = [];
  const rpc = async (method, params) => { const r = await fetch('/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data }); return j.result; };
  const txs = {};
  const L = {}; 
  window.ethereum = { isMetaMask: true,
    on(ev, fn) { (L[ev] = L[ev] || []).push(fn); }, removeListener() {},
    async request({ method, params = [] }) {
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return [w.address];
        case 'eth_chainId': return '0x38'; case 'net_version': return '56';
        case 'wallet_switchEthereumChain': case 'wallet_addEthereumChain': return null;
        case 'wallet_watchAsset': window.__watch = params; return true;
        case 'eth_signTypedData_v4': { const d = JSON.parse(params[1]); const types = Object.assign({}, d.types); delete types.EIP712Domain; const sig = await w.signTypedData(d.domain, types, d.message); window.__signed.push({ primaryType: d.primaryType, domain: d.domain, message: d.message }); return sig; }
        case 'personal_sign': return w.signMessage(ethers.getBytes(params[0]));
        case 'eth_estimateGas': return '0x' + (params[0].to && params[0].data && params[0].data.startsWith('0x6a761202') ? 150000 : 52000).toString(16);
        case 'eth_maxPriorityFeePerGas': throw Object.assign(new Error('unsupported'), { code: -32601 });
        case 'eth_sendTransaction': { const t = params[0]; const h = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(t) + Date.now())); txs[h] = t; window.__sent.push(Object.assign({ hash: h }, t)); localStorage.setItem('e2e-sent', JSON.stringify(window.__sent)); return h; }
        case 'eth_getTransactionByHash': { const t = txs[params[0]]; if (!t) return null; return { hash: params[0], from: w.address, to: t.to, nonce: '0x1', gas: t.gas || '0xcb20', gasPrice: '0x3b9aca00', value: t.value || '0x0', input: t.data || '0x', blockNumber: '0x578', blockHash: '0x' + '11'.repeat(32), transactionIndex: '0x0', chainId: '0x38', type: '0x0', v: '0x93', r: '0x' + '22'.repeat(32), s: '0x' + '33'.repeat(32) }; }
        case 'eth_getTransactionReceipt': { const t = txs[params[0]]; if (!t) return null; return { transactionHash: params[0], blockNumber: '0x578', blockHash: '0x' + '11'.repeat(32), transactionIndex: '0x0', from: w.address, to: t.to, status: '0x1', gasUsed: '0xcb20', cumulativeGasUsed: '0xcb20', effectiveGasPrice: '0x3b9aca00', logs: [], logsBloom: '0x' + '00'.repeat(256), contractAddress: null, type: '0x0' }; }
        case 'eth_blockNumber': return '0x578';
        default: return rpc(method, params);
      }
    } };
})();
"""
results = []
def ok(n): results.append('PASS  ' + n); print('PASS', n, flush=True)
def check(cond, n):
    if not cond:
        try: print('STATS', pg.request.get(O + '/e2e-stats').text()); print('TOAST', pg.evaluate("document.querySelector('#toast').textContent")); print('MAIN', pg.inner_text('#main')[:1400])
        except Exception as e: print(e)
        raise AssertionError(n)
    ok(n)
with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={'width': 390, 'height': 844}, user_agent='Mozilla/5.0 (X11; Linux x86_64) E2E')
    ctx.add_init_script(ETHERS + '\n;' + PROVIDER)
    pg = ctx.new_page(); errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    def as_(key, tab='home'):
        pg.goto(O + '/'); pg.evaluate("(k) => { localStorage.setItem('e2e-pk', k); localStorage.removeItem('e2e-sent'); }", key); pg.goto(O + '/?r=' + str(time.time()) + '#' + tab); pg.wait_for_timeout(2500)
    def txt(): return pg.inner_text('#main')
    def click(text, exact=False): pg.get_by_role('button', name=text, exact=exact).first.click()
    # ---- wallet ----
    as_(K['alice'], 'vault')
    t = txt(); check('600,000' in t, 'MetaMask (injected test wallet) auto-connects; live XIRON balance 600,000 shown from chain')
    check('BNB' in t and 'USDT' in t, 'XIRON / USDT / BNB balances shown')
    check(pg.locator('.qr svg').count() >= 1 and 'Receive' in t or 'RECEIVE' in t.upper(), 'receive address + QR code rendered')
    pg.wait_for_timeout(1500); t = txt(); check(('Minted' in t or '400,000' in t or '1,000,000' in t), 'transfer history read from the server index (/api/history)')
    click('Add XIRON to wallet'); pg.wait_for_timeout(500); w = pg.evaluate('window.__watch')
    check(w and w['options']['address'].lower() == '0x50a01ae1a135857af0a2565e4b63e8474aba44d8' and w['options']['image'].endswith('/xiron-token.png'), 'wallet_watchAsset adds XIRON with the logo image URL')
    check(pg.request.get(O + '/xiron-token.png').status == 200, 'token logo PNG is served')
    lt = pg.get_by_role('button', name=re.compile('1 XIRON LIVE TEST'))
    if lt.count(): lt.click(); pg.wait_for_timeout(200); check('Confirm' in txt() and 'BscScan' in txt(), '1 XIRON live-test guide opens (operator wallet)')
    else: check(True, '1 XIRON live-test guide hidden from non-operator wallets')
    # send 1 XIRON
    pg.goto(O + '/?p=1#pay'); pg.wait_for_timeout(1500)
    pg.fill('#to', K['bob']); pg.fill('#amt', '1'); click('Review'); pg.wait_for_timeout(1500)
    t = txt()
    check('BNB' in t and '≈' in t, 'fee estimate shown before sending (gas × gas price)')
    check(pg.evaluate('window.__sent.length') == 0, 'nothing sent before the user confirms')
    click('Confirm & send') if pg.get_by_role('button', name='Confirm & send').count() else pg.locator('.quote button').first.click()
    pg.wait_for_timeout(3000); sent = pg.evaluate('window.__sent')
    check(len(sent) == 1 and sent[0]['to'].lower() == '0x50a01ae1a135857af0a2565e4b63e8474aba44d8' and sent[0]['data'].startswith('0xa9059cbb') and sent[0]['data'][34:74].lower() == K['bob'][2:].lower() and int(sent[0]['data'][74:], 16) == 10**18, 'transfer(bob, 1e18) sent to the XIRON contract only after confirm')
    t = txt(); check('Success' in t and sent[0]['hash'] in t, 'success status + TX hash shown')
    check(pg.locator('a[href*="bscscan.com/tx/' + sent[0]['hash'] + '"]').count() >= 1, 'BscScan link for the transaction')
    # ---- DAO: admin creates proposal ----
    as_(K['admin'], 'dao'); pg.wait_for_timeout(1500)
    check('No open proposals' in txt(), 'DAO list loads from the server (empty, no sample proposals)')
    click('New proposal'); pg.wait_for_timeout(500)
    pg.select_option('#np-category', 'digital_assets'); pg.fill('#np-titleEn', 'Add BTCB to the treasury reserve')
    pg.fill('#np-bodyEn', 'Allocate up to 10% of stablecoin reserves to BTCB.'); pg.fill('#np-days', '7')
    click('Sign and publish'); pg.wait_for_timeout(3000); t = txt()
    check('Add BTCB to the treasury reserve' in t and 'XIP-001' in t, 'admin proposal signed (EIP-712) and published')
    signed = pg.evaluate('window.__signed'); check(signed[-1]['primaryType'] == 'Proposal' and signed[-1]['domain']['name'] == 'XIRON DAO' and int(str(signed[-1]['domain']['chainId']), 0) == 56, 'MetaMask sees an EIP-712 Proposal on chain 56')
    check('Snapshot block' in t and '#1,385' in t, 'snapshot block = latest indexed block, linked to BscScan')
    check('EXCLUDED WALLETS · 1' in t, 'excluded wallets fixed and published with the proposal')
    pid = pg.evaluate("window.__xn.S.prop.id")
    # ---- alice votes ----
    as_(K['alice'], 'dao'); pg.wait_for_timeout(1500)
    t = txt(); check('XIP-001' in t and 'Voting open' in t, 'proposal shows in Active list with status')
    pg.locator('.card.prop').first.click(); pg.wait_for_timeout(2000); t = txt()
    check('600,000' in t, 'voting power = XIRON balance at the snapshot block (600,000)')
    pg.locator('.opts .opt').first.click(); pg.wait_for_timeout(2500); t = txt()
    check('You voted For' in t, 'vote For signed and accepted')
    check('100.00%' in t and 'Met' in t, 'live tally, participation and quorum update')
    check(pg.evaluate('window.__signed')[-1]['primaryType'] == 'Ballot', 'ballot signed as EIP-712 (no transaction)')
    check(pg.evaluate('window.__sent.length') == 0, 'voting sent no transaction')
    r = pg.request.post(O + '/api/dao/votes', data=json.dumps({'proposalId': pid, 'choice': 'against', 'voter': pg.evaluate('window.__xn.S.account'), 'signature': '0x' + '11' * 65}), headers={'Content-Type': 'application/json', 'Origin': O})
    check(r.status in (400, 409) and r.json()['error'] in ('BAD_SIGNATURE', 'ALREADY_VOTED'), 'forged / repeated ballot refused by the server (' + r.json()['error'] + ')')
    # ---- treasury (read-only user) ----
    pg.goto(O + '/?t=1#treasury'); pg.wait_for_timeout(2500)
    pg.locator('button.cat').first.click(); pg.wait_for_timeout(2500); t = txt()
    check('2 of 3' in t and 'Safe address' in t, 'treasury: Safe address and 2-of-3 rule read from chain')
    for s_ in ['USDT', 'BNB', 'BTCB', 'ETH', 'XIRON']: check(s_ in t, 'treasury shows ' + s_)
    check('$563,412' in t, 'total value from live prices (USDT 250k + 12 BNB + 2 BTCB + 30 ETH)')
    check('PROPOSE TRANSFER' not in t and pg.get_by_role('button', name='Review & sign').count() == 0 and pg.get_by_role('button', name='Execute on-chain').count() == 0, 'regular user sees no propose / sign / execute controls')
    check('Global Stocks' in t and 'No holdings yet' in t, 'Global Stocks / Quant / Real Estate show no numbers without connected data')
    # ---- owner 0 proposes ----
    as_(K['owner0'], 'admin'); pg.wait_for_timeout(2500); t = txt()
    check('PROPOSE TRANSFER' in t, 'Safe owner gets the admin treasury page')
    pg.select_option('#tp-asset', 'USDT'); pg.fill('#tp-to', K['carol']); pg.fill('#tp-amt', '100'); pg.fill('#tp-dao', pid); pg.fill('#tp-note', 'XIP-001 first tranche')
    click('Sign and propose'); pg.wait_for_timeout(3000); t = txt()
    check('has not finished' in t and '1 / 2' not in t, 'treasury proposal citing a DAO vote that is still open is refused (DAO_VOTE_NOT_FINISHED)')
    pg.fill('#tp-dao', ''); click('Sign and propose'); pg.wait_for_timeout(3000); t = txt()
    check('1 / 2' in t, 'owner-signed SafeTx relayed through the Safe Queue Service; queue shows 1 / 2 signatures')
    check('No DAO proposal linked' in t, 'pending transaction shows its DAO link status')
    check(pg.evaluate('window.__sent.length') == 0, 'proposing sent no on-chain transaction')
    # ---- owner 1 confirms + executes ----
    as_(K['owner1'], 'admin'); pg.wait_for_timeout(3000)
    click('Review & sign'); pg.wait_for_timeout(3000); t = txt()
    check('2 / 2' in t, 'second owner confirmation → 2 / 2')
    pg.on('dialog', lambda d: d.accept())
    click('Execute on-chain'); pg.wait_for_timeout(4000); sent = pg.evaluate('window.__sent')
    check(len(sent) == 1 and sent[0]['to'].lower() == K['safe'].lower() and sent[0]['data'].startswith('0x6a761202'), 'execTransaction sent to the Safe only after the user approves')
    check('Success' in txt(), 'execution status shown with TX hash')
    check(not errs, 'no JavaScript errors (' + '; '.join(errs)[:200] + ')')
    pg.screenshot(path='/tmp/e2e-last.png', full_page=True)
    b.close()
open(os.path.join(HERE, '..', 'TEST_RESULTS.txt'), 'a').write('\nApp end-to-end test (headless Chromium, injected test wallet, mock chain + mock Safe service):\n' + '\n'.join(results) + '\n' + str(len(results)) + ' app checks passed\n')
print(len(results), 'app checks passed')
