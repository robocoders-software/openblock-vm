// Remembers finished builds in the browser (IndexedDB) so the same program for the same board is never built twice,
// whether it was built in the browser or on the cloud. Programs that embed Wi-Fi credentials are never stored.
// Everything here is best effort: with no IndexedDB or no crypto (plain http, private window) it does nothing.
const DB = 'openblock-builds';
const STORE = 'builds';
const MAX_ENTRIES = 40;
// Bump when the compilers or cores change so old results are not reused.
const VERSION = 'v1';

const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, {keyPath: 'key'});
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});
const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const out = fn(tx.objectStore(STORE));
        tx.oncomplete = () => {
            db.close();
            resolve(out && out.result);
        };
        tx.onerror = () => reject(tx.error);
    });
};

const makeKey = async (code, opt) => {
    if (typeof indexedDB === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return null;
    const text = JSON.stringify([VERSION, code, opt.fqbn, (opt.libraries || []).slice().sort()]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
};

const get = async key => {
    try {
        const row = await run('readonly', store => store.get(key));
        return row ? row.files : null;
    } catch (e) {
        return null;
    }
};

const put = async (key, files) => {
    try {
        await run('readwrite', store => store.put({key, files, at: Date.now()}));
        // Keep the newest MAX_ENTRIES.
        const all = await run('readonly', store => store.getAll());
        const old = (all || []).sort((a, b) => b.at - a.at).slice(MAX_ENTRIES);
        if (old.length) await run('readwrite', store => old.forEach(r => store.delete(r.key)));
    } catch (e) { /* storage full or unavailable */ }
};

module.exports = {makeKey, get, put};
