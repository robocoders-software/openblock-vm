// Where the GUI's static files are served from. Relative to the page (like the GUI's own 'static/...' paths), so a
// sub-path deployment works; set window.OPENBLOCK_STATIC_URL to override (for example a CDN).
module.exports = path => {
    const base = (typeof window !== 'undefined' && window.OPENBLOCK_STATIC_URL) || 'static/';
    return new URL(`${base}${path}`, document.baseURI).href;
};
