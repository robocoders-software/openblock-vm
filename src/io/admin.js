// Testers and administrators see settings that students never need (compile service address, browser build
// switch). Open the page with ?admin=1 once, or set localStorage 'openblock.admin' to '1'.
module.exports = () => {
    try {
        if (typeof location !== 'undefined' && /[?&]admin=1\b/.test(location.search)) {
            localStorage.setItem('openblock.admin', '1');
        }
        return localStorage.getItem('openblock.admin') === '1';
    } catch (e) {
        return false;
    }
};
