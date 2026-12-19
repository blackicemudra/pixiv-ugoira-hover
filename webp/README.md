# WebP encoder resources

Lazy-loaded resources for `pixiv-ugoira-hover.user.js` (Z key save).

- Source: `@jsquash/webp` 1.5.0 (`codec/enc/webp_enc.js`, `codec/enc/webp_enc.wasm`), derived from libwebp via Squoosh (Apache-2.0; see `LICENSE`, `LICENSE.codec.md`).
- `webp_enc.js` was transformed for non-module use: `import.meta.url` was replaced with `"https://localhost/"` and `export default Module;` was replaced with `return Module;`.