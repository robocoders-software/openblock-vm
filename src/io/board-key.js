// This laptop's secret for the boards it was plugged into. A cable connection (or a cable upload) adds it to the
// board's list of trusted laptops; over Bluetooth the board then asks for proof: HMAC-SHA256(key, one-time nonce).
// The key never goes over the air. Kept in this browser (localStorage, kept from eviction by storage.persist()).
const STORE = 'openblock.boardKey';

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const unhex = text => Uint8Array.from(text.match(/../g), h => parseInt(h, 16));

/**
 * @return {string} this browser's 16 byte key as 32 hex characters (created on first use).
 */
const boardKey = () => {
    try {
        const saved = localStorage.getItem(STORE);
        if (/^[0-9a-f]{32}$/.test(saved || '')) return saved;
        const key = hex(crypto.getRandomValues(new Uint8Array(16)));
        localStorage.setItem(STORE, key);
        return key;
    } catch (e) {
        return ''; // no storage: boards treat an empty key as "not paired"
    }
};

/**
 * @param {Uint8Array} nonce - the board's one-time challenge.
 * @return {Promise.<Uint8Array>} HMAC-SHA256(this browser's key, nonce), 32 bytes.
 */
const answerChallenge = async nonce => {
    const key = boardKey();
    if (!key) {
        throw new Error('This browser does not let the site keep data, so it cannot pair with boards over ' +
            'Bluetooth. Allow cookies and site data for this site, or use the cable.');
    }
    const raw = await crypto.subtle.importKey('raw', unhex(key), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', raw, nonce));
};

module.exports = {boardKey, answerChallenge, unhex};
