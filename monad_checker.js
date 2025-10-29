const { ethers } = require('ethers');
const axios = require('axios');
const fs = require('fs');
const PRIVY_APP_ID = 'cmgfrzvm00069lb0c715mhqbu';
const PRIVY_BASE_URL = 'https://privy.claim.monad.xyz/api/v1';
const API_BASE_URL = 'https://api.claim.monad.xyz/v1';

function generateClientId() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}
function createAxiosInstance(clientId) {
    return axios.create({
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Origin': 'https://claim.monad.xyz',
            'Referer': 'https://claim.monad.xyz/',
        }
    });
}
async function authenticateWallet(wallet, clientId, axiosInstance) {
    try {
        console.log(`Authenticating ${wallet.address}...`);

        const initResponse = await axiosInstance.post(`${PRIVY_BASE_URL}/siwe/init`, {
            address: wallet.address
        }, {
            headers: {
                'privy-app-id': PRIVY_APP_ID,
                'privy-ca-id': clientId,
                'privy-client': 'react-auth:3.3.0',
            }
        });

        if (!initResponse.data || !initResponse.data.nonce) {
            console.error(`Invalid response from SIWE init:`, initResponse.data);
            throw new Error('Invalid SIWE init response');
        }

        const { nonce, expires_at } = initResponse.data;
        const issuedAt = new Date().toISOString();

        const message = `claim.monad.xyz wants you to sign in with your Ethereum account:
${wallet.address}

By signing, you are proving you own this wallet and logging in. This does not initiate a transaction or cost any fees.

URI: https://claim.monad.xyz
Version: 1
Chain ID: 1
Nonce: ${nonce}
Issued At: ${issuedAt}
Resources:
- https://privy.io`;

        const signature = await wallet.signMessage(message);
        const authResponse = await axiosInstance.post(`${PRIVY_BASE_URL}/siwe/authenticate`, {
            message: message,
            signature: signature,
            chainId: 'eip155:1',
            walletClientType: 'metamask',
            connectorType: 'injected',
            mode: 'login-or-sign-up'
        }, {
            headers: {
                'privy-app-id': PRIVY_APP_ID,
                'privy-ca-id': clientId,
                'privy-client': 'react-auth:3.3.0',
            }
        });
        const token = authResponse.data.id_token || authResponse.data.token;
        if (!token) {
            console.error(`No token in auth response:`, authResponse.data);
            throw new Error('No authentication token received');
        }
        console.log(`Authentication successful`);
        return token;
    } catch (error) {
        if (error.response) {
            console.error(`Authentication failed: ${error.message}`);
            console.error(`Status: ${error.response.status}`);
            console.error(`Data:`, JSON.stringify(error.response.data));
            
            if (error.response.status === 429) {
                throw new Error('RATE_LIMIT');
            }
        }
        throw error;
    }
}

async function checkEligibility(address, authToken, axiosInstance) {
    try {
        console.log(`Checking eligibility...`);

        const response = await axiosInstance.get(`${API_BASE_URL}/me`, {
            headers: {
                'Authorization': `Bearer ${authToken}`,
                'Accept': 'application/json',
            }
        });
        const data = response.data;
        let totalAmount = 0;
        const boxes = [];
        if (data.boxes) {
            for (const [boxId, boxData] of Object.entries(data.boxes)) {
                totalAmount += parseFloat(boxData.amount || 0);
                boxes.push({
                    id: boxId,
                    amount: boxData.amount,
                    dayId: boxData.daySpecificId
                });
            }
        }

        const eligible = totalAmount > 0 || (data.eligibleIdentifiers && data.eligibleIdentifiers.length > 0);
        return {
            eligible: eligible,
            amount: totalAmount,
            boxes: boxes,
            strength: data.strength || 0,
            identifiers: data.eligibleIdentifiers || [],
            email: data.email || null,
            twitter: data.twitter?.username || null,
            discord: data.discord?.username || null,
            evmWallets: data.evmWallets || [],
            solanaWallets: data.solanaWallets || [],
        };
    } catch (error) {
        if (error.response) {
            if (error.response.status === 404 || error.response.status === 401) {
                return { eligible: false, amount: 0, boxes: [], strength: 0, identifiers: [] };
            }
            console.error(`Eligibility check failed: ${error.message}`);
            console.error(`Status: ${error.response.status}`);
            console.error(`Response:`, JSON.stringify(error.response.data));
        }
        throw error;
    }
}

