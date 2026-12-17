// Chrome has no `browser` global; its MV3 `chrome.*` APIs return promises, which is all we use.
if (typeof globalThis.browser === 'undefined') globalThis.browser = globalThis.chrome;