async function checkWallet(privateKey, index, total, clientId, axiosInstance, retryCount = 0) {
    console.log(`\n[${index}/${total}] Processing wallet...`);

    try {
        let formattedKey = privateKey.trim();
        if (!formattedKey.startsWith('0x')) {
            formattedKey = '0x' + formattedKey;
        }
        const wallet = new ethers.Wallet(formattedKey);
        console.log(`Address: ${wallet.address}`);
        const authToken = await authenticateWallet(wallet, clientId, axiosInstance);
        const eligibility = await checkEligibility(wallet.address, authToken, axiosInstance);
        if (eligibility.eligible) {
            console.log(`ELIGIBLE!`);
            console.log(`Total Amount: ${eligibility.amount} MONAD`);
            console.log(`Strength: ${eligibility.strength}`);
            if (eligibility.boxes.length > 0) {
                console.log(`Boxes:`);
                eligibility.boxes.forEach(box => {
                    console.log(`- Day ${box.dayId}: ${box.amount} MONAD`);
                });
            }
            if (eligibility.identifiers.length > 0) {
                console.log(`Eligible via: ${eligibility.identifiers.join(', ')}`);
            }
        } else {
            console.log(`Not eligible`);
        }
        return {
            index: index,
            privateKey: privateKey,
            address: wallet.address,
            ...eligibility,
            error: null
        };
    } catch (error) {
        if (error.message === 'RATE_LIMIT' && retryCount < 3) {
            const waitTime = (retryCount + 1) * 30;
            console.log(`Rate limited. Waiting ${waitTime} seconds before retry...`);
            await new Promise(resolve => setTimeout(resolve, waitTime * 1000));
            return checkWallet(privateKey, index, total, clientId, axiosInstance, retryCount + 1);
        }
        console.error(`Error: ${error.message}`);
        return {
            index: index,
            privateKey: privateKey,
            address: 'N/A',
            eligible: false,
            amount: 0,
            error: error.message
        };
    }
}

async function main() {
    console.log('Monad Claim Checker Starting...\n');
    const privateKeys = fs.readFileSync('private_keys.txt', 'utf8')
        .split('\n')
        .filter(k => k.trim());
    if (privateKeys.length === 0) {
        console.error('No private keys provided!');
        console.log('Instructions:');
        console.log('1. Edit the script and add your private keys to the array, OR');
        console.log('2. Create a file "private_keys.txt" with one key per line');
        return;
    }

    const clientId = generateClientId();
    const axiosInstance = createAxiosInstance(clientId);
    const results = [];

    console.log(`Found ${privateKeys.length} private key(s)\n`);
    console.log('━'.repeat(60));

    for (let i = 0; i < privateKeys.length; i++) {
        const result = await checkWallet(
            privateKeys[i],
            i + 1,
            privateKeys.length,
            clientId,
            axiosInstance
        );
        results.push(result);
        if (i < privateKeys.length - 1) {
            const delay = 15000;
            console.log(`\nWaiting ${delay/1000} seconds before next check...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    console.log('\n' + '━'.repeat(60));
    console.log('\nSUMMARY\n');

    const eligible = results.filter(r => r.eligible);
    const totalAmount = results.reduce((sum, r) => sum + r.amount, 0);

    console.log(`Total Wallets Checked: ${results.length}`);
    console.log(`Eligible Wallets: ${eligible.length}`);
    console.log(`Total Amount: ${totalAmount.toFixed(2)} MONAD\n`);

    if (eligible.length > 0) {
        console.log('ELIGIBLE WALLETS:\n');
        eligible.forEach(w => {
            console.log(`Wallet #${w.index}`);
            console.log(`Address: ${w.address}`);
            console.log(`Amount: ${w.amount} MONAD`);
            console.log(`Strength: ${w.strength}`);
            if (w.boxes.length > 0) {
                console.log(`Boxes: ${w.boxes.map(b => `Day ${b.dayId}: ${b.amount}`).join(', ')}`);
            }
            console.log('');
        });
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `monad_eligible_${timestamp}.txt`;
        const fileContent = eligible.map(w => 
            `Wallet #${w.index}\n` +
            `Address: ${w.address}\n` +
            `Private Key: ${w.privateKey}\n` +
            `Amount: ${w.amount} MONAD\n` +
            `Strength: ${w.strength}\n` +
            (w.boxes.length > 0 ? `Boxes: ${w.boxes.map(b => `Day ${b.dayId}: ${b.amount}`).join(', ')}\n` : '') +
            (w.identifiers.length > 0 ? `Eligible Via: ${w.identifiers.join(', ')}\n` : '') +
            (w.email ? `Email: ${w.email}\n` : '') +
            (w.twitter ? `Twitter: @${w.twitter}\n` : '') +
            (w.discord ? `Discord: ${w.discord}\n` : '') +
            `${'='.repeat(60)}\n`
        ).join('\n');

        fs.writeFileSync(filename, fileContent);
        console.log(`Eligible wallets saved to: ${filename}`);
    }

    console.log('\nDone!');
}

main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
});